// Remote Android agent: existing AVD + ADB + MJPEG, one isolated lease per host.
// No virtual face feed, testcard, voice conversion, or app verification automation.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { acceptWebSocket } from './video-ws.mjs';
import { CLOUD_APPS, CLOUD_LAUNCH_URL, secureHostUrl, jpegDimensions, orientedSize } from './cloud-android.mjs';
const env=process.env, run=promisify(execFile), log=(...a)=>console.log(new Date().toISOString(),...a);
const API_BASE=(env.DYSCO_API_BASE || '').replace(/\/$/,'');
const AGENT_TOKEN=env.VIDEO_AGENT_TOKEN || '';
const APP_ORIGIN=env.DYSCO_PUBLIC_ORIGIN || '';
const HOST_NAME=env.VIDEO_HOST_NAME || 'android-host';
const AVD_NAME=env.VIDEO_AVD_NAME || 'dysco';
const APK_DIR=env.VIDEO_APK_DIR || '/var/lib/dysco/official-apks';
const AGENT_PORT=Number(env.VIDEO_AGENT_PORT || 8800), AGENT_BIND=env.VIDEO_AGENT_BIND || '127.0.0.1';
const STREAM_FPS=Math.min(12,Math.max(2,Number(env.VIDEO_STREAM_FPS || 6))), STREAM_QUALITY=Number(env.VIDEO_STREAM_QUALITY || 5), STREAM_SCALE=String(Number(env.VIDEO_STREAM_WIDTH || 720));
const AUDIO_IN_DEV=env.VIDEO_AUDIO_IN_DEV || '', AUDIO_OUT_DEV=env.VIDEO_AUDIO_OUT_DEV || '';
const AUDIO_PULSE=env.VIDEO_AUDIO_PULSE==='true', PULSE_MIC_SINK=env.VIDEO_PULSE_MIC_SINK || 'dysco_mic', PULSE_SPEAKER_SOURCE=env.VIDEO_PULSE_SPEAKER_SOURCE || 'dysco_speaker.monitor';
if (!secureHostUrl(API_BASE,true) || !secureHostUrl(APP_ORIGIN,true) || !AGENT_TOKEN) throw new Error('DYSCO_API_BASE, DYSCO_PUBLIC_ORIGIN and VIDEO_AGENT_TOKEN required');
if (Number(env.VIDEO_SLOTS || 1)!==1) throw new Error('This isolated AVD agent requires VIDEO_SLOTS=1');
const slots=new Map();
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function api(path,body) {
  const res=await fetch(API_BASE+'/api/video/agent'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+AGENT_TOKEN},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw new Error('Dysco agent API '+res.status);
  return res.json();
}
function sh(cmd,args=[],opts={}) { return run(cmd,args,{timeout:opts.timeout || 30000,maxBuffer:opts.maxBuffer || 4*1024*1024,env:opts.env || process.env}).then(r=>r.stdout); }
function bg(cmd,args=[],opts={}) {
  const child=spawn(cmd,args,{stdio:['pipe','pipe','pipe'],env:opts.env||process.env,detached:!!opts.detached});
  child.on('error',e=>log(cmd,e.message)); child.stderr.on('data',d=>{if(opts.verbose)log(cmd,String(d).slice(0,200));});
  return child;
}
function adbFor(rec){return ['-s',rec.adbSerial];}
function adb(rec,args,opts={}){return sh('adb',[...adbFor(rec),...args],opts);}
function slotBySession(id){return [...slots.values()].find(r=>r.sessionId===id && r.state==='ready');}
function slotTokenOk(rec,url){
  const expected=Buffer.from(rec?.streamToken||''),provided=Buffer.from(url.searchParams.get('token')||'');
  return expected.length>0 && expected.length===provided.length && timingSafeEqual(expected,provided);
}
async function waitForAdb(rec) {
  for(let i=0;i<100 && !rec.cancelled;i++) {
    if(rec.bootError || rec.emulator.exitCode!==null || rec.emulator.signalCode) throw new Error('Android emulator exited during boot');
    try { if ((await adb(rec,['shell','getprop','sys.boot_completed'],{timeout:3000})).trim()==='1') return true; } catch {}
    await pause(1500);
  }
  return false;
}
async function bootAvd(rec) {
  // The base AVD must be dedicated to this agent. Wipe before every lease.
  // A directly attached, genuine host camera can be selected by the operator.
  const cam=env.VIDEO_PHYSICAL_HOST_CAMERA || 'none';
  if (cam !== 'none' && !/^webcam[0-9]+$/.test(cam)) throw new Error('Invalid physical camera selection');
  rec.camera=cam==='none'?'none':'physical-host';
  rec.adbSerial='emulator-5554';
  const devices=await sh('adb',['devices']);
  if (devices.split(/\r?\n/).some(line=>line.startsWith(rec.adbSerial+'\t'))) throw new Error('Dedicated emulator port already occupied; stop the old emulator first');
  const audioEnv={...env};
  if(AUDIO_PULSE){audioEnv.QEMU_AUDIO_DRV='pa'; audioEnv.QEMU_PA_SOURCE=env.VIDEO_PULSE_MIC_SOURCE || 'dysco_mic.monitor'; audioEnv.QEMU_PA_SINK=env.VIDEO_PULSE_SPEAKER_SINK || 'dysco_speaker';}
  else if(AUDIO_IN_DEV || AUDIO_OUT_DEV) {audioEnv.QEMU_AUDIO_DRV='alsa'; if(env.VIDEO_EMULATOR_DAC_DEV)audioEnv.QEMU_ALSA_DAC_DEV=env.VIDEO_EMULATOR_DAC_DEV; if(env.VIDEO_EMULATOR_ADC_DEV)audioEnv.QEMU_ALSA_ADC_DEV=env.VIDEO_EMULATOR_ADC_DEV;}
  if(rec.cancelled)return;
  rec.emulator=bg(env.EMULATOR_BIN || 'emulator',['-avd',AVD_NAME,'-no-window','-no-boot-anim','-no-snapshot','-wipe-data','-gpu',env.VIDEO_AVD_GPU || 'swiftshader_indirect','-camera-front',cam,'-camera-back','none','-port','5554'],{env:audioEnv,verbose:true,detached:true});
  rec.emulator.stdout.resume();
  rec.emulator.on('error',()=>{rec.bootError=true;});
}
async function officialApp(rec,app) {
  const packages=CLOUD_APPS[app]; if(!packages)throw new Error('Unsupported Android app');
  const installed=()=>adb(rec,['shell','pm','list','packages']);
  let listing=await installed();
  const has=pkg=>listing.split(/\r?\n/).some(line=>line.trim()==='package:'+pkg);
  for(const pkg of packages) {
    if(!packages.some(has)){
      const path=[join(APK_DIR,pkg+'.apk'),join(APK_DIR,app+'.apk')].find(existsSync);
      if(path){
        if(rec.cancelled)return;
        await adb(rec,['install',path],{timeout:180000});listing=await installed();
        if(!packages.some(has))throw new Error('Vendor APK package did not match selected app');
      }
    }
    if(has(pkg)){
      if(rec.cancelled)return;
      if(CLOUD_LAUNCH_URL[app])await adb(rec,['shell','am','start','-a','android.intent.action.VIEW','-d',CLOUD_LAUNCH_URL[app],'-p',pkg],{timeout:20000});
      else await adb(rec,['shell','monkey','-p',pkg,'-c','android.intent.category.LAUNCHER','1'],{timeout:20000});
      return;
    }
  }
  // Missing package is an actionable error, not a misleading ready state.
  throw new Error('Official '+app+' app missing. Install its vendor APK on the host.');
}
function startScreenStream(rec) {
  if (rec.capture) return;
  rec.clients = rec.clients || new Set();
  rec.lastFrame = rec.lastFrame || null;
  rec.frames = rec.frames || 0;
  rec.rawBytes = rec.rawBytes || 0;
  let frameBuf = Buffer.alloc(0);
  let running = true;
  let active = { h264: null, ff: null };
  const broadcast = (jpeg) => {
    if(rec.cancelled)return;
    const dimensions=jpegDimensions(jpeg);if(!dimensions)return;rec.frameDimensions=dimensions;
    rec.lastFrame = jpeg; rec.lastFrameAt=Date.now();
    rec.frames++;
    if (rec.frames === 1 || rec.frames % 100 === 0) log('screen frames', rec.slotId, rec.frames, jpeg.length);
    for (const res of rec.clients) {
      if (res.writableLength > 1024*1024) { res.destroy(); rec.clients.delete(res); continue; }
      if (res.writableEnded || res.destroyed) { rec.clients.delete(res); continue; }
      try {
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
        res.write(jpeg); res.write('\r\n');
      } catch { rec.clients.delete(res); }
    }
  };
  const parseMjpeg = (chunk) => {
    frameBuf = Buffer.concat([frameBuf, chunk]);
    for (;;) {
      const s0 = frameBuf.indexOf(Buffer.from([0xFF, 0xD8]));
      if (s0 < 0) { if (frameBuf.length > 2 * 1024 * 1024) frameBuf = Buffer.alloc(0); return; }
      const e0 = frameBuf.indexOf(Buffer.from([0xFF, 0xD9]), s0 + 2);
      if (e0 < 0) { if (frameBuf.length>4*1024*1024)frameBuf=Buffer.alloc(0);else if (s0 > 0) frameBuf = frameBuf.subarray(s0); return; }
      broadcast(frameBuf.subarray(s0, e0 + 2));
      frameBuf = frameBuf.subarray(e0 + 2);
    }
  };
  const killActive = () => {
    try { active.h264?.kill('SIGKILL'); } catch {}
    try { active.ff?.kill('SIGKILL'); } catch {}
    active = { h264: null, ff: null };
  };
  const tryScreenrecord = () => new Promise(resolve => {
    if (!running) return resolve(false);
    const sizeArgs = [];
    const h264 = bg('adb', [...adbFor(rec), 'exec-out', 'screenrecord', '--output-format=h264', '--time-limit', '170', ...sizeArgs, '-']);
    const ff = bg('ffmpeg', ['-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', '-vf', `scale=${STREAM_SCALE || '720'}:-2`, '-r', String(Math.floor(STREAM_FPS)), '-q:v', String(STREAM_QUALITY), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { verbose: true });
    active = { h264, ff };
    h264.stdout.pipe(ff.stdin);
    ff.stdin.on('error', () => {});
    h264.on('error', () => {}); h264.stderr.on('data', () => {});
    ff.on('error', () => {});
    ff.stdout.on('data', chunk => { rec.rawBytes += chunk.length; parseMjpeg(chunk); });
    const framesBefore = rec.frames;
    let done = false;
    let hardTimeout;
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(watchdog);clearTimeout(hardTimeout);frameBuf=Buffer.alloc(0);
      killActive();
      resolve(rec.frames > framesBefore);
    };
    // if the emulator refuses/queues screenrecord, fall back to screencap loop
    const watchdog = setTimeout(() => { if (running && rec.frames === framesBefore) finish(); }, 3000);
    h264.on('exit', finish); ff.on('exit', finish);
    h264.on('error',finish); ff.on('error',finish);
    hardTimeout=setTimeout(() => { if (!done) finish(); }, 172000);hardTimeout.unref();
  });
  const screencapLoop = async () => {
    const width = Number(String(env.VIDEO_STREAM_WIDTH || 720));
    const fps = Math.max(2, Math.min(12, Number(env.VIDEO_STREAM_FPS || 6)));
    const convert = png => new Promise(resolve => {
      const ff = spawn('ffmpeg', ['-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0',
        '-vf', `scale=${width}:-2`, '-q:v', String(STREAM_QUALITY), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(chunks.length ? Buffer.concat(chunks) : null); };
      ff.stdout.on('data', c => chunks.push(c));
      ff.stderr.on('data', () => {});
      ff.on('error', finish); ff.on('close', finish);
      ff.stdin.on('error',finish);
      try { ff.stdin.end(png); } catch { finish(); }
      setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} finish(); }, 4000);
    });
    log('screencap fallback', rec.slotId);
    let iterations = 0;
    while (running && slots.get(rec.slotId) === rec) {
      const t0 = Date.now();
      try {
        const r = await run('adb', [...adbFor(rec), 'exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
        const png = r && Buffer.isBuffer(r.stdout) ? r.stdout : null;
        if (png && png.length > 100) {
          const jpeg = await convert(png);
          if (jpeg && jpeg.length > 100) { rec.rawBytes += jpeg.length; broadcast(jpeg); }
        }
        iterations++;
        if (iterations === 1 || iterations % 10 === 0) log('screencap', rec.slotId, iterations, rec.rawBytes, Date.now() - t0 + 'ms');
      } catch (error) {
        iterations++;
        if (iterations === 1 || iterations % 10 === 0) log('screencap error', rec.slotId, iterations, error.message, Date.now() - t0 + 'ms');
      }
      const spent = Date.now() - t0;
      await new Promise(r => setTimeout(r, Math.max(0, 1000 / fps - spent)));
    }
    killActive();
  };
  rec.capture = { stop() { running = false; killActive(); } };
  (async () => {
    log('screen capture start', rec.slotId, rec.adbSerial);
    while (running && slots.get(rec.slotId) === rec) {
      const worked = await tryScreenrecord();
      if (!running || slots.get(rec.slotId) !== rec) break;
      if (!worked) { await screencapLoop(); break; }
      await new Promise(r => setTimeout(r, 150));
    }
  })().catch(error => log('screen capture error', rec.slotId, error.message));
}

