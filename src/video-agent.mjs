// Cloud Android video-call host agent.
// Runs on a KVM-capable GPU host. Claims video sessions from the Dysco API,
// boots an Android instance per slot (AVD preferred: webcam + audio support;
// redroid fallback), streams the screen as MJPEG, forwards touch/keyboard
// input, bridges two-way PCM audio to ALSA loopback devices, and feeds a
// DeepFaceLive/lab frame source into v4l2loopback as the Android camera.
//
// Zero npm dependencies: Node 22 http + child_process + the local video-ws helper.

import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acceptWebSocket } from './video-ws.mjs';

const run = promisify(execFile);
const env = process.env;
const log = (...args) => console.log(new Date().toISOString(), ...args);

const API_BASE = (env.DYSCO_API_BASE || 'https://148.116.71.38.nip.io').replace(/\/$/, '');
const AGENT_TOKEN = env.VIDEO_AGENT_TOKEN || '';
const HOST_NAME = env.VIDEO_HOST_NAME || `gpu-${Math.random().toString(36).slice(2, 8)}`;
const SLOTS = Math.max(1, Number(env.VIDEO_SLOTS || 2));
const AGENT_PORT = Number(env.VIDEO_AGENT_PORT || 8800);
const AGENT_BIND = env.VIDEO_AGENT_BIND || '0.0.0.0';
const POLL_MS = Math.max(1000, Number(env.VIDEO_AGENT_POLL_MS || 2000));
const HEARTBEAT_MS = Math.max(2000, Number(env.VIDEO_HEARTBEAT_MS || 5000));
const MODE = env.VIDEO_ANDROID_MODE || 'avd';           // avd | redroid
const AVD_NAME = env.VIDEO_AVD_NAME || 'dysco';
const AVD_BASE_DIR = env.VIDEO_AVD_HOME || join(env.HOME || '/root', '.android', 'avd');
const PROFILE_DIR = env.VIDEO_PROFILE_DIR || '/var/lib/dysco/profiles';
const PERSIST_PROFILES = env.VIDEO_PERSIST_PROFILES !== 'false';
const ADB_BASE_PORT = Number(env.VIDEO_ADB_PORT_BASE || 5555);
const ADB_POLL_MS = Number(env.VIDEO_ADB_POLL_MS || 500);
const STREAM_FPS = Math.max(4, Number(env.VIDEO_STREAM_FPS || 12));
const STREAM_QUALITY = Number(env.VIDEO_STREAM_QUALITY || 5);
const STREAM_SCALE = env.VIDEO_STREAM_SCALE || '';        // e.g. 720:
const CAMERA_DEVICE_BASE = Number(env.VIDEO_CAMERA_DEVICE_INDEX || 10);
const CAMERA_TEST = env.VIDEO_CAMERA_TEST !== 'false';     // test card until real frames arrive
const AUDIO_IN_DEV = env.VIDEO_AUDIO_IN_DEV || '';         // host playback -> emulator mic
const AUDIO_OUT_DEV = env.VIDEO_AUDIO_OUT_DEV || '';       // emulator output -> host capture
const AUDIO_PULSE = env.VIDEO_AUDIO_PULSE === 'true';
const PULSE_MIC_SINK = env.VIDEO_PULSE_MIC_SINK || 'dysco_mic';
const PULSE_SPEAKER_SOURCE = env.VIDEO_PULSE_SPEAKER_SOURCE || 'dysco_speaker.monitor';
const REDROID_IMAGE = env.VIDEO_ANDROID_IMAGE || 'redroid/redroid:14.0.0-latest';
const DEEPFACE_WS = env.DEEPFACE_WS_URL || '';
const APK_DIR = env.VIDEO_APK_DIR || '/home/ubuntu/apks';
const BROWSER_PKG = env.VIDEO_BROWSER_PACKAGE || 'com.android.chrome';
const FACE_ENGINE_URL = (env.FACE_ENGINE_URL || '').replace(/\/$/, '');

