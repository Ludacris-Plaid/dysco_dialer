// Cloud Android video-call host daemon.
// Runs on a GPU-capable Linux host: claims video sessions from the API,
// boots a containerized Android instance with a virtual camera (v4l2loopback)
// fed by DeepFaceLive / the deepfake pipeline, and exposes a per-session
// stream + control channel that the Mini App or relay consumes.
//
// Lightweight by design: no framework, Node 22 only, shell-outs to docker/adb/
// ffmpeg. Every session is wiped on release.

import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = process.env;
const API_BASE = (env.DYSCO_API_BASE || 'https://148.116.71.38.nip.io').replace(/\/$/, '');
const AGENT_TOKEN = env.VIDEO_AGENT_TOKEN || '';
const HOST_NAME = env.VIDEO_HOST_NAME || `gpu-${Math.random().toString(36).slice(2, 8)}`;
const SLOTS = Math.max(1, Number(env.VIDEO_SLOTS || 2));
const ADB_PORT_BASE = Number(env.VIDEO_ADB_PORT_BASE || 5555);
const STREAM_PORT_BASE = Number(env.VIDEO_STREAM_PORT_BASE || 18100);
const DOCKER_IMAGE = env.VIDEO_ANDROID_IMAGE || 'redroid/redroid:14.0.0-latest';
const CAMERA_DEVICE = env.VIDEO_CAMERA_DEVICE || '/dev/video10';
const DEEPFACE_WS = env.DEEPFACE_WS_URL || '';
const POLL_MS = Math.max(1000, Number(env.VIDEO_AGENT_POLL_MS || 2000));
const HEARTBEAT_MS = Math.max(2000, Number(env.VIDEO_HEARTBEAT_MS || 5000));

const log = (...args) => console.log(new Date().toISOString(), ...args);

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
  return run(cmd, args, { timeout: opts.timeout || 30000, maxBuffer: 4 * 1024 * 1024 }).then(r => r.stdout);
}

const slots = new Map(); // slotId -> { sessionId, container, adbPort, streamPort, state, pairedAccount, timer }

function slotIdFor(session) {
  for (let i = 0; i < SLOTS; i++) {
    const id = `slot-${i + 1}`;
    if (!slots.has(id)) return id;
  }
  return null;
}

async function bootSlot(slotId, session) {
  const index = Number(slotId.replace('slot-', '')) - 1;
  const adbPort = ADB_PORT_BASE + index;
  const streamPort = STREAM_PORT_BASE + index;
  const container = `dysco-android-${slotId}-${session.id.slice(0, 8)}`;
  const cameraLabel = `DyscoCam-${session.id.slice(0, 8)}`;
  const record = { sessionId: session.id, container, adbPort, streamPort, state: 'booting', pairedAccount: null, timer: null };
  slots.set(slotId, record);
  try {
    // Ensure virtual camera and DeepFaceLive relay are up (host setup does the
    // heavy lifting once; per-session work is just container + camera label).
    if (DEEPFACE_WS) {
      await sh('curl', ['-sS', '-m', '3', `${DEEPFACE_WS}/health`]).catch(() => log('deepface health probe failed (continuing)'));
    }
    await sh('docker', ['run', '-d', '--name', container, '--privileged',
      '--network', 'bridge',
      '-p', `${adbPort}:5555`, '-p', `${streamPort}:8080`,
      '-v', `${CAMERA_DEVICE}:/dev/video0`,
      '-e', `SESSION_ID=${session.id}`, '-e', `CAMERA_LABEL=${cameraLabel}`,
      DOCKER_IMAGE]);
    log('booted slot', slotId, 'container', container, 'session', session.id);
    record.state = 'booted';
    await api('/heartbeat', { sessionId: session.id, state: 'pairing' });
    startStream(slotId, record);
  } catch (error) {
    log('boot failed', slotId, error.message);
    record.state = 'failed';
    await releaseSlot(slotId, 'boot failed').catch(() => {});
  }
}

function startStream(slotId, record) {
  // scrcpy WebRTC/WS bridge runs per slot; kept in its own process group so a
  // session end kills it cleanly with the container.
  const args = ['-s', `127.0.0.1:${record.adbPort}`, '--no-audio', '--max-size=1280', '--max-fps=30',
    '--video-bit-rate=2M', '--v4l2-sink=' + `/dev/video${10 + Number(slotId.replace('slot-', '')) - 1}`];
  const ff = execFile('scrcpy', args, { env: { ...process.env } }, (error) => {
    if (error && record.state !== 'ending') log('scrcpy exited', slotId, error.message);
  });
  record.scrcpy = ff;
  if (record.timer) clearInterval(record.timer);
  record.timer = setInterval(async () => {
    if (!slots.has(slotId)) return;
    try {
      await api('/heartbeat', { sessionId: record.sessionId, state: record.state === 'ready' ? 'ready' : 'pairing', pairedAccount: record.pairedAccount });
    } catch (error) { log('heartbeat failed', slotId, error.message); }
  }, HEARTBEAT_MS);
}

async function releaseSlot(slotId, reason = 'ended') {
  const record = slots.get(slotId);
  if (!record) return;
  slots.delete(slotId);
  if (record.timer) clearInterval(record.timer);
  try { record.scrcpy?.kill('SIGKILL'); } catch {}
  try {
    await sh('docker', ['rm', '-f', record.container], { timeout: 20000 });
    log('wiped container', record.container);
  } catch (error) { log('wipe failed', slotId, error.message); }
  await api('/heartbeat', { sessionId: record.sessionId, state: 'ended', pairedAccount: record.pairedAccount }).catch(() => {});
}

async function ensureCameraDevice(slotId) {
  const index = Number(slotId.replace('slot-', '')) - 1;
  const dev = `/dev/video${10 + index}`;
  return dev;
}

async function pollOnce() {
  const free = Array.from({ length: SLOTS }, (_, i) => `slot-${i + 1}`).filter(slotIdFor);
  if (!free.length) return;
  const { session } = await api('/claim', { slot: free[0], host: HOST_NAME });
  if (!session) return;
  const slotId = free[0];
  log('claimed', session.id, 'app', session.app, 'slot', slotId);
  await ensureCameraDevice(slotId).catch(() => {});
  await bootSlot(slotId, session);
}

// Local control endpoint for the relay / operator: list slots, stop a slot.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, host: HOST_NAME, slots: [...slots.entries()].map(([id, r]) => ({ id, sessionId: r.sessionId, state: r.state })) }));
  }
  const stop = url.pathname.match(/^\/slots\/([\w-]+)\/stop$/);
  if (stop && req.method === 'POST') {
    await releaseSlot(stop[1], 'operator stop');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  res.writeHead(404).end();
});

log(`video agent ${HOST_NAME} slots=${SLOTS} image=${DOCKER_IMAGE} api=${API_BASE}`);
server.listen(Number(env.VIDEO_AGENT_PORT || 8799), '127.0.0.1');
(async function loop() {
  for (;;) {
    try { await pollOnce(); } catch (error) { log('poll error', error.message); }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
})();