function setupAudio(rec) {
  if (!AUDIO_PULSE && !AUDIO_IN_DEV && !AUDIO_OUT_DEV) return {};
  const audio = { sockets: new Set(), player: null, recorder: null, failed:false };
  const disconnected=()=>{audio.failed=true;for(const ws of audio.sockets){ws.sendText(JSON.stringify({type:'error',error:'Android host audio device disconnected'}));ws.close();}};
  if (AUDIO_PULSE || AUDIO_IN_DEV) {
    audio.player = AUDIO_PULSE
      ? bg('paplay', ['--raw', '--format=s16le', '--rate=48000', '--channels=1', `--device=${PULSE_MIC_SINK}`])
      : bg('aplay', ['-q', '-D', AUDIO_IN_DEV, '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw']);
    audio.player.on('error', disconnected);audio.player.on('exit', disconnected);
    audio.player.stdin.on('error', disconnected);
  }
  if (AUDIO_PULSE || AUDIO_OUT_DEV) {
    audio.recorder = AUDIO_PULSE
      ? bg('parec', ['--raw', '--format=s16le', '--rate=48000', '--channels=1', `--device=${PULSE_SPEAKER_SOURCE}`])
      : bg('arecord', ['-q', '-D', AUDIO_OUT_DEV, '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw']);
    audio.recorder.on('error', disconnected);audio.recorder.on('exit', disconnected);
    let remainder=Buffer.alloc(0);
    audio.recorder.stdout.on('data', chunk => {
      const pcm=Buffer.concat([remainder,chunk]);const end=pcm.length-(pcm.length%2);remainder=pcm.subarray(end);
      for(let start=0;start<end;start+=8192)for(const ws of audio.sockets)if(!ws.closed)ws.sendBinary(pcm.subarray(start,Math.min(end,start+8192)));
    });
  }
  return audio;
}

