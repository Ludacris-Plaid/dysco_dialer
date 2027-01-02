import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { acquireMic, releaseMic, updateRemoteStream, waitForRegistration } from '../public/media-lifecycle.js';
import { FreeSwitchESL } from '../src/voice/freeswitch-esl.mjs';
import { FreeSwitchProvider } from '../src/voice/freeswitch.mjs';
import { CallWorker } from '../src/voice/worker.mjs';
import { loadConfig } from '../src/config.mjs';
function mockStream(){
  const track={readyState:'live',stop(){this.readyState='ended';}};
  return {track,getAudioTracks:()=>[track],getTracks:()=>[track]};
}
test('microphone permission cancellation stops late capture; requests are shared', async () => {
  let resolve, calls=0;
  const media={}, stream=mockStream();
  const devices={getUserMedia(){calls++;return new Promise(r=>resolve=r);}};
  const a=acquireMic(media,devices), b=acquireMic(media,devices);
  assert.equal(a,b); assert.equal(calls,1);
  releaseMic(media); resolve(stream);
  await assert.rejects(a,/cancelled/);
  assert.equal(stream.track.readyState,'ended');
  assert.equal(media.micStream,null);
});
test('microphone denial does not trigger a second permission prompt',async()=>{
  let calls=0;const media={};
  const devices={getUserMedia(){calls++;return Promise.reject(Error('denied'));}};
  await assert.rejects(acquireMic(media,devices),/denied/);
  assert.equal(calls,1);assert.equal(media.micPromise,null);
});
test('remote audio keeps an identical track stream, changes only on renegotiation',()=>{
  class Stream {constructor(tracks){this.tracks=tracks;} getAudioTracks(){return this.tracks;}}
  const audio={srcObject:null}, first={}, second={};
  assert.equal(updateRemoteStream(audio,[first],Stream),true);
  const original=audio.srcObject;
  assert.equal(updateRemoteStream(audio,[first],Stream),false);
  assert.equal(audio.srcObject,original);
  assert.equal(updateRemoteStream(audio,[second],Stream),true);
  assert.notEqual(audio.srcObject,original);
});
test('SIP registration rejects on negative response and releases its listener',async()=>{
  const listeners=new Set();
  const registerer={stateChange:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},register:async({requestDelegate})=>requestDelegate.onReject({message:{statusCode:403}})};
  await assert.rejects(waitForRegistration(registerer,{Registered:'R',Terminated:'T'},100),/403/);
  assert.equal(listeners.size,0);
  registerer.register=async()=>{for(const fn of listeners)fn('R');};
  await waitForRegistration(registerer,{Registered:'R',Terminated:'T'},100);
  assert.equal(listeners.size,0);
});
test('ESL command reads fragmented and coalesced frames without dropping a buffered reply', async()=>{
  const server=net.createServer(socket=>{
    socket.write('Content-Type: auth/request\n');socket.write('\n');
    socket.once('data',()=>{
      // Two frames in one TCP write deliberately exercise buffering.
      socket.write('Content-Type: command/reply\nReply-Text: +OK accepted\n\nContent-Type: api/response\nContent-Length: 5\n\nhello');
    });
    socket.on('error',()=>{});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    const esl=new FreeSwitchESL({password:'dummy',port:server.address().port,timeoutMs:500});
    assert.equal(await esl.command('status'),'hello');
  }finally{await new Promise(r=>server.close(r));}
});
test('partial two-leg hangup is not reported as confirmed',async()=>{
  const provider=new FreeSwitchProvider({domain:'example.test',logger:{error(){}},esl:{command:async cmd=>{if(cmd.includes('22222222'))throw Error('timeout');return '+OK';}}});
  await assert.rejects(provider.hangup({a_leg_uuid:'11111111-1111-4111-8111-111111111111',b_leg_uuid:'22222222-2222-4222-8222-222222222222'}),/Not all/);
});
test('invalid ICE and insecure SIP configuration fail clearly',()=>{
  const env={DATABASE_URL:'postgres://test:test@localhost/test'};
  assert.throws(()=>loadConfig({...env,ICE_SERVERS_JSON:'not json'}),/ICE_SERVERS_JSON/);
  assert.throws(()=>loadConfig({...env,ICE_SERVERS_JSON:'[{"urls":"turn:relay.test"}]'}),/ICE_SERVERS_JSON/);
  assert.throws(()=>loadConfig({...env,SIP_WSS_URL:'ws://remote.test'}),/SIP_WSS_URL/);
  assert.equal(loadConfig({...env,SIP_WSS_URL:'wss://remote.test'}).sipWssUrl,'wss://remote.test');
});
test('worker persists browser leg before originate and never retries ambiguous carrier response',async()=>{
  const call={id:'test',state:'connecting',max_seconds:1};
  let leg, marks=0, retries=0;
  const repo={nextQueuedCall:async()=>call,claimJob:async()=>({call,job:{attempts:1}}),setLeg:async(id,params)=>{leg=params.aLegUuid;return {...call,a_leg_uuid:leg};},markJobDone:async()=>marks++,retryJob:async()=>retries++,staleJobs:async()=>[],pool:{query:async()=>({rows:[]})}};
  const provider={originate:async dial=>{assert.equal(dial.a_leg_uuid,leg);assert.ok(leg);throw Error('ESL timeout');}};
  const worker=new CallWorker({repo,provider,config:{callProvider:'freeswitch'},logger:{error(){}}});
  await worker.tick(); assert.equal(marks,1);assert.equal(retries,0);
});
test('FX pitch shift sends lower tones for negative semitones and higher tones for positive ones',async()=>{
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  let Processor;
  const context={AudioWorkletProcessor:class {},sampleRate:48000,registerProcessor:(_,ctor)=>Processor=ctor};
  runInNewContext(readFileSync('public/voice-fx-worklet.js','utf8'),context);
  function energyAt(samples,hz){
    let a=0,b=0;for(let i=0;i<samples.length;i++){const x=samples[i]*Math.sin(Math.PI*i/samples.length)**2;const p=2*Math.PI*hz*i/48000;a+=x*Math.cos(p);b+=x*Math.sin(p);}
    return a*a+b*b;
  }
  for(const semitones of [-12,12]){
    const p=new Processor(), samples=[];
    for(let n=0;n<48000;n+=128){
      const input=Float32Array.from({length:128},(_,i)=>0.1*Math.sin(2*Math.PI*200*(n+i)/48000));
      const output=new Float32Array(128);
      p.process([[input]],[[output]],{semitones:[semitones],gain:[1],clarity:[0]});
      if(n>8000)samples.push(...output);
    }
    const estimate=samples.reduce((acc,x,i)=>acc+(i>0&&samples[i-1]<=0&&x>0?1:0),0)*48000/samples.length;
    assert.ok(semitones<0?estimate<170:estimate>310,`estimated ${estimate} Hz`);
    const wanted=semitones<0?100:400;
    const near=Math.max(...Array.from({length:61},(_,i)=>energyAt(samples,wanted-30+i)));
    assert.ok(near>energyAt(samples,200)*10);
  }
});

test('ESL sends bgapi as its own verb and detects explicit job rejection', async () => {
  const commands=[];
  const server=net.createServer(socket=>{
    socket.on('error',()=>{});
    socket.write('Content-Type: auth/request\n\n');
    socket.on('data',chunk=>{
      const command=chunk.toString().trim();
      if(command.startsWith('auth ')) return socket.write('Content-Type: command/reply\nReply-Text: +OK accepted\n\n');
      commands.push(command);
      const reply=commands.length===1?'+OK Job-UUID: 11111111-1111-4111-8111-111111111111':'-ERR rejected';
      socket.end('Content-Type: command/reply\nReply-Text: '+reply+'\n\n');
    });
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const esl=new FreeSwitchESL({password:'dummy',port:server.address().port,timeoutMs:1000});
    assert.match(await esl.command('bgapi originate test'),/Job-UUID/);
    await assert.rejects(esl.command('bgapi originate test'),{code:'ESL_REJECTED'});
    assert.deepEqual(commands,['bgapi originate test','bgapi originate test']);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('gateway requires actual registration, not an UP ping or a REGISTER method',async()=>{
  for(const [response,expected] of [['State REGED\nStatus UP',true],['State REGED\nStatus DOWN',false],['State FAIL_WAIT\nStatus UP\nMethod REGISTER',false],['State TRYING',false]]){
    const provider=new FreeSwitchProvider({esl:{command:async()=>response}});
    assert.equal(await provider.gatewayRegistered('sipup_01'),expected);
  }
});

test('audio resumes after track unmute, survives a short disconnect and detaches on cleanup',async()=>{
  const {monitorCallAudio}=await import('../public/media-lifecycle.js');
  const track=Object.assign(new EventTarget(),{kind:'audio'});
  const pc=Object.assign(new EventTarget(),{iceConnectionState:'connected',getReceivers:()=>[{track}],getSenders:()=>[]});
  let plays=0, failures=0;
  const stop=monitorCallAudio(pc,{play:()=>plays++,fail:()=>failures++,graceMs:10});
  track.dispatchEvent(new Event('unmute'));assert.equal(plays,2);
  pc.iceConnectionState='disconnected';pc.dispatchEvent(new Event('iceconnectionstatechange'));
  pc.iceConnectionState='connected';pc.dispatchEvent(new Event('iceconnectionstatechange'));
  await new Promise(r=>setTimeout(r,25));assert.equal(failures,0);
  stop();const prior=plays;track.dispatchEvent(new Event('unmute'));assert.equal(plays,prior);
  pc.connectionState='failed';monitorCallAudio(pc,{play:()=>plays++,fail:()=>failures++});
  assert.equal(failures,1);
});

test('hangup immediately clears media and prevents a late invite from reopening capture',async()=>{
  const {allowCallInvite,detachPlayback}=await import('../public/media-lifecycle.js');
  const audio={srcObject:{},muted:true,pause(){this.paused=true;}};
  detachPlayback(audio);
  assert.equal(audio.srcObject,null);assert.equal(audio.paused,true);assert.equal(audio.muted,false);
  assert.equal(allowCallInvite({dialPending:true},null),true);
  assert.equal(allowCallInvite({}, {state:'connecting'}),true);
  assert.equal(allowCallInvite({ending:true}, {state:'ringing'}),false);
  assert.equal(allowCallInvite({dialPending:true}, {state:'review'}),false);
  assert.equal(allowCallInvite({}, {state:'connected'}),false);
});

test('worker skips new originations during an event outage and still recovers stale live calls',async()=>{
  const actions=[];
  const repo={nextQueuedCall:async()=>{throw Error('must not dial');},staleJobs:async()=>[],
    pool:{query:async()=>({rows:[{id:'stale',state:'ending',started_at:new Date(),max_seconds:60}]})},
    markReview:async id=>actions.push('review '+id),settleCall:async()=>actions.push('incorrect charge')};
  const provider={eventsReady:()=>false,hangup:async c=>actions.push('end '+c.id)};
  await new CallWorker({repo,provider,config:{callProvider:'freeswitch'}}).tick();
  assert.deepEqual(actions,['end stale','review stale']);
});

import {prepareVoice, setupClock} from '../public/media-lifecycle.js';
test('voice preparation overlaps mic and SIP but waits for both', async () => {
  const mic = Promise.withResolvers(), sip = Promise.withResolvers();
  const steps = [];
  const ready = prepareVoice(() => {steps.push('capture');return mic.promise;},
    () => {steps.push('register');return sip.promise;}, stage => steps.push(stage));
  assert.deepEqual(steps,['capture','register']);
  sip.resolve(); await Promise.resolve();
  assert.deepEqual(steps,['capture','register','SIP']);
  mic.resolve(); await ready;
  assert.equal(steps.at(-1),'Mic');
  await assert.rejects(prepareVoice(async()=>{},async()=>{throw Error('offline');},()=>{}), /offline/);
});
test('setup timing keeps the first observation of each stage', () => {
  let time=10;
  const clock=setupClock(()=>time);
  time=110; clock.mark('Mic'); time=310; clock.mark('Mic'); clock.mark('SIP');
  assert.equal(clock.summary(),'Mic 0.10s · SIP 0.30s');
});
test('worker wakes during an idle scan and dispatches independent devices without waiting', {timeout:3000}, async () => {
  const first=Promise.withResolvers(), second=Promise.withResolvers(), gate=Promise.withResolvers();
  const queue=[{id:1,carrier_device_id:'a'},{id:2,carrier_device_id:'a'},{id:3,carrier_device_id:'b'}];
  const claims=[];
  let initial=true;
  const repo={
    async nextQueuedCall(busy){
      if(initial){initial=false;await first.promise;return null;}
      return queue.find(c=>!busy.includes(c.carrier_device_id));
    },
    async claimJob(id){
      claims.push(id);queue.splice(queue.findIndex(c=>c.id===id),1);
      if(id===1)await gate.promise;
      if(id===3)second.resolve();
      return null;
    },
    staleJobs:async()=>[],pool:{query:async()=>({rows:[]})}
  };
  const worker=new CallWorker({repo,provider:{eventsReady:()=>true},config:{callProvider:'freeswitch',workerPollMs:60000}});
  worker.start();worker.wake();first.resolve();
  try { await second.promise;assert.deepEqual(claims,[1,3]); }
  finally {gate.resolve();await worker.stop();}
});

import { reconnectMic, monitorUplink, watchPackets } from '../public/media-lifecycle.js';
import { mediaAddress, trustedCandidates, relayConfig, callIce } from '../src/voice/network.mjs';

test('answer interruption retries once, ignores mute, recovers after stable input, stops at hangup', async()=>{
  let time=0, attempts=0, allowed=true, problem=true;
  const m=monitorUplink({now:()=>time,inspect:()=>({allowed,problem}),
    repair:async()=>{attempts++;},report:()=>{}});
  await m.tick(); time=1000; await m.tick(); assert.equal(attempts,0);
  time=2000; await m.tick(); time=6000; await m.tick(); assert.equal(attempts,1);
  problem=false; await m.tick(); time=12000; await m.tick();
  allowed=false; await m.tick(true); assert.equal(attempts,1);
  allowed=true; problem=true; await m.tick(); time+=2000; await m.tick();
  assert.equal(attempts,2);
  m.stop(); await m.tick(true); assert.equal(attempts,2);
});
test('outgoing mic replacement is silent until commit, respects concurrent mute and ends stale tracks',async()=>{
  for(const mode of ['ok','mute','hangup','reject']){
    const stream=mockStream(); let alive=true, enabled=true, commits=0;
    const attempt=reconnectMic({devices:{getUserMedia:async()=>stream},valid:()=>alive,enabled:()=>enabled,
      sender:{async replaceTrack(t){
        assert.equal(t.enabled,false);
        if(mode==='mute') enabled=false;
        if(mode==='hangup') alive=false;
        if(mode==='reject') throw Error('rejected');
      }},commit(){commits++;}});
    if(['ok','mute'].includes(mode)){
      await attempt; assert.equal(commits,1);assert.equal(stream.track.enabled,mode==='ok');
    }else{
      await assert.rejects(attempt);assert.equal(commits,0);assert.equal(stream.track.readyState,'ended');
    }
  }
});
test('packet monitor detects stalled directions and does not label silence as a mic fault',()=>{
  let t=0; const read=watchPackets(()=>t);
  assert.match(read({packetsIn:2,packetsOut:4}),/both/);
  t=6500;assert.match(read({packetsIn:20,packetsOut:4}),/outgoing/);
  t=13500;assert.match(read({packetsIn:20,packetsOut:50}),/incoming/);
  t=21000;assert.match(read({}),/No packet/);
  assert.match(read({},true),/Checking/);
});
test('media IP and private ICE rules reject placeholders and broad access',()=>{
  for(const ip of [undefined,'','127.0.0.1','203.0.113.10','10.1.1.1','224.0.0.1'])assert.throws(()=>mediaAddress(ip));
  assert.equal(mediaAddress('8.8.8.8'),'8.8.8.8');
  assert.equal(trustedCandidates(),'');
  assert.match(trustedCandidates('10.2.3.0/24'),/allow/);
  for(const c of ['0.0.0.0/0','10.0.0.0/8','192.168.1.2/24','169.254.1.2/32'])assert.throws(()=>trustedCandidates(c));
});
test('TURN relay credentials are scoped to the SIP identity and outlast the call cap',()=>{
  assert.throws(()=>relayConfig({},[],true));
  const secret='x'.repeat(48);
  const relay=relayConfig({TURN_HOST:'relay.test',TURN_SHARED_SECRET:secret},[],true);
  const config={relay,iceServers:[],maxCallSeconds:600};
  const [ice]=callIce(config,'u123',3600,0);
  assert.equal(ice.username,'4500:u123');assert.equal(ice.urls.length,3);
  assert.notEqual(ice.credential,callIce(config,'u456',3600,0)[0].credential);
  assert.ok(!JSON.stringify(ice).includes(secret));
});
test('a WebRTC session stuck without an ICE route times out instead of remaining connected indefinitely',async()=>{
  const {monitorCallAudio}=await import('../public/media-lifecycle.js');
  const pc=Object.assign(new EventTarget(),{iceConnectionState:'new',getReceivers:()=>[],getSenders:()=>[]});
  const failures=[];
  const stop=monitorCallAudio(pc,{play:()=>{},fail:e=>failures.push(e),setupMs:10});
  await new Promise(resolve=>setTimeout(resolve,30));stop();
  assert.deepEqual(failures,['Audio connection timed out']);
});
