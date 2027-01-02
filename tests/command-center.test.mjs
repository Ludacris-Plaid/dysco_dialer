import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {measureVoiceFrame,pitchVariation} from '../public/acoustic-metrics.js';
import {affordableTalkSeconds,callBudget,readCallNetwork,networkQuality} from '../public/call-insights.js';
import {dialingRegion,selectDialingPrefix} from '../public/dialing-regions.js';

const sine=(hz,amp=.1,n=2048,sr=48000)=>Float32Array.from({length:n},(_,i)=>amp*Math.sin(2*Math.PI*hz*i/sr));
test('IRIS uses real acoustic amplitude and pitch; silence is not a stress score',()=>{
  const silence=measureVoiceFrame(new Float32Array(2048),48000);
  assert.equal(silence.rms,0);assert.equal(silence.level,0);assert.equal(silence.pitch,null);
  const frame=measureVoiceFrame(sine(200),48000);
  assert.ok(Math.abs(frame.rms-.07071)<.002);
  assert.ok(Math.abs(frame.pitch-200)<=2);
  assert.ok(Math.abs(frame.dbfs+23.01)<.4);
  assert.equal(Object.hasOwn(frame,'stress'),false);
  assert.equal(measureVoiceFrame(sine(200,1),48000).clipping,true);
  assert.equal(measureVoiceFrame(new Float32Array([NaN]),48000),null);
});
test('pitch change is defined only for actual consecutive voiced estimates',()=>{
  assert.equal(pitchVariation(200,220),10);
  assert.equal(pitchVariation(null,220),null);
  assert.equal(pitchVariation(200,null),null);
});
test('wallet talk time uses existing ledger rounding and authorized call budget',()=>{
  assert.equal(affordableTalkSeconds(100000,50000),120);
  assert.equal(affordableTalkSeconds(833,50000),0);
  assert.equal(affordableTalkSeconds(834,50000),1);
  assert.equal(affordableTalkSeconds(Infinity,50000),Infinity);
  assert.deepEqual(callBudget({max_seconds:60,rate_milli_per_min:50000,started_at:'2026-01-01'},12),{elapsed:12,remaining:48,percent:20,charge:10000});
  assert.equal(callBudget({max_seconds:60,rate_milli_per_min:50000},20).charge,0);
});
test('network telemetry reports missing values as unavailable and selects the real candidate pair',()=>{
  const stats=new Map([
    ['in',{id:'in',type:'inbound-rtp',kind:'audio',packetsReceived:980,packetsLost:20,jitter:.008,codecId:'codec',transportId:'transport'}],
    ['out',{id:'out',type:'outbound-rtp',kind:'audio',packetsSent:1000}],
    ['transport',{id:'transport',type:'transport',selectedCandidatePairId:'right'}],
    ['wrong',{id:'wrong',type:'candidate-pair',state:'succeeded',currentRoundTripTime:.9}],
    ['right',{id:'right',type:'candidate-pair',state:'succeeded',currentRoundTripTime:.04}],
    ['codec',{id:'codec',type:'codec',mimeType:'audio/opus'}]]);
  assert.deepEqual(readCallNetwork(stats),{rttMs:40,jitterMs:8,lossPct:2,codec:'OPUS',packetsIn:980,packetsOut:1000});
  assert.equal(networkQuality(readCallNetwork(stats)).label,'Connection variable');
  const blank=readCallNetwork(new Map());
  assert.equal(blank.lossPct,null);assert.equal(blank.rttMs,null);
  assert.equal(networkQuality(blank).label,'Awaiting telemetry');
  assert.equal(networkQuality({rttMs:20,jitterMs:4,lossPct:0}).label,'Connection stable');
  assert.equal(networkQuality({rttMs:20,jitterMs:null,lossPct:null}).label,'Partial telemetry');
  assert.equal(networkQuality({rttMs:500,jitterMs:4,lossPct:0}).tone,'red');
  assert.equal(readCallNetwork([{id:'x',type:'inbound-rtp',kind:'audio',packetsReceived:0,packetsLost:0}]).lossPct,null);
});
test('international picker keeps shared country codes accurate and permits manual entry',()=>{
  assert.equal(dialingRegion('+12025550148').label,'Canada / US / NANP');
  assert.equal(dialingRegion('+442079460958').code,'+44');
  assert.equal(dialingRegion('+998123456789'),null);
  assert.equal(selectDialingPrefix('+'),'+' );
  assert.equal(selectDialingPrefix('+44'),'+44');
  assert.equal(selectDialingPrefix('+000'),null);
});
test('frontend exposes acoustic controls, no simulated stress readouts or transmitted acoustic values',()=>{
  const app=readFileSync('public/ghost/app.js','utf8');
  const scope=readFileSync('public/ghost/audio.js','utf8');
  assert.match(app,/IRIS · Remote voice analysis/);
  assert.doesNotMatch(app,/do not establish stress, emotions or truthfulness/);
  assert.doesNotMatch(app,/toggle-voice-indicators/);
  assert.match(app,/signalSnapshot=Object.fromEntries\(Object.entries\(m\).filter/);
  assert.doesNotMatch(app,/signalSnapshot\.energyPct/);
  assert.doesNotMatch(scope,/SIMULATED|90 \+ this\.score|stress score/);
  assert.match(scope,/this\.canMeasure/);
  assert.match(readFileSync('public/index.html','utf8'),/\/ghost\/command\.css/);
});

test('IRIS attaches only the local track, clears readings on pause/mute, and disconnects nodes',async()=>{
  const previous={document:globalThis.document,window:globalThis.window,requestAnimationFrame:globalThis.requestAnimationFrame,cancelAnimationFrame:globalThis.cancelAnimationFrame,AudioScope:globalThis.AudioScope};
  let sources=0,disconnected=0,closed=0;
  const node=()=>({connect(){},disconnect(){disconnected++;}});
  class Context {
    state='running';sampleRate=48000;destination={};
    async resume(){}
    async close(){closed++;}
    createMediaStreamSource(){sources++;return node();}
    createAnalyser(){return {...node(),fftSize:2048,frequencyBinCount:1024,getFloatTimeDomainData(buf){buf.set(sine(200,.1,buf.length));}};}
    createGain(){return {...node(),gain:{value:1}};}
  }
  globalThis.document={createElement(){return {getContext(){return {};}};}};
  globalThis.window={AudioContext:Context};
  globalThis.requestAnimationFrame=()=>1;globalThis.cancelAnimationFrame=()=>{};
  try{
    await import('../public/ghost/audio.js');
    const scope=new globalThis.AudioScope({getContext(){return {};}});
    const track={kind:'audio',enabled:true,muted:false,readyState:'live'};
    const local={getAudioTracks:()=>[track]};
    const remote={getAudioTracks(){throw new Error('remote audio must not be analyzed');}};
    scope.active=true;
    await scope.attachStreams(local,remote);
    scope.measure();
    assert.equal(sources,1);assert.ok(scope.reading.pitch>=198&&scope.reading.pitch<=202);
    scope.setAnalysisEnabled(false);scope.measure();assert.equal(scope.reading,null);
    scope.setAnalysisEnabled(true);scope.measure();assert.ok(scope.reading);
    scope.muted=true;scope.measure();assert.equal(scope.reading,null);
    scope.destroy();
    assert.equal(disconnected,3);assert.equal(closed,1);
  }finally{for(const [k,v] of Object.entries(previous)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
});
