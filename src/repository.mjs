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
  'seconds', 'charge_milli', 'reason', 'reconciliation_status', 'idempotency_key', 'created_at'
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

export function createRepository(pool, config) {
  const deviceProvider = config.callProvider === 'freeswitch' ? 'sipup' : 'mock';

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
        `select m.tenant_id,m.role,t.name tenant_name from memberships m join tenants t on t.id=m.tenant_id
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
      return { ...user, tenant_id: membership.tenant_id, tenant_name: membership.tenant_name, role: membership.role };
    });
  }

  async function getSessionUser(userId) {
    const row = (await pool.query(
      `select u.*,m.tenant_id,m.role,t.name tenant_name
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
      user: { id: user.id, name: user.name, telegram_id: user.telegram_id },
      tenant: { id: user.tenant_id, name: user.tenant_name, role: user.role },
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
    return {
      destination,
      label: rate.label,
      rate_milli_per_min: rate.milli_per_min,
      max_seconds: maxSeconds(rate.milli_per_min, available, config.maxCallSeconds),
      available_milli: available,
      available_lines: await lineAvailability(),
      free_lines: await freeLineCount(),
      unlimited: Boolean(user.unlimited_calls),
      currency: 'NXT'
    };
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

  async function reserveCall(user, { callerId: callerInput, destination: destinationInput, idempotencyKey }) {
    const callerId = normalizeCallerId(callerInput);
    const destination = normalizeNumber(destinationInput);
    if (!idempotencyKey || !/^[\w.:-]{8,100}$/.test(idempotencyKey)) throw httpError('Valid idempotency key required', 400);
    const requestFingerprint = sha256(`${callerId}\n${destination}`);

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
      const active = (await client.query(
        `select id from calls where tenant_id=$1 and state = any($2::text[]) limit 1`,
        [user.tenant_id, ACTIVE_STATES]
      )).rows[0];
      if (active) throw httpError('End or resolve the active call first', 409);

      const rate = await findRate(destination, client);
      if (!rate) throw httpError('Destination unavailable', 400);
      const available = wallet.balance_milli - wallet.reserved_milli;
      const seconds = maxSeconds(rate.milli_per_min, available, config.maxCallSeconds);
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
          `select username from sip_credentials where user_id=$1 and expires_at>now() order by created_at desc limit 1`,
          [user.id]
        )).rows[0]?.username || null;
        if (!voiceUsername) throw httpError('Voice registration required before calling', 409);
      }
      await client.query(
        'update wallets set reserved_milli=reserved_milli+$1,updated_at=now() where tenant_id=$2',
        [hold, user.tenant_id]
      );
      const call = (await client.query(
        `insert into calls(tenant_id,user_id,caller_id,destination,label,rate_milli_per_min,provider_cost_micros_per_min,
           max_seconds,hold_milli,state,gateway_name,carrier_device_id,idempotency_key,request_fingerprint,voice_username)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',$10,$11,$12,$13,$14) returning *`,
        [user.tenant_id, user.id, callerId, destination, rate.label, rate.milli_per_min,
          rate.provider_cost_micros_per_min, seconds, hold, device.gateway_name, device.id,
          idempotencyKey, requestFingerprint, voiceUsername]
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
      wss_url: config.sipWssUrl, ice_servers: config.iceServers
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
    return (await pool.query(
      'select * from orders where tenant_id=$1 and user_id=$2 order by created_at desc limit 50',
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

  async function getOrderById(id) {
    const order = (await pool.query('select * from orders where id=$1', [id])).rows[0];
    if (!order) throw httpError('Order not found', 404);
    return order;
  }

  async function updateOrderStatus(orderId, payment) {
    return withTransaction(pool, async client => {
      const order = (await client.query('select * from orders where id=$1 for update', [orderId])).rows[0];
      if (!order) throw httpError('Order not found', 404);
      const status = payment.status === 'finished' && order.credited_at ? 'finished' : payment.status;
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
         and status in ('waiting','confirming','confirmed','sending','partially_paid')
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
        actually_paid,created_at,credited_at,error from orders order by created_at desc limit 50`),
      pool.query(`select * from calls where reconciliation_status='mismatch' or state='review' order by created_at desc limit 50`)
    ]);
    return { stats: stats.rows[0], devices: devices, rates: rates.rows, packages: packages.rows, activeCalls: activeCalls.rows, orders: orders.rows, mismatches: mismatches.rows };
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

  async function nextQueuedCall() {
    return (await pool.query(
      `select c.* from calls c join call_jobs j on j.call_id=c.id
       where j.state='queued' and j.available_at<=now() and c.state='queued'
       order by j.available_at limit 1`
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
      if (!call || call.ended_at || ['connected', 'ending', 'review'].includes(call.state)) return call;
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

  async function provisionDevice(deviceId, fields) {
    return updateDevice(deviceId, fields);
  }

  return {
    pool, config, bootstrapUser, getSessionUser, authReplay, me, quote, reserveCall, listCalls, getCall,
    voiceCredentials, getSipCredential, settleCall, resolveReview, markReview, requestEnd,
    createOrder, attachOrderProvider, failOrder, listOrders, getOrder, getOrderById, updateOrderStatus,
    creditOrder, pendingOrders, wallet, listContacts, saveContact, listSavedCallerIds, syncDevices,
    setDeviceHealth, listDevices, adminOverview, adminSetRate, updateDevice, provisionDevice,
    importCdrRow, claimJob, nextQueuedCall, queuedMockCall, markJobDone, retryJob, recordCallEvent,
    findCallByLeg, getCallById, setLeg, markConnected, markRinging, requeueCall, markEnding,
    extendLease, staleCalls, staleJobs, takeoverJob, ledger, audit, findRate
  };
}