async function api(path, body) {
  const res = await fetch(`${API_BASE}/api/video/agent${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AGENT_TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!res.ok) throw new Error(`agent api ${path} ${res.status}`);
  return res.json();
}

function sh(cmd, args = [], opts = {}) {
  return run(cmd, args, { timeout: opts.timeout || 30000, maxBuffer: opts.maxBuffer || 4 * 1024 * 1024, env: opts.env || process.env })
    .then(r => r.stdout);
}
function bg(cmd, args = [], opts = {}) {
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: opts.env || process.env, detached: Boolean(opts.detached) });
  child.stderr.on('data', d => { if (opts.verbose) log(`[${cmd}]`, String(d).trim().slice(0, 240)); });
  return child;
}

// slotId -> record
const slots = new Map();
function freeSlotId() {
  for (let i = 0; i < SLOTS; i++) { const id = `slot-${i + 1}`; if (!slots.has(id)) return id; }
  return null;
}
function slotBySession(id) {
  for (const rec of slots.values()) if (rec.sessionId === id) return rec;
  return null;
}
function slotTokenOk(rec, url) {
  return Boolean(rec) && url.searchParams.get('token') === rec.streamToken;
}

function adbFor(rec) { return ['-s', rec.adbSerial || `127.0.0.1:${rec.adbPort}`]; }
async function adb(rec, args, opts = {}) {
  return sh('adb', [...adbFor(rec), ...args], opts);
}

async function waitForAdb(rec, timeoutMs = 90000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      let state = '';
      try { state = (await sh('adb', ['-s', rec.adbSerial || `127.0.0.1:${rec.adbPort}`, 'get-state'], { timeout: 4000 })).trim(); } catch {}
      if (state !== 'device' && rec.adbSerial) {
        await sh('adb', ['connect', `127.0.0.1:${rec.adbPort}`], { timeout: 4000 }).catch(() => {});
        state = (await sh('adb', ['-s', rec.adbSerial, 'get-state'], { timeout: 4000 }).catch(() => ({ stdout: '' }))).stdout?.trim?.() || '';
      }
      if (state === 'device') {
        const boot = (await adb(rec, ['shell', 'getprop', 'sys.boot_completed'], { timeout: 4000 })).trim();
        if (boot === '1') return true;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

async function bootAvd(rec, session) {
  const idx = Number(rec.slotId.replace('slot-', '')) - 1;
  const port = 5554 + idx * 2;
  rec.adbPort = port + 1;
  rec.consolePort = port;
  let dataArgs = [];
  if (PERSIST_PROFILES && session.tenant_id) {
    try {
      mkdirSync(PROFILE_DIR, { recursive: true });
      const profile = join(PROFILE_DIR, String(session.tenant_id).replace(/[^a-zA-Z0-9_-]/g, ''));
      mkdirSync(profile, { recursive: true });
      const userdata = join(profile, 'userdata-qemu.img');
      const base = join(AVD_BASE_DIR, `${AVD_NAME}.avd`, 'userdata-qemu.img');
      if (!existsSync(userdata) && existsSync(base)) {
        try { await sh('cp', ['--reflink=auto', '--sparse=always', base, userdata], { timeout: 120000 }); }
        catch { copyFileSync(base, userdata); }
      }
      if (existsSync(userdata)) dataArgs = ['-data', userdata];
      rec.profileDir = profile;
    } catch (error) { log('profile setup failed (continuing ephemeral)', error.message); }
  }
  const useRear = (session.preset?.camera || session.camera || 'front') === 'back';
  const webcam = env.VIDEO_AVD_WEBCAM || 'webcam0';
  const camBack = env.VIDEO_AVD_CAMERA_BACK || (useRear ? webcam : 'emulated');
  const camFront = env.VIDEO_AVD_CAMERA_FRONT || (useRear ? 'emulated' : webcam);
  const args = [
    '-avd', AVD_NAME, '-no-window', '-no-boot-anim', '-no-snapshot-save',
    '-gpu', env.VIDEO_AVD_GPU || 'swiftshader_indirect',
    '-audio', env.VIDEO_AVD_AUDIO || 'pulseaudio',
    '-allow-host-audio',
    '-camera-back', camBack,
    '-camera-front', camFront,
    '-port', String(port),
    ...dataArgs,
    ...(env.VIDEO_AVD_EXTRA_ARGS ? env.VIDEO_AVD_EXTRA_ARGS.split(/\s+/).filter(Boolean) : [])
  ];
  const audioEnv = { ...process.env };
  if (AUDIO_PULSE) {
    if (env.PULSE_SERVER) audioEnv.PULSE_SERVER = env.PULSE_SERVER;
    if (env.XDG_RUNTIME_DIR) audioEnv.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR;
    audioEnv.QEMU_PA_SERVER = env.QEMU_PA_SERVER || env.PULSE_SERVER || 'unix:/tmp/pulse-ubuntu/pulse/native';
    audioEnv.QEMU_PA_SINK = env.VIDEO_PULSE_SPEAKER_SINK || 'dysco_speaker';
    audioEnv.QEMU_PA_SOURCE = env.VIDEO_PULSE_MIC_SOURCE || 'dysco_mic.monitor';
  } else if (AUDIO_IN_DEV || AUDIO_OUT_DEV) {
    audioEnv.QEMU_AUDIO_DRV = 'alsa';
    const qemuDac = env.VIDEO_EMULATOR_DAC_DEV || AUDIO_OUT_DEV;
    const qemuAdc = env.VIDEO_EMULATOR_ADC_DEV || AUDIO_IN_DEV;
    if (qemuDac) audioEnv.QEMU_ALSA_DAC_DEV = qemuDac;
    if (qemuAdc) audioEnv.QEMU_ALSA_ADC_DEV = qemuAdc;
  }
  rec.adbSerial = `emulator-${port}`;
  try { await sh('adb', ['start-server'], { timeout: 10000 }); } catch {}
  // v4l2loopback advertises capture caps only while a writer is feeding it;
  // start the testcard before the emulator boots so webcam0 enumerates.
  if (CAMERA_TEST) await startCameraTest(rec);
  rec.emulator = bg(env.EMULATOR_BIN || 'emulator', args, { env: audioEnv, verbose: true, detached: true });
  log('avd boot', rec.slotId, 'port', port, 'serial', rec.adbSerial, 'session', session.id);
}

async function bootRedroid(rec, session) {
  const idx = Number(rec.slotId.replace('slot-', '')) - 1;
  rec.adbPort = ADB_BASE_PORT + idx;
  rec.container = `dysco-android-${rec.slotId}-${session.id.slice(0, 8)}`;
  const cameraDev = `/dev/video${CAMERA_DEVICE_BASE + idx}`;
  await sh('docker', ['run', '-d', '--name', rec.container, '--privileged',
    '-p', `${rec.adbPort}:5555`,
    '-v', `${cameraDev}:/dev/video0`,
    '--add-host=host.docker.internal:host-gateway',
    '-e', `SESSION_ID=${session.id}`, '-e', `CAMERA_LABEL=DyscoCam-${rec.slotId}`,
    REDROID_IMAGE]);
  await sh('adb', ['connect', `127.0.0.1:${rec.adbPort}`], { timeout: 10000 }).catch(() => {});
  log('redroid boot', rec.slotId, 'adb', rec.adbPort, 'session', session.id);
}

async function cameraDevice(rec) {
  const idx = Number(rec.slotId.replace('slot-', '')) - 1;
  return `/dev/video${CAMERA_DEVICE_BASE + idx}`;
}

async function startCameraTest(rec) {
  const dev = await cameraDevice(rec);
  if (!existsSync(dev)) return;
  try {
    rec.cameraTest = bg('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc2=size=640x480:rate=12`, '-vf', 'format=yuv420p', '-f', 'v4l2', dev]);
    rec.cameraTest.on('error', () => {});
  } catch {}
}

