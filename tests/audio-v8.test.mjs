import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { acquireMic, monitorCallAudio } from '../public/media-lifecycle.js';
import { cloneInput, fallbackAudio } from '../public/audio-v8.js';
test('December 18 codec orders for both directions',()=>{
  for (const [profile,order] of [['internal','OPUS,PCMU,PCMA'],['external','PCMA,PCMU,OPUS']]) {
    const xml=readFileSync('freeswitch/conf/sip_profiles/'+profile+'.xml.template','utf8');
    for (const dir of ['inbound','outbound']) assert.ok(xml.includes(dir+'-codec-prefs" value="'+order+'"'));
  }
});
test('capture preferences and constrained device fallback',async()=>{
  const calls=[];
  await acquireMic({}, {async getUserMedia({audio}) {
    calls.push(audio);
    if(calls.length===1) throw Object.assign(Error(),{name:'OverconstrainedError'});
    return {getAudioTracks:()=>[{readyState:'live'}]};
  }});
  assert.deepEqual(calls[1],{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1});
  assert.deepEqual(calls[0],{...calls[1],sampleRate:48000,sampleSize:16,latency:{ideal:0.02}});
});
test('SIP gets a separate track respecting hold',()=>{
  const track={readyState:'live',enabled:true,clone(){return {...this}}};
  const out=cloneInput({getAudioTracks:()=>[track]},false,Array);
  assert.equal(out[0][0].enabled,false);
  assert.equal(track.enabled,true);
});
test('supported receivers get 200ms, unavailable setters do not break audio',()=>{
  const a={track:{kind:'audio'},jitterBufferTarget:null};
  let played=false;
  const stop=monitorCallAudio({connectionState:'connected',getSenders:()=>[],getReceivers:()=>[a,{track:{kind:'audio'},set jitterBufferTarget(v){throw Error()}}]}, {play(){played=true}});
  stop(); assert.equal(a.jitterBufferTarget,200);assert.ok(played);
});
test('fallback silences HTML, routes once and cleans up',async()=>{
  let connections=0,blocked=true;
  class C {
    createMediaStreamSource(){return {connect(){},disconnect(){}}}
    createGain(){return {connect(){connections++},disconnect(){}}}
    async setSinkId(s){this.sink=s}
    async resume(){this.state='running'}
    async close(){this.state='closed'}
  }
  const audio={pause(){this.paused=true}};
  const result=fallbackAudio(audio,{},'headset',b=>blocked=b,C);
  await Promise.all([result.resume(),result.resume()]);
  assert.ok(audio.paused && audio.muted);assert.equal(result.ctx.sink,'headset');
  assert.equal(connections,1);assert.equal(blocked,false);
  result.close();await result.resume();assert.equal(result.ctx.state,'closed');
  assert.equal(fallbackAudio(audio,{},'headset',()=>{},class {}),null);
});
