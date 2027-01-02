import test from 'node:test';
import assert from 'node:assert/strict';
import { toPcm48k,pcmToFloat,playbackStart } from '../public/cloud-audio.js';
import { acceptWebSocket } from '../src/video-ws.mjs';
import { EventEmitter } from 'node:events';
import { createVastManager } from '../src/vast.mjs';
import { loadConfig } from '../src/config.mjs';
import { testConfig } from './helpers.mjs';

test('genuine microphone PCM: little endian, clipping, resample and contiguous playout',()=>{
 const samples=new Float32Array([1,-1,0,.5]);const raw=toPcm48k(samples,48000);
 assert.equal(raw.byteLength,8);
 assert.deepEqual([...new Int16Array(raw)],[32767,-32767,0,16384]);
 assert.equal(toPcm48k(new Float32Array(441),44100).byteLength,960);
 assert.equal(pcmToFloat(raw).length,4);
 assert.equal(playbackStart(1,1.08,.02),1.08);
 assert.equal(playbackStart(1,1.5,.02),null);
});
class Socket extends EventEmitter {
 constructor(){super();this.output=[];this.destroyed=false;this.writableLength=0;}
 write(bytes){this.output.push(Buffer.from(bytes));return true;}
 end(bytes){if(bytes)this.write(bytes);this.destroyed=true;this.emit('close');}
 destroy(){this.destroyed=true;this.emit('close');}
}
const req={method:'GET',headers:{upgrade:'websocket',connection:'Upgrade','sec-websocket-version':'13','sec-websocket-key':Buffer.alloc(16,7).toString('base64')}};
function masked(op,body,fin=true){
 const data=Buffer.from(body),mask=Buffer.from([1,2,3,4]);
 assert.ok(data.length<126);
 return Buffer.concat([Buffer.from([(fin?128:0)|op,128|data.length]),mask,Buffer.from(data.map((b,i)=>b^mask[i%4]))]);
}
test('audio WebSocket supports fragmented masked messages, ping and clean close',()=>{
 const sock=new Socket(),ws=acceptWebSocket(req,sock),messages=[];
 ws.on('binary',p=>messages.push(p.toString()));ws.on('close',()=>messages.push('closed'));
 sock.emit('data',Buffer.concat([masked(2,'ab',false),masked(9,'ping'),masked(0,'cd')]));
 assert.deepEqual(messages,['abcd']);
 assert.equal(sock.output[1][0],0x8a);
 ws.close();assert.equal(ws.closed,true);assert.equal(sock.output.at(-1)[0],0x88);assert.deepEqual(messages,['abcd','closed']);
});
test('audio WebSocket rejects malformed handshake, unmasked frame and declared oversized frame',()=>{
 const bad=new Socket();assert.equal(acceptWebSocket({...req,headers:{}},bad),null);
 const a=new Socket();const wa=acceptWebSocket(req,a);a.emit('data',Buffer.from([0x82,1,0]));assert.equal(wa.closed,true);
 const b=new Socket();const wb=acceptWebSocket(req,b);const header=Buffer.alloc(10);header[0]=0x82;header[1]=0xff;header.writeBigUInt64BE(100000000n,2);b.emit('data',header);assert.equal(wb.closed,true);
});
test('Vast failed stop never reports off, mocked network only',async()=>{
 const saved=globalThis.fetch;
 try{
   globalThis.fetch=async(_url,init)=>({ok:init.method==='GET',status:init.method==='GET'?200:500,json:async()=>init.method==='GET'?{actual_status:'running'}:{error:'test stop rejected'}});
   const manager=createVastManager({apiKey:'fake',instanceId:'fake'});
   assert.equal((await manager.status()).state,'online');
   const stopped=await manager.stop();
   assert.equal(stopped.state,'error');assert.equal(stopped.enabled,true);
 }finally{globalThis.fetch=saved;}
});
test('configuration rejects credential-bearing host URL, invalid price, shared meter token',()=>{
 for(const values of [{VIDEO_HOST_URL:'https://user:pass@example.com'}, {VIDEO_PRICE_MILLI_PER_MIN:'NaN'}, {VIDEO_AGENT_TOKEN:'test',VIDEO_CALL_METER_TOKEN:'test'}])assert.throws(()=>testConfig(values));
});
