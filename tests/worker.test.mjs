import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testConfig, seedMockDevices, fund } from './helpers.mjs';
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
    await fund(repo, user, 834);
    const call = await repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal((await repo.nextQueuedCall()).id, call.id);
    assert.equal(await repo.nextQueuedCall([call.carrier_device_id]), null);
    assert.equal(call.max_seconds, 1);
    assert.equal(call.hold_milli, 834);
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
    assert.equal(fresh.charge_milli, 834);
    assert.equal(fresh.reason, 'Duration limit reached');
    const wallet = (await pool.query('select * from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    assert.equal(wallet.reserved_milli, 0);
    assert.equal(wallet.balance_milli, 0);
  } finally { await pool.end(); }
});

test('FreeSWITCH events bill only after remote B-leg answer and settle from billsec', async () => {
  const pool = await freshDb();
  try {
    const config = testConfig({ CALL_PROVIDER: 'freeswitch', DEV_AUTH: 'false', SIP_DOMAIN: 'dysco.local', SIP_WSS_URL: 'wss://example.test:7443' });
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
    await worker.handleEvent({
      'Event-Name':'BACKGROUND_JOB','Job-Command':'originate',
      'Job-Command-Arg':`{origination_uuid=${aLeg},dysco_call_id=${call.id},test=true}user/test`,
      _body:'-ERR NORMAL_TEMPORARY_FAILURE'
    });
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
    assert.equal(fresh.charge_milli, 10000);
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
    const config = testConfig({ CALL_PROVIDER: 'freeswitch', DEV_AUTH: 'false', SIP_DOMAIN: 'dysco.local', SIP_WSS_URL: 'wss://example.test:7443' });
    const repo = createRepository(pool, config);
    await repo.syncDevices([{
      provider: 'sipup', gateway_name: 'sipup_01', provider_device_id: '123', description: 'Line',
      provisioned_caller_id: null, max_concurrent: 1, enabled: true, healthy: true, registered: true
    }]);
    const hangups = [];
    const provider = { async hardCap() {}, async cancelCap() {}, async hangup(call) { hangups.push(call.id); } };
    const worker = new CallWorker({ repo, provider, config, logger: { error() {} } });
    const user = await repo.bootstrapUser({ id: '7001', name: 'Hangup' });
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
    assert.equal(fresh.charge_milli, 4167);
  } finally { await pool.end(); }
});

test('a delayed FreeSWITCH failure releases only the matching unanswered call and wallet hold',async()=>{
  const {parseRawEvent}=await import('../src/voice/freeswitch-esl.mjs');
  const pool=await freshDb();
  try {
    const config=testConfig(),repo=createRepository(pool,config);
    await seedMockDevices(repo);
    const user=await repo.bootstrapUser({id:'8003',name:'Job test'});
    await fund(repo,user,500000);
    const call=await repo.reserveCall(user,{callerId:'+12025550101',destination:'+12025550148',idempotencyKey:uuid()});
    const leg=uuid();
    await repo.setLeg(call.id,{aLegUuid:leg,state:'connecting'});
    const worker=new CallWorker({repo,config,provider:{}});
    const job=(id,result)=>parseRawEvent('Event-Name: BACKGROUND_JOB\nJob-Command: originate\nJob-Command-Arg: '+encodeURIComponent('{origination_uuid='+id+',dysco_call_id='+call.id+',test=true}user/test')+'\nContent-Length: '+result.length+'\n\n'+result);
    await worker.handleEvent(job(uuid(),'-ERR USER_NOT_REGISTERED'));
    await worker.handleEvent(job(leg,'+OK '+leg));
    assert.equal((await repo.getCallById(call.id)).state,'connecting');
    for(let i=0;i<2;i++)await worker.handleEvent(job(leg,'-ERR USER_NOT_REGISTERED'));
    const after=await repo.getCallById(call.id);
    assert.equal(after.state,'ended');assert.equal(after.charge_milli,0);assert.match(after.reason,/USER_NOT_REGISTERED/);
    assert.equal((await pool.query('select reserved_milli from wallets where tenant_id=$1',[user.tenant_id])).rows[0].reserved_milli,0);
  } finally {await pool.end();}
});

test('concurrent answer and bridge install one limit, stale legs and malformed billing cannot settle a live call', async()=>{
  const pool=await freshDb();
  try {
    const config=testConfig(),repo=createRepository(pool,config);
    await seedMockDevices(repo);
    const user=await repo.bootstrapUser({id:'9003',name:'Race test'});
    await fund(repo,user,500000);
    const call=await repo.reserveCall(user,{callerId:'+12025550101',destination:'+12025550148',idempotencyKey:uuid()});
    const a=uuid(),b=uuid();
    await repo.setLeg(call.id,{aLegUuid:a,state:'connecting'});
    let caps=0,removed=0,hangups=0;
    const provider={hardCap:async()=>caps++,cancelCap:async()=>removed++,hangup:async()=>hangups++};
    const worker=new CallWorker({repo,config,provider});
    let sequence=0;
    const emit=(name,id,extra={})=>worker.handleEvent({'Event-Name':name,'Unique-ID':id,'variable_dysco_call_id':call.id,'Event-Sequence':String(++sequence),...extra});
    await emit('CHANNEL_BRIDGE',a);
    assert.equal(caps,0);
    await Promise.all([emit('CHANNEL_ANSWER',b),emit('CHANNEL_BRIDGE',a,{'Other-Leg-Unique-ID':b})]);
    assert.equal(caps,1);
    await emit('CHANNEL_PROGRESS',uuid());
    await emit('CHANNEL_HANGUP_COMPLETE',uuid(),{variable_billsec:'1'});
    assert.equal((await repo.getCallById(call.id)).state,'connected');
    await emit('CHANNEL_HANGUP_COMPLETE',a,{variable_billsec:'40'});
    assert.equal(hangups,1);assert.equal(removed,0);
    await emit('CHANNEL_HANGUP_COMPLETE',b,{variable_billsec:'12bad'});
    const final=await repo.getCallById(call.id);
    assert.equal(final.state,'review');assert.equal(final.ended_at,null);assert.equal(removed,1);
  } finally {await pool.end();}
});

test('failed scheduling of a carrier duration limit requests hangup immediately',async()=>{
  const id=uuid(),a=uuid(),b=uuid(),actions=[];
  const call={id,a_leg_uuid:a,b_leg_uuid:b,state:'connecting'};
  const repo={getCallById:async()=>call,recordCallEvent:async()=>true,setLeg:async()=>{},markConnected:async()=>({...call,state:'connected',started_at:new Date()}),markEnding:async()=>actions.push('ending')};
  const provider={hardCap:async()=>{throw Error('timeout');},hangup:async()=>actions.push('hangup')};
  const worker=new CallWorker({repo,provider,config:{callProvider:'freeswitch'},logger:{error(){}}});
  await worker.handleEvent({'Event-Name':'CHANNEL_ANSWER','Unique-ID':b,'variable_dysco_call_id':id});
  assert.deepEqual(actions,['ending','hangup']);
});