async function feedCamera(rec, jpeg) {
  const dev = await cameraDevice(rec);
  if (!existsSync(dev)) return false;
  if (!rec.cameraProc || rec.cameraProc.killed) {
    if (rec.cameraTest) { try { rec.cameraTest.kill('SIGKILL'); } catch {} rec.cameraTest = null; }
    rec.cameraProc = bg('ffmpeg', ['-loglevel', 'error', '-f', 'mjpeg', '-i', '-', '-vf', 'fps=25,format=yuv420p', '-f', 'v4l2', dev]);
    rec.cameraProc.on('exit', () => { rec.cameraProc = null; });
  }
  try { rec.cameraProc.stdin.write(jpeg); return true; } catch { return false; }
}

// ---------- MJPEG screen streaming ----------
// Primary: adb screenrecord h264 -> ffmpeg -> MJPEG (smooth real-time).
// Fallback: adb screencap PNG loop -> ffmpeg -> MJPEG (works on any emulator).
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
    rec.lastFrame = jpeg;
    rec.frames++;
    if (rec.frames === 1 || rec.frames % 100 === 0) log('screen frames', rec.slotId, rec.frames, jpeg.length);
    for (const res of rec.clients) {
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
      if (e0 < 0) { if (s0 > 0) frameBuf = frameBuf.subarray(s0); return; }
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
    const sizeArgs = STREAM_SCALE ? ['--size', STREAM_SCALE] : [];
    const h264 = bg('adb', [...adbFor(rec), 'exec-out', 'screenrecord', '--output-format=h264', '--time-limit', '170', ...sizeArgs, '-']);
    const ff = bg('ffmpeg', ['-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', '-vf', `scale=${STREAM_SCALE || '720'}:-2`, '-r', String(Math.floor(STREAM_FPS)), '-q:v', String(STREAM_QUALITY), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { verbose: true });
    active = { h264, ff };
    h264.stdout.pipe(ff.stdin);
    h264.on('error', () => {}); h264.stderr.on('data', () => {});
    ff.on('error', () => {});
    ff.stdout.on('data', chunk => { rec.rawBytes += chunk.length; parseMjpeg(chunk); });
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(watchdog);
      killActive();
      resolve(rec.frames > 0);
    };
    // if the emulator refuses/queues screenrecord, fall back to screencap loop
    const watchdog = setTimeout(() => { if (running && rec.frames === 0) finish(); }, 3000);
    h264.on('exit', finish); ff.on('exit', finish);
    setTimeout(() => { if (!done) { try { h264.kill('SIGKILL'); } catch {} } }, 172000);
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

// ---------- audio bridge ----------
function startVoiceConverter(rec) {
  const template = env.VOICE_CONVERT_CMD || '';
  if (!template) return null;
  const model = rec.voiceRef || '';
  const pitch = String(rec.voicePitchHz || 120);
  const parts = template.replaceAll('{model}', model).replaceAll('{pitch}', pitch).split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  try {
    // Contract: converter reads raw PCM16 48 kHz mono on stdin and writes
    // converted raw PCM16 48 kHz mono to stdout (RVC v2 / Seed-VC / lab wrapper).
    const proc = bg(parts[0], parts.slice(1));
    proc.on('error', error => log('voice converter error', error.message));
    proc.on('exit', () => { if (rec.voiceProc === proc) rec.voiceProc = null; });
    log('voice converter started', rec.slotId, rec.voiceRef || 'default');
    return proc;
  } catch (error) { log('voice converter spawn failed', error.message); return null; }
}

function setupAudio(rec) {
  if (!AUDIO_PULSE && !AUDIO_IN_DEV && !AUDIO_OUT_DEV) return {};
  const audio = { sockets: new Set(), player: null, recorder: null };
  if (AUDIO_PULSE || AUDIO_IN_DEV) {
    audio.player = AUDIO_PULSE
      ? bg('paplay', ['--raw', '--format=s16le', '--rate=48000', '--channels=1', `--device=${PULSE_MIC_SINK}`])
      : bg('aplay', ['-q', '-D', AUDIO_IN_DEV, '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw']);
    audio.player.on('error', () => {});
    if (rec.voiceRef !== undefined || env.VOICE_CONVERT_CMD) {
      rec.voiceProc = startVoiceConverter(rec);
      if (rec.voiceProc) {
        rec.voiceProc.stdout.on('data', chunk => { if (audio.player && !audio.player.killed) { try { audio.player.stdin.write(chunk); } catch {} } });
        rec.voiceProc.stdin.on('error', () => {});
      }
    }
  }
  if (AUDIO_PULSE || AUDIO_OUT_DEV) {
    audio.recorder = AUDIO_PULSE
      ? bg('parec', ['--raw', '--format=s16le', '--rate=48000', '--channels=1', `--device=${PULSE_SPEAKER_SOURCE}`])
      : bg('arecord', ['-q', '-D', AUDIO_OUT_DEV, '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw']);
    audio.recorder.on('error', () => {});
    audio.recorder.stdout.on('data', chunk => {
      for (const ws of audio.sockets) { if (!ws.closed) ws.sendBinary(chunk); }
    });
  }
  return audio;
}

// ---------- deepfake face relay ----------
async function startFaceEngine(rec, session) {
  if (!FACE_ENGINE_URL) return;
  const asset = session.face_asset || null;
  const filePath = asset?.path || (session.face_ref && existsSync(session.face_ref) ? session.face_ref : '');
  if (!filePath || !existsSync(filePath)) return;
  try {
    const imageBase64 = readFileSync(filePath).toString('base64');
    const cameraUrl = `${API_BASE}/vh/camera/${session.id}?token=${encodeURIComponent(session.stream_token)}`;
    const res = await fetch(`${FACE_ENGINE_URL}/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, imageBase64, cameraUrl, mime: asset?.mime || 'image/jpeg' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { log('face engine start failed', session.id, data.error || res.status); return; }
    rec.faceEngineActive = true;
    log('face engine started', rec.slotId, session.id, asset?.label || '');
  } catch (error) { log('face engine error', error.message); }
}
async function stopFaceEngine(rec) {
  if (!FACE_ENGINE_URL || !rec?.faceEngineActive) return;
  try {
    await fetch(`${FACE_ENGINE_URL}/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: rec.sessionId }) });
  } catch {}
  rec.faceEngineActive = false;
}

