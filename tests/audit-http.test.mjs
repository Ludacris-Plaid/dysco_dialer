import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.mjs';
import { sessionToken } from '../src/core.mjs';
import { testConfig } from './helpers.mjs';

test('HTTP security and cloud entry points with simulated repository',async()=>{
 const config=testConfig({VIDEO_ENABLED:'true',VIDEO_HOST_URL:'http://127.0.0.1:8800',VIDEO_AGENT_TOKEN:'agent-key',VIDEO_CALL_METER_TOKEN:'meter-key',VIDEO_HOST_NAME:'audit-host'});
 const id='12345678-1234-1234-1234-123456789abc';
 const user={id,tenant_id:id,telegram_id:'111111111',session_version:1,status:'active'};
 const token=sessionToken(user,config.sessionSecret);
 let calls=0,reported=0;
 const repo={
  getSessionUser:async()=>user,
  videoPublic:r=>r,
  getVideoSession:async()=>({id,state:'ready'}),
  reapCloudSessions:async()=>{},
  allocateVideoSession:async(_u,app)=>{calls++;return {id,app:app.app,state:'allocating'};},
  reportVideoCallSeconds:async(_id,n)=>{reported++;return {id,verified_call_seconds:n};},
  pool:{query:async()=>({rows:[]})}
 };
 const app=createApp({config,repo,provider:{},paymentProvider:{},logger:{error(){}}});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port+'/api';
 const request=(path,body,auth)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(auth?{Authorization:'Bearer '+auth}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 try{
  const configRes=await request('/config');assert.equal(configRes.status,200);assert.equal((await configRes.json()).voiceMinimumBillableSeconds,0);
  assert.equal((await request('/video/sessions',{app:'telegram'})).status,401);
  assert.equal((await request('/video/sessions?token='+token,{app:'telegram'})).status,401);
  assert.equal((await request('/admin/video/sessions',undefined,token)).status,403);
  assert.equal((await request('/video/sessions',null,token)).status,400);
  assert.equal((await request('/video/sessions',{app:'kyc'},token)).status,400);
  assert.equal((await request('/video/sessions',{app:'telegram',faceModelId:'fake'},token)).status,400);
  assert.equal(calls,0);
  assert.equal((await request('/video/sessions',{app:'telegram'},token)).status,201);assert.equal(calls,1);
  assert.equal((await request('/video/agent/claim',{slot:'slot-1',host:'wrong-host',protocol:'android-remote-v1'},'agent-key')).status,400);
  assert.equal((await request('/video/agent/claim',{slot:'slot-1',host:'audit-host',protocol:'android-remote-v1'},'agent-key')).status,200);
  assert.equal((await request('/video/meter/connected-seconds',{sessionId:id,connectedSeconds:3},'agent-key')).status,403);
  assert.equal((await request('/video/meter/connected-seconds',{sessionId:id,connectedSeconds:3},token)).status,403);
  assert.equal((await request('/video/meter/connected-seconds',{sessionId:id,connectedSeconds:3},'meter-key')).status,200);assert.equal(reported,1);
 }finally{app.server.closeAllConnections();await new Promise(r=>app.server.close(r));}
});

import {staticHostConfig} from '../scripts/configure-static-host.mjs';
import {readFileSync} from 'node:fs';
test('Vercel split-host setup explicitly permits the validated API, Android streaming and SIP WSS',()=>{
 const base=JSON.parse(readFileSync('vercel.json','utf8'));
 const cfg=staticHostConfig(base,{apiOrigin:'https://api.example.com',androidOrigin:'https://android.example.com',sipWssUrl:'wss://sip.example.com/ws'});
 assert.match(cfg.runtime,/https:\/\/api.example.com\/api/);
 const csp=cfg.config.headers[0].headers.find(h=>h.key==='Content-Security-Policy').value;
 for(const url of ['https://api.example.com','https://android.example.com','wss://android.example.com','wss://sip.example.com'])assert.ok(csp.includes(url));
 assert.throws(()=>staticHostConfig(base,{apiOrigin:'https://user:secret@example.com'}));
 assert.throws(()=>staticHostConfig(base,{apiOrigin:'http://example.com'}));
});
