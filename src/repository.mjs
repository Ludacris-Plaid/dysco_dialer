import { callIce } from './voice/network.mjs';
import { cloudAppAllowed, meterSeconds, verifiedCallCharge } from './cloud-android.mjs';
import { randomBytes } from 'node:crypto';
import {
  uuid, normalizeNumber, normalizeCallerId, bill, maxSeconds, providerCostMicros,
  minRetailMilliPerMin, safeEqual, sha256, sorted
} from './core.mjs';
import { withTransaction } from './db.mjs';

const ACTIVE_STATES = ['reserved', 'queued', 'connecting', 'ringing', 'connected', 'ending', 'review'];
const PUBLIC_CALL_FIELDS = [
  'id', 'tenant_id', 'caller_id', 'destination', 'label', 'rate_milli_per_min',
  'max_seconds', 'hold_milli', 'state', 'gateway_name', 'started_at', 'ended_at',
  'seconds', 'charge_milli', 'reason', 'reconciliation_status', 'idempotency_key', 'created_at',
  'cnam_preview', 'signal_quality', 'script_version_id'
];

export function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function publicCall(call) {
  if (!call) return null;
  const out = {};
  for (const key of PUBLIC_CALL_FIELDS) if (call[key] !== undefined) out[key] = call[key];
  return out;
}

const VOUCHER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USER_STATUSES = ['active', 'suspended', 'banned', 'deleted'];
const TENANT_TIERS = ['customer', 'vip', 'tester'];
const TIER_MAX_SECONDS = { tester: 1800, customer: 3600, vip: 3600 };
const VIDEO_TIER_SECONDS = { tester: 900, customer: 3600, vip: 10800 };
const VIDEO_TIERS = ['customer', 'vip', 'tester'];
const VIDEO_APPS = ['telegram', 'whatsapp', 'signal', 'meet', 'zoom', 'discord', 'browser', 'other'];
function tierMaxSeconds(tier, base) {
  const cap = TIER_MAX_SECONDS[tier] || 0;
  return cap ? Math.min(base, cap) : base;
}