// ---------- slot lifecycle ----------
async function installedPackages(rec) {
  try {
    const out = await adb(rec, ['shell', 'pm', 'list', 'packages'], { timeout: 8000 });
    return new Set(String(out || '').split(/\s+/).map(line => line.replace(/^package:/, '').trim()).filter(Boolean));
  } catch { return new Set(); }
}

async function ensureApk(rec, pkg, presetKey = '') {
  const installed = rec._installed || (rec._installed = await installedPackages(rec));
  if (installed.has(pkg) && pkg !== 'com.dysco.lens') return true;
  const candidates = [
    join(APK_DIR, `${pkg}.apk`),
    ...(presetKey ? [join(APK_DIR, `${presetKey}.apk`)] : [])
  ].filter(existsSync);
  if (!candidates.length) return false;
  try {
    await sh('adb', [...adbFor(rec), 'install', '-r', '-g', candidates[0]], { timeout: 180000 });
    rec._installed = await installedPackages(rec);
    const ok = rec._installed.has(pkg);
    log('apk installed', rec.slotId, pkg, candidates[0], ok ? 'ok' : 'not visible');
    return ok;
  } catch (error) {
    log('apk install failed', rec.slotId, pkg, error.message);
    return false;
  }
}

async function configureDevice(rec) {
  for (const [k, v] of [['window_animation_scale', '0'], ['transition_animation_scale', '0'], ['animator_duration_scale', '0']]) {
    await adb(rec, ['shell', 'settings', 'put', 'global', k, v], { timeout: 4000 }).catch(() => {});
  }
  for (const perm of ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS']) {
    await adb(rec, ['shell', 'pm', 'grant', BROWSER_PKG, perm], { timeout: 4000 }).catch(() => {});
  }
  await adb(rec, ['shell', 'cmd', 'role', 'add-role-holder', 'android.app.role.BROWSER', BROWSER_PKG], { timeout: 4000 }).catch(() => {});
  try {
    await adb(rec, ['shell', "echo 'chrome --disable-fre --no-first-run --no-default-browser-check --disable-signin-promo --disable-search-engine-choice-screen --disable-features=Translate' > /data/local/tmp/chrome-command-line"], { timeout: 4000 });
  } catch {}
}

