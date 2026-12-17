import test from 'node:test';
import assert from 'node:assert/strict';
import {SipupClient} from '../src/carriers/sipup-client.mjs';
import {GatewayPool} from '../src/voice/gateway-pool.mjs';

test('SIPUP client authenticates and reads documented resources', async () => {
  const seen=[];
  const client=new SipupClient({apiKey:'test-secret',fetchImpl:async(url,opts)=>{seen.push({url,opts});return new Response(JSON.stringify({ok:true}),{status:200,headers:{'Content-Type':'application/json'}})}});
  assert.deepEqual(await client.listDevices(),{ok:true});
  assert.equal(seen[0].url,'https://sipup.org/api/v1/external/devices');
  assert.equal(seen[0].opts.headers.Authorization,'Bearer test-secret');
});

test('gateway pool enforces identity, health, registration and capacity',()=>{
  const pool=new GatewayPool({gateways:[
    {name:'sipup_01',enabled:true,healthy:true,registered:true,provisionedCallerId:'+17805550100',maxConcurrent:1},
    {name:'sipup_02',enabled:true,healthy:false,registered:true,provisionedCallerId:'+17805550100',maxConcurrent:1},
    {name:'sipup_03',enabled:true,healthy:true,registered:true,provisionedCallerId:'+17805550200',maxConcurrent:1}
  ]});
  const a=pool.reserve({callerId:'+17805550100'});assert.equal(a.gateway.name,'sipup_01');
  assert.throws(()=>pool.reserve({callerId:'+17805550100'}),/No registered SIPUP line/);
  a.release();assert.equal(pool.reserve({callerId:'+17805550100'}).gateway.name,'sipup_01');
  assert.throws(()=>pool.reserve({callerId:'+17805550999'}),/No registered SIPUP line/);
});