export function createRepository(pool, config) {
  const deviceProvider = config.callProvider === 'freeswitch' ? 'sipup' : 'mock';

  async function getSettings(client = pool) {
    const row = (await client.query('select * from app_settings where id=true')).rows[0];
    return row || { maintenance: false, gateway_state: 'online', capacity_limit: null, poll_seconds: 60, version: 1 };
  }

  async function ledger(client, tenantId, reference, kind, delta, counterAccount) {
    const entry = await client.query(
      `insert into ledger_entries(tenant_id, reference, kind) values($1,$2,$3) returning id`,
      [tenantId, reference, kind]
    );
    await client.query(
      `insert into ledger_postings(entry_id, account, amount_milli) values($1,$2,$3),($1,$4,$5)`,
      [entry.rows[0].id, `wallet:${tenantId}`, delta, counterAccount || `clearing:${kind}`, -delta]
    );
    return entry.rows[0].id;
  }

  async function audit(client, { tenantId = null, actorId = null, action, target, detail = {} }) {
    await client.query(
      `insert into audit_logs(tenant_id,actor_id,action,target,detail) values($1,$2,$3,$4,$5)`,
      [tenantId, actorId, action, target, JSON.stringify(detail)]
    );
  }

  async function bootstrapUser(info) {
    return withTransaction(pool, async client => {
      const unlimited = Boolean(config.ownerTelegramId) && String(info.id) === String(config.ownerTelegramId);
      let user = (await client.query('select * from users where telegram_id=$1', [info.id])).rows[0];
      if (!user) {
        user = (await client.query(
          'insert into users(telegram_id,name,unlimited_calls) values($1,$2,$3) returning *',
          [info.id, String(info.name || 'Telegram user').slice(0, 100), unlimited]
        )).rows[0];
        const tenant = (await client.query(
          `insert into tenants(name,kind) values($1,'personal') returning *`,
          [user.name]
        )).rows[0];
        await client.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'owner')`, [tenant.id, user.id]);
        await client.query('insert into wallets(tenant_id) values($1)', [tenant.id]);
      } else {
        user = (await client.query(
          'update users set name=$1,unlimited_calls=$2 where id=$3 returning *',
          [String(info.name || user.name).slice(0, 100), unlimited, user.id]
        )).rows[0];
      }
      const membership = (await client.query(
        `select m.tenant_id,m.role,t.name tenant_name,t.tier tenant_tier from memberships m join tenants t on t.id=m.tenant_id
         where m.user_id=$1 order by m.created_at limit 1`, [user.id]
      )).rows[0];
      if (unlimited) {
        // One idempotent platform-owner grant. Calls still produce normal ledger charges.
        const entry = (await client.query(
          `insert into ledger_entries(tenant_id,reference,kind) values($1,$2,'grant')
           on conflict(reference) do nothing returning id`, [membership.tenant_id, `unlimited:${user.id}`]
        )).rows[0];
        if (entry) {
          const amount = 1000000000000; // 1,000,000,000 NXT
          await client.query(
            `insert into ledger_postings(entry_id,account,amount_milli) values($1,$2,$3),($1,'clearing:grant',$4)`,
            [entry.id, `wallet:${membership.tenant_id}`, amount, -amount]
          );
          await client.query('update wallets set balance_milli=balance_milli+$1,updated_at=now() where tenant_id=$2', [amount, membership.tenant_id]);
        }
      }
      return { ...user, tenant_id: membership.tenant_id, tenant_name: membership.tenant_name, role: membership.role, tenant_tier: membership.tenant_tier || 'customer' };
    });
  }

  async function getSessionUser(userId) {
    const row = (await pool.query(
      `select u.*,m.tenant_id,m.role,t.name tenant_name,t.tier tenant_tier
       from users u join memberships m on m.user_id=u.id join tenants t on t.id=m.tenant_id
       where u.id=$1 order by m.created_at limit 1`, [userId]
    )).rows[0];
    if (!row) throw httpError('Unauthorized', 401);
    return row;
  }

  async function authReplay(hash) {
    const result = await pool.query('insert into auth_replay(hash) values($1) on conflict do nothing returning hash', [hash]);
    if (!result.rowCount) throw httpError('Login already used; reopen the Mini App', 401);
  }

  async function me(user) {
    const wallet = (await pool.query('select balance_milli,reserved_milli from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    return {
      user: { id: user.id, name: user.name, telegram_id: user.telegram_id, status: user.status || 'active', locked_caller_id: user.locked_caller_id || null, locked_destination: user.locked_destination || null },
      tenant: { id: user.tenant_id, name: user.tenant_name, role: user.role, tier: user.tenant_tier || 'customer' },
      wallet: { balance_milli: wallet.balance_milli, reserved_milli: wallet.reserved_milli, unlimited: Boolean(user.unlimited_calls) }
    };
  }

  async function findRate(destination, client = pool) {
    const result = await client.query(
      `select * from rates where enabled and left($1,length(prefix))=prefix order by length(prefix) desc limit 1`,
      [destination]
    );
    return result.rows[0] || null;
  }

  async function lineAvailability(client = pool) {
    return (await client.query(
      `select count(*)::int as total from carrier_devices where provider=$1 and enabled and healthy and registered`,
      [deviceProvider]
    )).rows[0].total;
  }

  async function freeLineCount(client = pool) {
    const rows = (await client.query(
      `select d.provider, d.max_concurrent,
              (select count(*)::int from gateway_leases g
               where g.carrier_device_id=d.id and g.released_at is null and g.expires_at>now()) active
       from carrier_devices d
       where d.provider=$1 and d.enabled and d.healthy and d.registered`,
      [deviceProvider]
    )).rows;
    let free = 0;
    for (const row of rows) {
      // SIPUP exposes one device-level caller-id field, so one call per SIPUP device.
      const capacity = row.provider === 'sipup' ? 1 : row.max_concurrent;
      free += Math.max(0, capacity - row.active);
    }
    return free;
  }

  async function quote(user, destinationInput) {
    const destination = normalizeNumber(destinationInput);
    const rate = await findRate(destination);
    if (!rate) throw httpError('Destination unavailable', 400);
    const wallet = (await pool.query('select balance_milli,reserved_milli from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    const available = wallet.balance_milli - wallet.reserved_milli;
    const settings = await getSettings();
    let availableLines = await lineAvailability();
    let freeLines = await freeLineCount();
    if (settings.maintenance || (settings.gateway_state && settings.gateway_state !== 'online')) freeLines = 0;
    if (settings.capacity_limit != null) {
      const activeAll = (await pool.query('select count(*)::int n from calls where ended_at is null')).rows[0].n;
      freeLines = Math.min(freeLines, Math.max(0, Number(settings.capacity_limit) - activeAll));
      availableLines = Math.min(availableLines, Number(settings.capacity_limit));
    }
    return {
      destination,
      label: rate.label,
      rate_milli_per_min: rate.milli_per_min,
      max_seconds: tierMaxSeconds(user.tenant_tier, maxSeconds(rate.milli_per_min, available, config.maxCallSeconds)),
      available_milli: available,
      available_lines: availableLines,
      free_lines: freeLines,
      unlimited: Boolean(user.unlimited_calls),
      maintenance: Boolean(settings.maintenance),
      currency: 'NXT'
    };
  }

  async function clearCallHistory(user) {
    return withTransaction(pool, async client => {
      const files = (await client.query(
        `select r.filename from recordings r join calls c on c.id=r.call_id
         where c.user_id=$1 and c.tenant_id=$2 and c.ended_at is not null`,
        [user.id, user.tenant_id]
      )).rows.map(r => r.filename);
      await client.query(
        `update cdr_imports set call_id=null where call_id in
         (select id from calls where user_id=$1 and tenant_id=$2 and ended_at is not null)`,
        [user.id, user.tenant_id]
      );
      const deleted = (await client.query(
        `delete from calls where user_id=$1 and tenant_id=$2 and ended_at is not null`,
        [user.id, user.tenant_id]
      )).rowCount;
      await audit(client, { tenantId: user.tenant_id, actorId: user.id, action: 'calls.clear', target: user.id, detail: { deleted } });
      return { deleted, files };
    });
  }

  async function listCalls(user, limit = 100) {
    return (await pool.query(
      `select * from calls where tenant_id=$1 and user_id=$2 order by created_at desc limit $3`,
      [user.tenant_id, user.id, Math.min(Math.max(1, Number(limit) || 100), 200)]
    )).rows.map(publicCall);
  }

  async function getCall(user, id) {
    const row = (await pool.query(
      `select * from calls where id=$1 and tenant_id=$2 and user_id=$3`, [id, user.tenant_id, user.id]
    )).rows[0];
    if (!row) throw httpError('Call not found', 404);
    return row;
  }

  async function reserveCall(user, { callerId: callerInput, destination: destinationInput, voiceUsername: requestedVoice = null, idempotencyKey, maxSeconds: requestedMaxSeconds = null, scriptVersionId: requestedScriptVersion = null }) {
    const callerId = normalizeCallerId(callerInput);
    const destination = normalizeNumber(destinationInput);
    if (!idempotencyKey || !/^[\w.:-]{8,100}$/.test(idempotencyKey)) throw httpError('Valid idempotency key required', 400);
    const requestFingerprint = sha256(`${callerId}\n${destination}\n${requestedScriptVersion || ''}`);

    return withTransaction(pool, async client => {
      const wallet = (await client.query('select * from wallets where tenant_id=$1 for update', [user.tenant_id])).rows[0];
      const existing = (await client.query(
        `select * from calls where tenant_id=$1 and user_id=$2 and idempotency_key=$3`,
        [user.tenant_id, user.id, idempotencyKey]
      )).rows[0];
      if (existing) {
        if (existing.request_fingerprint !== requestFingerprint) throw httpError('Idempotency key belonged to a different call', 409);
        return { ...existing, duplicate: true };
      }
      if (user.status && user.status !== 'active') throw httpError('Account suspended by operator', 403);
      const settings = await getSettings(client);
      if (settings.maintenance) throw httpError('Maintenance mode: new calls are paused', 503);
      if (settings.gateway_state && settings.gateway_state !== 'online') {
        throw httpError(settings.gateway_state === 'busy' ? 'All lines busy' : 'Service offline', 503);
      }
      if (settings.capacity_limit != null) {
        const activeAll = (await client.query('select count(*)::int n from calls where ended_at is null')).rows[0].n;
        if (activeAll >= Number(settings.capacity_limit)) throw httpError('All lines busy', 409);
      }
      const active = (await client.query(
        `select id from calls where tenant_id=$1 and state = any($2::text[]) limit 1`,
        [user.tenant_id, ACTIVE_STATES]
      )).rows[0];
      if (active) throw httpError('End or resolve the active call first', 409);

      const rate = await findRate(destination, client);
      if (!rate) throw httpError('Destination unavailable', 400);
      let scriptVersionId = null;
      if (requestedScriptVersion) {
        const sv = (await client.query(
          `select v.id from script_versions v join script_jobs j on j.id=v.job_id
           where v.id=$1 and j.user_id=$2 and j.tenant_id=$3`,
          [requestedScriptVersion, user.id, user.tenant_id]
        )).rows[0];
        if (!sv) throw httpError('Script version not found', 400);
        scriptVersionId = sv.id;
      }
      const available = wallet.balance_milli - wallet.reserved_milli;
      const wanted = Number(requestedMaxSeconds);
      const requested = Number.isInteger(wanted) && wanted >= 60 && wanted <= 3600 ? wanted : null;
      const affordable = maxSeconds(rate.milli_per_min, available, config.maxCallSeconds);
      const seconds = tierMaxSeconds(user.tenant_tier, requested ? Math.min(affordable, requested) : affordable);
      if (seconds < 1) throw httpError('Insufficient credits', 402);
      const hold = bill(rate.milli_per_min, seconds);
      if (hold > available) throw httpError('Insufficient credits', 402);

      const candidates = (await client.query(
        `select * from carrier_devices
         where provider=$1 and enabled and healthy and registered
         order by gateway_name`,
        [deviceProvider]
      )).rows;
      let device = null;
      for (const candidate of candidates) {
        const locked = (await client.query(
          'select * from carrier_devices where id=$1 for update', [candidate.id]
        )).rows[0];
        if (!locked) continue;
        const activeLeases = (await client.query(
          `select count(*)::int n from gateway_leases
           where carrier_device_id=$1 and released_at is null and expires_at>now()`, [locked.id]
        )).rows[0].n;
        // SIPUP presents one device-level caller-id field, so a device can only carry
        // one spoofed-caller call at a time without cross-call CID bleed.
        const capacity = locked.provider === 'sipup' ? 1 : locked.max_concurrent;
        if (activeLeases < capacity) { device = locked; break; }
      }
      if (!device) throw httpError('No carrier line available for this caller ID pool', 409);

      let voiceUsername = null;
      if (config.callProvider === 'freeswitch') {
        voiceUsername = (await client.query(
          `select username from sip_credentials where user_id=$1 and expires_at>now()
           and ($2::text is null or username=$2) order by created_at desc limit 1`,
          [user.id, requestedVoice]
        )).rows[0]?.username || null;
        if (!voiceUsername) throw httpError('Voice registration required before calling', 409);
      }
      await client.query(
        'update wallets set reserved_milli=reserved_milli+$1,updated_at=now() where tenant_id=$2',
        [hold, user.tenant_id]
      );
      const call = (await client.query(
        `insert into calls(tenant_id,user_id,caller_id,destination,label,rate_milli_per_min,provider_cost_micros_per_min,
           max_seconds,hold_milli,state,gateway_name,carrier_device_id,idempotency_key,request_fingerprint,voice_username,script_version_id)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',$10,$11,$12,$13,$14,$15) returning *`,
        [user.tenant_id, user.id, callerId, destination, rate.label, rate.milli_per_min,
          rate.provider_cost_micros_per_min, seconds, hold, device.gateway_name, device.id,
          idempotencyKey, requestFingerprint, voiceUsername, scriptVersionId]
      )).rows[0];
      await client.query(
        `insert into gateway_leases(carrier_device_id,call_id,owner,expires_at)
         values($1,$2,$3,now()+make_interval(secs=>$4))`,
        [device.id, call.id, config.workerId, seconds + 120]
      );
      await client.query('insert into call_jobs(call_id,state,available_at) values($1,\'queued\',now())', [call.id]);
      await audit(client, { tenantId: user.tenant_id, actorId: user.id, action: 'call.create', target: call.id, detail: { callerId, destination, gateway: device.gateway_name } });
      return { ...call, duplicate: false };
    });
  }

  async function voiceCredentials(user, ttlSeconds = 43200) {
    if (config.callProvider === 'mock') return { provider: 'mock', username: null, password: null, domain: null, wss_url: null, ice_servers: [] };
    const username = `u${uuid().replaceAll('-', '').slice(0, 20)}`;
    const password = randomBytes(24).toString('base64url');
    await pool.query('delete from sip_credentials where expires_at < now()');
    await pool.query(
      `insert into sip_credentials(username,password,user_id,expires_at) values($1,$2,$3,now()+make_interval(secs=>$4))`,
      [username, password, user.id, ttlSeconds]
    );
    return {
      provider: 'freeswitch', username, password, domain: config.sipDomain,
      wss_url: config.sipWssUrl, ice_servers: callIce(config, username, ttlSeconds), ttl_seconds: ttlSeconds
    };
  }

  async function getSipCredential(username) {
    return (await pool.query(
      `select c.username,c.password,c.user_id,c.expires_at,u.name
       from sip_credentials c join users u on u.id=c.user_id
       where c.username=$1 and c.expires_at > now()`, [username]
    )).rows[0] || null;
  }

  async function settleInTransaction(client, call, seconds, reason, allowExceed = false) {
    if (!Number.isInteger(seconds) || seconds < 0) throw httpError('Invalid duration', 400);
    if (call.ended_at) return call;
    if (seconds > call.max_seconds && !allowExceed) {
      return (await client.query(
        `update calls set state='review',reason=$2,updated_at=now() where id=$1 returning *`,
        [call.id, 'Provider duration exceeds authorization']
      )).rows[0];
    }
    const wallet = (await client.query('select * from wallets where tenant_id=$1 for update', [call.tenant_id])).rows[0];
    const freeAfterRelease = wallet.balance_milli - (wallet.reserved_milli - call.hold_milli);
    let charge = bill(call.rate_milli_per_min, seconds);
    if (charge > freeAfterRelease) {
      if (!allowExceed) throw httpError('Insufficient balance to settle call', 409);
      charge = Math.max(0, freeAfterRelease);
    }
    await client.query(
      'update wallets set reserved_milli=reserved_milli-$1,balance_milli=balance_milli-$2,updated_at=now() where tenant_id=$3',
      [call.hold_milli, charge, call.tenant_id]
    );
    if (charge > 0) await ledger(client, call.tenant_id, `call:${call.id}`, 'call', -charge, 'clearing:call');
    const providerCost = providerCostMicros(call.provider_cost_micros_per_min, seconds);
    const updated = (await client.query(
      `update calls set state='ended',started_at=coalesce(started_at,case when $2::int > 0 then now() else null end),
         ended_at=now(),seconds=$2::int,charge_milli=$3::bigint,provider_cost_micros=$4::bigint,reason=$5,
         reconciliation_status=case when $3::bigint > 0 then 'pending' else 'not_applicable' end,updated_at=now()
       where id=$1 returning *`,
      [call.id, seconds, charge, providerCost, String(reason || 'completed').slice(0, 500)]
    )).rows[0];
    await client.query('update gateway_leases set released_at=now() where call_id=$1 and released_at is null', [call.id]);
    await client.query("update call_jobs set state='done',updated_at=now() where call_id=$1", [call.id]);
    await audit(client, { tenantId: call.tenant_id, action: 'call.settled', target: call.id, detail: { seconds, charge, providerCost, reason } });
    return updated;
  }

  async function settleCall(callId, seconds, reason, { allowExceed = false } = {}) {
    return withTransaction(pool, async client => {
      const call = (await client.query('select * from calls where id=$1 for update', [callId])).rows[0];
      if (!call) throw httpError('Call not found', 404);
      if (call.ended_at) return call;
      if (call.state === 'review' && !allowExceed) return call;
      return settleInTransaction(client, call, seconds, reason, allowExceed);
    });
  }

  async function rejectOrigination(callId, legId, reason) {
    return withTransaction(pool, async client => {
      const call = (await client.query('select * from calls where id=$1 for update', [callId])).rows[0];
      if (!call || call.a_leg_uuid !== legId || call.b_leg_uuid || call.started_at ||
          call.ended_at || !['connecting','ending'].includes(call.state)) return false;
      await settleInTransaction(client, call, 0, reason);
      return true;
    });
  }

  async function resolveReview(callId, seconds) {
    const call = await getCallById(callId);
    if (!call) throw httpError('Call not found', 404);
    if (call.state !== 'review') throw httpError('Call is not under review', 409);
    return settleCall(callId, seconds, 'Operator reconciliation', { allowExceed: true });
  }

  async function markReview(callId, reason) {
    return withTransaction(pool, async client => {
      const call = (await client.query('select * from calls where id=$1 for update', [callId])).rows[0];
      if (!call || call.ended_at || call.state === 'review') return call;
      return (await client.query(
        `update calls set state='review',reason=$2,updated_at=now() where id=$1 returning *`,
        [callId, String(reason).slice(0, 500)]
      )).rows[0];
    });
  }

  async function updateCallReceipt(user, callId, { cnamPreview, signal }) {
    const call = (await pool.query(
      'select * from calls where id=$1 and tenant_id=$2 and user_id=$3',
      [callId, user.tenant_id, user.id]
    )).rows[0];
    if (!call) throw httpError('Call not found', 404);
    let cnam = null;
    if (cnamPreview !== undefined && cnamPreview !== null) {
      const clean = String(cnamPreview).trim().toUpperCase().replace(/\s+/g, ' ');
      if (clean && clean.length <= 32 && !/[<>]/.test(clean)) cnam = clean;
    }
    let quality = null;
    if (signal && typeof signal === 'object') {
      const num = (v, min, max) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return null;
        return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
      };
      const clean = {};
      const rtt = num(signal.rttMs, 0, 10000); if (rtt !== null) clean.rttMs = rtt;
      const jitter = num(signal.jitterMs, 0, 10000); if (jitter !== null) clean.jitterMs = jitter;
      const loss = num(signal.lossPct, 0, 100); if (loss !== null) clean.lossPct = loss;
      const energy = num(signal.energyPct, 0, 100); if (energy !== null) clean.energyPct = energy;
      const codec = typeof signal.codec === 'string' && /^[A-Za-z0-9_.-]{1,20}$/.test(signal.codec) ? signal.codec : '';
      if (codec) clean.codec = codec;
      const pktsIn = Number(signal.packetsIn), pktsOut = Number(signal.packetsOut);
      if (Number.isFinite(pktsIn) && pktsIn >= 0) clean.packetsIn = Math.min(10_000_000, Math.round(pktsIn));
      if (Number.isFinite(pktsOut) && pktsOut >= 0) clean.packetsOut = Math.min(10_000_000, Math.round(pktsOut));
      if (Object.keys(clean).length) quality = clean;
    }
    const updated = (await pool.query(
      `update calls set
         cnam_preview=coalesce($2,cnam_preview),
         signal_quality=coalesce($3::jsonb,signal_quality),
         updated_at=now()
       where id=$1 returning *`,
      [callId, cnam, quality ? JSON.stringify(quality) : null]
    )).rows[0];
    return updated;
  }

  async function requestEnd(user, callId) {
    return withTransaction(pool, async client => {
      const call = (await client.query(
        'select * from calls where id=$1 and tenant_id=$2 and user_id=$3 for update',
        [callId, user.tenant_id, user.id]
      )).rows[0];
      if (!call) throw httpError('Call not found', 404);
      if (call.ended_at) return { call, action: 'none' };
      if (call.state === 'review') throw httpError('Call is under operator review', 409);
      if (!call.a_leg_uuid && ['reserved', 'queued', 'connecting'].includes(call.state) && !call.started_at) {
        await client.query("update call_jobs set state='cancelled',updated_at=now() where call_id=$1", [callId]);
        const settled = await settleInTransaction(client, call, 0, 'Cancelled before answer');
        return { call: settled, action: 'settled' };
      }
      const updated = (await client.query(
        `update calls set state='ending',updated_at=now() where id=$1 returning *`, [callId]
      )).rows[0];
      return { call: updated, action: 'hangup' };
    });
  }

  async function createOrder(user, packageId, coin) {
    return withTransaction(pool, async client => {
      const pkg = (await client.query('select * from packages where id=$1 and enabled', [packageId])).rows[0];
      if (!pkg) throw httpError('Unknown package', 400);
      if (coin === 'usdttrc20' && Number(pkg.usd_cents) < 1200) {
        throw httpError('USDT TRC-20 requires a $12+ pack; use LTC or BTC for smaller packs', 400);
      }
      const order = (await client.query(
        `insert into orders(tenant_id,user_id,package_id,usd_cents,milli_tokens,coin,status,provider)
         values($1,$2,$3,$4,$5,$6,'creating',$7) returning *`,
        [user.tenant_id, user.id, pkg.id, pkg.usd_cents, pkg.milli_tokens, coin, config.paymentsProvider]
      )).rows[0];
      return order;
    });
  }

  async function attachOrderProvider(orderId, payment) {
    return withTransaction(pool, async client => {
      const order = (await client.query('select * from orders where id=$1 for update', [orderId])).rows[0];
      if (!order) throw httpError('Order not found', 404);
      return (await client.query(
        `update orders set provider_id=$2,address=$3,pay_amount=$4,price_amount=$5,price_currency=$6,
           payment_uri=$7,network=$8,expires_at=$9,status=$10,updated_at=now(),last_checked_at=now()
         where id=$1 returning *`,
        [orderId, payment.providerId, payment.address, payment.payAmount, payment.priceAmount,
          payment.priceCurrency, payment.paymentUri, payment.network, payment.expiresAt, payment.status || 'waiting']
      )).rows[0];
    });
  }

  async function failOrder(orderId, message, payment = null) {
    if (payment?.providerId) {
      await pool.query(
        `update orders set status=$2,provider_id=coalesce(provider_id,$3),address=coalesce(address,$4),
           pay_amount=coalesce(pay_amount,$5),price_amount=coalesce(price_amount,$6),price_currency=coalesce(price_currency,$7),
           payment_uri=coalesce(payment_uri,$8),network=coalesce(network,$9),error=$10,updated_at=now()
         where id=$1 and credited_at is null`,
        [orderId, payment.status || 'waiting', payment.providerId, payment.address, payment.payAmount,
          payment.priceAmount, payment.priceCurrency, payment.paymentUri, payment.network, String(message).slice(0, 500)]
      );
      return;
    }
    await pool.query(`update orders set status='failed',error=$2,updated_at=now() where id=$1 and credited_at is null`, [orderId, String(message).slice(0, 500)]);
  }

  async function listOrders(user) {
    await pool.query(
      `update orders set archived_at=now()
       where tenant_id=$1 and user_id=$2 and credited_at is null and archived_at is null
         and ((expires_at is not null and expires_at <= now()) or status in ('expired','failed'))`,
      [user.tenant_id, user.id]
    );
    return (await pool.query(
      `select * from orders where tenant_id=$1 and user_id=$2 and (archived_at is null or credited_at is not null)
       order by created_at desc limit 50`,
      [user.tenant_id, user.id]
    )).rows;
  }

  async function getOrder(user, id) {
    const order = (await pool.query(
      'select * from orders where id=$1 and tenant_id=$2 and user_id=$3', [id, user.tenant_id, user.id]
    )).rows[0];
    if (!order) throw httpError('Order not found', 404);
    return order;
  }

  async function cancelOrder(user, id) {
    const order = await getOrder(user, id);
    if (order.credited_at) throw httpError('Paid invoice cannot be cancelled', 409);
    const updated = (await pool.query(
      `update orders set archived_at=coalesce(archived_at,now()), updated_at=now() where id=$1 returning *`,
      [id]
    )).rows[0];
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: 'order.cancel', target: id, detail: { coin: order.coin, package: order.package_id } });
    return updated;
  }

  async function getOrderById(id) {
    const order = (await pool.query('select * from orders where id=$1', [id])).rows[0];
    if (!order) throw httpError('Order not found', 404);
    return order;
  }

  async function updateOrderStatus(orderId, payment) {
    return withTransaction(pool, async client => {
      const order = (await client.query('select * from orders where id=$1 for update', [orderId])).rows[0];
      if (!order) throw httpError('Order not found', 404);
      if (order.credited_at) return order;
      const status = payment.status;
      const updated = (await client.query(
        `update orders set status=$2,actually_paid=coalesce($3,actually_paid),pay_amount=coalesce($4,pay_amount),
           address=coalesce($5,address),network=coalesce($6,network),payment_uri=coalesce($7,payment_uri),
           price_amount=coalesce($8,price_amount),price_currency=coalesce($9,price_currency),
           last_checked_at=now(),updated_at=now(),error=null where id=$1 returning *`,
        [orderId, status, payment.actuallyPaid, payment.payAmount, payment.address, payment.network,
          payment.paymentUri, payment.priceAmount, payment.priceCurrency]
      )).rows[0];
      return updated;
    });
  }

  async function creditOrder(orderId, payment) {
    return withTransaction(pool, async client => {
      const order = (await client.query('select * from orders where id=$1 for update', [orderId])).rows[0];
      if (!order) throw httpError('Order not found', 404);
      if (order.credited_at) return order;
      await ledger(client, order.tenant_id, `payment:${order.id}`, 'purchase', order.milli_tokens, 'clearing:purchase');
      const updated = (await client.query(
        `update orders set status='finished',actually_paid=coalesce($2,actually_paid),
           address=coalesce($3,address),pay_amount=coalesce($4,pay_amount),network=coalesce($5,network),
           payment_uri=coalesce($6,payment_uri),price_amount=coalesce($7,price_amount),
           price_currency=coalesce($8,price_currency),last_checked_at=now(),updated_at=now(),
           credited_at=now(),error=null where id=$1 returning *`,
        [orderId, payment.actuallyPaid, payment.address, payment.payAmount, payment.network,
          payment.paymentUri, payment.priceAmount, payment.priceCurrency]
      )).rows[0];
      await client.query('update wallets set balance_milli=balance_milli+$1,updated_at=now() where tenant_id=$2', [order.milli_tokens, order.tenant_id]);
      await audit(client, { tenantId: order.tenant_id, actorId: order.user_id, action: 'order.credited', target: order.id, detail: { providerId: order.provider_id, milliTokens: order.milli_tokens } });
      return updated;
    });
  }

  async function pendingOrders(limit = 25) {
    return (await pool.query(
      `select * from orders where credited_at is null and provider_id is not null
         and status in ('waiting','confirming','confirmed','sending','partially_paid','finished')
         and (last_checked_at is null or last_checked_at < now()-make_interval(secs=>$2))
       order by created_at limit $1`,
      [limit, config.paymentPollMinMs / 1000]
    )).rows;
  }

  async function wallet(user) {
    const w = (await pool.query('select balance_milli,reserved_milli from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    const ledgerRows = (await pool.query(
      `select e.id,e.kind,e.reference,e.created_at,
         coalesce((select amount_milli from ledger_postings p where p.entry_id=e.id and p.account like 'wallet:%'),0) delta_milli
       from ledger_entries e where e.tenant_id=$1 order by e.created_at desc limit 100`, [user.tenant_id]
    )).rows;
    return { ...w, unlimited: Boolean(user.unlimited_calls), ledger: ledgerRows };
  }

  async function listContacts(user) {
    return (await pool.query('select * from contacts where tenant_id=$1 and user_id=$2 order by name', [user.tenant_id, user.id])).rows;
  }

  async function saveContact(user, name, number) {
    const normalized = normalizeNumber(number);
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName.length > 100) throw httpError('Contact name required', 400);
    return (await pool.query(
      `insert into contacts(tenant_id,user_id,name,number) values($1,$2,$3,$4)
       on conflict(tenant_id,user_id,number) do update set name=excluded.name returning *`,
      [user.tenant_id, user.id, cleanName, normalized]
    )).rows[0];
  }

  async function listSavedCallerIds(user, limit = 12) {
    return (await pool.query(
      `select caller_id, max(created_at) last_used, count(*)::int uses
       from calls where tenant_id=$1 and user_id=$2 group by caller_id order by last_used desc limit $3`,
      [user.tenant_id, user.id, limit]
    )).rows;
  }

  async function syncDevices(devices) {
    for (const d of devices) {
      await pool.query(
        `insert into carrier_devices(provider,gateway_name,provider_device_id,description,provisioned_caller_id,
           max_concurrent,enabled,healthy,registered,last_health_at,tenant_id)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10)
         on conflict(gateway_name) do update set provider=excluded.provider,provider_device_id=excluded.provider_device_id,
           description=excluded.description,provisioned_caller_id=excluded.provisioned_caller_id,
           max_concurrent=excluded.max_concurrent,enabled=excluded.enabled,updated_at=now(),
           tenant_id=coalesce(excluded.tenant_id,carrier_devices.tenant_id)`,
        [d.provider, d.gateway_name, d.provider_device_id, d.description || '', d.provisioned_caller_id || null,
          d.max_concurrent || 1, d.enabled !== false, d.healthy !== undefined ? d.healthy : d.provider === 'mock',
          d.registered !== undefined ? d.registered : d.provider === 'mock', d.tenant_id || null]
      );
    }
  }

  async function setDeviceHealth(gatewayName, { healthy, registered, provisionedCallerId = null }) {
    await pool.query(
      `update carrier_devices set healthy=$2,registered=$3,
         provisioned_caller_id=coalesce($4,provisioned_caller_id),last_health_at=now(),updated_at=now()
       where gateway_name=$1`,
      [gatewayName, Boolean(healthy), Boolean(registered), provisionedCallerId]
    );
  }

  async function listDevices() {
    return (await pool.query(
      `select d.*, coalesce(l.n,0)::int active_leases
       from carrier_devices d left join lateral (
         select count(*) n from gateway_leases g where g.carrier_device_id=d.id and g.released_at is null and g.expires_at>now()
       ) l on true order by d.gateway_name`
    )).rows;
  }

  async function adminOverview() {
    const [stats, devices, rates, packages, activeCalls, orders, mismatches] = await Promise.all([
      pool.query(`select
        (select count(*)::int from users) users,
        (select count(*)::int from calls) calls,
        (select count(*)::int from calls where ended_at is null) active_calls,
        (select coalesce(sum(balance_milli),0)::bigint from wallets) credits_milli`),
      listDevices(),
      pool.query('select * from rates order by length(prefix) desc'),
      pool.query('select * from packages order by usd_cents'),
      pool.query(`select * from calls where ended_at is null order by created_at desc limit 50`),
      pool.query(`select id,user_id,tenant_id,package_id,usd_cents,milli_tokens,coin,status,provider_id,address,pay_amount,
        actually_paid,created_at,credited_at,error,archived_at from orders order by created_at desc limit 100`),
      pool.query(`select * from calls where reconciliation_status='mismatch' or state='review' order by created_at desc limit 50`)
    ]);
    return { stats: stats.rows[0], devices: devices, rates: rates.rows, packages: packages.rows, activeCalls: activeCalls.rows, orders: orders.rows, mismatches: mismatches.rows, settings: await getSettings() };
  }

  async function adminSetRate({ prefix, label, rate, providerCost, enabled }) {
    if (!/^\+[1-9][0-9]{0,14}$/.test(prefix)) throw httpError('Invalid prefix', 400);
    if (!label || String(label).length > 80) throw httpError('Invalid label', 400);
    if (!Number.isSafeInteger(rate) || rate <= 0) throw httpError('Invalid rate', 400);
    const cost = providerCost === undefined ? 0 : Number(providerCost);
    if (!Number.isSafeInteger(cost) || cost < 0) throw httpError('Invalid provider cost', 400);
    const minimumRate = minRetailMilliPerMin(cost, 3);
    if (rate < minimumRate) throw httpError(`Rate must be at least 3x provider cost (${minimumRate} milli-NXT/min)`, 400);
    return (await pool.query(
      `insert into rates(prefix,label,milli_per_min,provider_cost_micros_per_min,enabled,updated_at)
       values($1,$2,$3,$4,$5,now())
       on conflict(prefix) do update set label=excluded.label,milli_per_min=excluded.milli_per_min,
         provider_cost_micros_per_min=excluded.provider_cost_micros_per_min,enabled=excluded.enabled,updated_at=now()
       returning *`, [prefix, label, rate, cost, enabled !== false]
    )).rows[0];
  }

  async function updateDevice(deviceId, fields) {
    const current = (await pool.query('select * from carrier_devices where id=$1', [deviceId])).rows[0];
    if (!current) throw httpError('Carrier line not found', 404);
    const tenantProvided = Object.prototype.hasOwnProperty.call(fields, 'tenantId') && fields.tenantId !== undefined;
    return (await pool.query(
      `update carrier_devices set provisioned_caller_id=coalesce($2,provisioned_caller_id),
         description=coalesce($3,description),max_concurrent=coalesce($4,max_concurrent),
         enabled=coalesce($5,enabled),tenant_id=case when $7 then $6 else tenant_id end,updated_at=now()
       where id=$1 returning *`,
      [deviceId, fields.provisionedCallerId || null, fields.description ?? null, fields.maxConcurrent ?? null,
        fields.enabled ?? null, fields.tenantId || null, tenantProvided]
    )).rows[0];
  }

  async function importCdrRow(row) {
    if (row?.id == null) return { status: 'skipped' };
    const raw = JSON.stringify(sorted(row));
    const contentHash = sha256(raw);
    return withTransaction(pool, async client => {
      const inserted = (await client.query(
        `insert into cdr_imports(provider,provider_record_id,content_hash,raw_record,provider_seconds,provider_cost,currency)
         values('sipup',$1,$2,$3,$4,$5,$6)
         on conflict do nothing returning id`,
        [String(row.id), contentHash, JSON.stringify(row),
          Number.isInteger(Number(row.duration_seconds)) ? Number(row.duration_seconds) : null,
          row.cost == null ? null : String(row.cost), row.currency || null]
      )).rows[0];
      if (!inserted) return { status: 'duplicate' };
      const destinationDigits = String(row.destination || '').replace(/\D/g, '');
      const callerDigits = String(row.caller_id || '').replace(/\D/g, '');
      if (!destinationDigits || !callerDigits) {
        await client.query("update cdr_imports set status='unmatched' where id=$1", [inserted.id]);
        return { status: 'unmatched' };
      }
      const candidates = (await client.query(
        `select * from calls where state='ended' and ended_at > now()-interval '72 hours'
           and regexp_replace(destination,'[^0-9]','','g')=$1
           and regexp_replace(caller_id,'[^0-9]','','g')=$2`,
        [destinationDigits, callerDigits]
      )).rows;
      if (candidates.length !== 1) {
        await client.query("update cdr_imports set status='unmatched' where id=$1", [inserted.id]);
        return { status: 'unmatched', candidates: candidates.length };
      }
      const call = candidates[0];
      const providerSeconds = row.duration_seconds == null ? null : Number(row.duration_seconds);
      const match = providerSeconds === call.seconds;
      await client.query(
        `update cdr_imports set status=$2,call_id=$3 where id=$1`,
        [inserted.id, match ? 'matched' : 'mismatch', call.id]
      );
      await client.query(`update calls set reconciliation_status=$2 where id=$1`, [call.id, match ? 'matched' : 'mismatch']);
      return { status: match ? 'matched' : 'mismatch', callId: call.id };
    });
  }

  async function claimJob(callId, workerId, leaseSeconds = 60) {
    return withTransaction(pool, async client => {
      const job = (await client.query(
        `select * from call_jobs where call_id=$1 and state='queued' and available_at<=now() for update skip locked`, [callId]
      )).rows[0];
      if (!job) return null;
      const updated = (await client.query(
        `update call_jobs set state='leased',attempts=attempts+1,lease_owner=$2,
           lease_until=now()+make_interval(secs=>$3),updated_at=now() where id=$1 returning *`,
        [job.id, workerId, leaseSeconds]
      )).rows[0];
      const call = (await client.query(`update calls set state='connecting',updated_at=now() where id=$1 and state='queued' returning *`, [callId])).rows[0];
      return { job: updated, call };
    });
  }

  async function nextQueuedCall(busyDevices = []) {
    return (await pool.query(
      `select c.* from calls c join call_jobs j on j.call_id=c.id
       where j.state='queued' and j.available_at<=now() and c.state='queued'
       and not (coalesce(c.carrier_device_id::text,'') = any($1::text[]))
       order by j.available_at limit 1`, [busyDevices.map(id => String(id ?? ''))]
    )).rows[0] || null;
  }

  async function queuedMockCall() {
    return (await pool.query(
      `select c.* from calls c join call_jobs j on j.call_id=c.id
       where c.state='queued' and j.state='queued' and j.available_at<=now()
       order by j.available_at limit 1`
    )).rows[0] || null;
  }

  async function markJobDone(callId, error = null) {
    await pool.query(`update call_jobs set state='done',last_error=$2,updated_at=now() where call_id=$1`, [callId, error]);
  }

  async function retryJob(callId, error, delaySeconds = 2) {
    await pool.query(
      `update call_jobs set state='queued',lease_owner=null,lease_until=null,last_error=$2,
         available_at=now()+make_interval(secs=>$3),updated_at=now() where call_id=$1`,
      [callId, String(error).slice(0, 500), delaySeconds]
    );
  }

  async function recordCallEvent(callId, eventKey, eventType, payload) {
    const result = await pool.query(
      `insert into call_events(call_id,event_key,event_type,payload) values($1,$2,$3,$4)
       on conflict(event_key) do nothing returning id`, [callId, eventKey, eventType, JSON.stringify(payload)]
    );
    return result.rowCount > 0;
  }

  async function findCallByLeg(uniqueId) {
    return (await pool.query(
      `select * from calls where a_leg_uuid=$1 or b_leg_uuid=$1 order by created_at desc limit 1`, [uniqueId]
    )).rows[0] || null;
  }

  async function getCallById(callId) {
    return (await pool.query('select * from calls where id=$1', [callId])).rows[0] || null;
  }

  async function setLeg(callId, { aLegUuid, bLegUuid, voiceUsername, state }) {
    return (await pool.query(
      `update calls set a_leg_uuid=coalesce($2,a_leg_uuid),b_leg_uuid=coalesce($3,b_leg_uuid),
         voice_username=coalesce($4,voice_username),
         state=case when ended_at is null then coalesce($5,state) else state end,updated_at=now()
       where id=$1 returning *`,
      [callId, aLegUuid || null, bLegUuid || null, voiceUsername || null, state || null]
    )).rows[0];
  }

  async function markConnected(callId) {
    return withTransaction(pool, async client => {
      const call = (await client.query('select * from calls where id=$1 for update', [callId])).rows[0];
      if (!call || call.ended_at || ['connected', 'ending', 'review'].includes(call.state)) return null;
      return (await client.query(
        `update calls set state='connected',started_at=coalesce(started_at,now()),updated_at=now()
         where id=$1 returning *`, [callId]
      )).rows[0];
    });
  }

  async function markRinging(callId) {
    await pool.query(
      `update calls set state='ringing',updated_at=now() where id=$1 and state in ('queued','connecting')`, [callId]
    );
  }

  async function requeueCall(callId) {
    await pool.query(`update calls set state='queued',updated_at=now() where id=$1 and state='connecting'`, [callId]);
  }

  async function markEnding(callId) {
    return (await pool.query(
      `update calls set state='ending',updated_at=now() where id=$1 and ended_at is null and state not in ('ended','review') returning *`,
      [callId]
    )).rows[0] || null;
  }

  async function extendLease(callId, seconds) {
    await pool.query(
      `update gateway_leases set expires_at=greatest(expires_at,now()+make_interval(secs=>$2)) where call_id=$1 and released_at is null`,
      [callId, seconds]
    );
  }

  async function staleCalls() {
    return (await pool.query(
      `select c.* from calls c where c.ended_at is null and (
         (c.state in ('queued','connecting') and c.created_at < now()-interval '90 seconds') or
         (c.state in ('ringing','connected','ending') and c.updated_at < now()-interval '15 seconds' and c.started_at is null) or
         (c.state='connected' and c.started_at is not null and c.started_at + make_interval(secs=>c.max_seconds+10) < now())
       ) limit 50`
    )).rows;
  }

  async function staleJobs() {
    return (await pool.query(
      `select j.*,c.state call_state,c.a_leg_uuid from call_jobs j join calls c on c.id=j.call_id
       where j.state='leased' and j.lease_until < now() limit 50`
    )).rows;
  }

  async function takeoverJob(jobId, workerId) {
    const result = await pool.query(
      `update call_jobs set lease_owner=$2,lease_until=now()+interval '60 seconds',attempts=attempts+1,updated_at=now()
       where id=$1 and state='leased' and lease_until<now() returning *`, [jobId, workerId]
    );
    return result.rows[0] || null;
  }

  function videoPublic(row) {
    if (!row) return null;
    return {
      id: row.id, app: row.app, app_label: row.app_label || null, category: row.category || 'call',
      mode: row.mode || 'call', camera: row.camera || 'front', kyc_steps: row.kyc_steps || [],
      state: row.state, stream_token: ['ended','failed'].includes(row.state)?null:row.stream_token,
      face_model_id: row.face_model_id, face_label: row.face_label, paired_account: row.paired_account,
      verified_call_seconds: Number(row.verified_call_seconds || 0), max_seconds: row.max_seconds, rate_milli_per_min: Number(row.rate_milli_per_min || 0), charge_milli: Number(row.charge_milli || 0),
      voice_model_id: row.voice_model_id || null, voice_model_label: row.voice_model_label || null,
      started_at: row.started_at, last_heartbeat_at: row.last_heartbeat_at,
      ended_at: row.ended_at, end_reason: row.end_reason, error: row.error, created_at: row.created_at
    };
  }

  function presetPublic(row) {
    if (!row) return null;
    return {
      id: row.id, key: row.key, label: row.label, category: row.category, mode: row.mode,
      package: row.package, alt_packages: row.alt_packages || [], activity: row.activity,
      url: row.url, camera: row.camera, requires_face: row.requires_face, requires_voice: row.requires_voice,
      kyc_steps: row.kyc_steps || [], enabled: row.enabled, sort: row.sort, created_at: row.created_at, updated_at: row.updated_at
    };
  }

  async function listVideoPresets() {
    const rows = (await pool.query(
      `select * from video_app_presets where enabled order by sort asc, label asc`
    )).rows;
    return rows.filter(row => cloudAppAllowed(row.key) && row.mode === 'call').map(row => ({ ...presetPublic(row), requires_face: false, requires_voice: false }));
  }

  async function findVideoPreset(key) {
    return (await pool.query('select * from video_app_presets where key=$1', [String(key || '')])).rows[0] || null;
  }

  async function adminListVideoPresets() {
    return (await pool.query('select * from video_app_presets order by sort asc, label asc limit 200')).rows.map(presetPublic);
  }

  async function adminUpsertVideoPreset({ actorId = null, id = null, ...fields }) {
    const cleanKey = String(fields.key || '').trim().toLowerCase();
    const cleanLabel = String(fields.label || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(cleanKey)) throw httpError('Preset key: 2-40 lowercase letters, digits, - or _', 400);
    if (!cleanLabel || cleanLabel.length > 60) throw httpError('Preset label required (max 60 chars)', 400);
    const category = ['call', 'kyc', 'custom'].includes(fields.category) ? fields.category : 'call';
    const mode = ['call', 'kyc'].includes(fields.mode) ? fields.mode : category === 'kyc' ? 'kyc' : 'call';
    const camera = fields.camera === 'back' ? 'back' : 'front';
    const pkg = String(fields.package || '').trim().slice(0, 200);
    const alt = Array.isArray(fields.alt_packages) ? fields.alt_packages : String(fields.alt_packages || '').split(/[,\s]+/);
    const altPackages = alt.map(x => String(x || '').trim()).filter(Boolean).slice(0, 8);
    const url = String(fields.url || '').trim().slice(0, 500);
    const activity = String(fields.activity || '').trim().slice(0, 200);
    const steps = Array.isArray(fields.kyc_steps) ? fields.kyc_steps.map(x => String(x).slice(0, 40)).slice(0, 12) : [];
    const sort = Math.max(0, Math.min(9999, Number(fields.sort) || 100));
    const enabled = fields.enabled !== false;
    const requiresFace = fields.requires_face !== false;
    const requiresVoice = fields.requires_voice !== false;
    if (id) {
      const updated = (await pool.query(
        `update video_app_presets set key=$2,label=$3,category=$4,mode=$5,package=$6,alt_packages=$7,activity=$8,
           url=$9,camera=$10,requires_face=$11,requires_voice=$12,kyc_steps=$13::jsonb,enabled=$14,sort=$15,updated_at=now()
         where id=$1 returning *`,
        [id, cleanKey, cleanLabel, category, mode, pkg, altPackages, activity, url, camera, requiresFace, requiresVoice, JSON.stringify(steps), enabled, sort]
      )).rows[0];
      if (!updated) throw httpError('Preset not found', 404);
      await audit(pool, { tenantId: null, actorId, action: 'video.preset.update', target: updated.id, detail: { key: cleanKey } });
      return presetPublic(updated);
    }
    const created = (await pool.query(
      `insert into video_app_presets(key,label,category,mode,package,alt_packages,activity,url,camera,requires_face,requires_voice,kyc_steps,enabled,sort,created_by)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
       on conflict (key) do update set label=excluded.label,category=excluded.category,mode=excluded.mode,package=excluded.package,
         alt_packages=excluded.alt_packages,activity=excluded.activity,url=excluded.url,camera=excluded.camera,
         requires_face=excluded.requires_face,requires_voice=excluded.requires_voice,kyc_steps=excluded.kyc_steps,
         enabled=excluded.enabled,sort=excluded.sort,updated_at=now()
       returning *`,
      [cleanKey, cleanLabel, category, mode, pkg, altPackages, activity, url, camera, requiresFace, requiresVoice, JSON.stringify(steps), enabled, sort, actorId]
    )).rows[0];
    await audit(pool, { tenantId: null, actorId, action: 'video.preset.create', target: created.id, detail: { key: cleanKey } });
    return presetPublic(created);
  }

  async function adminDeleteVideoPreset(id) {
    const row = (await pool.query('delete from video_app_presets where id=$1 returning key', [id])).rows[0];
    if (!row) throw httpError('Preset not found', 404);
    return { deleted: true, key: row.key };
  }

  async function setLockedDestination(user, value) {
    let locked = null;
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      locked = normalizeNumber(value);
    }
    const updated = (await pool.query(
      'update users set locked_destination=$2, updated_at=now() where id=$1 returning id, locked_destination',
      [user.id, locked]
    )).rows[0];
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: locked ? 'destination.lock' : 'destination.unlock', target: user.id, detail: { locked } });
    return updated.locked_destination;
  }

  async function setLockedCallerId(user, value) {
    let locked = null;
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      locked = normalizeCallerId(value);
    }
    const updated = (await pool.query(
      'update users set locked_caller_id=$2, updated_at=now() where id=$1 returning id, locked_caller_id',
      [user.id, locked]
    )).rows[0];
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: locked ? 'caller_id.lock' : 'caller_id.unlock', target: user.id, detail: { locked } });
    return updated.locked_caller_id;
  }

  function libraryModelPublic(row) {
    if (!row) return null;
    return {
      id: row.id, label: row.label, source_kind: row.source_kind, engine: row.engine,
      ref: row.storage_path || row.normalized_path ? '' : (row.ref || ''),
      enabled: row.enabled, created_at: row.created_at,
      has_file: Boolean(row.storage_path || row.normalized_path),
      uploaded: Boolean(row.storage_path),
      filename: row.filename || '', mime: row.mime || '', bytes: Number(row.bytes || 0),
      duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
      owner: row.tenant_id ? 'tenant' : 'platform'
    };
  }

  async function listFaceModels(user) {
    const rows = (await pool.query(
      `select id,tenant_id,label,source_kind,ref,enabled,created_at,filename,mime,bytes,storage_path
       from video_face_models
       where enabled and (tenant_id is null or tenant_id=$1) order by tenant_id nulls first, created_at desc limit 100`,
      [user.tenant_id]
    )).rows;
    return rows.map(libraryModelPublic);
  }

  async function listVoiceModels(user) {
    const rows = (await pool.query(
      `select id,tenant_id,label,engine,ref,enabled,created_at,filename,mime,bytes,storage_path,normalized_path,duration_ms
       from voice_models
       where enabled and (tenant_id is null or tenant_id=$1) order by tenant_id nulls first, created_at desc limit 100`,
      [user.tenant_id]
    )).rows;
    return rows.map(libraryModelPublic);
  }

  async function createVoiceModel(user, { label, engine = 'rvc', ref = '' }) {
    const clean = String(label || '').trim();
    if (!clean || clean.length > 80) throw httpError('Voice model label required (max 80 chars)', 400);
    if (!['rvc', 'seedvc', 'lab', 'other'].includes(engine)) throw httpError('Invalid voice engine', 400);
    return (await pool.query(
      `insert into voice_models(tenant_id,label,engine,ref,created_by) values($1,$2,$3,$4,$5) returning *`,
      [user.tenant_id, clean, engine, String(ref || '').slice(0, 500), user.id]
    )).rows[0];
  }

  async function createFaceModel(user, { label, sourceKind = 'image', ref = '' }) {
    const clean = String(label || '').trim();
    if (!clean || clean.length > 80) throw httpError('Face model label required (max 80 chars)', 400);
    if (!['image', 'video', 'camera'].includes(sourceKind)) throw httpError('Invalid face source kind', 400);
    return (await pool.query(
      `insert into video_face_models(tenant_id,label,source_kind,ref,created_by) values($1,$2,$3,$4,$5) returning *`,
      [user.tenant_id, clean, sourceKind, String(ref || '').slice(0, 500), user.id]
    )).rows[0];
  }

  async function createFaceUpload(user, { label, filename = '', mime = '', bytes = 0, storagePath, meta = {} }) {
    const clean = String(label || '').trim().slice(0, 80) || 'Face upload';
    return withTransaction(pool, async client => {
      const count = (await client.query(
        'select count(*)::int n from video_face_models where tenant_id=$1 and storage_path is not null',
        [user.tenant_id]
      )).rows[0].n;
      if (count >= 12) throw httpError('Face library full (max 12 images). Delete one first.', 409);
      const row = (await client.query(
        `insert into video_face_models(tenant_id,label,source_kind,ref,created_by,filename,mime,bytes,storage_path,meta)
         values($1,$2,'image',$3,$4,$5,$6,$7,$8,$9::jsonb) returning *`,
        [user.tenant_id, clean, storagePath, user.id, String(filename || '').slice(0, 200), String(mime || '').slice(0, 80), Math.max(0, Number(bytes) || 0), storagePath, JSON.stringify(meta || {})]
      )).rows[0];
      await audit(client, { tenantId: user.tenant_id, actorId: user.id, action: 'video.face.upload', target: row.id, detail: { label: clean, bytes: Number(bytes) || 0 } });
      return libraryModelPublic(row);
    });
  }

  async function deleteFaceModel(user, id) {
    const row = (await pool.query(
      'select * from video_face_models where id=$1 and tenant_id=$2',
      [id, user.tenant_id]
    )).rows[0];
    if (!row) throw httpError('Face model not found', 404);
    await pool.query('delete from video_face_models where id=$1', [id]);
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: 'video.face.delete', target: id, detail: { label: row.label } });
    return row;
  }

  async function createVoiceUpload(user, { label, filename = '', mime = '', bytes = 0, storagePath, normalizedPath, durationMs = null, ref = '', meta = {} }) {
    const clean = String(label || '').trim().slice(0, 80) || 'Voice upload';
    return withTransaction(pool, async client => {
      const count = (await client.query(
        'select count(*)::int n from voice_models where tenant_id=$1 and storage_path is not null',
        [user.tenant_id]
      )).rows[0].n;
      if (count >= 12) throw httpError('Voice library full (max 12 voices). Delete one first.', 409);
      const row = (await client.query(
        `insert into voice_models(tenant_id,label,engine,ref,created_by,filename,mime,bytes,storage_path,normalized_path,duration_ms,meta)
         values($1,$2,'rvc',$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) returning *`,
        [user.tenant_id, clean, String(ref || normalizedPath || '').slice(0, 500), user.id, String(filename || '').slice(0, 200),
          String(mime || '').slice(0, 80), Math.max(0, Number(bytes) || 0), storagePath, normalizedPath, durationMs == null ? null : Math.max(0, Math.round(durationMs)), JSON.stringify(meta || {})]
      )).rows[0];
      await audit(client, { tenantId: user.tenant_id, actorId: user.id, action: 'video.voice.upload', target: row.id, detail: { label: clean, duration_ms: durationMs } });
      return libraryModelPublic(row);
    });
  }

  async function deleteVoiceModel(user, id) {
    const row = (await pool.query(
      'select * from voice_models where id=$1 and tenant_id=$2',
      [id, user.tenant_id]
    )).rows[0];
    if (!row) throw httpError('Voice model not found', 404);
    await pool.query('delete from voice_models where id=$1', [id]);
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: 'video.voice.delete', target: id, detail: { label: row.label } });
    return row;
  }

  async function allocateVideoSession(user, { app = 'telegram', preset = null, faceModelId = null, voiceModelId = null } = {}) {
    if (user.status && user.status !== 'active') throw httpError('Account suspended by operator', 403);
    if (!VIDEO_TIERS.includes(user.tenant_tier || 'customer')) throw httpError('Video calls not available on this tier', 403);
    return withTransaction(pool, async client => {
      // Serialize admission decisions across tenants (global queue capacity).
      await client.query('select pg_advisory_xact_lock(28176349)');
      const settings = await getSettings(client);
      if (settings.maintenance) throw httpError('Maintenance mode: new sessions are paused', 503);
      if (settings.gateway_state === 'offline') throw httpError('Service offline', 503);
      const wantedKey = String(preset || app || 'telegram').trim().toLowerCase();
      let appPreset = (await client.query('select * from video_app_presets where key=$1', [wantedKey])).rows[0] || null;
      if (!cloudAppAllowed(wantedKey) || !appPreset || !appPreset.enabled || appPreset.mode !== 'call') throw httpError('Unsupported cloud Android app', 400);
      if (faceModelId || voiceModelId) throw httpError('Cloud Android uses authentic accounts and media only', 400);
      const appKey = appPreset?.key || wantedKey;
      const category = appPreset?.category || 'call';
      const mode = appPreset?.mode || 'call';
      const camera = appPreset?.camera || 'front';
      const kycSteps = appPreset?.kyc_steps || [];
      const appLabel = appPreset?.label || appKey;
      const active = (await client.query(
        `select id from video_sessions where tenant_id=$1 and state in ('allocating','booting','pairing','ready','ending') limit 1`,
        [user.tenant_id]
      )).rows[0];
      if (active) throw httpError('An active video session already exists for this account', 409);
      const model = null, voice = null;
      const running = (await client.query(
        `select count(*)::int n from video_sessions where state in ('allocating','booting','pairing','ready')`
      )).rows[0].n;
      const capacity = Math.max(1, Number(settings.capacity_limit || 4));
      if (running >= capacity) throw httpError('All cloud video slots busy', 409);
      const rate = Number(config.videoMilliPerMin || 0);
      // The lease is independent from call billing. Never hold or charge at boot.
      const maxSeconds = VIDEO_TIER_SECONDS[user.tenant_tier || 'customer'] || 900;
      const token = randomBytes(24).toString('hex');
      const session = (await client.query(
        `insert into video_sessions(tenant_id,user_id,app,app_label,preset_id,category,mode,camera,kyc_steps,state,stream_token,face_model_id,face_label,voice_model_id,voice_model_label,max_seconds,rate_milli_per_min)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'allocating',$10,$11,$12,$13,$14,$15,$16) returning *`,
        [user.tenant_id, user.id, appKey, appLabel, appPreset?.id || null, category, mode, camera, JSON.stringify(kycSteps),
          token, model?.id || null, model?.label || null, voice?.id || null, voice?.label || null, maxSeconds, rate]
      )).rows[0];
      await audit(client, {
        tenantId: user.tenant_id, actorId: user.id, action: 'video.session.start', target: session.id,
        detail: { app: appKey, mode, camera, faceModel: model?.label || null }
      });
      return session;
    });
  }

  async function getVideoSession(user, id) {
    const row = (await pool.query(
      `select * from video_sessions where id=$1 and tenant_id=$2 and user_id=$3`,
      [id, user.tenant_id, user.id]
    )).rows[0];
    if (!row) throw httpError('Video session not found', 404);
    return row;
  }

  async function listVideoSessions(user, limit = 25) {
    return (await pool.query(
      `select * from video_sessions where tenant_id=$1 and user_id=$2 order by created_at desc limit 50`,
      [user.tenant_id, user.id]
    )).rows.map(videoPublic);
  }

  async function finalizeVideoSession(client, session, state, reason) {
    const capped = Math.min(Number(session.max_seconds || 0), Number(session.verified_call_seconds || 0));
    const charge = verifiedCallCharge(capped, session.rate_milli_per_min, session.max_seconds);
    let charged = 0;
    if (charge > 0) {
      const wallet = (await client.query('select balance_milli,reserved_milli from wallets where tenant_id=$1 for update', [session.tenant_id])).rows[0];
      charged = Math.min(charge, Math.max(0, Number(wallet?.balance_milli || 0) - Number(wallet?.reserved_milli || 0)));
      if (charged > 0) {
        const reference = `video:${session.id}`;
        const existing = (await client.query('select id from ledger_entries where reference=$1', [reference])).rows[0];
        if (!existing) {
          await client.query('update wallets set balance_milli=balance_milli-$1,updated_at=now() where tenant_id=$2', [charged, session.tenant_id]);
          await ledger(client, session.tenant_id, reference, 'call', -charged, 'clearing:call');
        } else charged = 0;
      }
    }
    const updated = (await client.query(
      `update video_sessions set state=$2, ended_at=coalesce(ended_at,now()), end_reason=coalesce($3,end_reason),
         charge_milli=charge_milli+$4, updated_at=now() where id=$1 returning *`,
      [session.id, state, reason || null, charged]
    )).rows[0];
    await audit(client, {
      tenantId: session.tenant_id, actorId: session.user_id, action: 'video.session.end', target: session.id,
      detail: { state, reason: reason || null, seconds: capped, charge_milli: charged }
    });
    return updated;
  }

  // Only an independently authenticated provider adapter may report connected VIDEO seconds.
  async function reportVideoCallSeconds(id, seconds) {
    return withTransaction(pool, async client => {
      const row = (await client.query('select * from video_sessions where id=$1 for update', [id])).rows[0];
      if (!row) throw httpError('Video session not found', 404);
      if (row.state !== 'ready' || !row.started_at) throw httpError('Android session is not ready', 409);
      const elapsed = Math.max(0, Math.floor((Date.now() - new Date(row.started_at).getTime()) / 1000));
      let value;
      try { value = meterSeconds(Number(row.verified_call_seconds || 0), seconds, elapsed, Number(row.max_seconds)); }
      catch (error) { throw httpError(error.message, 400); }
      const updated = (await client.query('update video_sessions set verified_call_seconds=$2,updated_at=now() where id=$1 returning *', [id,value])).rows[0];
      return updated;
    });
  }
  async function reapCloudSessions() {
    const rows = (await pool.query(`select id from video_sessions where
      (state='allocating' and created_at < now()-interval '5 minutes') or
      (state in ('booting','pairing','ready','ending') and coalesce(last_heartbeat_at,claimed_at,created_at) < now()-interval '45 seconds') or
      (state='booting' and claimed_at < now()-interval '8 minutes') or
      (state='ready' and started_at < now() - (max_seconds * interval '1 second'))`)).rows;
    for (const {id} of rows) {
      await withTransaction(pool, async client => {
        const row = (await client.query(`select * from video_sessions where id=$1 and (
          (state='allocating' and created_at < now()-interval '5 minutes') or
          (state in ('booting','pairing','ready','ending') and coalesce(last_heartbeat_at,claimed_at,created_at) < now()-interval '45 seconds') or
          (state='booting' and claimed_at < now()-interval '8 minutes') or
          (state='ready' and started_at < now() - (max_seconds * interval '1 second'))) for update`,[id])).rows[0];
        if (row) await finalizeVideoSession(client,row,'failed','Android lease expired or host disconnected');
      });
    }
  }

  async function settleVideoSessionById(sessionId, state, reason) {
    return withTransaction(pool, async client => {
      const session = (await client.query('select * from video_sessions where id=$1 for update', [sessionId])).rows[0];
      if (!session) return null;
      if (['ended', 'failed'].includes(session.state)) return session;
      return finalizeVideoSession(client, session, state, reason);
    });
  }

  async function updateVideoSession(user, id, fields = {}) {
    return withTransaction(pool, async client => {
      const session = (await client.query(
        `select * from video_sessions where id=$1 and tenant_id=$2 and user_id=$3 for update`,
        [id, user.tenant_id, user.id]
      )).rows[0];
      if (!session) throw httpError('Video session not found', 404);
      if (['ended', 'failed'].includes(session.state)) return session;
      const state = fields.state === undefined ? session.state : String(fields.state);
      if (!['allocating', 'booting', 'pairing', 'ready', 'ending', 'ended', 'failed'].includes(state)) throw httpError('Invalid state', 400);
      const ended = ['ended', 'failed'].includes(state);
      if (ended) {
        return finalizeVideoSession(client, session, state, fields.endReason || null);
      }
      const updated = (await client.query(
        `update video_sessions set
           state=$2,
           face_label=coalesce($3,face_label),
           face_model_id=coalesce($4,face_model_id),
           paired_account=coalesce($5,paired_account),
           host=coalesce($6,host),
           slot=coalesce($7,slot),
           voice_model_id=coalesce($8,voice_model_id),
           voice_model_label=coalesce($9,voice_model_label),
           started_at=case when $2 in ('booting','pairing','ready') then coalesce(started_at,now()) else started_at end,
           last_heartbeat_at=now(),
           error=coalesce($10,error),
           updated_at=now()
         where id=$1 returning *`,
        [id, state, fields.faceLabel ?? null, fields.faceModelId ?? null, fields.pairedAccount ?? null,
          fields.host ?? null, fields.slot ?? null, fields.voiceModelId ?? null, fields.voiceLabel ?? null, fields.error ?? null]
      )).rows[0];
      return updated;
    });
  }

  async function endVideoSession(user, id, reason = 'user ended') {
    return updateVideoSession(user, id, { state: 'ended', endReason: String(reason || 'user ended').slice(0, 200) });
  }

  async function adminVideoSessions(limit = 50) {
    return (await pool.query(
      `select s.id,s.tenant_id,s.user_id,s.app,s.app_label,s.state,s.host,s.slot,s.created_at,s.started_at,s.ended_at,s.end_reason,s.max_seconds,s.verified_call_seconds,s.rate_milli_per_min,s.charge_milli, u.name user_name, u.telegram_id, t.name tenant_name
       from video_sessions s join users u on u.id=s.user_id join tenants t on t.id=s.tenant_id
       order by s.created_at desc limit 100`
    )).rows;
  }

  async function adminVideoModels() {
    return (await pool.query(
      `select m.*, t.name tenant_name from video_face_models m left join tenants t on t.id=m.tenant_id
       order by m.created_at desc limit 200`
    )).rows;
  }

  async function adminListVoiceModels() {
    return (await pool.query(
      `select m.*, t.name tenant_name from voice_models m left join tenants t on t.id=m.tenant_id order by m.created_at desc limit 200`
    )).rows;
  }

  async function adminCreateVoiceModel({ actorId = null, label, engine = 'rvc', ref = '', tenantId = null }) {
    const clean = String(label || '').trim();
    if (!clean || clean.length > 80) throw httpError('Voice model label required (max 80 chars)', 400);
    if (!['rvc', 'seedvc', 'lab', 'other'].includes(engine)) throw httpError('Invalid voice engine', 400);
    const model = (await pool.query(
      `insert into voice_models(tenant_id,label,engine,ref,created_by) values($1,$2,$3,$4,$5) returning *`,
      [tenantId, clean, engine, String(ref || '').slice(0, 500), actorId]
    )).rows[0];
    await audit(pool, { tenantId, actorId, action: 'voice.model.create', target: model.id, detail: { label: clean, engine } });
    return model;
  }

  async function adminCreateVideoModel({ actorId = null, label, sourceKind = 'image', ref = '', tenantId = null }) {
    const clean = String(label || '').trim();
    if (!clean || clean.length > 80) throw httpError('Face model label required (max 80 chars)', 400);
    if (!['image', 'video', 'camera'].includes(sourceKind)) throw httpError('Invalid face source kind', 400);
    const model = (await pool.query(
      `insert into video_face_models(tenant_id,label,source_kind,ref,created_by) values($1,$2,$3,$4,$5) returning *`,
      [tenantId, clean, sourceKind, String(ref || '').slice(0, 500), actorId]
    )).rows[0];
    await audit(pool, { tenantId, actorId, action: 'video.model.create', target: model.id, detail: { label: clean, sourceKind } });
    return model;
  }

  async function createRecording({ call, filename }) {
    const row = (await pool.query(
      `insert into call_recordings(tenant_id,user_id,call_id,filename)
       values($1,$2,$3,$4)
       on conflict(call_id) do update set filename=excluded.filename, deleted_at=null
       returning *`,
      [call.tenant_id, call.user_id, call.id, filename]
    )).rows[0];
    return row;
  }

  async function finishRecording(callId, { seconds = 0, bytes = 0 } = {}) {
    await pool.query(
      `update call_recordings set seconds=greatest(seconds,$2), bytes=greatest(bytes,$3) where call_id=$1 and deleted_at is null`,
      [callId, Math.max(0, Number(seconds) || 0), Math.max(0, Number(bytes) || 0)]
    );
  }

  async function listRecordings(user, { limit = 100 } = {}) {
    return (await pool.query(
      `select r.*, c.destination, c.caller_id, c.started_at, c.ended_at, c.reason
       from call_recordings r join calls c on c.id=r.call_id
       where r.tenant_id=$1 and r.user_id=$2 and r.deleted_at is null
       order by r.created_at desc limit $3`,
      [user.tenant_id, user.id, Math.min(Math.max(1, Number(limit) || 100), 200)]
    )).rows;
  }

  async function getRecording(user, id) {
    const row = (await pool.query(
      `select r.*, c.destination, c.caller_id, c.seconds call_seconds, c.reason
       from call_recordings r join calls c on c.id=r.call_id
       where r.id=$1 and r.tenant_id=$2 and r.user_id=$3 and r.deleted_at is null`,
      [id, user.tenant_id, user.id]
    )).rows[0];
    if (!row) throw httpError('Recording not found', 404);
    return row;
  }

  async function setRecordingSaved(user, id, saved) {
    const row = (await pool.query(
      `update call_recordings set saved=$4, saved_at=case when $4 then now() else null end
       where id=$1 and tenant_id=$2 and user_id=$3 and deleted_at is null returning *`,
      [id, user.tenant_id, user.id, Boolean(saved)]
    )).rows[0];
    if (!row) throw httpError('Recording not found', 404);
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: saved ? 'recording.save' : 'recording.unsave', target: id, detail: { callId: row.call_id } });
    return row;
  }

  async function deleteRecording(user, id) {
    const row = (await pool.query(
      `update call_recordings set deleted_at=now() where id=$1 and tenant_id=$2 and user_id=$3 and deleted_at is null returning *`,
      [id, user.tenant_id, user.id]
    )).rows[0];
    if (!row) throw httpError('Recording not found', 404);
    await audit(pool, { tenantId: user.tenant_id, actorId: user.id, action: 'recording.delete', target: id, detail: { callId: row.call_id } });
    return row;
  }

  async function pruneUnsavedRecordings(user, keep = 3) {
    const rows = (await pool.query(
      `select id, filename from call_recordings
       where tenant_id=$1 and user_id=$2 and deleted_at is null and saved=false
       order by created_at desc offset $3`,
      [user.tenant_id, user.id, keep]
    )).rows;
    if (rows.length) {
      await pool.query(`update call_recordings set deleted_at=now() where id = any($1::uuid[])`, [rows.map(r => r.id)]);
    }
    return rows.map(r => r.filename);
  }

  async function pruneUnsavedForCall(call, keep = 3) {
    const rows = (await pool.query(
      `select id, filename from call_recordings
       where tenant_id=$1 and user_id=$2 and deleted_at is null and saved=false
       order by created_at desc offset $3`,
      [call.tenant_id, call.user_id, keep]
    )).rows;
    if (rows.length) {
      await pool.query(`update call_recordings set deleted_at=now() where id = any($1::uuid[])`, [rows.map(r => r.id)]);
    }
    return rows.map(r => r.filename);
  }

  async function adminListUsers({ q = '', status = '', tier = '', includeDeleted = false, limit = 50, offset = 0 } = {}) {
    const where = [], params = [];
    if (status) {
      if (!USER_STATUSES.includes(status)) throw httpError('Invalid status filter', 400);
      params.push(status); where.push(`u.status=$${params.length}`);
    } else if (!includeDeleted) where.push("u.status <> 'deleted'");
    if (tier) {
      if (!TENANT_TIERS.includes(tier)) throw httpError('Invalid tier filter', 400);
      params.push(tier); where.push(`t.tier=$${params.length}`);
    }
    const term = String(q || '').trim().slice(0, 80);
    if (term) {
      params.push(`%${term}%`);
      where.push(`(u.name ilike $${params.length} or u.telegram_id ilike $${params.length})`);
    }
    const whereSql = where.length ? `where ${where.join(' and ')}` : '';
    const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
    const off = Math.max(0, Number(offset) || 0);
    const rows = (await pool.query(
      `select u.id,u.name,u.telegram_id,u.status,u.status_reason,u.created_at,u.updated_at,u.deleted_at,
              u.session_version,u.unlimited_calls,m.tenant_id,m.role,t.name tenant_name,t.tier tenant_tier,
              coalesce(w.balance_milli,0)::bigint balance_milli, coalesce(w.reserved_milli,0)::bigint reserved_milli,
              (select count(*)::int from calls c where c.user_id=u.id) call_count,
              (select count(*)::int from orders o where o.user_id=u.id) order_count,
              (select count(*)::int from contacts ct where ct.user_id=u.id) contact_count
       from users u
       join lateral (select tenant_id,role from memberships mm where mm.user_id=u.id order by mm.created_at limit 1) m on true
       join tenants t on t.id=m.tenant_id
       left join wallets w on w.tenant_id=m.tenant_id
       ${whereSql}
       order by u.created_at desc limit ${lim} offset ${off}`, params)).rows;
    const total = (await pool.query(`select count(*)::int n from users u
       join lateral (select tenant_id from memberships mm where mm.user_id=u.id order by mm.created_at limit 1) m on true
       join tenants t on t.id=m.tenant_id ${whereSql}`, params)).rows[0].n;
    return { users: rows, total, limit: lim, offset: off };
  }

  async function adminUserDetail(userId) {
    const user = (await pool.query(
      `select u.*, m.tenant_id, m.role, t.name tenant_name, t.tier tenant_tier,
              coalesce(w.balance_milli,0)::bigint balance_milli, coalesce(w.reserved_milli,0)::bigint reserved_milli,
              u.unlimited_calls
       from users u
       join lateral (select tenant_id,role from memberships mm where mm.user_id=u.id order by mm.created_at limit 1) m on true
       join tenants t on t.id=m.tenant_id
       left join wallets w on w.tenant_id=m.tenant_id
       where u.id=$1`, [userId])).rows[0];
    if (!user) throw httpError('User not found', 404);
    const [contacts, calls, orders, ledgerRows, callerIds] = await Promise.all([
      pool.query('select * from contacts where user_id=$1 order by name', [userId]),
      pool.query('select * from calls where user_id=$1 order by created_at desc limit 25', [userId]),
      pool.query('select id,package_id,usd_cents,milli_tokens,coin,status,created_at,credited_at from orders where user_id=$1 order by created_at desc limit 25', [userId]),
      pool.query(
        `select e.id,e.kind,e.reference,e.created_at,
           coalesce((select amount_milli from ledger_postings p where p.entry_id=e.id and p.account like 'wallet:%'),0) delta_milli
         from ledger_entries e where e.tenant_id=$1 order by e.created_at desc limit 40`,
        [user.tenant_id]
      ),
      pool.query(
        `select caller_id, count(*)::int uses, max(created_at) last_used
         from calls where user_id=$1 group by caller_id order by last_used desc limit 20`, [userId]
      )
    ]);
    return {
      user: {
        id: user.id, name: user.name, telegram_id: user.telegram_id, status: user.status,
        status_reason: user.status_reason, created_at: user.created_at, updated_at: user.updated_at,
        deleted_at: user.deleted_at, session_version: user.session_version, unlimited_calls: user.unlimited_calls,
        tenant_id: user.tenant_id, role: user.role, tenant_name: user.tenant_name, tier: user.tenant_tier || 'customer',
        balance_milli: user.balance_milli, reserved_milli: user.reserved_milli
      },
      contacts: contacts.rows,
      calls: calls.rows.map(publicCall),
      orders: orders.rows,
      ledger: ledgerRows.rows,
      callerIds: callerIds.rows
    };
  }

  async function adminCreateUser({ actorId = null, telegramId, name, tier = 'customer' }) {
    if (!TENANT_TIERS.includes(tier)) throw httpError('Invalid tier', 400);
    const tid = String(telegramId || '').trim();
    if (!/^\d{5,20}$/.test(tid)) throw httpError('Telegram ID must be 5 to 20 digits', 400);
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName.length > 100) throw httpError('Name required (max 100 chars)', 400);
    const existing = (await pool.query('select id from users where telegram_id=$1', [tid])).rows[0];
    if (existing) throw httpError('A user with that Telegram ID already exists', 409);
    const created = await bootstrapUser({ id: tid, name: cleanName });
    if (tier !== 'customer') await pool.query('update tenants set tier=$1 where id=$2', [tier, created.tenant_id]);
    await audit(pool, { actorId, action: 'user.create', target: created.id, detail: { telegramId: tid, name: cleanName, tier } });
    return adminUserDetail(created.id);
  }

  async function adminUpdateUser(userId, { actorId = null, name, status, reason, tier }) {
    return withTransaction(pool, async client => {
      const current = (await client.query('select * from users where id=$1 for update', [userId])).rows[0];
      if (!current) throw httpError('User not found', 404);
      const currentTier = (await client.query(
        `select t.tier from memberships m join tenants t on t.id=m.tenant_id where m.user_id=$1 order by m.created_at limit 1`, [userId]
      )).rows[0]?.tier;
      const nextName = name === undefined ? current.name : String(name).trim();
      if (!nextName || nextName.length > 100) throw httpError('Name required (max 100 chars)', 400);
      const nextStatus = status === undefined ? current.status : String(status);
      if (!USER_STATUSES.includes(nextStatus)) throw httpError('Invalid status', 400);
      const nextTier = tier === undefined ? undefined : String(tier);
      if (nextTier !== undefined && !TENANT_TIERS.includes(nextTier)) throw httpError('Invalid tier', 400);
      if (nextStatus !== current.status && String(userId) === String(actorId)) throw httpError('You cannot change your own status', 400);
      const nextReason = reason === undefined ? current.status_reason : (String(reason || '').trim().slice(0, 200) || null);
      const bumpSession = nextStatus !== current.status && ['banned', 'deleted'].includes(nextStatus);
      const updated = (await client.query(
        `update users set name=$2,status=$3,status_reason=$4,
           deleted_at=case when $3='deleted' then coalesce(deleted_at,now()) else null end,
           session_version=session_version + case when $5 then 1 else 0 end,
           updated_at=now()
         where id=$1 returning *`,
        [userId, nextName, nextStatus, nextReason, bumpSession]
      )).rows[0];
      if (nextTier !== undefined) {
        const membership = (await client.query(
          'select tenant_id from memberships where user_id=$1 order by created_at limit 1', [userId]
        )).rows[0];
        if (membership) await client.query('update tenants set tier=$1 where id=$2', [nextTier, membership.tenant_id]);
      }
      await audit(client, {
        actorId, action: 'user.update', target: userId,
        detail: { before: { name: current.name, status: current.status, tier: currentTier }, after: { name: nextName, status: nextStatus, reason: nextReason, tier: nextTier === undefined ? currentTier : nextTier } }
      });
      return updated;
    });
  }

  async function adminAdjustBalance(userId, { actorId = null, deltaMilli, reason, idempotencyKey }) {
    if (!Number.isSafeInteger(deltaMilli) || deltaMilli === 0) throw httpError('deltaMilli must be a non-zero integer', 400);
    const cleanReason = String(reason || '').trim();
    if (!cleanReason || cleanReason.length > 200) throw httpError('Reason required (max 200 chars)', 400);
    if (!idempotencyKey || !/^[\w.:-]{8,100}$/.test(String(idempotencyKey))) throw httpError('Valid idempotencyKey required', 400);
    return withTransaction(pool, async client => {
      const target = (await client.query(
        `select u.*, m.tenant_id from users u
         join lateral (select tenant_id from memberships mm where mm.user_id=u.id order by mm.created_at limit 1) m on true
         where u.id=$1`, [userId]
      )).rows[0];
      if (!target) throw httpError('User not found', 404);
      const reference = `admin-adjust:${idempotencyKey}`;
      const prior = (await client.query('select id from ledger_entries where reference=$1', [reference])).rows[0];
      const walletRow = (await client.query('select * from wallets where tenant_id=$1 for update', [target.tenant_id])).rows[0];
      if (!walletRow) throw httpError('Wallet not found', 404);
      if (prior) return { replayed: true, wallet: walletRow, reference, entryId: prior.id };
      const before = Number(walletRow.balance_milli);
      const after = before + deltaMilli;
      if (!Number.isSafeInteger(after)) throw httpError('Balance out of range', 400);
      if (after < Number(walletRow.reserved_milli)) throw httpError('Balance cannot drop below reserved credits', 400);
      await client.query('update wallets set balance_milli=$1,updated_at=now() where tenant_id=$2', [after, target.tenant_id]);
      const entryId = await ledger(client, target.tenant_id, reference, 'adjustment', deltaMilli, 'admin:adjustment');
      await audit(client, {
        tenantId: target.tenant_id, actorId, action: 'user.adjust', target: userId,
        detail: { deltaMilli, reason: cleanReason, before, after, reference }
      });
      return { replayed: false, wallet: { ...walletRow, balance_milli: after }, reference, entryId };
    });
  }

  async function adminListVouchers({ status = '', limit = 300 } = {}) {
    const where = [], params = [];
    if (status) {
      if (!['available', 'redeemed', 'revoked', 'expired'].includes(status)) throw httpError('Invalid voucher status', 400);
      params.push(status); where.push('v.status=$1');
    }
    const rows = (await pool.query(
      `select v.*, c.name creator_name, r.name redeemer_name
       from vouchers v
       left join users c on c.id=v.created_by
       left join users r on r.id=v.redeemed_by
       ${where.length ? `where ${where.join(' and ')}` : ''}
       order by v.created_at desc limit ${Math.min(Math.max(1, Number(limit) || 300), 500)}`, params)).rows;
    return rows;
  }

  async function adminCreateVoucher({ actorId = null, amountDtk, note = '', expiresAt = null }) {
    const amount = Number(amountDtk);
    if (![10, 15, 25].includes(amount)) throw httpError('Voucher denomination must be 10, 15 or 25 DTK', 400);
    const cleanNote = note ? String(note).trim().slice(0, 200) : null;
    let exp = null;
    if (expiresAt) {
      exp = new Date(expiresAt);
      if (Number.isNaN(exp.getTime())) throw httpError('Invalid expiry date', 400);
      if (exp.getTime() <= Date.now()) throw httpError('Expiry must be in the future', 400);
    }
    let voucher = null, lastError = null;
    for (let attempt = 0; attempt < 8 && !voucher; attempt++) {
      const bytes = randomBytes(8);
      let suffix = '';
      for (const b of bytes) suffix += VOUCHER_ALPHABET[b & 31];
      const code = `DYSCO-${amount}-${suffix}`;
      try {
        voucher = (await pool.query(
          `insert into vouchers(code,amount_milli,status,note,created_by,expires_at)
           values($1,$2,'available',$3,$4,$5) returning *`,
          [code, amount * 100000, cleanNote, actorId, exp]
        )).rows[0];
      } catch (error) { if (error.code === '23505') { lastError = error; continue; } throw error; }
    }
    if (!voucher) throw lastError || httpError('Could not generate unique voucher code', 500);
    await audit(pool, { actorId, action: 'voucher.create', target: voucher.code, detail: { amountDtk: amount, note: cleanNote, expiresAt: exp } });
    return voucher;
  }

  async function adminRevokeVoucher(voucherId, actorId = null) {
    return withTransaction(pool, async client => {
      const voucher = (await client.query('select * from vouchers where id=$1 for update', [voucherId])).rows[0];
      if (!voucher) throw httpError('Voucher not found', 404);
      if (voucher.status !== 'available') throw httpError(`Voucher is ${voucher.status}`, 409);
      const updated = (await client.query(
        `update vouchers set status='revoked',revoked_by=$2,revoked_at=now() where id=$1 returning *`,
        [voucherId, actorId]
      )).rows[0];
      await audit(client, { actorId, action: 'voucher.revoke', target: voucher.code, detail: { amountDtk: Number(voucher.amount_milli) / 100000 } });
      return updated;
    });
  }

  async function redeemVoucher(user, { code, idempotencyKey }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!/^DYSCO-(10|15|25)-[A-Z2-9]{8}$/.test(cleanCode)) throw httpError('Invalid voucher code', 400);
    if (!idempotencyKey || !/^[\w.:-]{8,100}$/.test(String(idempotencyKey))) throw httpError('Valid idempotencyKey required', 400);
    return withTransaction(pool, async client => {
      if (user.status && user.status !== 'active') throw httpError('Account suspended by operator', 403);
      const walletRow = (await client.query('select * from wallets where tenant_id=$1 for update', [user.tenant_id])).rows[0];
      if (!walletRow) throw httpError('Wallet not found', 404);
      const prior = (await client.query(
        `select r.*, v.code from voucher_redemptions r join vouchers v on v.id=r.voucher_id
         where r.user_id=$1 and r.idempotency_key=$2`, [user.id, idempotencyKey]
      )).rows[0];
      if (prior) return { replayed: true, code: prior.code, amount_milli: prior.amount_milli, wallet: walletRow };
      const voucher = (await client.query('select * from vouchers where code=$1 for update', [cleanCode])).rows[0];
      if (!voucher) throw httpError('Invalid voucher code', 404);
      if (voucher.status === 'available' && voucher.expires_at && new Date(voucher.expires_at).getTime() <= Date.now()) {
        voucher.status = 'expired';
        await client.query("update vouchers set status='expired' where id=$1", [voucher.id]);
      }
      if (voucher.status !== 'available') {
        throw httpError(voucher.status === 'redeemed' ? 'Voucher already redeemed' : voucher.status === 'expired' ? 'Voucher expired' : 'Voucher revoked', 409);
      }
      const updatedVoucher = (await client.query(
        `update vouchers set status='redeemed',redeemed_by=$2,redeemed_tenant_id=$3,redeemed_at=now()
         where id=$1 returning *`, [voucher.id, user.id, user.tenant_id]
      )).rows[0];
      await client.query(
        `insert into voucher_redemptions(voucher_id,tenant_id,user_id,idempotency_key,amount_milli)
         values($1,$2,$3,$4,$5)`,
        [voucher.id, user.tenant_id, user.id, idempotencyKey, voucher.amount_milli]
      );
      const updatedWallet = (await client.query(
        'update wallets set balance_milli=balance_milli+$1,updated_at=now() where tenant_id=$2 returning *',
        [voucher.amount_milli, user.tenant_id]
      )).rows[0];
      await ledger(client, user.tenant_id, `voucher:${voucher.code}`, 'voucher', voucher.amount_milli, 'voucher:issued');
      await audit(client, {
        tenantId: user.tenant_id, actorId: user.id, action: 'voucher.redeem', target: voucher.code,
        detail: { amountMilli: voucher.amount_milli }
      });
      return { replayed: false, code: updatedVoucher.code, amount_milli: voucher.amount_milli, wallet: updatedWallet };
    });
  }

  async function adminArchiveOrders({ actorId = null, ids = null, scope = 'inactive' } = {}) {
    let result;
    if (Array.isArray(ids) && ids.length) {
      const clean = ids.map(String).filter(id => /^[0-9a-f-]{36}$/i.test(id));
      if (!clean.length) throw httpError('No valid order ids', 400);
      result = await pool.query(
        `update orders set archived_at=now(),archived_by=$1 where id = any($2::uuid[]) and archived_at is null`,
        [actorId, clean]
      );
    } else {
      result = await pool.query(
        `update orders set archived_at=now(),archived_by=$1
         where archived_at is null and status in ('expired','cancelled','failed')`, [actorId]
      );
    }
    await audit(pool, { actorId, action: 'orders.archive', target: scope, detail: { count: result.rowCount } });
    return { updated: result.rowCount };
  }

  async function adminSetOrderArchived(orderId, archived, actorId = null) {
    const updated = (await pool.query(
      `update orders set archived_at=${archived ? 'now()' : 'null'}, archived_by=$2 where id=$1 returning *`,
      [orderId, archived ? actorId : null]
    )).rows[0];
    if (!updated) throw httpError('Order not found', 404);
    await audit(pool, { actorId, action: archived ? 'order.archive' : 'order.restore', target: orderId, detail: { archived: Boolean(archived) } });
    return updated;
  }

  async function adminRequestEnd(callId, actorId = null, reason = 'Admin terminated') {
    const cleanReason = String(reason || 'Admin terminated').trim().slice(0, 200) || 'Admin terminated';
    return withTransaction(pool, async client => {
      const call = (await client.query('select * from calls where id=$1 for update', [callId])).rows[0];
      if (!call) throw httpError('Call not found', 404);
      if (call.ended_at) return { call, action: 'none' };
      if (call.state === 'review') throw httpError('Call is under operator review', 409);
      if (!call.a_leg_uuid && ['reserved', 'queued', 'connecting'].includes(call.state) && !call.started_at) {
        await client.query("update call_jobs set state='cancelled',updated_at=now() where call_id=$1", [callId]);
        const settled = await settleInTransaction(client, call, 0, cleanReason);
        await audit(client, { tenantId: call.tenant_id, actorId, action: 'call.terminate', target: callId, detail: { reason: cleanReason, settled: true } });
        return { call: settled, action: 'settled' };
      }
      const updated = (await client.query(
        "update calls set state='ending',updated_at=now() where id=$1 returning *", [callId]
      )).rows[0];
      await audit(client, { tenantId: call.tenant_id, actorId, action: 'call.terminate', target: callId, detail: { reason: cleanReason } });
      return { call: updated, action: 'hangup' };
    });
  }

  async function adminUpdateSettings({ actorId = null, maintenance, gatewayState, capacityLimit, pollSeconds, reason, version }) {
    return withTransaction(pool, async client => {
      const current = (await client.query('select * from app_settings where id=true for update')).rows[0];
      if (!current) throw httpError('Settings not initialized', 500);
      if (version !== undefined && Number(version) !== Number(current.version)) throw httpError('Settings changed elsewhere; reload and retry', 409);
      const next = {
        maintenance: maintenance === undefined ? current.maintenance : Boolean(maintenance),
        gateway_state: gatewayState === undefined ? current.gateway_state : String(gatewayState),
        capacity_limit: capacityLimit === undefined ? current.capacity_limit : capacityLimit,
        poll_seconds: pollSeconds === undefined ? current.poll_seconds : Number(pollSeconds)
      };
      if (!['online', 'busy', 'offline'].includes(next.gateway_state)) throw httpError('Invalid gateway state', 400);
      if (next.capacity_limit !== null && (!Number.isInteger(Number(next.capacity_limit)) || Number(next.capacity_limit) < 1 || Number(next.capacity_limit) > 2000)) {
        throw httpError('Capacity must be between 1 and 2000 or empty', 400);
      }
      if (next.capacity_limit !== null) next.capacity_limit = Number(next.capacity_limit);
      if (!Number.isInteger(next.poll_seconds) || next.poll_seconds < 15 || next.poll_seconds > 3600) throw httpError('Poll seconds must be 15 to 3600', 400);
      const cleanReason = reason ? String(reason).trim().slice(0, 200) : null;
      const updated = (await client.query(
        `update app_settings set maintenance=$1,gateway_state=$2,capacity_limit=$3,poll_seconds=$4,
           version=version+1, reason=$5, updated_by=$6, updated_at=now()
         where id=true returning *`,
        [next.maintenance, next.gateway_state, next.capacity_limit, next.poll_seconds, cleanReason, actorId]
      )).rows[0];
      await audit(client, {
        actorId, action: 'settings.update', target: 'app_settings',
        detail: { before: { maintenance: current.maintenance, gatewayState: current.gateway_state, capacityLimit: current.capacity_limit, pollSeconds: current.poll_seconds }, after: next, reason: cleanReason, version: updated.version }
      });
      return updated;
    });
  }

  async function adminAudit({ before = null, limit = 50, action = '' } = {}) {
    const params = [];
    const where = [];
    if (before) { params.push(before); where.push(`a.created_at < $${params.length}::timestamptz`); }
    if (action) { params.push(`%${String(action).slice(0, 80)}%`); where.push(`a.action ilike $${params.length}`); }
    const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
    const rows = (await pool.query(
      `select a.id,a.tenant_id,a.actor_id,a.action,a.target,a.detail,a.created_at,
              u.name actor_name, u.telegram_id actor_telegram_id
       from audit_logs a left join users u on u.id=a.actor_id
       ${where.length ? `where ${where.join(' and ')}` : ''}
       order by a.created_at desc limit ${lim}`, params)).rows;
    const redact = detail => {
      if (!detail || typeof detail !== 'object') return detail;
      const out = {};
      for (const [k, v] of Object.entries(detail)) out[/token|secret|password|key/i.test(k) ? `${k}` : k] = /token|secret|password|key/i.test(k) ? '[redacted]' : v;
      return out;
    };
    const events = rows.map(row => ({ ...row, detail: redact(row.detail) }));
    return { events, nextCursor: rows.length === lim ? rows[rows.length - 1].created_at : null };
  }

  async function adminFinance() {
    const [orderStats, walletStats, voucherStats, ledgerRows, ledgerSummary] = await Promise.all([
      pool.query(`select count(*)::int paid_count, coalesce(sum(usd_cents),0)::bigint gross_usd_cents
                  from orders where credited_at is not null`),
      pool.query(`select coalesce(sum(balance_milli),0)::bigint liabilities_milli,
                         coalesce(sum(reserved_milli),0)::bigint reserved_milli from wallets`),
      pool.query(`select coalesce(sum(amount_milli) filter (where status='redeemed'),0)::bigint redeemed_milli,
                         count(*) filter (where status='available')::int available_count,
                         count(*) filter (where status='redeemed')::int redeemed_count,
                         count(*) filter (where status='revoked')::int revoked_count,
                         count(*) filter (where status='expired')::int expired_count
                  from vouchers`),
      pool.query(
        `select e.id,e.kind,e.reference,e.created_at,t.name tenant_name,
                coalesce((select amount_milli from ledger_postings p where p.entry_id=e.id and p.account like 'wallet:%'),0) delta_milli
         from ledger_entries e left join tenants t on t.id=e.tenant_id
         order by e.created_at desc limit 100`
      ),
      pool.query(
        `select e.kind, coalesce(sum(p.amount_milli),0)::bigint wallet_delta_milli
         from ledger_entries e join ledger_postings p on p.entry_id=e.id and p.account like 'wallet:%'
         group by e.kind`
      )
    ]);
    const byKind = {};
    for (const row of ledgerSummary.rows) byKind[row.kind] = Number(row.wallet_delta_milli);
    const callSpend = Math.abs(byKind.call || 0);
    const adjustments = byKind.adjustment || 0;
    const vouchers = byKind.voucher || 0;
    return {
      paid_orders: orderStats.rows[0].paid_count,
      gross_usd_cents: Number(orderStats.rows[0].gross_usd_cents),
      liabilities_milli: Number(walletStats.rows[0].liabilities_milli),
      reserved_milli: Number(walletStats.rows[0].reserved_milli),
      reclaimed_milli: Number(voucherStats.rows[0].redeemed_milli),
      vouchers: {
        redeemed_milli: Number(voucherStats.rows[0].redeemed_milli),
        available: voucherStats.rows[0].available_count,
        redeemed: voucherStats.rows[0].redeemed_count,
        revoked: voucherStats.rows[0].revoked_count,
        expired: voucherStats.rows[0].expired_count
      },
      revenue_milli: callSpend,
      adjustments_milli: adjustments,
      voucher_credits_milli: vouchers,
      by_kind_milli: byKind,
      ledger: ledgerRows.rows
    };
  }

  async function adminHealth() {
    const checkedAt = new Date().toISOString();
    const started = Date.now();
    const dbOk = await pool.query('select 1').then(() => true).catch(() => false);
    const dbLatencyMs = Date.now() - started;
    const [devices, activeCount, pendingOrders, settings] = await Promise.all([
      listDevices(),
      pool.query('select count(*)::int n from calls where ended_at is null').then(r => r.rows[0].n).catch(() => 0),
      pool.query(`select count(*)::int n from orders where credited_at is null and provider_id is not null`).then(r => r.rows[0].n).catch(() => 0),
      getSettings()
    ]);
    const gateways = devices.filter(d => d.provider === 'sipup');
    const registered = gateways.filter(d => d.enabled && d.healthy && d.registered);
    const capacity = settings.capacity_limit != null ? Number(settings.capacity_limit) : devices.filter(d => d.enabled).reduce((sum, d) => sum + (d.provider === 'sipup' ? 1 : Number(d.max_concurrent || 1)), 0);
    return {
      checkedAt,
      stale: false,
      db: { ok: dbOk, latencyMs: dbLatencyMs },
      carrier: {
        provider: config.callProvider, configured: Boolean(config.callProvider),
        gateways: gateways.length, registered: registered.length,
        list: gateways.map(d => ({ name: d.gateway_name, enabled: d.enabled, healthy: d.healthy, registered: d.registered, active_leases: d.active_leases }))
      },
      payments: { provider: config.paymentsProvider, configured: Boolean(config.paymentsProvider), pending_orders: pendingOrders },
      ledger: { ok: dbOk },
      worker: { active_calls: activeCount },
      channels: { active: activeCount, capacity },
      settings: { maintenance: Boolean(settings.maintenance), gateway_state: settings.gateway_state, capacity_limit: settings.capacity_limit, poll_seconds: settings.poll_seconds }
    };
  }

  async function provisionDevice(deviceId, fields) {
    return updateDevice(deviceId, fields);
  }

  async function getCallScript(user, callId) {
    const row = (await pool.query(
      `select v.*, j.context, j.outcome, j.details, j.pressure, j.model
       from calls c join script_versions v on v.id=c.script_version_id join script_jobs j on j.id=v.job_id
       where c.id=$1 and c.user_id=$2 and c.tenant_id=$3`,
      [callId, user.id, user.tenant_id]
    )).rows[0];
    if (!row) throw httpError('No script attached to this call', 404);
    return row;
  }

  const SCRIPT_PRICE_MILLI = 250000;

  async function createScriptJob(user, { context, outcome, details = '', pressure = 'normal', idempotencyKey = '' }) {
    const ctx = String(context || '').trim();
    const out = String(outcome || '').trim();
    const det = String(details || '').trim();
    const press = ['mild','normal','high'].includes(String(pressure)) ? String(pressure) : 'normal';
    const idem = String(idempotencyKey || '').trim().slice(0, 100) || null;
    if (ctx.length < 10 || ctx.length > 4000) throw httpError('Context must be 10 to 4000 characters', 400);
    if (out.length < 3 || out.length > 2000) throw httpError('Desired outcome must be 3 to 2000 characters', 400);
    if (det.length > 4000) throw httpError('Additional details are too long', 400);
    return withTransaction(pool, async client => {
      const walletRow = (await client.query('select * from wallets where tenant_id=$1 for update', [user.tenant_id])).rows[0];
      if (idem) {
        const existing = (await client.query('select * from script_jobs where user_id=$1 and idempotency_key=$2', [user.id, idem])).rows[0];
        if (existing) return { ...existing, duplicate: true };
      }
      const available = Number(walletRow.balance_milli) - Number(walletRow.reserved_milli || 0);
      if (!user.unlimited_calls && available < SCRIPT_PRICE_MILLI) throw httpError('Insufficient credits', 402);
      const charged = !user.unlimited_calls;
      const job = (await client.query(
        `insert into script_jobs(tenant_id,user_id,context,outcome,details,pressure,cost_milli,model,prompt_version,charged,idempotency_key)
         values($1,$2,$3,$4,$5,$6,$7,$8,'script-studio-v1',$9,$10) returning *`,
        [user.tenant_id, user.id, ctx, out, det, press, SCRIPT_PRICE_MILLI, config.scriptStudio?.model || 'phi3-uncensored', charged, idem]
      )).rows[0];
      if (charged) {
        await client.query('update wallets set balance_milli=balance_milli-$1,updated_at=now() where tenant_id=$2', [SCRIPT_PRICE_MILLI, user.tenant_id]);
        await ledger(client, user.tenant_id, `script:${job.id}`, 'script', -SCRIPT_PRICE_MILLI, 'clearing:script');
      }
      await audit(client, { tenantId: user.tenant_id, actorId: user.id, action: 'script.create', target: job.id, detail: { model: job.model, cost: SCRIPT_PRICE_MILLI } });
      return job;
    });
  }

  async function getScriptJob(user, id) {
    const job = (await pool.query('select * from script_jobs where id=$1 and user_id=$2 and tenant_id=$3', [id, user.id, user.tenant_id])).rows[0];
    if (!job) throw httpError('Script not found', 404);
    const versions = (await pool.query('select * from script_versions where job_id=$1 order by variant', [id])).rows;
    return { ...job, versions };
  }

  async function listScriptJobs(user, limit = 30) {
    return (await pool.query(
      `select j.*, (select body from script_versions v where v.job_id=j.id and v.selected limit 1) selected_body
       from script_jobs j where j.user_id=$1 and j.tenant_id=$2 order by j.created_at desc limit $3`,
      [user.id, user.tenant_id, Math.min(Math.max(1, Number(limit) || 30), 100)]
    )).rows;
  }

  async function markScriptGenerating(jobId) {
    await pool.query(`update script_jobs set status='generating',updated_at=now() where id=$1 and status='queued'`, [jobId]).catch(() => {});
  }

  async function completeScriptJob(jobId, variants, rawOutput = null) {
    return withTransaction(pool, async client => {
      const job = (await client.query('select * from script_jobs where id=$1 for update', [jobId])).rows[0];
      if (!job) throw httpError('Script not found', 404);
      if (job.status === 'ready') return job;
      const clean = (Array.isArray(variants) ? variants : []).filter(v => v && String(v.body || '').trim()).slice(0, 3);
      if (clean.length < 2) throw Error('Model returned fewer than two variants');
      for (let i = 0; i < clean.length; i++) {
        const v = clean[i];
        await client.query(
          `insert into script_versions(job_id,variant,title,body) values($1,$2,$3,$4)
           on conflict(job_id,variant) do update set title=excluded.title,body=excluded.body,updated_at=now()`,
          [jobId, i + 1, String(v.title || `Version ${i + 1}`).slice(0, 160), String(v.body).trim()]
        );
      }
      return (await client.query(`update script_jobs set status='ready',error=null,raw_output=coalesce($2,raw_output),updated_at=now() where id=$1 returning *`, [jobId, rawOutput])).rows[0];
    });
  }

  async function addThirdVariant(jobId, variant) {
    return withTransaction(pool, async client => {
      const job = (await client.query('select * from script_jobs where id=$1 for update', [jobId])).rows[0];
      if (!job) throw httpError('Script not found', 404);
      const existing = (await client.query('select * from script_versions where job_id=$1 order by variant', [jobId])).rows;
      if (existing.length >= 3) return existing;
      if (!variant || !String(variant.body || '').trim()) throw Error('Model returned no third variant');
      await client.query(
        `insert into script_versions(job_id,variant,title,body) values($1,3,$2,$3)
         on conflict(job_id,variant) do update set title=excluded.title,body=excluded.body,updated_at=now()`,
        [jobId, String(variant.title || 'Version 3').slice(0, 160), String(variant.body).trim()]
      );
      await client.query(`update script_jobs set updated_at=now() where id=$1`, [jobId]);
      return (await client.query('select * from script_versions where job_id=$1 order by variant', [jobId])).rows;
    });
  }

  async function failScriptJob(jobId, message) {
    return withTransaction(pool, async client => {
      const job = (await client.query('select * from script_jobs where id=$1 for update', [jobId])).rows[0];
      if (!job || job.status === 'failed' || job.status === 'ready') return job;
      await client.query(`update script_jobs set status='failed',error=$2,updated_at=now() where id=$1`, [jobId, String(message || 'Generation failed').slice(0, 500)]);
      if (job.charged !== false) {
        await client.query('update wallets set balance_milli=balance_milli+$1,updated_at=now() where tenant_id=$2', [job.cost_milli, job.tenant_id]);
        await ledger(client, job.tenant_id, `script-refund:${jobId}`, 'refund', Number(job.cost_milli), 'clearing:script');
      }
      return (await client.query('select * from script_jobs where id=$1', [jobId])).rows[0];
    });
  }

  async function selectScriptVersion(user, jobId, versionId) {
    return withTransaction(pool, async client => {
      const job = (await client.query('select id from script_jobs where id=$1 and user_id=$2 and tenant_id=$3', [jobId, user.id, user.tenant_id])).rows[0];
      if (!job) throw httpError('Script not found', 404);
      await client.query('update script_versions set selected=(id=$2),updated_at=now() where job_id=$1 and (id=$2 or selected)', [jobId, versionId]);
      return (await client.query('select * from script_versions where job_id=$1 order by variant', [jobId])).rows;
    });
  }

  async function saveScriptVersion(user, jobId, versionId, body) {
    const text = String(body || '').trim();
    if (!text) throw httpError('Script body required', 400);
    if (text.length > 20000) throw httpError('Script body too long', 400);
    return withTransaction(pool, async client => {
      const current = (await client.query(
        `select v.* from script_versions v join script_jobs j on j.id=v.job_id
         where v.job_id=$2 and v.id=$3 and j.user_id=$1 and j.tenant_id=$4 for update`,
        [user.id, jobId, versionId, user.tenant_id]
      )).rows[0];
      if (!current) throw httpError('Script version not found', 404);
      const history = Array.isArray(current.history) ? current.history.slice(-19) : [];
      if (current.body !== text) history.push({ body: current.body, saved_at: new Date().toISOString() });
      return (await client.query(
        `update script_versions set body=$2,history=$3::jsonb,updated_at=now() where id=$1 returning *`,
        [versionId, text, JSON.stringify(history)]
      )).rows[0];
    });
  }

  return {
    pool, config, bootstrapUser, getSessionUser, authReplay, me, quote, reserveCall, listCalls, getCall, clearCallHistory,
    voiceCredentials, getSipCredential, rejectOrigination, settleCall, resolveReview, markReview, requestEnd, updateCallReceipt,
    getSettings, adminListUsers, adminUserDetail, adminCreateUser, adminUpdateUser, adminAdjustBalance,
    adminListVouchers, adminCreateVoucher, adminRevokeVoucher, redeemVoucher,
    adminArchiveOrders, adminSetOrderArchived, adminRequestEnd, adminUpdateSettings,
    adminAudit, adminFinance, adminHealth, createRecording, finishRecording, listRecordings, getRecording, setRecordingSaved, deleteRecording, pruneUnsavedRecordings, pruneUnsavedForCall,
    videoPublic, presetPublic, listVideoPresets, adminListVideoPresets, adminUpsertVideoPreset, adminDeleteVideoPreset,
    listFaceModels, createFaceModel, createFaceUpload, deleteFaceModel, listVoiceModels, createVoiceModel, createVoiceUpload, deleteVoiceModel, adminListVoiceModels, adminCreateVoiceModel, setLockedCallerId, setLockedDestination, allocateVideoSession, getVideoSession, listVideoSessions,
    updateVideoSession, endVideoSession, settleVideoSessionById, reportVideoCallSeconds, reapCloudSessions, adminVideoSessions, adminVideoModels, adminCreateVideoModel,
    createOrder, attachOrderProvider, failOrder, listOrders, getOrder, cancelOrder, getOrderById, updateOrderStatus,
    creditOrder, pendingOrders, wallet, listContacts, saveContact, listSavedCallerIds, syncDevices,
    setDeviceHealth, listDevices, adminOverview, adminSetRate, updateDevice, provisionDevice,
    importCdrRow, claimJob, nextQueuedCall, queuedMockCall, markJobDone, retryJob, recordCallEvent,
    findCallByLeg, getCallById, setLeg, markConnected, markRinging, requeueCall, markEnding,
    extendLease, staleCalls, staleJobs, takeoverJob, ledger, audit, findRate,
    createScriptJob, getScriptJob, listScriptJobs, markScriptGenerating, completeScriptJob, failScriptJob, addThirdVariant, selectScriptVersion, saveScriptVersion, getCallScript
  };
}