async function handleInput(rec, body) {
  if(rec.cancelled||rec.state!=='ready')throw new Error('Android lease closed');
  const type = String(body.type || '');
  const coords = type === 'tap' ? ['x','y'] : type === 'swipe' ? ['x1','y1','x2','y2'] : [];
  if (coords.some(k => !Number.isFinite(body[k]) || body[k]<0 || body[k]>1)) throw new Error('Invalid touch coordinates');
  if (type === 'tap') {
    const { w, h } = await screenSize(rec);
    const x = Math.max(0, Math.min(w - 1, Math.round(Number(body.x) * w)));
    const y = Math.max(0, Math.min(h - 1, Math.round(Number(body.y) * h)));
    await adb(rec, ['shell', 'input', 'tap', String(x), String(y)]);
  } else if (type === 'swipe') {
    const { w, h } = await screenSize(rec);
    const x1 = Math.min(w-1,Math.round(Number(body.x1)*w)),y1=Math.min(h-1,Math.round(Number(body.y1)*h));
    const x2 = Math.min(w-1,Math.round(Number(body.x2)*w)),y2=Math.min(h-1,Math.round(Number(body.y2)*h));
    await adb(rec, ['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(Math.min(1500, Math.max(50, Number(body.duration || 250))))]);
  } else if (type === 'key') {
    const map = { home: 'KEYCODE_HOME', back: 'KEYCODE_BACK', recents: 'KEYCODE_APP_SWITCH', enter: 'KEYCODE_ENTER', del: 'KEYCODE_DEL', power: 'KEYCODE_POWER', wake: 'KEYCODE_WAKEUP' };
    const key = map[String(body.key || '').toLowerCase()];
    if(!Object.hasOwn(map,String(body.key||'').toLowerCase()))throw new Error('Invalid Android key');
    await adb(rec, ['shell', 'input', 'keyevent', key]);
  } else if (type === 'text') {
    const text=String(body.text||'');
    if(!text || text.length>200 || !/^[\x20-\x7e]+$/.test(text) || text.includes('%s'))throw new Error('Use the Android keyboard for unsupported characters');
    // Explicit POSIX quoting ensures credentials are never parsed as shell syntax.
    const quoted="'"+text.replace(/ /g,'%s').replace(/'/g,"'\"'\"'")+"'";
    await adb(rec,['shell',"input text "+quoted]);
  } else { throw new Error('Unsupported input'); }
}

const sizeCache = new Map();
async function screenSize(rec) {
  let cached=sizeCache.get(rec.sessionId);
  if(!cached||Date.now()-cached.at>5000){
    const out=await adb(rec,['shell','wm','size'],{timeout:4000});
    const m=out.match(/Override size:\s*(\d+)x(\d+)/)||out.match(/Physical size:\s*(\d+)x(\d+)/);
    if(!m)throw new Error('Android display size unavailable');
    cached={w:Number(m[1]),h:Number(m[2]),at:Date.now()};sizeCache.set(rec.sessionId,cached);
  }
  const size=orientedSize(cached,rec.frameDimensions);
  if(!size||rec.cancelled)throw new Error('Android display unavailable');
  return size;
}


async function heartbeat(rec,state=rec.state,reason) {
  return api('/heartbeat',{sessionId:rec.sessionId,host:HOST_NAME,slot:rec.slotId,state,reason});
}
async function releaseSlot(rec,reason,failed=false){
  if(rec.cancelled)return;rec.cancelled=true;rec.state='ending';clearInterval(rec.timer);
  rec.capture?.stop();
  for(const res of rec.clients||[])res.end();
  for(const ws of rec.audio?.sockets||[])ws.close();
  for(const child of [rec.audio?.player,rec.audio?.recorder])try{child?.kill('SIGKILL');}catch{}
  // Do not expose/reclaim the slot until the emulator process has actually stopped.
  if(rec.emulator?.pid){
    try{await adb(rec,['emu','kill'],{timeout:5000});}catch{}
    try{process.kill(-rec.emulator.pid,'SIGKILL');}catch{}
    if(rec.emulator.exitCode===null && !rec.emulator.signalCode)await Promise.race([new Promise(r=>rec.emulator.once('exit',r)),pause(5000)]);
    if(rec.emulator.exitCode===null && !rec.emulator.signalCode){log('emulator did not exit; restart host agent manually');return;}
  }
  if(rec.provisioning)await rec.provisioning.catch(()=>{});
  sizeCache.delete(rec.sessionId);
  await heartbeat(rec,failed?'failed':'ended',reason).catch(()=>{});
  slots.delete(rec.slotId);
}
async function startSession(session){
  const rec={slotId:'slot-1',sessionId:session.id,streamToken:session.stream_token,state:'booting',clients:new Set(),lastContact:Date.now()};
  slots.set(rec.slotId,rec);
  let polling=false;
  rec.timer=setInterval(async()=>{
    if(polling||rec.cancelled)return; polling=true;
    try{
      const result=await heartbeat(rec);rec.lastContact=Date.now();
      if(['ended','failed'].includes(result.session?.state))await releaseSlot(rec,result.session.end_reason||'Lease ended');
      else if(rec.state==='ready' && (rec.emulator.exitCode!==null || rec.emulator.signalCode || Date.now()-rec.lastFrameAt>45000))await releaseSlot(rec,'Android screen disconnected',true);
    }catch{if(Date.now()-rec.lastContact>45000)await releaseSlot(rec,'Lost contact with API',true);}
    finally{polling=false;}
  },5000);
  rec.provisioning=(async()=>{
    await bootAvd(rec);
    if(rec.cancelled)return;
    if(!await waitForAdb(rec))throw new Error('Android boot timed out');
    if(rec.cancelled)return;
    await officialApp(rec,session.app);
    if(rec.cancelled)return;
    startScreenStream(rec);
    for(let i=0;i<40 && !rec.lastFrame && !rec.cancelled;i++)await pause(500);
    if(rec.cancelled)return;
    if(!rec.lastFrame)throw new Error('No Android screen frames received');
    rec.audio=setupAudio(rec);
    rec.state='ready';await heartbeat(rec);
  })();
  try {await rec.provisioning;}catch(e){log('Android session failed:',e.message);await releaseSlot(rec,e.message,true);}
}
function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
async function readRaw(req,max=65536){const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>max)throw new Error('Request too large');chunks.push(c);}return Buffer.concat(chunks);}
const server=http.createServer(async(req,res)=>{
  const origin=req.headers.origin;
  res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Vary','Origin');
  if(origin && origin!==APP_ORIGIN)return json(res,403,{error:'Origin not permitted'});
  if(origin===APP_ORIGIN)res.setHeader('Access-Control-Allow-Origin',origin);
  if(req.method==='OPTIONS'){res.writeHead(204,{'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'});return res.end();}
  try{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/health')return json(res,200,{ok:true,busy:slots.size>0});
    const m=url.pathname.match(/^\/(stream|input|status)\/([\w-]+)$/);
    if(!m)return json(res,404,{error:'Not found'});
    const rec=slotBySession(m[2]);if(!slotTokenOk(rec,url))return json(res,403,{error:'Forbidden'});
    if(m[1]==='status'&&req.method==='GET')return json(res,200,{state:rec.state,screen:'available',audio:audioAvailable(rec)?'available':'unavailable',camera:rec.camera||'none',browserCamera:false});
    if(m[1]==='input' && req.method==='POST'){await handleInput(rec,JSON.parse(String(await readRaw(req))));return json(res,200,{ok:true});}
    if(m[1]==='stream' && req.method==='GET'){
      res.writeHead(200,{'Content-Type':'multipart/x-mixed-replace; boundary=frame','Cache-Control':'no-store','X-Accel-Buffering':'no'});
      rec.clients.add(res);res.on('close',()=>rec.clients.delete(res));
      if(rec.lastFrame){res.write('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: '+rec.lastFrame.length+'\r\n\r\n');res.write(rec.lastFrame);res.write('\r\n');}
      return;
    }
    return json(res,405,{error:'Method not allowed'});
  }catch(e){if(!res.headersSent)json(res,400,{error:e.message});else res.end();}
});
function audioAvailable(rec){return !!(rec.audio?.player?.pid&&rec.audio?.recorder?.pid&&!rec.audio.failed&&rec.audio.player.exitCode===null&&rec.audio.recorder.exitCode===null);}
server.on('upgrade',(req,socket,head)=>{
  const u=new URL(req.url,'http://localhost'),m=u.pathname.match(/^\/audio\/([\w-]+)$/);
  const rec=m && slotBySession(m[1]);
  if(req.headers.origin!==APP_ORIGIN || !slotTokenOk(rec,u) || !rec.audio?.sockets || rec.audio.sockets.size){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
  const ws=acceptWebSocket(req,socket,head);if(!ws)return;
  if(!audioAvailable(rec)){ws.sendText(JSON.stringify({type:'error',error:'Host audio not configured'}));ws.close();return;}
  rec.audio.sockets.add(ws);
  ws.on('binary',data=>{if(rec.state==='ready' && audioAvailable(rec) && data.length>0 && data.length%2===0 && data.length<=16384 && rec.audio.player.stdin?.writable && rec.audio.player.stdin.writableLength<16384)rec.audio.player.stdin.write(data);});
  ws.on('close',()=>rec.audio.sockets.delete(ws));ws.sendText('{"type":"ready"}');
});
server.listen(AGENT_PORT,AGENT_BIND,()=>log('Android remote agent listening'));
(async()=>{for(;;){try{
  if(!slots.size){const {session}=await api('/claim',{slot:'slot-1',host:HOST_NAME,protocol:'android-remote-v1'});if(session)startSession(session).catch(e=>log('session error',e.message));}
}catch(e){log('Claim failed:',e.message);}await pause(2000);}})();
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,async()=>{for(const rec of slots.values())await releaseSlot(rec,'Host shutdown');server.close(()=>process.exit(0));setTimeout(()=>process.exit(1),3000).unref();});