async function applyPreset(rec, preset) {
  if (!preset) return;
  const packages = [preset.package, ...(preset.alt_packages || [])].filter(Boolean);
  for (const pkg of packages) await ensureApk(rec, pkg, preset.key);
  const installed = rec._installed || await installedPackages(rec);
  let launched = null;
  for (const pkg of packages) {
    if (!installed.has(pkg)) continue;
    for (const perm of ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS']) {
      await adb(rec, ['shell', 'pm', 'grant', pkg, perm], { timeout: 4000 }).catch(() => {});
    }
    try {
      if (preset.activity) await adb(rec, ['shell', 'am', 'start', '-n', `${pkg}/${preset.activity}`], { timeout: 6000 });
      else await adb(rec, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], { timeout: 6000 });
      launched = pkg;
      break;
    } catch (error) { log('preset launch failed', rec.slotId, pkg, error.message); }
  }
  if (!launched && preset.url) {
    try {
      await adb(rec, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', preset.url], { timeout: 6000 });
      launched = 'url';
    } catch {}
  } else if (launched && preset.url) {
    try {
      await adb(rec, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', preset.url], { timeout: 6000 });
    } catch {}
  }
  rec.presetLaunched = launched;
  log('preset applied', rec.slotId, preset.key, launched || 'not installed');
}

async function startSession(slotId, session) {
  const rec = {
    slotId, sessionId: session.id, tenantId: session.tenant_id || null, streamToken: session.stream_token,
    app: session.app, preset: session.preset || null,
    faceLabel: session.face_label || null, voiceRef: session.voice_ref || null,
    voicePitchHz: session.voice_pitch_hz || null,
    voiceLabel: session.voice_model_label || null, state: 'booting', pairedAccount: null,
    cameraFrames: 0
  };
  slots.set(slotId, rec);
  try {
    if (MODE === 'redroid') await bootRedroid(rec, session);
    else await bootAvd(rec, session);
    await startFaceEngine(rec, session);
    const online = await waitForAdb(rec);
    if (!online) throw new Error('Android did not finish booting');
    try { await adb(rec, ['shell', 'wm', 'dismiss-keyguard']); } catch {}
    try { await adb(rec, ['shell', 'settings', 'put', 'global', 'auto_time', '1']); } catch {}
    try { await adb(rec, ['shell', 'svc', 'power', 'stayon', 'true']); } catch {}
    try { await adb(rec, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']); } catch {}
    await configureDevice(rec).catch(error => log('device config error', error.message));
    await applyPreset(rec, rec.preset).catch(error => log('preset error', error.message));
    rec.state = 'pairing';
    rec.audio = setupAudio(rec);
    if (CAMERA_TEST && !rec.cameraTest && !rec.cameraProc) await startCameraTest(rec);
    startScreenStream(rec);
    if (rec.cameraProc) rec.cameraProc.stdin.on('error', () => {});
    rec.heartbeat = setInterval(() => {
      if (!slots.has(slotId)) return;
      api('/heartbeat', { sessionId: rec.sessionId, state: rec.state, pairedAccount: rec.pairedAccount })
        .then(result => {
          if (result?.session && ['ended', 'failed'].includes(result.session.state)) releaseSlot(slotId, result.session.end_reason || 'server ended').catch(() => {});
        })
        .catch(() => {});
    }, HEARTBEAT_MS);
    await api('/heartbeat', { sessionId: rec.sessionId, state: 'pairing' });
    log('slot ready', slotId, 'session', session.id);
  } catch (error) {
    log('boot failed', slotId, error.message);
    rec.state = 'failed';
    await releaseSlot(slotId, 'boot failed').catch(() => {});
  }
}

async function releaseSlot(slotId, reason = 'ended') {
  const rec = slots.get(slotId);
  if (!rec) return;
  slots.delete(slotId);
  rec.state = 'ending';
  clearInterval(rec.heartbeat);
  await stopFaceEngine(rec).catch(() => {});
  try { rec.capture?.stop(); } catch {}
  for (const res of rec.clients || []) { try { res.end(); } catch {} }
  try { rec.cameraProc?.kill('SIGKILL'); } catch {}
  try { rec.cameraTest?.kill('SIGKILL'); } catch {}
  try { await adb(rec, ['shell', 'pkill', '-f', 'screenrecord'], { timeout: 3000 }); } catch {}
  try { await adb(rec, ['emu', 'kill'], { timeout: 5000 }); } catch {}
  try { rec.emulator?.kill('SIGKILL'); } catch {}
  if (rec.emulator?.pid) { try { process.kill(-rec.emulator.pid, 'SIGKILL'); } catch {} }
  try { rec.audio?.recorder?.kill('SIGKILL'); } catch {}
  try { rec.voiceProc?.kill('SIGKILL'); } catch {}
  try { rec.audio?.player?.kill('SIGKILL'); } catch {}
  if (rec.container) { try { await sh('docker', ['rm', '-f', rec.container], { timeout: 20000 }); } catch {} }
  try { await adb(rec, ['emu', 'kill'], { timeout: 5000 }); } catch {}
  // wipe profile on end unless persistence keeps it; explicit wipe endpoint handles removal
  if (!PERSIST_PROFILES && rec.profileDir) { try { rmSync(rec.profileDir, { recursive: true, force: true }); } catch {} }
  await api('/heartbeat', { sessionId: rec.sessionId, state: reason === 'boot failed' ? 'failed' : 'ended', pairedAccount: rec.pairedAccount, reason }).catch(() => {});
  log('released', slotId, rec.sessionId, reason);
}

async function pollOnce() {
  if (!freeSlotId()) return;
  const slotId = freeSlotId();
  const { session } = await api('/claim', { slot: slotId, host: HOST_NAME });
  if (!session) return;
  log('claimed', session.id, session.app, 'slot', slotId);
  startSession(slotId, session).catch(error => log('startSession error', error.message));
}

// ---------- HTTP + WS server ----------
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function readRaw(req, max = 8 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw new Error('too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/health') {
      return json(res, 200, { ok: true, host: HOST_NAME, mode: MODE, slots: [...slots.entries()].map(([id, r]) => ({ id, sessionId: r.sessionId, state: r.state, cameraFrames: r.cameraFrames, frames: r.frames || 0, rawBytes: r.rawBytes || 0 })) });
    }
    if (pathname === '/slots' && req.headers.authorization === `Bearer ${AGENT_TOKEN}`) {
      return json(res, 200, [...slots.entries()].map(([id, r]) => ({ id, sessionId: r.sessionId, state: r.state })));
    }
    const stopMatch = pathname.match(/^\/slots\/([\w-]+)\/stop$/);
    if (stopMatch && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${AGENT_TOKEN}`) return json(res, 403, { error: 'forbidden' });
      await releaseSlot(stopMatch[1], 'operator stop');
      return json(res, 200, { ok: true });
    }
    const streamMatch = pathname.match(/^\/stream\/([\w-]+)$/);
    if (streamMatch && req.method === 'GET') {
      const rec = slotBySession(streamMatch[1]);
      if (!slotTokenOk(rec, url)) return json(res, 403, { error: 'forbidden' });
      res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store, no-cache', 'Pragma': 'no-cache', 'Connection': 'keep-alive' });
      rec.clients = rec.clients || new Set();
      rec.clients.add(res);
      if (rec.lastFrame) {
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${rec.lastFrame.length}\r\n\r\n`);
        res.write(rec.lastFrame); res.write('\r\n');
      }
      req.on('close', () => { rec.clients?.delete(res); });
      return;
    }
    const inputMatch = pathname.match(/^\/input\/([\w-]+)$/);
    if (inputMatch && req.method === 'POST') {
      const rec = slotBySession(inputMatch[1]);
      if (!slotTokenOk(rec, url)) return json(res, 403, { error: 'forbidden' });
      const body = JSON.parse((await readRaw(req, 65536)).toString('utf8') || '{}');
      await handleInput(rec, body);
      return json(res, 200, { ok: true });
    }
    const cameraMatch = pathname.match(/^\/camera\/([\w-]+)$/);
    if (cameraMatch && req.method === 'POST') {
      const rec = slotBySession(cameraMatch[1]);
      if (!slotTokenOk(rec, url)) return json(res, 403, { error: 'forbidden' });
      const jpeg = await readRaw(req, 4 * 1024 * 1024);
      const ok = await feedCamera(rec, jpeg);
      if (ok) rec.cameraFrames++;
      return json(res, ok ? 200 : 503, { ok, frames: rec.cameraFrames });
    }
    if (pathname === '/pair') {
      return json(res, 404, { error: 'not found' });
    }
    res.writeHead(404).end();
  } catch (error) {
    try { json(res, 500, { error: error.message }); } catch {}
  }
});

