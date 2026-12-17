import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testConfig, seedMockDevices, fund, assignTenantDevices } from './helpers.mjs';
import { createRepository } from '../src/repository.mjs';
import { CallWorker } from '../src/voice/worker.mjs';
import { MockProvider } from '../src/voice/freeswitch.mjs';
import { uuid } from '../src/core.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('mock carrier rings, connects, and enforces the server duration cap', async () => {
  const pool = await freshDb();
  try {
    const config = testConfig();
    const repo = createRepository(pool, config);
    await seedMockDevices(repo);
    const provider = new MockProvider();
    const worker = new CallWorker({ repo, provider, config, logger: { error() {} } });
    const user = await repo.bootstrapUser({ id: '5001', name: 'Cap' });
    await assignTenantDevices(repo, user.tenant_id);
    await fund(repo, user, 100000);
    const call = await repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(call.max_seconds, 60);
    // Force a one-second cap so the test does not wait a full minute; the hold still covers one billed minute.
    await pool.query('update calls set max_seconds=1 where id=$1', [call.id]);
    await worker.tick();
    let fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'ringing');
    assert.ok(fresh.a_leg_uuid);
    await sleep(430);
    await worker.tick();
    fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'connected');
    assert.ok(fresh.started_at);
    await sleep(1050);
    await worker.tick();
    fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'ended');
    assert.equal(fresh.seconds, 1);
    assert.equal(fresh.charge_milli, 100000);
    assert.equal(fresh.reason, 'Duration limit reached');
    const wallet = (await pool.query('select * from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    assert.equal(wallet.reserved_milli, 0);
    assert.equal(wallet.balance_milli, 0);
  } finally { await pool.end(); }
});

test('FreeSWITCH events bill only after remote B-leg answer and settle from billsec', async () => {
  const pool = await freshDb();
  try {
    const config = testConfig({ CALL_PROVIDER: 'freeswitch', SIP_DOMAIN: 'dysco.local', SIP_WSS_URL: 'wss://example.test:7443' });
    const repo = createRepository(pool, config);
    await repo.syncDevices([{
      provider: 'sipup', gateway_name: 'sipup_01', provider_device_id: '123', description: 'Line',
      provisioned_caller_id: null, max_concurrent: 1, enabled: true, healthy: true, registered: true
    }]);
    const caps = [], hangups = [], cancelled = [];
    const provider = {
      async hardCap(call, bLegUuid) { caps.push({ callId: call.id, bLegUuid }); },
      async hangup(call) { hangups.push(call.id); },
      async cancelCap(callId) { cancelled.push(callId); }
    };
    const worker = new CallWorker({ repo, provider, config, logger: { error() {} } });
    const user = await repo.bootstrapUser({ id: '6001', name: 'Live' });
    await assignTenantDevices(repo, user.tenant_id);
    await fund(repo, user, 500000);
    await repo.voiceCredentials(user);
    const call = await repo.reserveCall(user, { callerId: '+442071838750', destination: '+12125550148', idempotencyKey: uuid() });
    const aLeg = uuid(), bLeg = uuid();
    await repo.setLeg(call.id, { aLegUuid: aLeg, state: 'connecting' });

    await worker.handleEvent({ 'Event-Name': 'CHANNEL_ANSWER', 'Unique-ID': aLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '1' });
    let fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'connecting');
    assert.equal(caps.length, 0);

    await worker.handleEvent({ 'Event-Name': 'CHANNEL_ANSWER', 'Unique-ID': bLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '2' });
    fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'connected');
    assert.equal(fresh.b_leg_uuid, bLeg);
    assert.ok(fresh.started_at);
    assert.deepEqual(caps, [{ callId: call.id, bLegUuid: bLeg }]);

    await worker.handleEvent({ 'Event-Name': 'CHANNEL_ANSWER', 'Unique-ID': bLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '2' });
    assert.equal(caps.length, 1, 'duplicate answer event must not schedule a second cap');

    await worker.handleEvent({
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE', 'Unique-ID': bLeg, 'variable_dysco_call_id': call.id,
      'Event-Sequence': '3', 'variable_billsec': '12', 'variable_hangup_cause': 'NORMAL_CLEARING'
    });
    fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'ended');
    assert.equal(fresh.seconds, 12);
    assert.equal(fresh.charge_milli, 100000);
    assert.equal(fresh.provider_cost_micros, 1600);
    assert.equal(fresh.reason, 'NORMAL_CLEARING');
    assert.ok(cancelled.includes(call.id));
    assert.equal((await repo.recordCallEvent(call.id, 'dup-test', 'CHANNEL_ANSWER', {})), true);
    assert.equal((await repo.recordCallEvent(call.id, 'dup-test', 'CHANNEL_ANSWER', {})), false);
  } finally { await pool.end(); }
});

test('A-leg hangup after remote answer hangs up the remote leg and waits for its event', async () => {
  const pool = await freshDb();
  try {
    const config = testConfig({ CALL_PROVIDER: 'freeswitch', SIP_DOMAIN: 'dysco.local', SIP_WSS_URL: 'wss://example.test:7443' });
    const repo = createRepository(pool, config);
    await repo.syncDevices([{
      provider: 'sipup', gateway_name: 'sipup_01', provider_device_id: '123', description: 'Line',
      provisioned_caller_id: null, max_concurrent: 1, enabled: true, healthy: true, registered: true
    }]);
    const hangups = [];
    const provider = { async hardCap() {}, async cancelCap() {}, async hangup(call) { hangups.push(call.id); } };
    const worker = new CallWorker({ repo, provider, config, logger: { error() {} } });
    const user = await repo.bootstrapUser({ id: '7001', name: 'Hangup' });
    await assignTenantDevices(repo, user.tenant_id);
    await fund(repo, user, 500000);
    await repo.voiceCredentials(user);
    const call = await repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    const aLeg = uuid(), bLeg = uuid();
    await repo.setLeg(call.id, { aLegUuid: aLeg, bLegUuid: bLeg, state: 'connecting' });
    await worker.handleEvent({ 'Event-Name': 'CHANNEL_ANSWER', 'Unique-ID': bLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '1' });
    await worker.handleEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', 'Unique-ID': aLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '2', 'variable_billsec': '5' });
    let fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'ending');
    assert.equal(hangups.length, 1);
    await worker.handleEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', 'Unique-ID': bLeg, 'variable_dysco_call_id': call.id, 'Event-Sequence': '3', 'variable_billsec': '5' });
    fresh = await repo.getCallById(call.id);
    assert.equal(fresh.state, 'ended');
    assert.equal(fresh.charge_milli, 100000);
  } finally { await pool.end(); }
});
