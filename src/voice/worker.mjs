import { sha256 } from '../core.mjs';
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
    this.ticking = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.tick().catch(error => this.logger.error?.('call worker tick', error.message));
      if (this.running) this.timer = setTimeout(loop, this.config.workerPollMs);
    };
    void loop();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    while (this.ticking) await new Promise(r => setTimeout(r, 10));
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.config.callProvider === 'mock') await this.#mockTransitions();
      const next = await this.repo.nextQueuedCall();
      if (next) await this.#originate(next);
      if (this.config.callProvider === 'freeswitch') await this.#recoverStale();
      else await this.#recoverMockStale();
    } finally {
      this.ticking = false;
    }
  }

  async #originate(call) {
    const claimed = await this.repo.claimJob(call.id, this.config.workerId, 45);
    if (!claimed) return;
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
      const result = await this.provider.originate({ ...claimed.call, caller_name: claimed.call.caller_name || '' });
      const updated = await this.repo.setLeg(call.id, {
        aLegUuid: result.aLegUuid,
        voiceUsername: claimed.call.voice_username,
        state: this.config.callProvider === 'mock' ? 'ringing' : 'connecting'
      });
      await this.repo.markJobDone(call.id);
      if (updated?.ended_at) {
        // The user cancelled while the carrier leg was being created.
        try { await this.provider.hangup(updated); } catch (error) { this.logger.error?.('late hangup failed', call.id, error.message); }
        return;
      }
      if (this.config.callProvider === 'mock') await this.repo.markRinging(call.id);
      else await this.repo.extendLease(call.id, claimed.call.max_seconds + 120);
    } catch (error) {
      this.logger.error?.('origination failed', call.id, error.message);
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
         (state in ('queued','connecting','ringing') and coalesce(started_at,updated_at) < now()-interval '120 seconds') or
         (state='connected' and started_at + make_interval(secs=>max_seconds+15) < now()) or
         (state='ending' and updated_at < now()-interval '12 seconds')
       ) limit 30`
    )).rows;
    for (const call of stale) {
      let seconds = 0;
      if (call.started_at) {
        seconds = Math.min(call.max_seconds, secs(Date.now() - new Date(call.started_at).getTime()));
      }
      try {
        await this.provider.hangup(call);
        if (call.state === 'queued' || !call.a_leg_uuid) {
          await this.repo.settleCall(call.id, 0, 'No answer');
        } else {
          await this.repo.settleCall(call.id, seconds, call.state === 'connected' ? 'Server duration cap' : 'Recovered after missed hangup');
        }
      } catch (error) {
        await this.repo.markReview(call.id, `Recovery hangup failed: ${error.message}`);
      }
    }
  }

  async handleEvent(event) {
    const name = event['Event-Name'];
    if (!name || name === 'BACKGROUND_JOB') return;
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
    if (!call) return;
    const sequence = event['Event-Sequence'] || event['Event-Date-Timestamp'] || uniqueId;
    const eventKey = sha256(`${name}:${uniqueId || ''}:${sequence}`);
    await this.repo.recordCallEvent(call.id, eventKey, name, event);

    if (name === 'CHANNEL_PROGRESS' || name === 'CHANNEL_PROGRESS_MEDIA') {
      if (UUID_RE.test(uniqueId) && uniqueId !== call.a_leg_uuid) {
        await this.repo.setLeg(call.id, { bLegUuid: uniqueId });
        await this.repo.markRinging(call.id);
      }
      return;
    }

    if (name === 'CHANNEL_ANSWER') {
      if (UUID_RE.test(uniqueId) && uniqueId !== call.a_leg_uuid) {
        const wasConnected = call.state === 'connected' && call.started_at;
        await this.repo.setLeg(call.id, { bLegUuid: uniqueId });
        const connected = await this.repo.markConnected(call.id);
        if (!wasConnected && connected?.started_at) {
          await this.provider.hardCap(connected, uniqueId);
          await this.repo.extendLease(call.id, connected.max_seconds + 120);
          await this.startRecording(connected, uniqueId);
        }
      }
      return;
    }

    if (name === 'CHANNEL_BRIDGE') {
      const a = event['Bridge-A-Unique-ID'];
      const b = event['Bridge-B-Unique-ID'];
      const bLeg = [a, b].find(id => UUID_RE.test(id || '') && id !== call.a_leg_uuid) || null;
      if (bLeg) await this.repo.setLeg(call.id, { bLegUuid: bLeg });
      const wasConnected = call.state === 'connected' && call.started_at;
      const connected = await this.repo.markConnected(call.id);
      if (!wasConnected && connected?.started_at) {
        const capLeg = bLeg || connected.b_leg_uuid || uniqueId;
        await this.provider.hardCap(connected, capLeg);
        await this.repo.extendLease(call.id, connected.max_seconds + 120);
        await this.startRecording(connected, capLeg);
      }
      return;
    }

    if (name === 'CHANNEL_HANGUP_COMPLETE') {
      call = await this.repo.getCallById(call.id);
      if (!call || call.ended_at) return;
      await this.provider.cancelCap(call.id);
      const isALeg = uniqueId === call.a_leg_uuid;
      if (isALeg && call.b_leg_uuid && call.started_at && call.state !== 'ending') {
        await this.repo.markEnding(call.id);
        try { await this.provider.hangup({ ...call, a_leg_uuid: null }); }
        catch (error) { await this.repo.markReview(call.id, `Remote hangup failed: ${error.message}`); }
        return;
      }
      const billsec = Number.parseInt(event['variable_billsec'], 10);
      let seconds = Number.isFinite(billsec) && billsec >= 0
        ? billsec
        : call.started_at ? secs(Date.now() - new Date(call.started_at).getTime()) : 0;
      if (!call.started_at) seconds = 0;
      const reason = event['variable_hangup_cause'] || event['Hangup-Cause'] || 'completed';
      await this.stopRecording(call, seconds);
      await this.repo.settleCall(call.id, seconds, reason);
    }
  }
}
