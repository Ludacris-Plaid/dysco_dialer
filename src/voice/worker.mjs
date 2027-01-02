import { sha256, uuid } from '../core.mjs';
import { join } from 'node:path';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const secs = ms => Math.floor(Math.max(0, ms) / 1000);

export class CallWorker {
  constructor({ repo, provider, config, sipupClient = null, logger = console }) {
    this.repo = repo;
    this.provider = provider;
    this.config = config;
    this.sipupClient = sipupClient;
    this.logger = logger;
    this.running = false;
    this.timer = null;
    this.pendingWake = false;
    this.preparing = new Map();
    this.ticking = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.#loop();
  }

  wake() {
    if (!this.running) return;
    if (this.ticking) { this.pendingWake = true; return; }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#loop(), 0);
  }

  async #loop() {
    if (!this.running) return;
    this.pendingWake = false;
    await this.tick().catch(error => this.logger.error?.('call worker tick', error.message));
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#loop(), this.pendingWake ? 0 : this.config.workerPollMs);
  }

  async #dispatch() {
    // Keep one setup per device in this worker. The database still owns job claims.
    const slots = 4 - this.preparing.size;
    for (let i = 0; i < slots && this.running; i++) {
      if (this.provider.eventsReady && !this.provider.eventsReady()) break;
      const next = await this.repo.nextQueuedCall([...this.preparing.keys()]);
      if (!this.running || !next || this.preparing.has(next.carrier_device_id)) break;
      const key = next.carrier_device_id;
      const task = this.#originate(next)
        .catch(error => this.logger.error?.('call dispatch', error.message))
        .finally(() => {
          this.preparing.delete(key);
          if (this.preparing.size === 3) this.wake();
        });
      this.preparing.set(key, task);
    }
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    while (this.ticking) await new Promise(r => setTimeout(r, 10));
    await Promise.allSettled(this.preparing.values());
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.config.callProvider === 'mock') await this.#mockTransitions();
      if (this.running && this.config.callProvider === 'freeswitch') {
        await this.#dispatch();
      } else if (!this.provider.eventsReady || this.provider.eventsReady()) {
        const next = await this.repo.nextQueuedCall();
        if (next) await this.#originate(next);
      }
      if (this.config.callProvider === 'freeswitch') await this.#recoverStale();
      else await this.#recoverMockStale();
    } finally {
      this.ticking = false;
    }
  }

  async #originate(call) {
    const began = performance.now();
    const claimed = await this.repo.claimJob(call.id, this.config.workerId, 45);
    if (!claimed?.call) return;
    let sent = false, pendingLeg = null;
    try {
      if (this.config.callProvider === 'freeswitch' && this.sipupClient) {
        try {
          const device = (await this.repo.pool.query(
            'select * from carrier_devices where id=$1', [claimed.call.carrier_device_id]
          )).rows[0];
          if (device?.provider === 'sipup' && device.provider_device_id) {
            await this.sipupClient.updateDeviceCallerId(
              device.provider_device_id,
              String(claimed.call.caller_id).replace(/^\+/, ''),
              ''
            );
          }
        } catch (error) {
          this.logger.error?.('SIPUP caller-id update failed', claimed.call.id, error.message);
        }
      }
      // Persist the A-leg before FreeSWITCH can emit its first event. Otherwise
      // a fast browser answer is mistaken for a billable remote answer.
      let dial = claimed.call;
      if (this.config.callProvider === 'freeswitch') {
        dial = await this.repo.setLeg(call.id, {aLegUuid: uuid()});
        if (!dial || dial.ended_at || dial.state !== 'connecting') {
          await this.repo.markJobDone(call.id, 'Cancelled before origination');
          return;
        }
      }
      if (this.provider.eventsReady && !this.provider.eventsReady()) {
        await this.repo.rejectOrigination(call.id, dial.a_leg_uuid, 'Voice event connection lost before dialing');
        return;
      }
      pendingLeg = dial.a_leg_uuid;
      sent = true;
      const submitted = performance.now();
      const result = await this.provider.originate({ ...dial, caller_name: dial.caller_name || '' });
      if (this.config.callProvider === 'freeswitch') {
        this.logger.info?.('voice setup', {callId: call.id, preparationMs: Math.round(submitted - began),
          switchSubmitMs: Math.round(performance.now() - submitted)});
      }
      const updated = await this.repo.setLeg(call.id, {
        aLegUuid: result.aLegUuid,
        voiceUsername: claimed.call.voice_username,
        state: this.config.callProvider === 'mock' ? 'ringing' : undefined
      });
      await this.repo.markJobDone(call.id);
      if (updated?.ended_at || updated?.state === 'ending') {
        // The user cancelled while the carrier leg was being created.
        try { await this.provider.hangup(updated); } catch (error) { this.logger.error?.('late hangup failed', call.id, error.message); }
        return;
      }
      if (this.config.callProvider === 'mock') await this.repo.markRinging(call.id);
      else await this.repo.extendLease(call.id, claimed.call.max_seconds + 120);
    } catch (error) {
      this.logger.error?.('origination failed', call.id, error.message);
      if (sent && pendingLeg && error.code === 'ESL_REJECTED') {
        await this.repo.rejectOrigination(call.id, pendingLeg, 'FreeSWITCH rejected the connection request');
        return;
      }
      // A lost ESL reply does not prove that origination failed. Never create
      // a second live leg on an ambiguous result; stale recovery handles it.
      if (sent && this.config.callProvider === 'freeswitch') {
        await this.repo.markJobDone(call.id, 'Origination outcome unconfirmed: '+error.message);
        return;
      }
      if (claimed.job.attempts < 2) {
        await this.repo.requeueCall(call.id);
        await this.repo.retryJob(call.id, error.message, 1);
      } else {
        await this.repo.settleCall(call.id, 0, `Origination failed: ${error.message}`);
      }
    }
  }

  async #mockTransitions() {
    await this.repo.pool.query(
      `update calls set state='connected',started_at=coalesce(started_at,now()),updated_at=now()
       where state='ringing' and updated_at < now()-interval '350 milliseconds'`
    );
    const due = (await this.repo.pool.query(
      `select * from calls where state='connected' and ended_at is null
         and started_at + make_interval(secs=>max_seconds) <= now() limit 20`
    )).rows;
    for (const call of due) await this.repo.settleCall(call.id, call.max_seconds, 'Duration limit reached');
  }

  async #recoverMockStale() {
    const staleEnding = (await this.repo.pool.query(
      `select * from calls where state='ending' and ended_at is null and updated_at < now()-interval '1 second' limit 20`
    )).rows;
    for (const call of staleEnding) {
      const seconds = call.started_at ? Math.min(call.max_seconds, secs(Date.now() - new Date(call.started_at).getTime())) : 0;
      await this.repo.settleCall(call.id, seconds, 'User ended');
    }
  }

  recordingPath(call) {
    const file = `dysco-${String(call.id).replace(/[^a-zA-Z0-9_-]/g, '')}.wav`;
    const inside = join(this.config.freeswitchRecordingsPath || '/etc/freeswitch/recordings', file);
    return { file, full: inside };
  }

  async startRecording(call, legUuid) {
    if (this.config.callProvider !== 'freeswitch') return;
    try {
      const { file, full } = this.recordingPath(call);
      const row = await this.repo.createRecording({ call, filename: file });
      if (!row) return;
      const ok = await this.provider.startRecording(call, legUuid, full);
      if (!ok) return;
    } catch (error) { this.logger.error?.('recording start failed', call.id, error.message); }
  }

  async stopRecording(call, seconds) {
    if (this.config.callProvider !== 'freeswitch') return;
    try { await this.provider.stopRecording(call, call.b_leg_uuid || call.a_leg_uuid); } catch {}
    try {
      await this.repo.finishRecording(call.id, { seconds: Number(seconds ?? call.seconds ?? 0) });
      const stale = await this.repo.pruneUnsavedForCall(call, 3);
      for (const name of stale) {
        try { const { unlinkSync } = await import('node:fs'); const dir = this.config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data'; unlinkSync(join(dir, name)); } catch {}
      }
    } catch (error) { this.logger.error?.('recording finish failed', call.id, error.message); }
  }

  async #recoverStale() {
    const jobs = await this.repo.staleJobs();
    for (const job of jobs) {
      const taken = await this.repo.takeoverJob(job.id, this.config.workerId);
      if (!taken) continue;
      if (!job.a_leg_uuid && job.call_state === 'connecting') {
        await this.repo.requeueCall(job.call_id);
        await this.repo.retryJob(job.call_id, 'Worker lease expired before origination', 1);
      } else {
        await this.repo.markJobDone(job.call_id, 'Recovered after worker lease expiry');
      }
    }
    const stale = (await this.repo.pool.query(
      `select * from calls where ended_at is null and state not in ('ended','review') and (
         (state in ('queued','connecting','ringing') and coalesce(started_at,updated_at) < now()-interval '60 seconds') or
         (state='connected' and started_at + make_interval(secs=>max_seconds+15) < now()) or
         (state='ending' and updated_at < now()-interval '12 seconds')
       ) limit 30`
    )).rows;
    for (const call of stale) {
      try {
        await this.provider.hangup(call);
        if (call.started_at) {
          // Lost carrier events leave the end time unknown. Never charge the
          // polling delay or the entire cap as a guessed call duration.
          await this.repo.markReview(call.id, 'Missing carrier hangup duration. Verify the carrier record.');
        } else {
          await this.repo.settleCall(call.id, 0, 'No answer');
        }
      } catch (error) {
        await this.repo.markReview(call.id, `Recovery hangup failed: ${error.message}`);
      }
    }
  }

  async #connected(call, leg) {
    if (!leg || leg === call.a_leg_uuid || (call.b_leg_uuid && call.b_leg_uuid !== leg)) return;
    await this.repo.setLeg(call.id, { bLegUuid: leg });
    // Only the transaction that changes the state may install a cap.
    const connected = await this.repo.markConnected(call.id);
    if (!connected?.started_at) return;
    try {
      await this.provider.hardCap(connected, leg);
    } catch (error) {
      this.logger.error?.('Call limit scheduling failed', call.id, error.message);
      await this.repo.markEnding(call.id);
      try { await this.provider.hangup(connected); }
      catch { await this.repo.markReview(call.id, 'Duration limit and hangup both unconfirmed'); }
      return;
    }
    await this.repo.extendLease(call.id, connected.max_seconds + 120);
    await this.startRecording(connected, leg);
  }

  async handleEvent(event) {
    const name = event['Event-Name'];
    if (!name) return;
    if (name === 'BACKGROUND_JOB') {
      if (event['Job-Command'] !== 'originate' || !/^-ERR\b/i.test(String(event._body || '').trim())) return;
      // Only correlate jobs with the two identifiers in our own command.
      const ids = /^\{origination_uuid=([a-f0-9-]{36}),dysco_call_id=([a-f0-9-]{36}),/i.exec(event['Job-Command-Arg'] || '');
      if (!ids || !ids.slice(1).every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) return;
      const cause = /^-ERR\s+([A-Z_]{3,60})\b/.exec(event._body.trim())?.[1];
      await this.repo.rejectOrigination(ids[2], ids[1], 'Voice connection failed' + (cause ? ': '+cause : ''));
      return;
    }
    if (name === 'CUSTOM' && /avmd/i.test(event['Event-Subclass'] || '') && /beep|detect/i.test(event['Event-Subclass'] || '')) {
      const callId = event['variable_dysco_call_id'];
      if (callId && UUID_RE.test(callId)) {
        const call = await this.repo.getCallById(callId).catch(() => null);
        if (call && !call.ended_at) {
          await this.repo.pool.query(
            `update calls set reason=case when coalesce(reason,'')='' or reason='NORMAL_CLEARING' then 'VOICEMAIL' else reason end, updated_at=now() where id=$1`,
            [callId]
          );
        }
      }
      return;
    }
    const uniqueId = event['Unique-ID'];
    const callId = event['variable_dysco_call_id'];
    let call = callId && UUID_RE.test(callId)
      ? await this.repo.getCallById(callId)
      : UUID_RE.test(uniqueId || '') ? await this.repo.findCallByLeg(uniqueId) : null;
    if (!call || call.ended_at) return;
    const sequence = event['Event-Sequence'] || event['Event-Date-Timestamp'] || uniqueId;
    const eventKey = sha256(`${name}:${uniqueId || ''}:${sequence}`);
    if (!await this.repo.recordCallEvent(call.id, eventKey, name, event)) return;

    if (name === 'CHANNEL_PROGRESS' || name === 'CHANNEL_PROGRESS_MEDIA') {
      if (UUID_RE.test(uniqueId) && uniqueId !== call.a_leg_uuid && !call.started_at && (!call.b_leg_uuid || call.b_leg_uuid === uniqueId)) {
        await this.repo.setLeg(call.id, { bLegUuid: uniqueId });
        await this.repo.markRinging(call.id);
      }
      return;
    }

    if (name === 'CHANNEL_ANSWER') {
      if (UUID_RE.test(uniqueId || '')) await this.#connected(call, uniqueId);
      return;
    }
    if (name === 'CHANNEL_BRIDGE') {
      const pair = [event['Bridge-A-Unique-ID'], event['Bridge-B-Unique-ID'],
        event['Other-Leg-Unique-ID'], uniqueId];
      const remote = pair.find(id => UUID_RE.test(id || '') && id !== call.a_leg_uuid);
      if (remote) await this.#connected(call, remote);
      return;
    }

    if (name === 'CHANNEL_HANGUP_COMPLETE') {
      call = await this.repo.getCallById(call.id);
      if (!call || call.ended_at) return;
      if (!UUID_RE.test(uniqueId || '')) return;
      const isALeg = uniqueId === call.a_leg_uuid;
      if (!isALeg && call.b_leg_uuid && call.b_leg_uuid !== uniqueId) return;
      if (isALeg && call.b_leg_uuid && call.started_at) {
        await this.repo.markEnding(call.id);
        try { await this.provider.hangup({ ...call, a_leg_uuid: null }); }
        catch (error) { await this.repo.markReview(call.id, `Remote hangup failed: ${error.message}`); }
        return;
      }
      await this.provider.cancelCap(call.id);
      const raw = String(event['variable_billsec'] ?? '').trim();
      if (call.started_at && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
        await this.repo.markReview(call.id, 'Invalid or missing carrier billsec. Verify the carrier record.');
        return;
      }
      const seconds = call.started_at ? Number(raw) : 0;
      const reason = event['variable_hangup_cause'] || event['Hangup-Cause'] || 'completed';
      await this.stopRecording(call, seconds);
      await this.repo.settleCall(call.id, seconds, reason);
    }
  }
}