async function handleInput(rec, body) {
  const type = String(body.type || '');
  if (type === 'tap') {
    const { w, h } = await screenSize(rec);
    const x = Math.max(0, Math.min(w - 1, Math.round(Number(body.x) * w)));
    const y = Math.max(0, Math.min(h - 1, Math.round(Number(body.y) * h)));
    await adb(rec, ['shell', 'input', 'tap', String(x), String(y)]);
  } else if (type === 'swipe') {
    const { w, h } = await screenSize(rec);
    const x1 = Math.round(Number(body.x1) * w), y1 = Math.round(Number(body.y1) * h);
    const x2 = Math.round(Number(body.x2) * w), y2 = Math.round(Number(body.y2) * h);
    await adb(rec, ['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(Math.max(50, Number(body.duration || 250)))]);
  } else if (type === 'key') {
    const map = { home: 'KEYCODE_HOME', back: 'KEYCODE_BACK', recents: 'KEYCODE_APP_SWITCH', enter: 'KEYCODE_ENTER', del: 'KEYCODE_DEL', power: 'KEYCODE_POWER', wake: 'KEYCODE_WAKEUP' };
    const key = map[String(body.key || '').toLowerCase()];
    if (key) await adb(rec, ['shell', 'input', 'keyevent', key]);
  } else if (type === 'text') {
    const text = String(body.text || '').replace(/[^\w .,@:+_-]/g, '').slice(0, 200);
    if (text) await adb(rec, ['shell', 'input', 'text', text.replace(/ /g, '%s')]);
  } else if (type === 'openUrl') {
    const url = String(body.url || '').trim().slice(0, 500);
    if (!/^https?:\/\//i.test(url)) throw new Error('URL must start with http:// or https://');
    await adb(rec, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
  }
}

const sizeCache = new Map();
async function screenSize(rec) {
  const cached = sizeCache.get(rec.slotId);
  if (cached && Date.now() - cached.at < 30000) return cached;
  try {
    const out = await adb(rec, ['shell', 'wm', 'size'], { timeout: 4000 });
    const m = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
    if (m) { const v = { w: Number(m[1]), h: Number(m[2]), at: Date.now() }; sizeCache.set(rec.slotId, v); return v; }
  } catch {}
  return { w: 1080, h: 2400 };
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const audioMatch = url.pathname.match(/^\/audio\/([\w-]+)$/);
  const cameraMatch = url.pathname.match(/^\/camera\/([\w-]+)$/);
  if (audioMatch) {
    const rec = slotBySession(audioMatch[1]);
    if (!slotTokenOk(rec, url)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    if (!rec.audio?.player && !rec.audio?.recorder) {
      ws.sendText(JSON.stringify({ type: 'error', error: 'audio devices not configured on host' }));
      ws.close(); return;
    }
    rec.audio.sockets.add(ws);
    ws.on('binary', chunk => { if (rec.voiceProc && !rec.voiceProc.killed) { try { rec.voiceProc.stdin.write(chunk); } catch {} } else if (rec.audio?.player && !rec.audio.player.killed) { try { rec.audio.player.stdin.write(chunk); } catch {} } });
    ws.on('message', text => { try { const msg = JSON.parse(text); if (msg.type === 'ping') ws.sendText('{"type":"pong"}'); } catch {} });
    ws.on('close', () => rec.audio?.sockets.delete(ws));
    ws.sendText(JSON.stringify({ type: 'ready' }));
    return;
  }
  if (cameraMatch) {
    const rec = slotBySession(cameraMatch[1]);
    if (!slotTokenOk(rec, url)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    ws.on('binary', async jpeg => { if (await feedCamera(rec, jpeg)) rec.cameraFrames++; });
    return;
  }
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy();
});

server.listen(AGENT_PORT, AGENT_BIND, () => {
  log(`video agent ${HOST_NAME} mode=${MODE} slots=${SLOTS} api=${API_BASE} listen=${AGENT_BIND}:${AGENT_PORT}`);
});
(async function loop() {
  for (;;) {
    try { await pollOnce(); } catch (error) { log('poll error', error.message); }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
})();
