import { cloneInput, fallbackAudio } from '/audio-v8.js?v=20270102d';
import { monitorUplink, reconnectMic, watchPackets, prepareVoice, setupClock, detachPlayback, allowCallInvite, monitorCallAudio, acquireMic, releaseMic, updateRemoteStream, waitForRegistration } from '/media-lifecycle.js?v=20270102d';
import '/ghost/audio.js?v=20270102d';
import { affordableTalkSeconds, callBudget, readCallNetwork, networkQuality } from '/call-insights.js';
import { DIALING_REGIONS, dialingRegion, selectDialingPrefix } from '/dialing-regions.js';
import { DEFAULT_DESTINATION, destinationDraft, formatDestination, appendDestinationDigit, deleteDestinationDigit, isDestinationEmpty, validDestinationNumber } from '/phone-number.js?v=20270102y';
import { openUserGuide, closeUserGuide } from '/user-guide.js?v=20270102s';
import { toPcm48k, pcmToFloat, playbackStart } from '/cloud-audio.js';
import { bill as voiceBill } from '/voice-billing.js';
import { resolveApiBase, requestJson } from '/api-client.js';
/* Dysco Dialer — Ghost Protocol (live backend integration)
   Presentation layer only: all calls, billing, orders, ledger and admin
   mutations are verified by the existing Node API. */

const $ = id => document.getElementById(id);
const tg = window.Telegram?.WebApp;
let API_BASE;
try { API_BASE = resolveApiBase(window.DYSCO_API_BASE, location.origin); }
catch (error) { console.error(error.message); API_BASE = null; }
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => (Number(n || 0) / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 });
const fmtDtk = milli => (Number(milli || 0) / 100000).toLocaleString(undefined, { maximumFractionDigits: 5 });
const usd = cents => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const clock = s => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const dateText = t => t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const short = n => { const s = String(n || ''); return s.length > 13 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };
const digitsOf = v => String(v || '').replace(/\D/g, '');
function toE164(raw) {
  const text = String(raw || '').trim();
  const d = digitsOf(text);
  if (!d) return '';
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  // NANP is the default region while typing; an explicit + keeps the
  // number international instead of forcing a North American prefix.
  if (!text.startsWith('+') && d.length < 10) return `+1${d}`;
  return `+${d}`;
}
function contactNumber(raw) {
  const d = digitsOf(raw);
  if (!d) return '';
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return `+${d}`;
}
function callerDisplay(value) {
  const e164 = toE164(value);
  if (e164.startsWith('+1')) {
    const digits = e164.slice(2);
    const groups = [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6, 10)].filter(Boolean);
    return '+1 ' + groups.join(' ');
  }
  return e164;
}
function displayDigits(value) {
  const d = digitsOf(value);
  if (d.length === 11 && d.startsWith('1')) return d.slice(1);
  return d;
}

let config = null, token = sessionStorage.getItem('dysco-session'), me = null;
let tab = 'dialer', adminTab = 'overview';
let calls = [], current = null, summary = null, postCall = null, postCallTimer = null, quote = null, quoteSeq = 0, quoteTimer = null, busy = false, pollTimer = null, callEnterTimer = null;
let recentCallerIds = [], dialerDestination = DEFAULT_DESTINATION, dialerCallerId = '';
let walletData = null, packages = [], orders = [], selectedPackage = null, selectedCoin = 'ltc', activeOrder = null, orderPoll = null, walletLoading = false;
let contacts = [], adminData = null, health = null, healthTimer = null;
let adminUsers = null, adminVouchers = [], adminFinance = null, adminAudit = null, adminHealth = null;
let adminUsersQuery = { q: '', status: '', tier: '' }, adminUserDetail = null, showArchivedOrders = false, lastAdminHealthFetch = 0;
let activeField = 'destination';
let cnamPreviewName = null;
let muted = false, held = false, dtmfOpen = false, fxOpen = false, volumeOpen = false, fxSettings = { semitones: 0, gain: 1, clarity: 0, drive: 0, ring: 0, mix: 0.72 };
const AUDIO_PREFS_KEY = 'dysco-audio-prefs-v1';
let micVolume = 1, speakerVolume = 1, cnamEnabled = true, callAuthMinutes = 10;
try {
  const saved = JSON.parse(localStorage.getItem(AUDIO_PREFS_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    micVolume = Math.max(0, Math.min(2, Number(saved.micVolume ?? 1)));
    speakerVolume = Math.max(0, Math.min(1, Number(saved.speakerVolume ?? 1)));
    cnamEnabled = saved.cnamEnabled !== false;
    callAuthMinutes = Math.max(1, Math.min(60, Number(saved.callAuthMinutes ?? 10)));
  }
} catch {}
let audioOutputs = [], audioOutputId = '';
let lockedCallerId = null, lockedDestination = null;
let recordings = [];
let filter = '', range = 'all';
let videoMode = false, videoSession = null, videoModels = [], videoVoices = [], videoPoll = null;
let scriptMode = false, scriptDraft = { context: '', outcome: '', details: '', pressure: 'normal' }, scriptAttachments = [], scriptJob = null, scriptVersions = [], scriptBusy = false, scriptThirdBusy = false, scriptThirdFeedback = '', scriptMaxBusy = '', scriptPoll = null, scriptEditBody = '', scriptRequestKey = '', scriptAutosaveTimer = null, scriptAttachedAt = Number(localStorage.getItem('dysco-script-attached-at') || 0);
let videoPresets = [], videoPresetKey = 'telegram';
let videoSheet = '';
let studioFaceId = '', studioVoiceId = '', studioFaceRef = '', studioVoiceRef = '';
let studioMic = null;
let previewFaceId = '', previewVoiceId = '', previewStreamId = null, previewStarting = false, previewError = '', previewUserStopped = false;
let gpuStatus = null, adminVast = null;
function gpuBadgeHtml(state) {
  const map = { off: 'OFF', warming: 'WARMING', online: 'ON', auth: 'OFF', error: 'ERROR' };
  return `<span class="gpu-badge" data-state="${esc(state || 'off')}"><i></i>GPU ${map[state] || 'OFF'}</span>`;
}
async function refreshGpuStatus() {
  if (!token) return;
  try { gpuStatus = await api('/video/gpu-status'); } catch { gpuStatus = null; }
  updateHeader();
}
let videoFxSettings = { ...fxSettings };
const VIDEO_FX_KEY = 'dysco-video-fx';
try { const saved = JSON.parse(localStorage.getItem(VIDEO_FX_KEY) || 'null'); if (saved && typeof saved === 'object') videoFxSettings = { ...videoFxSettings, ...saved }; } catch {}
let videoAudio = null;
const pageState = { stats: 1, ledger: 1 };
const PAGE_SIZE = 25;
let toastTimer = null, modalAction = null, lastHealthCheck = null;
let ambient = null, scope = null, timerLoop = null, rtcBusy = false;
let signalSnapshot = null;
let voiceIndicators = true;
let irisMode = 'remote';
try { if (localStorage.getItem('dysco-iris-mode') === 'fx') irisMode = 'fx'; } catch {}
let avatarObjectUrl = null, avatarFor = null;
const CNAM_STORE_KEY = 'dysco-cnam-v3';
const CNAM_TTL_NAME = 7 * 24 * 3600e3, CNAM_TTL_UNLISTED = 24 * 3600e3;
let cnamCache = {};
try {
  const stored = JSON.parse(localStorage.getItem(CNAM_STORE_KEY) || '{}') || {};
  const now = Date.now();
  for (const [k, v] of Object.entries(stored)) if (v && typeof v === 'object' && Number(v.exp) > now) cnamCache[k] = v;
} catch { cnamCache = {}; }
const cnamPending = new Map();
const CNAM_GLYPHS = '01<>/\\[]{}#%&@$?=+*:;';
let cnamTimer = null, cnamCycle = null;

const media = {
  ua: null, registerer: null, registered: false, registerPromise: null, session: null,
  fx: null, fxLoading: null, audioContext: null, micStream: null, micPromise: null, ringback: null,
  remoteAudioBlocked: false, remotePlayback: null
};

function haptic(type = 'light') { try { tg?.HapticFeedback?.impactOccurred(type); } catch {} }
function toast(message) {
  const el = $('toast'); if (!el) return;
  el.textContent = message; el.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3400);
}
function saveAudioPrefs() {
  try { localStorage.setItem(AUDIO_PREFS_KEY, JSON.stringify({ micVolume, speakerVolume, cnamEnabled, callAuthMinutes })); } catch {}
}
function applyAudioPrefs() {
  const audio = $('remote-audio');
  if (audio) audio.volume = Math.max(0, Math.min(1, speakerVolume));
}

async function api(path, body, options = {}) {
  const method = options.method || (body === undefined ? 'GET' : 'POST');
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const init = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  if (!API_BASE) throw Error('Invalid API configuration; check runtime-config.js.');
  // A slow request from an old session must not clear a newer login.
  const requestToken = token;
  try {
    return await requestJson(API_BASE, path, init, fetch, options.timeoutMs ?? 120000);
  } catch (error) {
    if (error.status === 401 && path !== '/auth' && token === requestToken) {
      token = null; sessionStorage.removeItem('dysco-session');
    }
    throw error;
  }
}

async function refreshHealth() {
  try {
    health = await requestJson(API_BASE.replace(/\/api$/, ''), '/health', { cache: 'no-store' }, fetch, 10000);
  } catch { health = null; }
  lastHealthCheck = new Date();
}

/* ---------------- ringback + media ---------------- */
function startRingback() {
  if (media.ending || media.ringback) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = media.toneContext ||= new Ctx();
    const gain = ctx.createGain(); gain.gain.value = 0; gain.connect(ctx.destination);
    const o1 = ctx.createOscillator(); o1.frequency.value = 440;
    const o2 = ctx.createOscillator(); o2.frequency.value = 480;
    o1.connect(gain); o2.connect(gain); o1.start(); o2.start();
    const cycle = () => {
      if (!media.ringback) return;
      const t = ctx.currentTime;
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.14, t + 0.04);
      gain.gain.setValueAtTime(0.14, t + 2);
      gain.gain.linearRampToValueAtTime(0, t + 2.05);
    };
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    media.ringback = { ctx, gain, o1, o2, timer: setInterval(cycle, 6000) };
    cycle();
  } catch {}
}
function stopRingback() {
  const rb = media.ringback; if (!rb) return;
  media.ringback = null;
  clearInterval(rb.timer);
  try { rb.gain.gain.value = 0; rb.o1.stop(); rb.o2.stop(); rb.o1.disconnect(); rb.o2.disconnect(); rb.gain.disconnect(); } catch {}
}
function disposeCallAudio() {
  stopRingback();
  media.toneContext?.close().catch(() => {});
  media.toneContext = null;
  closeWebAudioPlayback();
  media.uplink?.stop();
  media.uplink = media.repair = media.fxLoading = null;
}
function attachRemoteAudio(session) {
  const audio = $('remote-audio');
  const pc = session?.sessionDescriptionHandler?.peerConnection;
  if (!audio || !pc || media.session !== session) return false;
  const tracks = pc.getReceivers().map(r => r.track).filter(t => t && t.kind === 'audio' && t.readyState !== 'ended');
  const changed = updateRemoteStream(audio, tracks);
  if (changed) closeWebAudioPlayback();
  if (!tracks.length) return false;
  const stream = audio.srcObject;
  const valid = () => media.session === session && !media.ending && audio.srcObject === stream;
  const blocked = value => {
    if (!valid()) return;
    media.remoteAudioBlocked = value;
    if ($('enable-sound')) $('enable-sound').hidden = !value;
  };
  const fallback = media.remotePlayback;
  if (fallback) {
    audio.muted = true;
    if (!held) fallback.resume();
    return true;
  }
  audio.autoplay = true; audio.playsInline = true; audio.muted = held;
  if (!changed && !audio.paused && !media.remoteAudioBlocked) return true;
  const attempt = media.playAttempt = {};
  audio.play().then(() => {
    if (media.playAttempt === attempt) blocked(false);
  }).catch(() => {
    if (!valid() || media.playAttempt !== attempt || held) return;
    blocked(true);
    const output = fallbackAudio(audio, stream, audioOutputId, blocked);
    if (output) { media.remotePlayback = output; output.resume(); }
    else toast('Tap Enable sound to retry call audio');
  });
  return true;
}
function closeWebAudioPlayback() {
  media.playAttempt = null;
  media.remotePlayback?.close();
  media.remotePlayback = null;
}
function unlockRemoteAudio() {
  scope?.resume?.();
  const audio = $('remote-audio');
  if (!audio || media.session || audio.dataset.unlocked || media.unlocking) return;
  media.unlocking = true;
  try {
    audio.muted = true;
    audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';
    audio.play().then(() => {
      if (media.session && audio.srcObject) return;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio.muted = false;
      audio.dataset.unlocked = '1';
    }).catch(() => { if (!media.session) { audio.muted = false; audio.removeAttribute('src'); } }).finally(() => { media.unlocking = false; });
  } catch { media.unlocking = false; audio.muted = false; }
}
function retryRemoteAudio() {
  if (media.fx?.ctx?.state === 'suspended' || media.fx?.ctx?.state === 'interrupted') media.fx.ctx.resume().catch(() => {});
  const audio = $('remote-audio');
  if (!audio || !media.session || held) return;
  if (media.remoteAudioBlocked || !audio.srcObject || audio.paused || (media.remotePlayback && media.remotePlayback.ctx.state !== 'running')) {
    attachRemoteAudio(media.session);
  }
}
function ensureMic() { return acquireMic(media); }
async function persistentMediaStreamFactory() {
  const session = media.session;
  if (!session) throw Error('No active call media session');
  const base = await ensureMic();
  if (media.session !== session) throw Error('Call media cancelled');
  const source = base.getAudioTracks().find(t => t.readyState === 'live');
  if (source?.muted) await new Promise(resolve => {
    const done = () => { clearTimeout(timer); source.removeEventListener?.('unmute', done); resolve(); };
    const timer = setTimeout(done, 1500);
    source.addEventListener?.('unmute', done, { once: true });
  });
  return new MediaStream(source ? [source] : []);
}
async function refreshMicAtAnswer(invite) {
  const pc = invite.sessionDescriptionHandler?.peerConnection;
  const sender = pc?.getSenders().find(s => s.track?.kind === 'audio')
    || pc?.getTransceivers?.().find(t => t.receiver?.track?.kind === 'audio')?.sender;
  if (!sender) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const track = stream.getAudioTracks().find(t => t.readyState === 'live');
    if (!track || media.session !== invite) { stream.getTracks().forEach(t => t.stop()); return; }
    await sender.replaceTrack(track);
    if (media.session !== invite) { stream.getTracks().forEach(t => t.stop()); return; }
    media.micStream?.getTracks().forEach(t => t.stop());
    media.micStream = stream;
    track.enabled = !held && !muted;
    attachScopeStreams();
  } catch {}
}

let warmAfter = 0, callClock = null;
function warmVoice() {
  if (!config?.live || busy || current || videoMode || videoSession || media.session ||
      media.registerPromise || Date.now() < warmAfter) return;
  warmAfter = Date.now() + 30000;
  // No microphone request or call reservation until the user presses Call.
  void ensureRegistered().catch(() => {});
}
async function ensureRegistered() {
  if (!config.live) return true;
  if (media.registerPromise) return media.registerPromise;
  if (media.ua && media.registered && media.ua.isConnected() && Date.now() < media.renewAt) return true;
  media.registerPromise = (async () => {
    if (media.ua) {
      if (media.session) throw Error('Cannot replace SIP transport during an active call');
      const stale = media.ua;
      media.ua = null; media.registerer = null; media.registered = false;
      await stale.stop().catch(() => {});
    }
    const [sip, credentials] = await Promise.all([
      import('/vendor.js'), api('/voice/credentials', {}, {timeoutMs:15000})
    ]);
    const uri = sip.UserAgent.makeURI(`sip:${credentials.username}@${credentials.domain}`);
    if (!uri) throw Error('Invalid SIP identity');
    const ua = new sip.UserAgent({
      uri,
      authorizationUsername: credentials.username,
      authorizationPassword: credentials.password,
      displayName: me?.user?.name || 'Dysco caller',
      transportOptions: { server: credentials.wss_url },
      sessionDescriptionHandlerFactory: sip.Web.defaultSessionDescriptionHandlerFactory(persistentMediaStreamFactory),
      sessionDescriptionHandlerFactoryOptions: { peerConnectionConfiguration: { iceServers: credentials.ice_servers || [] } },
      delegate: { onInvite: invite => receiveInvite(invite, sip),
        onDisconnect: () => { if (media.ua === ua) media.registered = false; } }
    });
    try {
      media.ua = ua;
      await ua.start();
      const registerer = new sip.Registerer(ua);
      media.registerer = registerer;
      registerer.stateChange.addListener(state => {
        if (media.ua !== ua) return;
        media.registered = state === sip.RegistererState.Registered && ua.isConnected();
      });
      await waitForRegistration(registerer, sip.RegistererState);
      if (!ua.isConnected() || media.ua !== ua) throw Error('SIP transport disconnected during registration');
      media.voiceUsername = credentials.username;
      media.renewAt = Date.now() + Math.max(0, (credentials.ttl_seconds ?? 43200) - 120) * 1000;
      media.registered = true;
      return true;
    } catch (error) {
      if (media.ua === ua) { media.ua = null; media.registerer = null; media.registered = false; }
      try { await ua.stop(); } catch {}
      throw error;
    }
  })().finally(() => { media.registerPromise = null; });
  return media.registerPromise;
}

function receiveInvite(invite, sip) {
  if (!allowCallInvite(media, current)) { invite.reject().catch(() => {}); return; }
  callClock?.mark('Invite');
  media.session = invite;
  invite.stateChange.addListener(state => {
    if (state === sip.SessionState.Established) onSessionEstablished(invite);
    if (state === sip.SessionState.Terminated) onSessionTerminated(invite);
  });
  invite.accept({ sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } } })
    .catch(error => {
      if (media.session !== invite) return;
      media.ending = true; stopRingback();
      media.answerError = error;
      toast(`Could not answer call media: ${error.message}`);
      closeMediaSession().catch(() => {});
      if (current && !current.ended_at) api(`/calls/${current.id}/end`, {}).catch(() => {});
    });
}
function onSessionEstablished(invite) {
  if (media.session !== invite) return;
  callClock?.mark('Browser answered');
  try {
    const pc = invite.sessionDescriptionHandler?.peerConnection;
    if (pc && !invite.__dyscoTrackBound) {
      invite.__dyscoTrackBound = true;
      media.stopMonitor?.();
      media.stopMonitor = monitorCallAudio(pc, {
        mic: media.micStream, recoverInput: true,
        play: () => { if (media.session === invite) { attachRemoteAudio(invite); attachScopeStreams(); } },
        fail: reason => {
          if (media.session !== invite) return;
          media.ending = true; stopRingback();
          media.answerError = Error(reason);
          toast(reason + '. Ending call.');
          closeMediaSession().catch(() => {});
          if (current && !current.ended_at) api(`/calls/${current.id}/end`, {}).catch(() => {});
        }
      });
    }
    if (media.session !== invite) return;
    setTimeout(() => { if (media.session === invite) { attachRemoteAudio(invite); } }, 250);
    setTimeout(() => { if (media.session === invite) refreshMicAtAnswer(invite); }, 300);
    media.uplink = createUplink(invite);
    attachScopeStreams();
    updateCallView();
  } catch (error) { toast(`Audio attachment failed: ${error.message}`); }
}
function onSessionTerminated(invite) {
  if (media.session !== invite) return;
  media.ending = true;
  stopRingback();
  disposeCallAudio();
  media.stopMonitor?.(); media.stopMonitor = null;
  releaseMic(media);
  for (const sender of invite.sessionDescriptionHandler?.peerConnection?.getSenders() || []) sender.track?.stop();
  cleanupFx();
  closeWebAudioPlayback();
  media.session = null;
  media.remoteAudioBlocked = false;
  const audio = $('remote-audio');
  detachPlayback(audio);
  updateCallView();
}
async function closeMediaSession() {
  const session = media.session; media.session = null;
  disposeCallAudio();
  media.stopMonitor?.(); media.stopMonitor = null;
  releaseMic(media);
  for (const sender of session?.sessionDescriptionHandler?.peerConnection?.getSenders() || []) sender.track?.stop();
  cleanupFx();
  closeWebAudioPlayback();
  media.remoteAudioBlocked = false;
  const audio = $('remote-audio');
  detachPlayback(audio);
  if (session) {
  try {
    const sip = await import('/vendor.js');
    if (session.state === sip.SessionState.Established) await session.bye();
    else if (session.state === sip.SessionState.Initial || session.state === sip.SessionState.Establishing) await session.reject?.();
  } catch {}
  }
}
async function stopMedia() {
  stopRingback();
  if (scope) { scope.destroy(); scope = null; }
  await closeMediaSession();
  try { await media.registerer?.unregister(); } catch {}
  try { await media.ua?.stop(); } catch {}
  releaseMic(media);
  media.ua = null; media.registerer = null; media.registered = false;
}
function localSender() {
  const pc = media.session?.sessionDescriptionHandler?.peerConnection;
  return pc?.getSenders().find(sender => sender.track?.kind === 'audio')
    || pc?.getTransceivers?.().find(t => t.receiver?.track?.kind === 'audio' && !t.stopped)?.sender || null;
}

function createUplink(session) {
  const active = () => media.session === session && !media.ending && current?.state === 'connected';
  const allowed = () => active() && !held && !muted && !document.hidden && !media.fxLoading;
  return monitorUplink({
    inspect() {
      const track = localSender()?.track;
      const input = media.fx?.originalTrack || track;
      const broken = t => !t || t.readyState !== 'live' || !t.enabled;
      return {allowed: allowed(), problem: broken(input) || broken(track) ||
        (media.fx && (track !== media.fx.processedTrack || media.fx.ctx.state !== 'running'))};
    },
    async repair() {
      const sender = localSender(), fx = media.fx;
      if (!sender) throw Error('No outbound audio sender');
      const previous = sender.track, old = media.micStream;
      // Android WebView returns NotReadableError when a second capture starts
      // while the old track is still live. Release it before re-capturing.
      releaseMic(media);
      const task = reconnectMic({
        sender, fx, valid: () => active() && fx === media.fx,
        enabled: () => !held && !muted,
        profile: {audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false,sampleRate:48000,sampleSize:16}},
        commit(stream, track, source) {
          media.micStream = stream;
          if (fx) {
            fx.source.disconnect();
            fx.originalTrack.stop();
            fx.originalTrack = track;
            fx.source = source;
            fx.processedTrack.enabled = !held && !muted;
          }
          if (previous !== sender.track) previous?.stop();
          old?.getTracks().forEach(t => t.stop());
          attachScopeStreams();
        }
      });
      media.repair = task;
      try { await task; } finally { if (media.repair === task) media.repair = null; }
    },
    report: toast
  });
}

function ensureScope() {
  const canvas = $('scope');
  if (!canvas) { if (scope) { scope.destroy(); scope = null; } return; }
  if (scope && scope.canvas === canvas) return scope;
  if (scope) scope.destroy();
  scope = new AudioScope(canvas);
  scope.enabled = ambient?.enabled !== false;
  scope.setAnalysisEnabled(voiceIndicators);
  scope.active = current?.state === 'connected';
  scope.muted = muted; scope.held = held;
  attachScopeStreams();
  updateIrisReadouts();
  return scope;
}
async function attachScopeStreams() {
  const target=scope;
  if (!target || !media.session) return;
  const pc=media.session.sessionDescriptionHandler?.peerConnection;
  if(!pc)return;
  // Remote mode follows the receiver; FX mode follows the processed sender.
  const remote=pc.getReceivers().map(r=>r.track).find(t=>t&&t.kind==='audio'&&t.readyState!=='ended');
  const outgoing=media.fx?.processedTrack || pc.getSenders().map(s=>s.track).find(t=>t&&t.kind==='audio'&&t.readyState!=='ended') || media.micStream?.getAudioTracks()[0];
  const chosen=irisMode==='fx'?outgoing:remote;
  const analyserStream=chosen?new MediaStream([chosen]):null;
  target.setAnalysisEnabled(voiceIndicators);
  try{await target.attachStreams(analyserStream,null,media.toneContext?.state==='running'?media.toneContext:null);}
  catch{if(scope===target)target.detach();}
}

/* ---------------- voice FX ---------------- */
function fxActive() {
  return Math.abs(Number(fxSettings.semitones || 0)) > 0.01 || Number(fxSettings.clarity || 0) > 0.01 || Number(fxSettings.drive || 0) > 0.01 || Number(fxSettings.ring || 0) > 0.01 || Math.abs(Number(fxSettings.gain || 1) - 1) > 0.01;
}
function chainActive() { return fxActive() || Math.abs(micVolume - 1) > 0.01; }
async function ensureFx() {
  if (media.repair) throw Error('Wait for microphone recovery');
  if (media.fx) return media.fx;
  if (!config.live) throw Error('Voice FX needs live browser media');
  if (media.fxLoading) return media.fxLoading;
  const loading = (async () => {
    if (!media.session) throw Error('Wait for the browser media session to connect');
    const session = media.session;
    const sender = localSender();
    if (!sender?.track) throw Error('Microphone track is not attached');
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass || !window.AudioWorkletNode) throw Error('AudioWorklet is not supported by this WebView');
    const ctx = new AudioContextClass();
    let processedTrack;
    try {
    await ctx.resume();
    await ctx.audioWorklet.addModule('/voice-fx-worklet.js?v=20270102j');
    if (!chainActive() || media.session !== session || sender.track?.readyState !== 'live') throw Error('Call media changed');
    const node = new AudioWorkletNode(ctx, 'dysco-fx', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], parameterData: { semitones: fxSettings.semitones, gain: fxSettings.gain, clarity: fxSettings.clarity, drive: fxSettings.drive || 0, ring: fxSettings.ring || 0, mix: fxSettings.mix ?? 0.72, input: micVolume } });
    const originalTrack = sender.track;
    const source = ctx.createMediaStreamSource(new MediaStream([originalTrack]));
    const destination = ctx.createMediaStreamDestination();
    source.connect(node); node.connect(destination);
    processedTrack = destination.stream.getAudioTracks()[0];
    processedTrack.enabled = false;
    await sender.replaceTrack(processedTrack);
    if (media.session !== session) throw Error('Call media changed');
    processedTrack.enabled = !muted && !held;
    media.fx = { ctx, node, source, destination, sender, originalTrack, processedTrack };
    return media.fx;
    } catch (error) { processedTrack?.stop(); await ctx.close().catch(() => {}); throw error; }
  })().finally(() => { if (media.fxLoading === loading) media.fxLoading = null; });
  media.fxLoading = loading;
  return media.fxLoading;
}
function applyFxPreset(name) {
  const presets = {
    clean: { semitones: 0, gain: 1, clarity: 0.55, drive: 0, ring: 0, mix: 0.7 },
    deep: { semitones: -8, gain: 1.6, clarity: 0.3, drive: 0.28, ring: 0, mix: 0.62 },
    bright: { semitones: 7, gain: 1.35, clarity: 0.8, drive: 0.12, ring: 0, mix: 0.6 },
    robot: { semitones: -4, gain: 1.2, clarity: 0.1, drive: 0.5, ring: 0.85, mix: 0.7 },
    monster: { semitones: -15, gain: 2.2, clarity: 0.2, drive: 0.78, ring: 0.18, mix: 0.66 },
    alien: { semitones: 12, gain: 1.8, clarity: 0.45, drive: 0.55, ring: 0.95, mix: 0.68 },
    reset: { semitones: 0, gain: 1, clarity: 0, drive: 0, ring: 0, mix: 1 }
  };
  const preset = presets[name];
  if (!preset) return;
  fxSettings = { ...preset };
  if (!fxOpen) { fxOpen = true; dtmfOpen = false; }
  applyFxSettings().catch(() => {});
  render();
  toast(`Voice FX: ${name}`);
}
async function applyFxSettings() {
  if (!media.session) { updateCallView(); return; }
  try {
    if (media.repair) throw Error('Wait for microphone recovery');
    if (!chainActive() && !media.fx && !media.fxLoading) return;
    const fx = await ensureFx();
    if (fx !== media.fx) return;
    if (!chainActive()) {
      const original = fx.originalTrack;
      original.enabled = !muted && !held;
      await fx.sender.replaceTrack(original);
      if (media.fx !== fx) return;
      original.enabled = !muted && !held;
      fx.originalTrack = null;
      cleanupFx();
      return;
    }
    fx.node.parameters.get('semitones').value = fxSettings.semitones;
    fx.node.parameters.get('gain').value = fxSettings.gain;
    fx.node.parameters.get('clarity').value = fxSettings.clarity;
    fx.node.parameters.get('drive').value = fxSettings.drive || 0;
    fx.node.parameters.get('ring').value = fxSettings.ring || 0;
    fx.node.parameters.get('mix').value = fxSettings.mix ?? 0.72;
    fx.node.parameters.get('input').value = micVolume;
    if (fx.ctx.state !== 'running') await fx.ctx.resume();
    const sender = localSender();
    if (sender?.track) sender.track.enabled = !muted && !held;
    updateCallView();
  } catch (error) { toast(error.message); }
}
function cleanupFx() {
  const fx = media.fx; media.fx = null;
  if (!fx) return;
  try {
    fx.originalTrack?.stop();
    fx.source.disconnect(); fx.node.disconnect(); fx.destination?.disconnect?.();
    fx.processedTrack?.stop(); fx.ctx.close();
  } catch {}
}

/* ---------------- model helpers ---------------- */
function stateLabel(state) {
  return ({ queued: 'QUEUED FOR CARRIER', reserved: 'AUTHORIZING', connecting: 'CONNECTING TO CARRIER', ringing: 'RINGING DESTINATION', connected: '● CALL CONNECTED', ending: 'ENDING / SETTLING', review: 'SETTLEMENT UNDER REVIEW', ended: 'CALL ENDED', failed: 'CALL FAILED' })[state] || String(state || '').toUpperCase();
}
function callElapsed(call) {
  if (!call?.started_at) return 0;
  return Math.max(0, Math.min(call.max_seconds, Math.floor((Date.now() - new Date(call.started_at).getTime()) / 1000)));
}
function projectedMilli(call, seconds) {
  if (!call) return 0;
  const rate = Number(call.rate_milli_per_min || 0);
  const connected = Boolean(call.started_at);
  if (!connected) return 0;
  return voiceBill(rate, Math.max(0, Math.floor(seconds)));
}
function callStatusOf(c) {
  if (!c.ended_at) return c.state === 'connected' ? 'connected' : c.state === 'ringing' ? 'ringing' : 'connecting';
  if (c.state === 'review') return 'review';
  if (String(c.reason || '').toUpperCase().includes('VOICEMAIL')) return 'voicemail';
  return c.started_at ? 'answered' : 'unanswered';
}
function chipFor(v) {
  const map = { online: 'green', active: 'green', connected: 'green', answered: 'green', finished: 'green', paid: 'green', ready: 'green', redeemed: 'violet', busy: 'amber', suspended: 'amber', expired: 'amber', missed: 'amber', waiting: 'amber', confirming: 'amber', sending: 'amber', partially_paid: 'amber', queued: 'violet', connecting: 'violet', ringing: 'violet', ending: 'amber', review: 'amber', banned: 'red', deleted: 'red', offline: 'red', cancelled: 'red', failed: 'red', revoked: 'red', unanswered: 'amber', creating: 'violet', voicemail: 'cyan' };
  return `<span class="chip ${map[v] || 'violet'}">${esc(v)}</span>`;
}
function tierLabel(t) { return t === 'vip' ? 'VIP' : t === 'tester' ? 'Tester' : 'Customer'; }
function tierChip(t) { return `<span class="chip ${t === 'vip' ? 'violet' : t === 'tester' ? 'cyan' : 'green'}">${tierLabel(t)}</span>`; }
function activeBalance() { return me ? (me.wallet.unlimited ? Infinity : (me.wallet.balance_milli - me.wallet.reserved_milli)) : 0; }
function availableDtkText() { if (!me) return '—'; return me.wallet.unlimited ? '∞' : fmtDtk(me.wallet.balance_milli - me.wallet.reserved_milli); }
const COIN_GLYPHS = { btc: '₿', ltc: 'Ł', usdttrc20: '₮', eth: 'Ξ', sol: '◎', trx: 'T' };
function coinGlyph(coin) { return COIN_GLYPHS[coin] || String(coin || '').slice(0, 1).toUpperCase(); }
function coinMeta(coin) { return config?.coins?.[coin] || { name: coin.toUpperCase(), network: coin, symbol: coin.toUpperCase() }; }
const COIN_ICON = `<img src="/ghost/assets/dtk-coin.svg" alt="DTK">`;

function metric(label, v, sub = '') {
  return `<div class="panel metric"><div class="overline">${esc(label)}</div><strong>${v}</strong><small>${sub}</small></div>`;
}
function head(title, sub, action = '') {
  return `<div class="pagehead"><div><h1>${esc(title)}</h1><p class="muted">${esc(sub)}</p></div>${action}</div>`;
}
function table(headers, rows) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function empty(msg) { return `<div class="empty">${esc(msg)}</div>`; }
function btn(label, action, cls = '', extra = '') { return `<button class="${cls}" data-action="${action}" ${extra}>${label}</button>`; }
function icon(name) { return `<img class="mini-icon" src="/ghost/assets/ui-icons/svg/${name}-violet.svg" alt="">`; }

/* ---------------- shell ---------------- */
function setupTelegram() {
  if (!tg) return;
  try {
    tg.ready(); tg.expand(); tg.setHeaderColor?.('#090b10'); tg.setBackgroundColor?.('#090b10');
    try { tg.lockOrientation?.(); } catch {}
    tg.onEvent?.('backButtonClicked', async () => {
      if (closeUserGuide()) return;
      if (tab !== 'dialer') { go('dialer'); return; }
      if (current && !current.ended_at) {
        if (window.confirm('End the active call?')) await endCall();
      }
    });
  } catch {}
}
function syncBackButton() {
  try {
    if (tab !== 'dialer' || (current && !current.ended_at)) tg?.BackButton?.show();
    else tg?.BackButton?.hide();
  } catch {}
}
function serviceStatus() {
  if (!health) return { key: 'offline', label: 'CHECKING' };
  if (!health.ok) return { key: 'offline', label: 'SERVICE OFFLINE' };
  if (quote && quote.free_lines === 0) return { key: 'busy', label: 'ALL LINES BUSY' };
  return { key: 'online', label: 'SYSTEM ONLINE' };
}
function cnamKey() {
  const d = digitsOf(dialerCallerId);
  const complete = (d.length === 10 && !d.startsWith('1')) || (d.length === 11 && d.startsWith('1'));
  const e164 = toE164(d);
  return complete && /^\+1\d{10}$/.test(e164) ? e164 : null;
}
function hasCnam(key) {
  const entry = cnamCache[key];
  if (!entry) return false;
  if (Number(entry.exp) > Date.now()) return true;
  delete cnamCache[key]; saveCnamCache();
  return false;
}
function cachedCnam(key) { return hasCnam(key) ? cnamCache[key].name : null; }
function putCnam(key, name) {
  cnamCache[key] = { name: name || null, exp: Date.now() + (name ? CNAM_TTL_NAME : CNAM_TTL_UNLISTED) };
  saveCnamCache();
}
function saveCnamCache() { try { localStorage.setItem(CNAM_STORE_KEY, JSON.stringify(cnamCache)); } catch {} }
function setCnamChip(state, text) {
  const chip = $('cnam-chip'); if (!chip) return;
  if (!state) { chip.hidden = true; chip.textContent = ''; chip.removeAttribute('data-state'); return; }
  chip.hidden = false; chip.textContent = text; chip.dataset.state = state;
}
function markCnamScanning(on) {
  const wrap = document.querySelector('.input-wrap');
  if (wrap) wrap.classList.toggle('scanning', Boolean(on));
  if (on) setCnamChip('scan', 'cnam lookup');
}
function clearCnamOverlay() {
  stopCnamCycle();
  markCnamScanning(false);
  setCnamChip(null);
  const input = $('caller-id'), stage = $('cnam-stage');
  if (input) input.classList.remove('cnam-on');
  if (stage) {
    stage.hidden = true; stage.textContent = ''; stage.dataset.text = '';
    stage.classList.remove('num', 'name', 'glitching', 'long');
  }
}
function stopCnamCycle() {
  if (!cnamCycle) return;
  clearTimeout(cnamCycle.timer);
  clearTimeout(cnamCycle.scramble);
  cnamCycle = null;
}
function renderCnam(key, name) {
  const input = $('caller-id'), stage = $('cnam-stage');
  if (!input || !stage) return;
  stopCnamCycle();
  markCnamScanning(false);
  const numText = callerDisplay(dialerCallerId) || callerDisplay(key);
  const label = (name ? String(name).toUpperCase().replace(/\s+/g, ' ').trim().slice(0, 32) : 'UNLISTED') || 'UNLISTED';
  stage.hidden = false;
  input.classList.add('cnam-on');
  cnamPreviewName = name ? label : null;
  setCnamChip(name ? 'name' : 'none', name ? 'cnam' : 'no record');
  stage.classList.toggle('long', Math.max(label.length, numText.length) > 12);
  const state = { timer: null, scramble: null };
  cnamCycle = state;
  const paint = (text, cls) => {
    stage.dataset.text = text; stage.textContent = text;
    stage.classList.remove('num', 'name', 'glitching');
    if (cls) stage.classList.add(cls);
  };
  const scramble = (from, to, done) => {
    if (cnamCycle !== state) return;
    stage.classList.remove('num', 'name');
    stage.classList.add('glitching');
    const len = Math.max(from.length, to.length);
    const started = performance.now(), duration = 520;
    const tick = () => {
      if (cnamCycle !== state) return;
      const p = Math.min(1, (performance.now() - started) / duration);
      let out = '';
      for (let i = 0; i < len; i++) {
        const target = to[i] || '';
        if (target === ' ') { out += ' '; continue; }
        const glyph = CNAM_GLYPHS[Math.floor(Math.random() * CNAM_GLYPHS.length)];
        const showTarget = target && (p > 0.78 || Math.random() < p * p * 0.85);
        if (showTarget) out += target;
        else if (p > 0.55 && from[i] === ' ') out += ' ';
        else out += glyph;
      }
      stage.dataset.text = out; stage.textContent = out;
      if (p < 1) {
        state.scramble = setTimeout(tick, 46);
      } else {
        state.scramble = null;
        stage.classList.remove('glitching');
        paint(to, to === label ? 'name' : 'num');
        if (done) done();
      }
    };
    tick();
  };
  const cycle = (first) => {
    if (cnamCycle !== state) return;
    paint(numText, 'num');
    state.timer = setTimeout(() => {
      scramble(numText, label, () => {
        if (cnamCycle !== state) return;
        state.timer = setTimeout(() => {
          scramble(label, numText, () => { if (cnamCycle === state) cycle(false); });
        }, 3400);
      });
    }, first ? 420 : 2600);
  };
  cycle(true);
}
function requestCnam(key) {
  cnamTimer = null;
  if (!cnamEnabled) { setCnamChip('none', 'cnam off'); return; }
  if (hasCnam(key)) { renderCnam(key, cachedCnam(key)); return; }
  if (!cnamPending.has(key)) {
    const task = api(`/cnam?number=${encodeURIComponent(key)}`)
      .then(result => {
        if (result?.ok === false) return { ok: false, name: null, error: result.error || null };
        const name = result?.name ? String(result.name).trim() : null;
        putCnam(key, name);
        return { ok: true, name };
      })
      .catch(() => ({ ok: false, name: null, error: null }))
      .finally(() => { if (cnamPending.get(key) === task) cnamPending.delete(key); });
    cnamPending.set(key, task);
  }
  cnamPending.get(key).then(result => {
    if (cnamKey() !== key) return;
    if (!result.ok) { markCnamScanning(false); setCnamChip('error', result.error === 'sandbox' ? 'sandbox key' : 'cnam offline'); return; }
    renderCnam(key, result.name);
  });
}
function onCallerChanged() {
  clearTimeout(cnamTimer); cnamTimer = null;
  stopCnamCycle();
  const input = $('caller-id'), stage = $('cnam-stage');
  if (input) input.classList.remove('cnam-on');
  if (stage) { stage.hidden = true; stage.textContent = ''; stage.dataset.text = ''; stage.classList.remove('num', 'name', 'glitching', 'long'); }
  markCnamScanning(false);
  setCnamChip(null);
  cnamPreviewName = null;
  if (current) return;
  const key = cnamKey();
  if (!key) return;
  if (!cnamEnabled) { setCnamChip('none', 'cnam off'); return; }
  if (hasCnam(key)) { renderCnam(key, cachedCnam(key)); return; }
  markCnamScanning(true);
  cnamTimer = setTimeout(() => requestCnam(key), 300);
}
function resumeCnam() {
  stopCnamCycle();
  const key = cnamKey();
  if (!key) { clearCnamOverlay(); return; }
  if (!cnamEnabled) { clearCnamOverlay(); setCnamChip('none', 'cnam off'); return; }
  if (hasCnam(key)) { renderCnam(key, cachedCnam(key)); return; }
  markCnamScanning(true);
  clearTimeout(cnamTimer);
  if (cnamPending.has(key)) { requestCnam(key); return; }
  cnamTimer = setTimeout(() => requestCnam(key), 300);
}
function initialsFor(name) {
  return String(name || 'DY').trim().split(/\s+/).slice(0, 2).map(p => p[0].toUpperCase()).join('') || 'DY';
}
function paintAvatar() {
  const el = $('avatar'); if (!el || !avatarObjectUrl) return;
  el.innerHTML = `<img src="${avatarObjectUrl}" alt="">`;
}
async function loadAvatar() {
  const el = $('avatar'); if (!el || !me?.user?.id) return;
  const who = String(me.user.id);
  if (avatarFor === who) { if (avatarObjectUrl) paintAvatar(); return; }
  avatarFor = who;
  if (avatarObjectUrl) { URL.revokeObjectURL(avatarObjectUrl); avatarObjectUrl = null; }
  el.textContent = initialsFor(me.user.name);
  try {
    const res = await fetch(`${API_BASE}/me/photo`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) return;
    const blob = await res.blob();
    if (avatarFor !== who || !blob.size) return;
    avatarObjectUrl = URL.createObjectURL(blob);
    paintAvatar();
  } catch {}
}
function updateHeader() {
  if (!me) return;
  const st = serviceStatus();
  const statusEl = $('status');
  if (statusEl) {
    statusEl.className = `status ${st.key === 'online' ? 'green' : st.key === 'busy' ? 'amber' : 'red'}`;
    statusEl.innerHTML = `<span class="dot"></span> ${st.label}`;
    statusEl.setAttribute('aria-label', `${st.label.toLowerCase()} system status`);
  }
  const bal = $('balance'); if (bal) bal.textContent = availableDtkText();
  const name = $('profile-name');
  if (name) name.innerHTML = `${esc(me.user.name)}<small>${me.admin ? 'Platform owner' : tierLabel(me.tenant.tier)} · ${esc(me.tenant.name)}</small>`;
  const avatar = $('avatar');
  if (avatar) {
    avatar.textContent = initialsFor(me.user.name);
    loadAvatar();
  }
  const dot = $('active-call-dot'); if (dot) dot.hidden = !(current && !current.ended_at);
  const motion = $('motion'); if (motion && ambient) motion.textContent = ambient.enabled ? 'Pause motion' : 'Resume motion';
}
function updateNav() {
  const nav = $('nav'); if (!nav) return;
  const entries = [['dialer', 'call', 'Dialer'], ['stats', 'recents', 'Call stats'], ['wallet', 'contacts', 'Wallet'], ['profile', 'settings', 'Profile']];
  if (me?.admin) entries.push(['admin', 'signal', 'Admin']);
  nav.innerHTML = entries.map(([id, glyph, label]) => `<button data-tab="${id}" ${id === tab ? 'aria-current="page"' : ''}>${icon(glyph)}${label}</button>`).join('');
}
function updateSide() {
  const side = $('side'); if (!side) return;
  const st = serviceStatus();
  const connected = current?.state === 'connected';
  const lines = quote ? `${quote.free_lines ?? 0} / ${quote.available_lines ?? 0}` : '—';
  const recent = calls.slice(0, 4);
  side.innerHTML = `
    <div class="panel">
      <div class="between"><h2>Network status</h2><span class="${st.key === 'online' ? 'green' : st.key === 'busy' ? 'amber' : 'red'} dot"></span></div>
      <div class="between muted"><span>Voice network</span><span class="mono">${esc(st.key)}</span></div>
      <div class="meter"><i style="width:${st.key === 'online' ? 84 : st.key === 'busy' ? 55 : 12}%"></i></div>
      <div class="between muted"><span>Free lines</span><span class="mono">${esc(lines)}</span></div>
      <small>Health checked ${lastHealthCheck ? dateText(lastHealthCheck) : '—'}</small>
    </div>
    <div class="panel">
      <h2>Recent activity</h2>
      ${recent.length ? recent.map(c => `<div class="listrow between"><div><b>${esc(c.destination)}</b><small>${dateText(c.created_at)} · ${esc(callStatusOf(c))}</small></div>
        <button class="plain" aria-label="Redial ${esc(c.destination)}" data-action="redial" data-id="${esc(c.id)}">${icon('call')}</button></div>`).join('') : empty('No calls yet.')}
      ${btn('View call stats', 'tab-stats', 'wide subtle')}
    </div>
    <div class="panel">
      <div class="overline">Ambient engine</div>
      <p style="margin:7px 0">${connected ? 'Signal processing' : 'Standby'}</p>
      ${btn('Test circuit pulse', 'surge', 'wide subtle')}
    </div>`;
}
function updateMotionButton() {
  const motion = $('motion'); if (motion && ambient) motion.textContent = ambient.enabled ? 'Pause motion' : 'Resume motion';
}
function render() {
  stopCnamCycle();
  for(const audio of document.querySelectorAll('audio[id^="rec-audio-"]')){if(audio.src.startsWith('blob:'))URL.revokeObjectURL(audio.src);}
  const navEl = $('nav'); const navLeft = navEl?.scrollLeft || 0;
  const oldTabs = document.querySelector('.tabs'); const tabsLeft = oldTabs?.scrollLeft || 0;
  updateHeader(); updateNav();
  document.body.classList.toggle('dialer-page', tab === 'dialer' && !current && !postCall);
  document.body.classList.toggle('call-page', tab === 'dialer' && (Boolean(current) || Boolean(postCall)));
  const studioActive = tab === 'dialer' && videoMode && !current && !videoSession && !postCall;
  document.body.classList.toggle('video-studio', studioActive);
  document.body.classList.toggle('video-live', tab === 'dialer' && Boolean(videoSession) && !current);
  if (!studioActive && tab !== 'preview' && studioMic) stopStudioMic();
  if (!studioActive && tab !== 'preview' && previewStreamId) stopPreviewVideo();
  const main = $('main'); if (!main) return;
  const previousScreen=$('video-stream');
  // Keep the live MJPEG connection when only controls/status rerender.
  if(previousScreen&&tab==='dialer'&&videoSession?.state==='ready'&&previousScreen.getAttribute('src')===videoStreamUrl(videoSession))previousScreen.remove();
  if (tab === 'dialer') main.innerHTML = current ? callScreen() : videoSession ? videoScreen() : postCall ? postCallScreen() : dialer();
  else if (tab === 'stats') main.innerHTML = statsView();
  else if (tab === 'wallet') main.innerHTML = walletView();
  else if (tab === 'preview') main.innerHTML = previewView();
  else if (tab === 'profile') main.innerHTML = profileView();
  else if (tab === 'admin') main.innerHTML = adminView();
  else main.innerHTML = '';
  const nextScreen=$('video-stream');
  if(previousScreen&&nextScreen&&previousScreen.getAttribute('src')===nextScreen.getAttribute('src'))nextScreen.replaceWith(previousScreen);
  if (navEl) {
    navEl.scrollLeft = navLeft;
    const cur = navEl.querySelector('[aria-current="page"]');
    if (cur) { const c = navEl.getBoundingClientRect(), r = cur.getBoundingClientRect(); if (r.left < c.left) navEl.scrollLeft -= c.left - r.left + 8; else if (r.right > c.right) navEl.scrollLeft += r.right - c.right + 8; }
  }
  const newTabs = document.querySelector('.tabs');
  if (newTabs) {
    newTabs.scrollLeft = tabsLeft;
    const act = newTabs.querySelector('.active');
    if (act) { const c = newTabs.getBoundingClientRect(), r = act.getBoundingClientRect(); if (r.left < c.left) newTabs.scrollLeft -= c.left - r.left + 8; else if (r.right > c.right) newTabs.scrollLeft += r.right - c.right + 8; }
  }
  updateSide();
  if (tab === 'dialer' && current) ensureScope();
  else if (scope) { scope.destroy(); scope = null; }
  applyAudioPrefs();
  updateCallView();
  updateReturnDock();
  ensureTimerLoop();
  bindRendered();
  syncBackButton();
  updateMotionButton();
}

/* ---------------- dialer ---------------- */
function keys(action = 'key') {
  const layout = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['+', ''], ['0', '+'], ['⌫', '']];
  return `<div class="keypad">${layout.map(([k, s]) => `<button class="key" data-action="${k === '⌫' ? 'backspace' : action}" data-value="${esc(k)}">${esc(k)}<small>${esc(s) || '&nbsp;'}</small></button>`).join('')}</div>`;
}
function dialKeys() {
  const digit = (k, label, cls = '') => `<button class="key ${cls}" data-action="key" data-value="${k}">${label || k}</button>`;
  return `<div class="keypad dial-pad">${['1','2','3','4','5','6','7','8','9'].map(x => digit(x)).join('')}${digit('0', '0', 'key-zero')}<button class="key" data-action="backspace" aria-label="Delete digit">⌫</button></div>`;
}
function presetPanel() {
  const selected=videoPresets.find(p=>p.key===videoPresetKey);
  return `<div class="video-preset-panel"><div class="notice experimental-warning" role="note"><b>Experimental features</b><span>KYC Studio tools are experimental. Use at your own risk.</span></div><div class="panel-head between"><span class="overline">KYC Studio</span><span class="chip cyan">REMOTE DEVICE</span></div>
    <div class="preset-scroll">${videoPresets.map(p=>`<button class="preset-card ${p.key===selected?.key?'selected':''}" data-action="video-preset" data-value="${esc(p.key)}"><span class="app-sym">${esc(appSymbol(p))}</span><strong>${esc(p.label)}</strong></button>`).join('')}</div>
    <div class="cloud-launch-status"><div><small>Cloud host</small><b>${esc((gpuStatus?.state||'unknown').toUpperCase())}</b></div><div><small>Warm-up &amp; idle</small><b class="green">Not billed</b></div></div>
    <p class="small muted">Use your own account in the Android app. Loading, sign-in and idle time are not billed.</p>
    ${config?.videoCallMeterConfigured?'':'<p class="small muted">Call metering unavailable — cloud access is unmetered until a verified call provider is connected.</p>'}</div>`;
}
function selectedVideoPreset() {
  return videoPresets.find(p => p.key === videoPresetKey) || videoPresets[0] || null;
}
function videoFxControls() {
  return `<div class="studio-fx">
    <label>Pitch <input id="video-sem" type="range" min="-12" max="12" step="0.5" value="${videoFxSettings.semitones}"><output>${Number(videoFxSettings.semitones).toFixed(1)}</output></label>
    <label>Gain <input id="video-gain" type="range" min="0.2" max="3" step="0.05" value="${videoFxSettings.gain}"><output>${Number(videoFxSettings.gain).toFixed(2)}</output></label>
    <label>Clarity <input id="video-clarity" type="range" min="0" max="1" step="0.05" value="${videoFxSettings.clarity}"><output>${Number(videoFxSettings.clarity).toFixed(2)}</output></label>
  </div>`;
}
function studioFaceSelection() {
  const face = videoModels.find(m => m.id === studioFaceId) || videoModels[0] || null;
  const typed = studioFaceRef.trim();
  const ref = typed || (face?.ref || '').trim();
  const kind = typed ? (/\.(mp4|webm|mov)(\?|$)/i.test(typed) ? 'video' : 'image') : (face?.source_kind || 'image');
  const label = typed ? 'Studio ref' : (face?.label || 'No face model');
  return { face, ref, kind, label };
}
function studioPreviewMediaHtml() {
  const { face, ref, kind, label } = studioFaceSelection();
  const direct = /^(https?:\/\/|data:image\/|data:video\/)/i.test(ref) || (ref.startsWith('/') && ref.length > 1);
  if (face?.has_file && !studioFaceRef.trim()) {
    const url = `${API_BASE}/video/models/${encodeURIComponent(face.id)}/file?token=${encodeURIComponent(token || '')}`;
    return `<img class="preview-media" src="${esc(url)}" alt="${esc(label)}">`;
  }
  if (direct && kind === 'video') return `<video class="preview-media" src="${esc(ref)}" muted loop autoplay playsinline></video>`;
  if (direct) return `<img class="preview-media" src="${esc(ref)}" alt="${esc(label)}">`;
  return `<div class="preview-testcard"><div class="pt-bars" aria-hidden="true"></div><span>${esc(label)}</span><small>${ref ? 'source queued · relay pending' : 'select face or paste ref'}</small></div>`;
}
function videoLibraryHtml() {
  const faces = videoModels.filter(m => m.has_file || m.uploaded);
  const voices = videoVoices.filter(m => m.has_file || m.uploaded);
  const faceCard = m => `<div class="lib-card ${m.id === studioFaceId ? 'selected' : ''}">
    <button class="lib-main" data-action="studio-pick-face" data-id="${esc(m.id)}" title="${esc(m.label)}">
      <span class="lib-thumb">${m.has_file ? `<img src="${esc(`${API_BASE}/video/models/${encodeURIComponent(m.id)}/file?token=${encodeURIComponent(token || '')}`)}" alt="">` : 'FACE'}</span>
      <span class="lib-meta"><strong>${esc(m.label)}</strong><small>${Math.max(1, Math.round((m.bytes || 0) / 1024))} KB</small></span>
    </button>
    <button class="lib-del" data-action="video-face-delete" data-id="${esc(m.id)}" title="Delete image">×</button>
  </div>`;
  const voiceCard = m => `<div class="lib-card ${m.id === studioVoiceId ? 'selected' : ''}">
    <button class="lib-main" data-action="studio-pick-voice" data-id="${esc(m.id)}" title="${esc(m.label)}">
      <span class="lib-meta"><strong>${esc(m.label)}</strong><small>${m.duration_ms ? `${(m.duration_ms / 1000).toFixed(1)}s` : 'audio'} · ${Math.max(1, Math.round((m.bytes || 0) / 1024))} KB</small></span>
    </button>
    <button class="lib-play" data-action="voice-preview" data-id="${esc(m.id)}" title="Preview voice">▶</button>
    <button class="lib-del" data-action="video-voice-delete" data-id="${esc(m.id)}" title="Delete voice">×</button>
  </div>`;
  return `<div class="studio-library">
    <div class="lib-head"><span class="overline">Face library</span><small>${faces.length}/12</small></div>
    <div class="lib-row">${faces.length ? faces.map(faceCard).join('') : '<span class="mini-note">No uploaded faces yet.</span>'}</div>
    <div class="lib-head"><span class="overline">Voice library</span><small>${voices.length}/12</small></div>
    <div class="lib-row">${voices.length ? voices.map(voiceCard).join('') : '<span class="mini-note">No uploaded voices yet.</span>'}</div>
  </div>`;
}
function updateStudioPreview() {
  const el = $('studio-preview-media'); if (!el) return;
  el.innerHTML = studioPreviewMediaHtml();
  const sel = studioFaceSelection();
  const name = $('studio-preview-name'); if (name) name.textContent = sel.label;
  const voice = videoVoices.find(m => m.id === studioVoiceId) || videoVoices[0] || null;
  const vn = $('studio-preview-voice'); if (vn) vn.textContent = studioVoiceRef.trim() || voice?.label || 'no voice';
}
function studioPreviewPane() {
  const preset = selectedVideoPreset();
  const side = preset?.camera === 'back' ? 'REAR CAM' : 'FRONT CAM';
  const sel = studioFaceSelection();
  const voice = videoVoices.find(m => m.id === studioVoiceId) || videoVoices[0] || null;
  const vlabel = studioVoiceRef.trim() || voice?.label || 'no voice';
  const liveUrl = previewStreamId ? `${API_BASE}/video/preview/${encodeURIComponent(previewStreamId)}/stream?token=${encodeURIComponent(token || '')}` : '';
  return `<div class="studio-preview">
    <div class="preview-head between"><span class="overline">Camera preview</span><span class="row" style="gap:5px"><span class="chip cyan">${side}</span><span class="chip ${previewStreamId ? 'green' : ''}">${previewStreamId ? 'LIVE DEEPFAKE' : previewStarting ? 'STARTING' : 'IDLE'}</span></span></div>
    <div class="preview-frame" id="studio-preview-media">${liveUrl ? `<img class="preview-media" src="${esc(liveUrl)}" alt="Live deepfake preview" draggable="false">` : studioPreviewMediaHtml()}</div>
    <div class="preview-meta">
      <div><small>Face</small><strong id="studio-preview-name">${esc(sel.label)}</strong></div>
      <div><small>Voice</small><strong id="studio-preview-voice">${esc(vlabel)}</strong></div>
    </div>
    <div class="studio-mic-row">
      <div class="studio-mic-meter"><i id="studio-mic-bar"></i></div>
      <span id="studio-mic-status" class="small muted">mic off</span>
      <button class="ghost small-btn" data-action="studio-mic">${studioMic ? 'Stop mic test' : 'Test mic'}</button>
      <button class="ghost small-btn" data-action="voice-preview" data-id="${esc(voice?.id || '')}" ${!voice ? 'disabled' : ''}>▶ Voice</button>
    </div>
    <details class="preview-apps">
      <summary>Apps receiving this feed · ${videoPresets.length}</summary>
      <div class="app-feed-grid">${videoPresets.map(p => `<span class="app-chip" title="${esc(p.label)}"><span class="app-sym">${esc(appSymbol(p))}</span><span>${esc(p.label)}</span></span>`).join('')}</div>
    </details>
  </div>`;
}
function studioControls() {
  const face = videoModels.find(m => m.id === studioFaceId) || videoModels[0] || null;
  const voice = videoVoices.find(m => m.id === studioVoiceId) || videoVoices[0] || null;
  return `<div class="studio-controls">
    <div class="formrow"><label for="studio-face">Face</label>
      <select id="studio-face">${videoModels.length ? videoModels.map(m => `<option value="${esc(m.id)}" ${m.id === (studioFaceId || face?.id) ? 'selected' : ''}>${esc(m.label)}</option>`).join('') : `<option value="">No face model</option>`}</select>
      <input type="file" id="face-upload" accept="image/jpeg,image/png,image/webp" hidden>
      <button type="button" class="ghost small-btn" data-action="pick-face-file">Upload image</button>
    </div>
    <div class="formrow"><label for="studio-voice">Voice</label>
      <select id="studio-voice">${videoVoices.length ? videoVoices.map(m => `<option value="${esc(m.id)}" ${m.id === (studioVoiceId || voice?.id) ? 'selected' : ''}>${esc(m.label)}</option>`).join('') : `<option value="">No voice model</option>`}</select>
      <input type="file" id="voice-upload" accept="audio/*" hidden>
      <button type="button" class="ghost small-btn" data-action="pick-voice-file">Upload audio</button>
    </div>
    ${videoLibraryHtml()}
    ${videoFxControls()}
  </div>`;
}
function activeScriptVersion() {
  const id = scriptJob?.selected_version_id || scriptVersions.find(v => v.selected)?.id;
  return scriptVersions.find(v => v.id === id) || scriptVersions.find(v => v.selected) || null;
}
const SCRIPT_QUIPS = [
  'Generating three versions…','Sharpening the words…','Adding a little menace…','Testing the pauses…',
  'Keeping the lies consistent…','Polishing the close…','Warming up the silver tongue…','Compiling plausible deniability…',
  'Checking the fine print for loopholes…','Bribing the cursor with attention…','Running the script through spellcheck…',
  'Consulting the ghost in the machine…','Routing the call through the panic department…','Applying gentle psychological WD-40…',
  'Measuring the target’s patience in pixels…','Putting the “social” in social engineering…','Hiding the wires behind a confident smile…',
  'Practising the concerned-but-professional voice…','Loading the tiny violin…','Tuning the pressure valve…','Making the fine print look friendly…',
  'Double-checking that nothing sounds like a robot…','Giving the scam a fresh coat of trust…','Rebranding suspicion as customer care…',
  'Warming the hold music…','Tightening the verbal handcuffs…','Asking the oracle for three angles…','Doing crimes against punctuation…'
];
const SCRIPT_LATE_QUIPS = [
  'Almost ready to ruin someone’s afternoon…','Final touches in the shadows…','Almost there — keep the phone close…',
  'The model is making suspiciously long eye contact…','Last coat of charm going on now…','Wrapping the script in a very trustworthy trench coat…',
  'Nearly cooked — do not open the oven…','Final pass: hiding the sharp edges…','One last polish before the performance…'
];
function scriptStudioView() {
  const ready = scriptJob?.status === 'ready' && scriptVersions.length >= 2;
  const busy = scriptBusy || ['queued', 'generating'].includes(scriptJob?.status);
  const selected = activeScriptVersion();
  return `<div class="script-studio">
    <div class="between script-head"><div><h2>Script Studio</h2><small>AI-assisted call scripts</small></div><span class="chip violet">2.5 DTK · 2+1 VERSIONS</span></div>
    ${!ready ? `<div class="script-form">
      <div class="script-pressure-row"><label for="script-pressure">Pressure</label><select id="script-pressure"><option value="normal" ${scriptDraft.pressure==='normal'?'selected':''}>Normal</option><option value="mild" ${scriptDraft.pressure==='mild'?'selected':''}>Mild</option><option value="high" ${scriptDraft.pressure==='high'?'selected':''}>High (caution)</option></select><span>${scriptDraft.pressure==='high'?'Maximum urgency and assertive close.':scriptDraft.pressure==='mild'?'Soft rapport and easy exit.':'Balanced pacing and stakes.'}</span></div>
      <label class="script-field"><span><b>Context</b><button type="button" class="script-max-btn" data-action="maximize-script" data-field="context" title="Expand this prompt">${scriptMaxBusy==='context'?'<span class="spinner"></span> Evilizing…':'⚡ Maximize'}</button></span><textarea id="script-context" maxlength="4000" rows="3" placeholder="Describe the scenario, audience, organization and constraints...">${esc(scriptDraft.context)}</textarea></label>
      <label class="script-field"><span><b>Desired outcome</b><button type="button" class="script-max-btn" data-action="maximize-script" data-field="outcome" title="Expand this prompt">${scriptMaxBusy==='outcome'?'<span class="spinner"></span> Evilizing…':'⚡ Maximize'}</button></span><textarea id="script-outcome" maxlength="2000" rows="2" placeholder="What should the call achieve?">${esc(scriptDraft.outcome)}</textarea></label>
      <label class="script-field"><span><b>Additional details</b><small>(optional)</small><button type="button" class="script-max-btn" data-action="maximize-script" data-field="details" title="Expand this prompt">${scriptMaxBusy==='details'?'<span class="spinner"></span> Evilizing…':'⚡ Maximize'}</button></span><textarea id="script-details" maxlength="4000" rows="2" placeholder="Comments, tone, exclusions, attachment text...">${esc(scriptDraft.details)}</textarea>
        <div class="script-attach-row"><label class="script-attach-btn" for="script-attach-input">📎 Attach file<input id="script-attach-input" type="file" accept=".txt,.md,.csv,.json,.log,.xml,.pdf,text/plain,application/pdf" multiple hidden></label><span>txt, md, csv, json or pdf · up to 5 MB</span></div>
        ${scriptAttachments.length ? `<div class="script-attach-list">${scriptAttachments.map((a, i) => `<span class="script-attach-chip"><b>${esc(a.name)}</b><small>${a.text.length} chars</small><button type="button" data-action="remove-script-attachment" data-index="${i}" aria-label="Remove ${esc(a.name)}">✕</button></span>`).join('')}</div>` : ''}
      </label>
      <button class="primary wide script-generate" data-action="generate-script" ${busy ? 'disabled' : ''}>${busy ? 'Writing 2 versions…' : 'Generate 2 versions · 2.5 DTK'}</button>
      ${busy ? (() => { const started = Date.parse(scriptJob?.created_at || '') || Date.now(); const late = Date.now() - started > 40000; const lines = late ? SCRIPT_LATE_QUIPS : SCRIPT_QUIPS; return `<p class="script-progress"><span class="spinner"></span>${esc(lines[Math.floor(Date.now()/2400)%lines.length])}</p>`; })() : ''}
      ${scriptJob?.status === 'failed' ? `<p class="script-error">Generation failed${scriptJob.error ? ' (' + esc(scriptJob.error) + ')' : ''}. 2.5 DTK refunded — try again.</p>` : ''}
    </div>` : `<div class="script-ready-head"><b>Choose a version</b><span class="script-head-actions"><button class="subtle" data-action="open-script-library">Library</button><button class="subtle" data-action="compare-scripts">Compare</button><button class="subtle" data-action="new-script">New script</button></span></div>
      <div class="script-versions">${scriptVersions.map(v => `<button class="script-version ${selected?.id === v.id ? 'selected' : ''}" data-action="select-script" data-id="${esc(v.id)}"><span class="script-vnum">V${v.variant}</span><b>${esc(v.title || 'Version ' + v.variant)}</b><small>${esc((v.body || '').replace(/\s+/g, ' ').slice(0, 110))}…</small></button>`).join('')}</div>
      ${scriptVersions.length === 2 ? `<div class="script-third-box"><label for="script-third-feedback">Not feeling either? Tell the AI what to change — or what you dislike — and it gets one more shot.</label><textarea id="script-third-feedback" rows="2" maxlength="2000" placeholder="Too soft, too long, wrong angle, missing close...">${esc(scriptThirdFeedback)}</textarea><button class="primary wide" data-action="generate-third-script" ${scriptThirdBusy ? 'disabled' : ''}>${scriptThirdBusy ? '<span class="spinner"></span>Writing your third version…' : 'Generate third version'}</button></div>` : ''}
      ${selected ? `<div class="script-editor-wrap"><div class="between"><b>Edit selected version</b><span class="muted"><span id="script-save-state">${selected.history?.length ? `History ${selected.history.length}` : 'Autosave'}</span> · ${selected.body.split(/\n/).length} lines</span></div><textarea id="script-editor" class="script-editor" rows="10" spellcheck="true">${esc(scriptEditBody || selected.body)}</textarea><div class="script-actions"><button class="primary" data-action="save-script">Save edits</button><button class="ghost" data-action="download-script">Export .txt</button><button class="ghost reader-launch" data-action="open-reader">▤ Open Reader</button><button class="primary script-use-call" data-action="use-script-call">☎ Use script &amp; call</button></div></div>` : ''}`}
  </div>`;
}
async function loadScriptStudio() {
  try {
    const list = await api('/scripts');
    const latest = list[0];
    if (latest && !scriptJob) {
      const job = latest.status === 'ready' ? await api('/scripts/' + latest.id) : latest;
      scriptJob = job;
      scriptVersions = job.versions || [];
      scriptEditBody = activeScriptVersion()?.body || '';
      if (['queued', 'generating'].includes(job.status)) pollScriptJob(job.id);
    }
  } catch {}
}
function pickScriptSelection(versions) {
  scriptVersions = versions || [];
  scriptEditBody = activeScriptVersion()?.body || scriptVersions.find(v => v.selected)?.body || '';
}
async function pollScriptJob(id) {
  clearTimeout(scriptPoll);
  const tick = async () => {
    if (!scriptJob || scriptJob.id !== id) return;
    try {
      const job = await api('/scripts/' + id);
      scriptJob = job;
      if (job.status === 'ready') { pickScriptSelection(job.versions || []); scriptBusy = false; render(); return; }
      if (job.status === 'failed') { scriptBusy = false; render(); return; }
      render();
    } catch {}
    scriptPoll = setTimeout(tick, 1800);
  };
  scriptPoll = setTimeout(tick, 1200);
}
async function maximizeScriptFieldPrompt(field) {
  if (scriptMaxBusy) return;
  const text = String(scriptDraft[field] || '').trim();
  if (!text) return toast('Type a few words in ' + field + ' first');
  scriptMaxBusy = field; render();
  try {
    const res = await api('/scripts/maximize', { field, text, pressure: scriptDraft.pressure || 'normal' }, { timeoutMs: 240000 });
    scriptDraft[field] = res.text || text;
    scriptMaxBusy = ''; render();
    toast('Prompt expanded');
  } catch (error) { scriptMaxBusy = ''; render(); toast(error.message); }
}
async function generateThirdScript() {
  if (scriptThirdBusy || !scriptJob) return;
  scriptThirdBusy = true; render();
  try {
    const res = await api(`/scripts/${scriptJob.id}/third`, { feedback: scriptThirdFeedback.trim() }, { timeoutMs: 600000 });
    pickScriptSelection(res.versions || []);
    scriptJob = { ...scriptJob, versions: res.versions || [] };
    scriptThirdBusy = false; scriptThirdFeedback = ''; render(); toast('Third version ready');
  } catch (error) { scriptThirdBusy = false; render(); toast(error.message); }
}
async function generateScript() {
  if (scriptBusy) return;
  if (scriptDraft.context.trim().length < 10) return toast('Add more context (10+ characters)');
  if (scriptDraft.outcome.trim().length < 3) return toast('Describe the desired outcome');
  scriptBusy = true; scriptJob = null; scriptVersions = []; scriptEditBody = ''; scriptRequestKey = crypto.randomUUID(); scriptThirdFeedback = ''; render();
  const attachmentText = scriptAttachments.map(a => `[Attachment: ${a.name}]\n${a.text}`).join('\n\n');
  const details = [scriptDraft.details.trim(), attachmentText].filter(Boolean).join('\n\n').slice(0, 12000);
  try {
    const job = await api('/scripts/generate', { context: scriptDraft.context.trim(), outcome: scriptDraft.outcome.trim(), details, pressure: scriptDraft.pressure || 'normal', idempotencyKey: scriptRequestKey });
    scriptJob = job; scriptRequestKey = ''; pollScriptJob(job.id); render();
  } catch (error) { scriptBusy = false; scriptRequestKey = ''; render(); toast(error.message); }
}
async function selectScriptVersion(id) {
  if (!scriptJob) return;
  try {
    const res = await api(`/scripts/${scriptJob.id}/select`, { versionId: id });
    pickScriptSelection(res.versions || []);
    scriptJob = { ...scriptJob, selected_version_id: id };
    scriptAttachedAt = Date.now();
    try { localStorage.setItem('dysco-script-attached-at', String(scriptAttachedAt)); } catch {}
    render();
  } catch (error) { toast(error.message); }
}
function scheduleScriptAutosave() {
  clearTimeout(scriptAutosaveTimer);
  const state = $('script-save-state'); if (state) state.textContent = 'Saving…';
  const jobId = scriptJob?.id, version = activeScriptVersion();
  if (!jobId || !version) return;
  const vid = version.id, body = scriptEditBody;
  scriptAutosaveTimer = setTimeout(async () => {
    if (!scriptJob || scriptJob.id !== jobId) return;
    try {
      const saved = await api(`/scripts/${jobId}/versions/${vid}`, { body });
      scriptVersions = scriptVersions.map(x => x.id === saved.id ? saved : x);
      const st = $('script-save-state'); if (st) st.textContent = 'Saved';
    } catch { const st = $('script-save-state'); if (st) st.textContent = 'Save failed'; }
  }, 900);
}
async function saveScriptEdits() {
  const v = activeScriptVersion(); if (!v || !scriptJob) return;
  try {
    const saved = await api(`/scripts/${scriptJob.id}/versions/${v.id}`, { body: scriptEditBody || v.body });
    scriptVersions = scriptVersions.map(x => x.id === saved.id ? saved : x);
    scriptEditBody = saved.body; render(); toast('Script saved');
  } catch (error) { toast(error.message); }
}
async function downloadSelectedScript() {
  const v = activeScriptVersion(); if (!v) return;
  const body = scriptEditBody || v.body;
  const url = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
  const a = document.createElement('a'); a.href = url; a.download = `dysco-script-${v.variant}.txt`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  try {
    await api(`/scripts/${scriptJob.id}/telegram`, { versionId: v.id, body });
    toast('Script downloaded and sent to Telegram');
  } catch (error) { toast('Script downloaded · Telegram: ' + error.message); }
}
function readerSpeedFromSlider(pos) {
  const p = Math.max(0, Math.min(100, Number(pos) || 0));
  if (p <= 20) return 1 + (p / 20) * 7;
  if (p <= 70) return 8 + ((p - 20) / 50) * 16;
  return 24 + ((p - 70) / 30) * 40;
}
let scriptReaderState = null;
function splitScriptSections(body) {
  const lines = String(body || '').split(/\r?\n/);
  const isHead = line => {
    const t = line.trim();
    if (!t || t.length > 64) return false;
    if (/^(?:#{1,3}\s*)?(?:opening|introduction|rapport|discovery|qualification|pitch|script|objections?|objection handling|close|closing|notes|compliance|follow[- ]?up|outcome|objective)\b[:\s-]*$/i.test(t)) return true;
    return /^[A-Z][A-Z0-9 /&()'-]{3,}:?$/.test(t) && !/[.!?]$/.test(t);
  };
  const sections = []; let cur = { title: 'Start', lines: [] };
  for (const line of lines) {
    if (isHead(line) && cur.lines.some(l => l.trim())) { sections.push(cur); cur = { title: line.trim().replace(/^#+\s*/, '').replace(/:$/, ''), lines: [] }; }
    else cur.lines.push(line);
  }
  if (cur.lines.some(l => l.trim()) || !sections.length) sections.push(cur);
  return sections.map(s => ({ title: s.title, text: s.lines.join('\n').trim() }));
}
function formatScriptText(text) {
  return String(text || '').split('\n').map(line => {
    const m = line.match(/^(\s*)(Victim|Reader|Caller|Representative|Agent|Customer|Operator)\s*([:\-–])\s*(.*)$/i);
    if (!m) return esc(line);
    const role = m[2].toLowerCase();
    const cls = ['victim','customer'].includes(role) ? 'victim' : 'caller';
    return `${m[1]}<span class="speaker-tag speaker-${cls}">${esc(m[2])}${esc(m[3])}</span> ${esc(m[4])}`;
  }).join('\n');
}
function closeScriptReader() {
  const st = scriptReaderState; if (!st) return;
  scriptReaderState = null;
  cancelAnimationFrame(st.raf);
  document.removeEventListener('keydown', st.keyHandler, true);
  st.el.remove();
  document.body.classList.remove('reader-open');
}
async function openScriptReader() {
  let v = activeScriptVersion();
  if (!v && current?.script_version_id) {
    try {
      const sv = await api(`/calls/${current.id}/script`);
      scriptVersions = [sv]; v = sv; scriptEditBody = sv.body;
    } catch {}
  }
  if (!v) return toast('Choose a script version first');
  closeScriptReader();
  const body = scriptEditBody || v.body;
  const sections = splitScriptSections(body);
  const el = document.createElement('div');
  el.className = 'script-reader-overlay'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Script Reader');
  el.innerHTML = `<div class="reader-top"><div class="reader-title"><span class="overline">Script Reader</span><b>${esc(v.title || 'Version ' + v.variant)}</b></div><button class="reader-close" data-reader="close" aria-label="Close reader">✕</button></div>
    <div class="reader-tools"><button data-reader="font-down">A−</button><button data-reader="font-up">A+</button><span class="reader-font-size" data-reader="font-size">24px</span><button data-reader="pause">Pause</button><label class="reader-speed">Speed <input type="range" min="0" max="100" step="1" value="51" data-reader="speed"><span class="reader-speed-value" data-reader="speed-value">18.0 px/s</span></label><span class="reader-progress" data-reader="progress">0%</span></div>
    ${sections.length > 1 ? `<div class="reader-sections">${sections.map((sec, i) => `<button data-reader="jump" data-index="${i}">${esc(sec.title)}</button>`).join('')}</div>` : ''}
    <div class="reader-text" tabindex="0"><div class="reader-body">${sections.map((sec, i) => `<section class="reader-section" data-sec="${i}">${sections.length > 1 && sec.title ? `<h4>${esc(sec.title)}</h4>` : ''}<pre>${formatScriptText(sec.text)}</pre></section>`).join('')}</div></div>
    <div class="reader-foot"><div class="reader-call-controls"><button class="reader-btn-dialer" data-reader="dialer">Dialer</button><button class="primary reader-btn-pause" data-reader="pause">Pause</button><button class="reader-btn-mute" data-reader="mute">${muted ? 'Unmute' : 'Mute'}</button><button class="reader-btn-hold" data-reader="hold">${held ? 'Resume' : 'Hold'}</button><button class="danger reader-btn-end" data-reader="end">END</button></div></div>`;
  document.body.appendChild(el);
  const content = el.querySelector('.reader-text');
  const st = { el, content, raf: 0, paused: false, speed: 18, font: 24, last: performance.now(), position: content.scrollTop || 0, keyHandler: null };
  const setFont = n => {
    st.font = Math.max(16, Math.min(44, n));
    el.style.setProperty('--reader-font', st.font + 'px');
    content.querySelectorAll('pre').forEach(p => p.style.setProperty('font-size', st.font + 'px', 'important'));
    const fs = el.querySelector('[data-reader="font-size"]'); if (fs) fs.textContent = st.font + 'px';
  };
  const setPaused = p => { st.paused = p; const b = el.querySelector('.reader-foot [data-reader="pause"]'); if (b) b.textContent = p ? 'Resume' : 'Pause'; const t = el.querySelector('.reader-tools [data-reader="pause"]'); if (t) t.textContent = p ? 'Resume' : 'Pause'; };
  setFont(24);
  el.addEventListener('click', e => {
    const hit = e.target.closest('[data-reader]'); const action = hit?.dataset.reader; if (!action) return;
    if (action === 'close') closeScriptReader();
    else if (action === 'font-up') setFont(st.font + 2);
    else if (action === 'font-down') setFont(st.font - 2);
    else if (action === 'pause') setPaused(!st.paused);
    else if (action === 'mute') { toggleMute(); const b = el.querySelector('.reader-call-controls [data-reader="mute"]'); if (b) b.textContent = muted ? 'Unmute' : 'Mute'; }
    else if (action === 'hold') { toggleHold(); const b = el.querySelector('.reader-call-controls [data-reader="hold"]'); if (b) b.textContent = held ? 'Resume' : 'Hold'; }
    else if (action === 'dialer') { closeScriptReader(); if (tab !== 'dialer') void go('dialer'); else if (!current) { scriptMode = false; render(); } }
    else if (action === 'end') { closeScriptReader(); endCall(); }
    else if (action === 'jump') { const sec = content.querySelector(`[data-sec="${hit.dataset.index}"]`); if (sec) content.scrollTop = sec.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop; }
  });
  const speedInput = el.querySelector('[data-reader="speed"]');
  speedInput.addEventListener('input', e => {
    st.speed = readerSpeedFromSlider(e.target.value);
    const label = el.querySelector('[data-reader="speed-value"]'); if (label) label.textContent = st.speed.toFixed(1) + ' px/s';
    st.last = performance.now();
    if (st.paused) setPaused(false);
  });
  st.keyHandler = e => {
    if (!scriptReaderState) return;
    if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); setPaused(!st.paused); }
    else if (e.key === 'Escape') { e.preventDefault(); closeScriptReader(); }
  };
  document.addEventListener('keydown', st.keyHandler, true);
  document.body.classList.add('reader-open');
  const loop = now => {
    if (!scriptReaderState || scriptReaderState !== st) return;
    const dt = Math.min(80, now - st.last); st.last = now;
    if (!st.paused) {
      const current = content.scrollTop;
      if (Math.abs(current - st.position) > 1.5) st.position = current;
      const max = Math.max(0, content.scrollHeight - content.clientHeight);
      st.position = Math.min(max, st.position + st.speed * dt / 1000);
      content.scrollTop = st.position;
      const pct = max > 0 ? Math.min(100, Math.round(content.scrollTop / max * 100)) : 100;
      el.querySelector('[data-reader="progress"]').textContent = pct + '%';
    }
    st.raf = requestAnimationFrame(loop);
  };
  scriptReaderState = st; st.raf = requestAnimationFrame(loop);
}
function closeScriptOverlay(id) { document.getElementById(id)?.remove(); }
function openScriptCompare() {
  if (scriptVersions.length < 2) return toast('Generate two versions first');
  closeScriptOverlay('script-compare');
  const el = document.createElement('div'); el.id = 'script-compare'; el.className = 'script-compare-overlay'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
  el.innerHTML = `<div class="reader-top"><div class="reader-title"><span class="overline">Compare versions</span><b>Pick the strongest script</b></div><button class="reader-close" data-compare="close">✕</button></div>
    <div class="compare-grid">${scriptVersions.map(v => `<article class="compare-col"><header><span class="script-vnum">V${v.variant}</span><b>${esc(v.title || 'Version ' + v.variant)}</b></header><pre>${esc(v.body)}</pre><button class="primary wide" data-compare-select="${esc(v.id)}">Choose V${v.variant}</button></article>`).join('')}</div>`;
  document.body.appendChild(el);
  el.addEventListener('click', async e => {
    if (e.target.closest('[data-compare="close"]')) return el.remove();
    const select = e.target.closest('[data-compare-select]'); if (!select) return;
    el.remove(); await selectScriptVersion(select.dataset.compareSelect);
  });
}
async function openScriptLibrary() {
  let list = [];
  try { list = await api('/scripts'); } catch (e) { return toast(e.message); }
  closeScriptOverlay('script-library');
  const el = document.createElement('div'); el.id = 'script-library'; el.className = 'script-compare-overlay'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
  el.innerHTML = `<div class="reader-top"><div class="reader-title"><span class="overline">Script library</span><b>Recent scripts</b></div><button class="reader-close" data-library="close">✕</button></div>
    <div class="script-library-list">${list.length ? list.map(j => `<div class="library-row"><div><b>${esc((j.context || '').slice(0, 80))}</b><small>${esc(j.status)} · ${esc(j.pressure || 'normal')} · ${dateText(j.created_at)}</small></div><button class="${j.status === 'ready' ? 'primary' : 'ghost'}" data-library-open="${esc(j.id)}" ${j.status === 'ready' ? '' : 'disabled'}>Open</button></div>`).join('') : empty('No scripts yet')}</div>`;
  document.body.appendChild(el);
  el.addEventListener('click', async e => {
    if (e.target.closest('[data-library="close"]')) return el.remove();
    const open = e.target.closest('[data-library-open]'); if (!open) return;
    try { const job = await api('/scripts/' + open.dataset.libraryOpen); scriptJob = job; pickScriptSelection(job.versions || []); scriptMode = true; el.remove(); render(); }
    catch (error) { toast(error.message); }
  });
}
function dialer() {
  return `<div class="dial-wrap">
    <div class="panel dial">
      <div class="dialer-top"><div class="dialer-tools"><button class="quick-dial-btn" data-action="quick-destinations" aria-label="Saved and recent destinations" title="Saved and recent destinations">${icon('contacts')}<span>Recents</span></button></div><button class="balance dialer-balance" data-tab="wallet" aria-label="Wallet balance"><img src="/ghost/assets/dtk-coin.svg" alt=""><span id="balance">${availableDtkText()}</span><small>DTK</small><span id="active-call-dot" class="call-dot" hidden title="Call active"></span></button></div>
      ${!scriptMode && activeScriptVersion() ? `<div class="attached-script" data-action="open-reader" role="button" tabindex="0" title="Open script in Reader"><span class="attached-open-btn"><span class="overline">Script in Reader</span><span class="attached-open-arrow">▸</span></span><b>${esc(activeScriptVersion().title || 'Version ' + activeScriptVersion().variant)}</b>${(() => { const av = activeScriptVersion(); const edited = av && ((scriptAttachedAt && Date.parse(av.updated_at || '') > scriptAttachedAt) || (scriptEditBody && scriptEditBody !== av.body)); return edited ? '<button type="button" class="script-edited-dot" data-action="edit-attached-script" title="Edited — open Script Studio" aria-label="Edited — open Script Studio"></button>' : ''; })()}<button class="subtle" data-action="clear-script" aria-label="Remove attached script">✕</button></div>` : ''}
      ${scriptMode ? scriptStudioView() : videoMode ? `${presetPanel()}` : `<div class="field-stack" data-field-wrap="caller">
        <div class="field-label-row"><label for="caller-id">Show this caller ID</label><span class="cnam-chip" id="cnam-chip" hidden></span></div>
        <div class="caller-row">
          <div class="input-wrap">
            <input id="caller-id" class="dial-input" type="text" readonly inputmode="none" autocomplete="off" value="${esc(callerDisplay(dialerCallerId))}" data-field="caller" aria-label="Caller ID to display">
            <div class="cnam-stage" id="cnam-stage" aria-hidden="true" hidden></div>
          </div>
          <button class="lock-btn ${lockedCallerId ? 'locked' : ''}" data-action="toggle-lock" aria-label="${lockedCallerId ? 'Unlock caller ID' : 'Lock caller ID'}" title="${lockedCallerId ? 'Caller ID locked — tap to unlock' : 'Lock this caller ID for future calls'}">${lockedCallerId ? '🔒' : '🔓'}</button>
        </div>
      </div>
      <div class="field-stack" data-field-wrap="destination">
        <div class="field-label-row"><label for="number">Destination number</label><button class="country-picker" id="country-picker" data-action="choose-country" aria-label="Choose international dialing code">${esc(dialingRegion(dialerDestination)?.code||'International')} ▾</button></div>
        <div class="caller-row">
          <input id="number" class="dial-input" type="text" readonly inputmode="none" autocomplete="off" maxlength="25" aria-label="Destination number" value="${esc(formatDestination(dialerDestination))}" data-field="destination">
          <button class="lock-btn ${lockedDestination ? 'locked' : ''}" data-action="toggle-dest-lock" aria-label="${lockedDestination ? 'Unlock destination' : 'Lock destination'}" title="${lockedDestination ? 'Destination locked — tap to unlock' : 'Lock this destination for future calls'}">${lockedDestination ? '🔒' : '🔓'}</button>
        </div>
      </div>
      ${dialKeys()}`}
      <div class="dial-mode-row">
        <button class="mode-btn ${!scriptMode && !videoMode ? 'selected' : ''}" data-action="dial-mode" data-value="voice">Voice</button>
        <button class="mode-btn ${scriptMode ? 'selected' : ''}" data-action="dial-mode" data-value="script">Script Studio</button>
      </div>
      ${scriptMode ? '' : `<button class="primary wide" data-action="call" id="start" disabled>${icon('call')} &nbsp; ${videoMode ? `LAUNCH ${esc((videoPresets.find(p => p.key === videoPresetKey)?.label || 'CLOUD VIDEO').toUpperCase())}` : 'INITIATE CALL'}</button>`}
    </div>
  </div>`;
}

function updateDestinationDisplay() {
  const input=$('number');
  if(input)input.value=formatDestination(dialerDestination);
  const country=$('country-picker');
  if(country){const region=dialingRegion(dialerDestination);country.textContent=(region?.code||'International')+' ▾';country.title=region?.label||'Enter country code manually';}
}
function openCountryPicker() {
  info('International dialing code', `<p class="muted">Selecting a country code starts a new destination. You can also remove +1 with backspace and enter any supported code.</p>
  <input id="country-search" type="search" placeholder="Search country or +code" aria-label="Search dialing regions">
  <div class="country-list" id="country-options">${DIALING_REGIONS.map(r=>`<button class="country-option" data-action="set-country" data-value="${esc(r.code)}"><span>${esc(r.label)}</span><b class="mono">${esc(r.code)}</b></button>`).join('')}<button class="country-option" data-action="set-country" data-value="+"><span>Other / manual code</span><b>+</b></button></div>`);
  $('country-search')?.addEventListener('input',e=>{const q=e.target.value.toLowerCase().trim();document.querySelectorAll('#country-options button').forEach(b=>{b.hidden=!b.textContent.toLowerCase().includes(q);});});
}
function openQuickDestinations() {
  const saved=contacts.filter(c=>validDestinationNumber(c.number)).slice(0,30);
  const recent=[...new Set(calls.map(c=>c.destination).filter(validDestinationNumber))].slice(0,12);
  const item=(label,n)=>`<button class="country-option" data-action="select-destination" data-value="${esc(destinationDraft(n))}"><span>${esc(label)}</span><b class="mono">${esc(formatDestination(n))}</b></button>`;
  info('Quick destinations',`<p class="muted">Choose a saved contact or previous destination. No call starts automatically.</p><h3>Saved contacts</h3><div class="country-list">${saved.map(c=>item(c.name,c.number)).join('')||empty('No saved contacts')}</div><h3>Recent destinations</h3><div class="country-list">${recent.map(n=>item('Recent call',n)).join('')||empty('No recent destinations')}</div>`);
}
function updateActiveField() {
  document.querySelectorAll('.dial-input').forEach(input => {
    input.classList.toggle('active', input.dataset.field === activeField);
  });
  document.querySelectorAll('[data-field-wrap]').forEach(wrap => {
    wrap.classList.toggle('active', wrap.dataset.fieldWrap === activeField);
  });
}

function pressKey(v) {
  if (!/^\d$/.test(v)) return;
  if (activeField === 'caller') {
    if (digitsOf(dialerCallerId).length < 32) dialerCallerId = digitsOf(dialerCallerId) + v;
  } else {
    dialerDestination = appendDestinationDigit(dialerDestination, v);
  }
  const callerInput = $('caller-id'), destInput = $('number');
  if (callerInput) callerInput.value = callerDisplay(dialerCallerId);
  if (destInput) updateDestinationDisplay();
  if (activeField === 'caller') onCallerChanged();
  haptic(); syncStartButton();
}

function backspaceKey() {
  if (activeField === 'caller') dialerCallerId = digitsOf(dialerCallerId).replace(/.$/, '');
  else dialerDestination = deleteDestinationDigit(dialerDestination);
  const callerInput = $('caller-id'), destInput = $('number');
  if (callerInput) callerInput.value = callerDisplay(dialerCallerId);
  if (destInput) updateDestinationDisplay();
  if (activeField === 'caller') onCallerChanged();
  syncStartButton();
}
function callScreen() {
  const c = current, active = c.state === 'connected';
  const live = Boolean(media.session) && config.live;
  return head('Live communications', 'Dysco Signal Intelligence · live media') + `
  <div class="active-call stack">
    <div class="panel center call-command-hero">
      <div class="overline">${active ? 'Active session' : c.state === 'ringing' ? 'Destination ringing' : 'Establishing connection'}</div>
      <h1 style="margin:8px 0">${esc(formatDestination(c.destination))}</h1>
      <div class="call-meta">
        <div class="small muted">Showing as <strong class="violet">${esc(callerDisplay(c.caller_id))}</strong></div>
        <div class="timer" id="timer">${clock(callElapsed(c))}</div>
        <div class="call-status-line"><span id="call-status" class="chip ${active ? 'green' : 'amber'}">${esc(stateLabel(c.state))}</span></div>
        <div class="call-charge-row"><span id="est-charge" class="mono violet">≈ ${fmtDtk(projectedMilli(c, callElapsed(c)))} DTK</span><span id="next-charge" class="muted small"></span></div>
        <div class="small muted">Rate: ${fmtDtk(c.rate_milli_per_min)} DTK/min (${usd(c.rate_milli_per_min / 1000)}/min)</div>
        <div class="call-budget"><div class="between"><span>Estimated charge</span><b id="call-cost-usd">—</b></div><div class="between"><span>Authorized time remaining</span><b id="call-remaining">—</b></div><div class="call-budget-track"><i id="call-budget-bar"></i></div></div>
      </div>
    </div>
    <div class="panel">
      <div class="between iris-head"><h2 id="iris-title">IRIS · Remote voice</h2><span class="chip cyan signal-live-chip">WAITING</span></div>
      <div class="iris-mode" role="group" aria-label="IRIS source"><button class="subtle" data-action="iris-mode" data-value="remote" aria-pressed="${irisMode==='remote'}">Remote</button><button class="subtle" data-action="iris-mode" data-value="fx" aria-pressed="${irisMode==='fx'}">My FX</button></div>
      <canvas id="scope" class="scope iris-scope" width="720" height="320" aria-label="Live voice and pitch analysis"></canvas>
      <div class="iris-readouts"><div><small id="iris-label-level">Remote level</small><b id="iris-level">—</b></div><div><small id="iris-label-pitch">Pitch</small><b class="iris-pitch">—</b></div><div><small id="iris-label-jitter">Pitch change</small><b class="iris-jitter">—</b></div></div>
      <div class="iris-control"><span id="iris-status" class="small muted">Waiting for remote voice</span></div>
      <div class="between network-heading"><h2>Connection quality</h2><span id="network-quality" class="chip muted">Awaiting telemetry</span></div>
      <div class="scope-metrics scope-metrics-six">
        <div class="panel metric"><div class="overline">Packets in</div><strong id="metric-energy">—</strong><small>Received audio</small></div>
        <div class="panel metric"><div class="overline">Packets out</div><strong id="packets-out">—</strong><small>Sent audio</small></div>
        <div class="panel metric"><div class="overline">Latency</div><strong id="metric-rtt">—</strong><small>RTT ms</small></div>
        <div class="panel metric"><div class="overline">Packet loss</div><strong id="metric-loss">—</strong><small>Inbound %</small></div>
        <div class="panel metric"><div class="overline">Jitter</div><strong id="metric-jitter">—</strong><small>ms</small></div>
        <div class="panel metric"><div class="overline">Codec</div><strong id="metric-codec" style="font-size:16px">—</strong><small>Negotiated</small></div>
      </div>
      <div class="call-actions">
        <div class="call-status-tools"><span class="small" id="audio-health" role="status">Checking audio…</span><button class="subtle reader-launch" data-action="open-reader">▤ Reader</button><button class="subtle" data-action="restore-mic" disabled>Restore mic</button><button class="subtle" data-action="enable-sound" id="enable-sound" ${media.remoteAudioBlocked?'':'hidden'}>Enable sound</button></div>
        <div class="call-controls call-controls-main">
          ${btn(muted ? 'Unmute' : 'Mute', 'mute', '', `aria-pressed="${muted}" ${(!live) ? 'disabled' : ''}`)}
          ${btn(held ? 'Resume' : 'Hold', 'hold', '', `aria-pressed="${held}" ${(!active || !config.live) ? 'disabled' : ''}`)}
          ${btn('Volume', 'volume', '', `aria-pressed="${volumeOpen}" ${(!live && !active) ? 'disabled' : ''}`)}
        </div>
        <div class="call-controls call-controls-tools">
          ${btn('Keypad', 'dtmf', '', `aria-pressed="${dtmfOpen}" ${(!live) ? 'disabled' : ''}`)}
          ${btn(fxActive() ? 'Voice FX ●' : 'Voice FX', 'fx', '', `aria-pressed="${fxOpen}" ${(!live) ? 'disabled' : ''}`)}
        </div>
        ${dtmfOpen || fxOpen || volumeOpen ? `<div class="call-overlays">${dtmfOpen ? `<div class="overlay-head"><b>Keypad</b><button class="subtle" data-action="close-overlay">Done</button></div>${keys('send-dtmf')}` : ''}${volumeOpen ? `<div class="overlay-head"><b>Call volume</b><button class="subtle" data-action="close-overlay">Done</button></div><div class="volume-tray"><label for="call-mic">Microphone <output id="call-mic-out">${Math.round(micVolume*100)}%</output><input id="call-mic" type="range" min="0" max="2" step="0.05" value="${micVolume}"></label><label for="call-speaker">Speaker <output id="call-speaker-out">${Math.round(speakerVolume*100)}%</output><input id="call-speaker" type="range" min="0" max="1" step="0.05" value="${speakerVolume}"></label></div>` : ''}${fxOpen ? `<div class="overlay-head"><b>Voice FX</b><button class="subtle" data-action="close-overlay">Done</button></div><div class="fx-grid"><div class="fx-presets"><button class="subtle" data-action="fx-preset" data-value="clean">Clean</button><button class="subtle" data-action="fx-preset" data-value="deep">Deep</button><button class="subtle" data-action="fx-preset" data-value="bright">Bright</button><button class="subtle" data-action="fx-preset" data-value="robot">Robot</button><button class="subtle" data-action="fx-preset" data-value="monster">Monster</button><button class="subtle" data-action="fx-preset" data-value="alien">Alien</button><button class="subtle" data-action="fx-preset" data-value="reset">Reset</button></div>
        <label>Pitch <input id="fx-sem" type="range" min="-24" max="24" step="0.5" value="${fxSettings.semitones}"></label>
        <label>Gain <input id="fx-gain" type="range" min="0.1" max="5" step="0.05" value="${fxSettings.gain}"></label>
        <label>Clarity <input id="fx-clarity" type="range" min="0" max="1" step="0.05" value="${fxSettings.clarity}"></label>
        <label>Drive <input id="fx-drive" type="range" min="0" max="1" step="0.01" value="${fxSettings.drive||0}"></label>
        <label>Ring <input id="fx-ring" type="range" min="0" max="1" step="0.01" value="${fxSettings.ring||0}"></label>
        <label>Wet / dry <input id="fx-mix" type="range" min="0" max="1" step="0.01" value="${fxSettings.mix??0.72}"></label>
      </div>` : ''}</div>` : ''}
        ${c.state === 'review' ? `<div class="notice" style="margin-top:10px">Settlement under operator review. Support will reconcile this call.</div>` : ''}
        <button class="danger wide" data-action="end" id="end" ${busy || c.state === 'ending' || c.state === 'review' ? 'disabled' : ''}>${active ? 'END CALL' : 'CANCEL / END'}</button>
      </div>
    </div>
  </div>`;
}
function qualitySummary(q) {
  if (!q || typeof q !== 'object') return '—';
  const parts = [];
  if (q.codec) parts.push(q.codec);
  if (q.rttMs != null) parts.push(`${q.rttMs} ms`);
  if (q.lossPct != null) parts.push(`${q.lossPct}% loss`);
  if (q.jitterMs != null) parts.push(`${q.jitterMs} ms jitter`);
  return parts.length ? parts.join(' · ') : '—';
}
function postCallScreen() {
  const c = postCall;
  if (!c) return '';
  const connected = Boolean(c.started_at);
  const status = callStatusOf(c);
  return head('Call complete', 'Session summary') + `
  <div class="active-call stack post-call">
    <div class="panel center">
      <div class="overline">Last call</div>
      <h1 style="margin:6px 0">${esc(c.destination)}</h1>
      <div class="row wrap" style="justify-content:center">
        <span class="chip ${connected ? 'green' : 'amber'}">${esc(status)}</span>
        <span class="mono violet">${fmtDtk(c.charge_milli || 0)} DTK</span>
      </div>
      <div class="small muted" style="margin-top:6px">${connected ? `Call ended · ${fmtDtk(c.charge_milli || 0)} DTK charged` : 'Session ended · no charge'}</div>
    </div>
    <div class="panel">
      <div class="listrow between"><span class="muted">Showing as</span><b class="mono">${esc(c.caller_id ? callerDisplay(c.caller_id) : '—')}</b></div>
      <div class="listrow between"><span class="muted">Destination</span><b class="mono">${esc(c.destination || '—')}</b></div>
      <div class="listrow between"><span class="muted">Connected duration</span><b class="mono">${clock(c.seconds || 0)}</b></div>
      <div class="listrow between"><span class="muted">Rate</span><b class="mono">${fmtDtk(c.rate_milli_per_min)} DTK/min</b></div>
      <div class="listrow between"><span class="muted">Billed</span><b class="mono">${fmtDtk(c.charge_milli || 0)} DTK</b></div>
      <div class="listrow between"><span class="muted">CNAM preview</span><b class="mono">${esc(c.cnam_preview || '—')}</b></div>
      <div class="listrow between"><span class="muted">Reason</span><b>${esc(c.reason || '—')}</b></div>
      <div class="listrow between"><span class="muted">Signal</span><b class="mono">${qualitySummary(c.signal_quality)}</b></div>
      <div class="listrow between"><span class="muted">Call ID</span><span class="mono small">${esc(short(c.id || ''))}</span></div>
      <div class="row" style="justify-content:center;margin-top:10px"><span class="mini-note">Returning to dialer…</span></div>
    </div>
    <button class="primary wide" id="post-call-done" data-action="post-call-done">Return to dialer</button>
  </div>`;
}
function updateIrisReadouts() {
  const reading=scope?.canMeasure() ? scope.reading : null;
  const show=(selector,value)=>{const el=document.querySelector(selector);if(el)el.textContent=value;};
  const fxView=irisMode==='fx';
  show('#iris-title',fxView?'IRIS · Outgoing FX':'IRIS · Remote voice');
  show('#iris-label-level',fxView?'Input level':'Remote level');
  show('#iris-label-pitch',fxView?'FX pitch':'Pitch');
  show('#iris-label-jitter',fxView?'Wet mix':'Pitch change');
  show('#iris-level',reading?`${reading.dbfs.toFixed(1)} dBFS`:'—');
  if (fxView) {
    const shift=Number(fxSettings.semitones||0);
    show('.iris-pitch',`${shift>0?'+':''}${shift.toFixed(1)} st`);
    show('.iris-jitter',`${Math.round(Math.max(0,Math.min(1,Number(fxSettings.mix??0.72)))*100)}% wet`);
    show('#iris-status',!fxActive()?'Outgoing voice · dry':reading?'Outgoing voice · effect monitor':'Waiting for outgoing voice');
    show('.signal-live-chip',fxActive()?'FX LIVE':'DRY');
  } else {
    show('.iris-pitch',reading?.pitch!=null?`${reading.pitch} Hz`:'—');
    show('.iris-jitter',reading&&scope.variation!=null?`${scope.variation.toFixed(1)}%`:'—');
    show('#iris-status',reading?'Remote voice · acoustic data only':'Waiting for remote voice');
    show('.signal-live-chip',reading?'REMOTE LIVE':'WAITING');
  }
}
function updateReturnDock(){
  const el=$('call-return');if(!el)return;
  const show=Boolean(current&&!current.ended_at&&tab!=='dialer');
  el.hidden=!show;
  if(show){
    if(!el.firstElementChild)el.innerHTML='<button data-tab="dialer"><span class="dot"></span><span>Return to active call</span><b id="dock-timer" class="mono"></b><span>›</span></button>';
    const timer=$('dock-timer');if(timer)timer.textContent=clock(callElapsed(current));
  }else el.replaceChildren();
}
function updateCallView() {
  updateReturnDock();
  if (!current) return;
  const active = current.state === 'connected';
  const awaiting = current.state === 'ringing' || current.state === 'connecting' || current.state === 'queued' || current.state === 'reserved';
  if (awaiting && !media.earlyAudio) startRingback();
  else stopRingback();
  const timer = $('timer'); if (timer) timer.textContent = clock(callElapsed(current));
  const status = $('call-status');
  if (status) { status.textContent = stateLabel(current.state); status.className = `chip ${active ? 'green' : 'amber'}`; }
  const est = $('est-charge');
  if (est) est.textContent = `≈ ${fmtDtk(projectedMilli(current, callElapsed(current)))} DTK`;
  const next = $('next-charge');
  if (next) next.textContent = active ? 'Per-second billing' : '';
  const end = $('end'); if (end) end.disabled = busy || current.state === 'ending' || current.state === 'review';
  const mock = !config?.live;
  const live = Boolean(media.session) && !mock;
  const ctl = (action, enabled, label, pressed) => {
    const b = document.querySelector(`button[data-action="${action}"]`);
    if (!b) return;
    b.disabled = !enabled;
    if (label !== undefined) b.innerHTML = label;
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
  };
  ctl('restore-mic', active && live && !held && !muted && !media.repair && !media.fxLoading);
  ctl('mute', live, muted ? 'Unmute' : 'Mute', muted);
  ctl('hold', active && !mock, held ? 'Resume' : 'Hold', held);
  ctl('dtmf', live, 'Keypad', dtmfOpen);
  ctl('fx', live, fxActive() ? 'Voice FX ●' : 'Voice FX', fxOpen);
  ctl('volume', live || active, 'Volume', volumeOpen);
  const budget=callBudget(current,callElapsed(current));
  const remaining=$('call-remaining');if(remaining)remaining.textContent=budget.remaining==null?'—':clock(budget.remaining);
  const charge=$('call-cost-usd');if(charge)charge.textContent=usd(budget.charge/1000);
  const bar=$('call-budget-bar');if(bar)bar.style.width=budget.percent+'%';
  if (scope) { scope.active = active; scope.muted = muted; scope.held = held; }
  updateIrisReadouts();
  const dot = $('active-call-dot'); if (dot) dot.hidden = !(current && !current.ended_at);
}
function ensureTimerLoop() {
  if (timerLoop) return;
  timerLoop = setInterval(async () => {
    if (tab === 'wallet') updateInvoiceTimers();
    if (current && !current.ended_at) {
      media.uplink?.tick();
      updateCallView();
      if (current.state === 'connected') {
        updateSignalMetrics().catch(() => {});
      } else if (current.state === 'ringing' || current.state === 'connecting') {
        checkEarlyMedia().catch(() => {});
        updateIrisReadouts();
      }
    } else if (tab === 'admin' && adminTab === 'health' && adminData?.settings) {
      const pollMs = Math.max(15000, Number(adminData.settings.poll_seconds || 60) * 1000);
      if (Date.now() - lastAdminHealthFetch >= pollMs) {
        lastAdminHealthFetch = Date.now();
        api('/admin/health').then(data => { adminHealth = data; if (tab === 'admin' && adminTab === 'health') render(); }).catch(() => {});
      }
    }
  }, 500);
}
async function checkEarlyMedia() {
  const pc = media.session?.sessionDescriptionHandler?.peerConnection;
  if (!pc) return;
  const stats = await pc.getStats();
  if (!current || media.session?.sessionDescriptionHandler?.peerConnection !== pc) return;
  let inboundAudio = 0;
  stats.forEach(r => {
    if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) inboundAudio += Number(r.packetsReceived || 0);
  });
  if (inboundAudio > 2 && media.ringback) {
    stopRingback();
    media.earlyAudio = true;
    const next = $('next-charge');
    if (next && !next.textContent) next.textContent = 'Remote audio received';
  }
}
async function updateSignalMetrics() {
  if(rtcBusy)return;
  const pc=media.session?.sessionDescriptionHandler?.peerConnection;
  const id=current?.id;
  if(!pc||!id)return;
  rtcBusy=true;
  try{
    const stats=await pc.getStats();
    if(current?.id!==id||current.state!=='connected'||media.session?.sessionDescriptionHandler?.peerConnection!==pc)return;
    const m=readCallNetwork(stats);
    const put=(id,value)=>{const el=$(id);if(el)el.textContent=value;};
    put('packets-out',m.packetsOut==null?'—':m.packetsOut.toLocaleString());
    const health = media.packets?.(m, muted || held);
    const input = media.fx?.originalTrack || localSender()?.track;
    const interrupted = !input || input.readyState !== 'live' || !input.enabled;
    const stalled = health?.startsWith('No ');
    const blocked = !held && !muted && (stalled || interrupted || media.remoteAudioBlocked);
    put('audio-health',held?'On hold':muted?'Muted':media.remoteAudioBlocked?'Enable sound':
      media.repair?'Restoring microphone…':interrupted?'Microphone interrupted · try Restore mic':health || 'Checking audio…');
    put('metric-energy',m.packetsIn==null?'—':m.packetsIn.toLocaleString());
    put('metric-loss',m.lossPct==null?'—':m.lossPct.toFixed(1)+'%');
    put('metric-jitter',m.jitterMs==null?'—':m.jitterMs+' ms');
    put('metric-rtt',m.rttMs==null?'—':m.rttMs+' ms');
    put('metric-codec',m.codec||'—');
    const quality=blocked?{label:'Check call audio',tone:'red'}:networkQuality(m),badge=$('network-quality');
    if(badge){badge.textContent=quality.label;badge.className='chip '+quality.tone;}
    // Network quality metadata only; local acoustic measurements never enter
    // call records, logs, payment calculations or remote APIs.
    signalSnapshot=Object.fromEntries(Object.entries(m).filter(([,value])=>value!=null));
  }catch{
    for(const id of ['audio-health','packets-out','metric-energy','metric-loss','metric-jitter','metric-rtt','metric-codec']){const el=$(id);if(el)el.textContent='—';}
    const badge=$('network-quality');if(badge){badge.className='chip muted';badge.textContent='Telemetry unavailable';}
  }finally{rtcBusy=false;}
}

/* ---------------- dialer events ---------------- */
function validCaller() {
  const length = digitsOf(dialerCallerId).length;
  return length >= 3 && length <= 32;
}
function validDestination() {
  return validDestinationNumber(dialerDestination);
}
function syncStartButton() {
  const b = $('start');
  if (b && validCaller() && validDestination()) warmVoice();
  if (b) b.disabled = busy || (videoMode ? (!config?.videoEnabled || !videoPresets.some(p=>p.key===videoPresetKey)) : (!validCaller() || !validDestination()));
}
function requestKey(caller, destination, scriptVersionId = '') {
  const cached = sessionStorage.getItem('dysco-call-request');
  if (cached) {
    try { const v = JSON.parse(cached); if (v.caller === caller && v.destination === destination && (v.scriptVersionId || '') === (scriptVersionId || '') && Date.now() - v.at < 120000) return v; } catch {}
  }
  const value = { key: crypto.randomUUID(), caller, destination, scriptVersionId, at: Date.now() };
  sessionStorage.setItem('dysco-call-request', JSON.stringify(value));
  return value;
}
function videoHostBase(session) {
  return (session?.host_url || '').replace(/\/$/, '');
}
let cloudStreamRevision=0;
function videoStreamUrl(session) {
  const host = videoHostBase(session);
  return host ? `${host}/stream/${session.id}?token=${encodeURIComponent(session.stream_token)}&revision=${cloudStreamRevision}` : '';
}
function videoInputSheet() {
  return `<div class="vf-sheet-head between"><strong>Android keyboard</strong><button class="plain" data-action="video-sheet" data-value="">Close</button></div>
  <p class="mini-note">Tap a text field on the Android screen first.</p><form class="vf-form" data-video-form="text"><input id="vf-text-input" type="text" autocomplete="off" placeholder="Text to type"><button class="primary">Send</button></form>`;
}
function videoStudioSheet(v) {
  const models = videoModels.length ? videoModels : [];
  const voices = videoVoices.length ? videoVoices : [];
  return `<div class="vf-sheet-head between"><strong>Studio</strong><button class="plain" data-action="video-sheet" data-value="">Close</button></div>
    <div class="vf-grid">
      ${models.length ? `<label>Face<select id="video-model">${models.map(m => `<option value="${esc(m.id)}" ${v.face_model_id === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>` : `<span class="mini-note">No face models yet. Add one in studio before launch.</span>`}
      ${voices.length ? `<label>Voice<select id="video-voice">${voices.map(m => `<option value="${esc(m.id)}" ${v.voice_model_id === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>` : ''}
    </div>
    ${videoFxControls()}
    <div class="row wrap" style="margin-top:8px">
      <button class="ghost small-btn" data-action="video-audio">${videoAudio ? 'Audio on' : 'Enable audio'}</button>
      <button class="ghost small-btn" data-action="video-refresh">Refresh status</button>
    </div>
    <div class="vf-status small muted">${v.mode === 'kyc' ? 'KYC mode' : 'Live app'} · ${v.camera === 'back' ? 'rear' : 'front'} camera · limit ${Math.round((v.max_seconds || 900) / 60)} min · ${Number(v.rate_milli_per_min || 0) / 100000} DTK/started min</div>`;
}
function videoScreen() {
  const v=videoSession, state=v.state, ready=state==='ready', url=videoStreamUrl(v);
  const msg=state==='allocating'?'Waiting for a free Android host…':state==='booting'?'Starting Android and opening the app…':'Connecting to the Android screen…';
  const stages=['allocating','booting','pairing','ready'];
  const stageLabels=['Allocate','Boot Android','Connect','Ready'];
  const stageIndex=stages.indexOf(state);
  return `<div class="vf-root"><div class="vf-stream">
    ${ready&&url?`<img id="video-stream" src="${esc(url)}" alt="KYC Studio screen" draggable="false"><div class="video-touch" id="video-touch" aria-label="Android touch surface"></div>`:`<div class="vf-placeholder">${esc(msg)}<div class="cloud-warm-progress" aria-label="Device launch status">${stages.map((s,i)=>`<span ${i===stageIndex?'aria-current="step"':''} class="${stageIndex>i?'done':''}">${esc(stageLabels[i])}</span>`).join('')}</div><p>Warm-up is not billed</p></div>`}
    <div class="vf-top"><span class="vf-app">${esc((v.app_label||v.app||'Android').toUpperCase())}</span><span class="chip ${ready?'green':'amber'}">${esc(state.toUpperCase())}</span>
    <span class="vf-meta" id="cloud-screen-health" aria-live="polite"></span><span class="vf-meta" id="cloud-capabilities" aria-live="polite">Checking media availability…</span><span class="vf-meta" id="cloud-meter">${clock(v.verified_call_seconds||0)} verified call time</span></div>
    </div><div class="vf-dock-wrap">${videoSheet==='input'&&ready?`<div class="vf-sheet">${videoInputSheet()}</div>`:''}
    <div class="vf-dock">${ready?`<button class="vf-btn" data-action="video-key" data-value="back">Back</button><button class="vf-btn" data-action="video-key" data-value="home">Home</button><button class="vf-btn" data-action="video-key" data-value="recents">Apps</button>
    <button class="vf-btn" data-action="video-sheet" data-value="input">Type</button><button class="vf-btn" data-action="video-audio">${videoAudio?.ready?'Audio on':videoAudio?'Connecting…':'Audio'}</button><button class="vf-btn" data-action="video-refresh">Reconnect</button>`:''}
    <button class="vf-btn vf-end" data-action="video-end" ${busy?'disabled':''}>End</button></div></div></div>`;
}
function stopVideoAudio(expected=videoAudio) {
  if (!expected) return;
  const a=expected;
  if(videoAudio===a)videoAudio=null;
  a.cancelled=true;
  clearTimeout(a.timeout); clearInterval(a.watchdog);
  try{a.ws?.close();}catch{}
  if(a.proc)a.proc.onaudioprocess=null;
  for(const node of [a.source,a.proc,a.gain])try{node?.disconnect();}catch{}
  for(const t of a.stream?.getTracks()||[])try{t.stop();}catch{}
  try{a.ctx?.close()?.catch(()=>{});}catch{}
  try{a.playCtx?.close()?.catch(()=>{});}catch{}
}
async function startVideoAudio() {
  const session=videoSession;
  if(!session?.id||session.state!=='ready'||videoAudio)return;
  const host=videoHostBase(session);
  if(!host)return toast('Android host unavailable');
  if(!navigator.mediaDevices?.getUserMedia)return toast('Microphone requires a supported secure browser');
  stopStudioMic();
  const state={sessionId:session.id,ready:false,cancelled:false,nextPlayback:0};
  videoAudio=state;
  const active=()=>!state.cancelled&&videoAudio===state&&videoSession?.id===session.id;
  const fail=message=>{if(active()){stopVideoAudio(state);toast(message);render();}};
  try{
    const Audio=window.AudioContext||window.webkitAudioContext;
    if (!Audio) throw Error('Web Audio unavailable on this device');
    state.ctx=new Audio({sampleRate:48000});
    state.playCtx=new Audio({sampleRate:48000});
    // Start both contexts in the direct gesture, before awaiting a permission prompt.
    await Promise.all([state.ctx.resume(),state.playCtx.resume()]);
    if(!active())return stopVideoAudio(state);
    state.stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}});
    if(!active())return stopVideoAudio(state);
    const {ctx,playCtx,stream}=state;
    state.source=ctx.createMediaStreamSource(stream);
    state.proc=ctx.createScriptProcessor(1024,1,1);
    state.gain=ctx.createGain();state.gain.gain.value=0;
    state.source.connect(state.proc);state.proc.connect(state.gain);state.gain.connect(ctx.destination);
    const ws=new WebSocket(host.replace(/^http/,'ws')+`/audio/${session.id}?token=${encodeURIComponent(session.stream_token)}`);
    state.ws=ws;ws.binaryType='arraybuffer';
    state.timeout=setTimeout(()=>fail('Android audio connection timed out'),10000);
    state.lastPacket=Date.now();
    state.watchdog=setInterval(()=>{if(state.ready && Date.now()-state.lastPacket>20000) fail('Android speaker stream stalled; reconnect audio');},5000);
    for(const track of stream.getTracks())track.addEventListener('ended',()=>fail('Microphone permission or device was disconnected'),{once:true});
    state.proc.onaudioprocess=e=>{
      if(!active()||!state.ready||ws.readyState!==1||ws.bufferedAmount>16384)return;
      const pcm=toPcm48k(e.inputBuffer.getChannelData(0),ctx.sampleRate);
      if(pcm.byteLength)try{ws.send(pcm);}catch{fail('Audio send failed');}
    };
    ws.onmessage=ev=>{
      if(!active())return;
      state.lastPacket=Date.now();
      if(typeof ev.data==='string'){
        try{
          const msg=JSON.parse(ev.data);
          if(msg.type==='error')return fail(msg.error||'Android audio unavailable');
          if(msg.type==='ready'){clearTimeout(state.timeout);state.ready=true;toast('Android microphone and speaker connected');render();}
        }catch{}
        return;
      }
      if(!state.ready || !(ev.data instanceof ArrayBuffer) || ev.data.byteLength%2)return;
      if(playCtx.state!=='running') { state.nextPlayback=0; return; }
      const samples=pcmToFloat(ev.data);
      if(!samples.length)return;
      const duration=samples.length/48000;
      const at=playbackStart(playCtx.currentTime,state.nextPlayback,duration);
      if(at===null)return;
      const buf=playCtx.createBuffer(1,samples.length,48000);
      buf.copyToChannel(samples,0);
      const src=playCtx.createBufferSource();src.buffer=buf;src.connect(playCtx.destination);
      src.start(at);state.nextPlayback=at+duration;src.onended=()=>src.disconnect();
    };
    ws.onerror=()=>fail('Android audio connection failed');
    ws.onclose=()=>fail('Android audio disconnected');
  }catch(error){if(active())fail(error.message||'Audio permission denied');else stopVideoAudio(state);}
}
async function refreshCloudCapabilities() {
  const v=videoSession;
  if(v?.state!=='ready')return;
  let label='Media unavailable';
  try{
    const res=await fetch(`${videoHostBase(v)}/status/${v.id}?token=${encodeURIComponent(v.stream_token)}`,{cache:'no-store',signal:AbortSignal.timeout(5000)});
    if(!res.ok)throw new Error('Host status unavailable');
    const status=await res.json();
    label=status.audio==='available'?'Audio available':'Audio not configured';
    label+=' · '+(status.camera==='physical-host'?'Host camera only':'Remote camera unavailable');
  }catch{}
  if(videoSession?.id===v.id){const el=$('cloud-capabilities');if(el)el.textContent=label;}
}
async function videoInput(body) {
  if (!videoSession?.id || videoSession.state!=='ready') return;
  const host = videoHostBase(videoSession);
  if (!host) return;
  try {
    const response=await fetch(`${host}/input/${videoSession.id}?token=${encodeURIComponent(videoSession.stream_token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),signal:AbortSignal.timeout(10000)
    });
    if(!response.ok) throw new Error('Android input failed ('+response.status+')');
  } catch(e) { toast(e.message); }
}
function bindVideoTouch() {
  const img = $('video-stream');
  const touch = $('video-touch');
  if (!img || !touch) return;
  const screenStatus=()=>{const el=$('cloud-screen-health');if(el)el.textContent=img.naturalWidth?'':'Connecting screen…';};
  img.onload=screenStatus;img.onerror=()=>{const el=$('cloud-screen-health');if(el)el.textContent='Screen disconnected — tap Reconnect';};screenStatus();
  const point = (clientX, clientY) => {
    const r = img.getBoundingClientRect();
    const nw = img.naturalWidth || 720, nh = img.naturalHeight || 1600;
    const scale = Math.min(r.width / nw, r.height / nh);
    const dw = nw * scale, dh = nh * scale;
    const ox = r.left + (r.width - dw) / 2, oy = r.top + (r.height - dh) / 2;
    return {
      x: Math.max(0, Math.min(1, (clientX - ox) / dw)),
      y: Math.max(0, Math.min(1, (clientY - oy) / dh))
    };
  };
  let start = null;
  touch.addEventListener('pointerdown', e => { if(!img.naturalWidth)return;e.preventDefault(); start = { ...point(e.clientX, e.clientY), t: Date.now() }; touch.setPointerCapture?.(e.pointerId); });
  touch.addEventListener('pointerup', async e => {
    if (!start) return;
    e.preventDefault();
    const end = point(e.clientX, e.clientY);
    const dt = Date.now() - start.t;
    const dist = Math.hypot((end.x - start.x) * 1000, (end.y - start.y) * 1000);
    if (dist > 12) await videoInput({ type: 'swipe', x1: start.x, y1: start.y, x2: end.x, y2: end.y, duration: Math.min(1000, dt) });
    else await videoInput({ type: 'tap', x: end.x, y: end.y });
    start = null;
  });
  touch.addEventListener('pointercancel', () => { start = null; });
}
function applyVideoFxParams() {
  try { localStorage.setItem(VIDEO_FX_KEY, JSON.stringify(videoFxSettings)); } catch {}
  const p = videoAudio?.node?.parameters;
  if (!p) return;
  try {
    if (p.get('semitones')) p.get('semitones').value = videoFxSettings.semitones;
    if (p.get('gain')) p.get('gain').value = videoFxSettings.gain;
    if (p.get('clarity')) p.get('clarity').value = videoFxSettings.clarity;
  } catch {}
}
function stopStudioMic() {
  const m = studioMic; studioMic = null;
  if (!m) return;
  try { cancelAnimationFrame(m.raf); } catch {}
  try { m.stream.getTracks().forEach(t => t.stop()); } catch {}
  try { m.ctx?.close()?.catch(()=>{}); } catch {}
  const bar = $('studio-mic-bar'); if (bar) bar.style.width = '0%';
  const st = $('studio-mic-status'); if (st) st.textContent = 'mic off';
  const b = document.querySelector('[data-action="studio-mic"]'); if (b) b.textContent = 'Test mic';
}
async function toggleStudioMic() {
  if (studioMic) { stopStudioMic(); return; }
  if (current || videoAudio) return toast('End the active media session before testing the microphone');
  const state = {stream:null,ctx:null,raf:0}; studioMic = state;
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}});
    if (studioMic !== state) { state.stream.getTracks().forEach(t=>t.stop()); return; }
    const stream=state.stream;
    const ctx = state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await ctx.resume();
    if (studioMic !== state) { stream.getTracks().forEach(t=>t.stop()); await ctx.close().catch(()=>{}); return; }
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser(); an.fftSize = 512; src.connect(an);
    const data = new Uint8Array(an.fftSize);
    Object.assign(state,{an,data});
    const tick = () => {
      if (studioMic !== state) return;
      state.an.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const x = (data[i] - 128) / 128; sum += x * x; }
      const rms = Math.sqrt(sum / data.length);
      const pct = Math.min(100, Math.round(rms * 320));
      const bar = $('studio-mic-bar'); if (bar) bar.style.width = `${pct}%`;
      const st = $('studio-mic-status'); if (st) st.textContent = rms > 0.008 ? `mic live ${pct}%` : 'mic live';
      studioMic.raf = requestAnimationFrame(tick);
    };
    tick();
    const b = document.querySelector('[data-action="studio-mic"]'); if (b) b.textContent = 'Stop mic test';
    toast('Mic test live in studio preview');
  } catch (error) { if(studioMic===state){toast(error.message); stopStudioMic();} else {state.stream?.getTracks().forEach(t=>t.stop());state.ctx?.close()?.catch(()=>{});} }
}
async function resolveStudioModels() {
  let faceId = studioFaceId || videoModels[0]?.id || null;
  let voiceId = studioVoiceId || videoVoices[0]?.id || null;
  const fref = studioFaceRef.trim();
  if (fref) {
    const kind = /\.(mp4|webm|mov)(\?|$)/i.test(fref) ? 'video' : 'image';
    const name = (fref.split(/[?#]/)[0].split('/').pop() || 'Face').slice(0, 60);
    const model = await api('/video/models', { label: name || 'Face model', sourceKind: kind, ref: fref });
    faceId = model.id; studioFaceId = model.id; studioFaceRef = '';
  }
  const vref = studioVoiceRef.trim();
  if (vref) {
    const name = (vref.split(/[?#]/)[0].split('/').pop() || 'Voice').slice(0, 60);
    const model = await api('/video/voices', { label: name || 'Voice model', engine: 'rvc', ref: vref });
    voiceId = model.id; studioVoiceId = model.id; studioVoiceRef = '';
  }
  return { faceId, voiceId };
}
let voicePreviewAudio = null;
function previewVoice(id) {
  try { voicePreviewAudio?.pause(); } catch {}
  const url = `${API_BASE}/video/voices/${encodeURIComponent(id)}/file?token=${encodeURIComponent(token || '')}`;
  voicePreviewAudio = new Audio(url);
  voicePreviewAudio.play().catch(error => toast(error.message));
}
async function uploadFaceFile(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) return toast('Image max 8 MB');
  toast('Uploading face image…');
  try {
    const res = await fetch(`${API_BASE}/video/models/upload?label=${encodeURIComponent(file.name)}&filename=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(data.error || 'Upload failed');
    await refreshVideoModels();
    studioFaceId = data.id || studioFaceId;
    previewFaceId = data.id || previewFaceId;
    previewUserStopped = false; previewError = '';
    if (previewStreamId) stopPreviewVideo();
    updateStudioPreview();
    toast('Face image added to library');
    render();
  } catch (error) { toast(error.message || 'Upload failed'); }
}
async function uploadVoiceFile(file) {
  if (!file) return;
  if (file.size > 40 * 1024 * 1024) return toast('Audio max 40 MB');
  toast('Uploading and normalizing audio…');
  try {
    const res = await fetch(`${API_BASE}/video/voices/upload?label=${encodeURIComponent(file.name)}&filename=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(data.error || 'Upload failed');
    await refreshVideoModels();
    studioVoiceId = data.id || studioVoiceId;
    updateStudioPreview();
    toast(`Voice added to library${data.duration_ms ? ` · ${(data.duration_ms / 1000).toFixed(1)}s normalized` : ''}`);
    render();
  } catch (error) { toast(error.message || 'Upload failed'); }
}
const APP_SYMBOLS = { telegram: '✈', whatsapp: '✆', meet: 'M', zoom: 'Z', teams: 'T', discord: 'D', signal: 'S', instagram: '◎', browser: '◍', 'telegram-web': '✈', kyc: 'ID', lens: 'L', revolut: 'R', wise: 'W', binance: 'B', coinbase: 'C', paypal: 'P', chime: 'CH', cashapp: '$', robinhood: 'RH', cryptocom: 'CD', kraken: 'K', bybit: 'BY', okx: 'OKX' };
function appSymbol(p) { return APP_SYMBOLS[p.key] || String(p.label || p.key || '?').slice(0, 2).toUpperCase(); }
function previewView() {
  const faces = videoModels.filter(m => m.has_file);
  const voices = videoVoices.filter(m => m.has_file);
  const face = faces.find(m => m.id === previewFaceId) || faces[0] || null;
  const voice = voices.find(m => m.id === previewVoiceId) || voices[0] || null;
  const liveUrl = previewStreamId ? `${API_BASE}/video/preview/${encodeURIComponent(previewStreamId)}/stream?token=${encodeURIComponent(token || '')}` : '';
  const g = gpuStatus || {};
  return head('Preview', 'Deepfake camera + audio preview')
    + `<div class="experimental-banner">EXPERIMENTAL · Deepfake video and voice are experimental. Use at your own risk.</div>
      <div class="row wrap" style="margin-bottom:10px">${gpuBadgeHtml(g.state || 'off')}<span class="small muted">${g.state === 'online' || g.state === 'warming' ? `GPU trial remaining today: ${Math.round((g.userRemainingSeconds || 0) / 60)} min · auto-stop ${g.autoStopMinutes || 10} min idle` : 'GPU off · local CPU preview active'}</span></div>
      <div class="grid">
        <div class="panel preview-lab">
          <div class="between"><h2>Camera preview</h2>${previewStreamId ? '<span class="chip cyan">LIVE FEED</span>' : previewStarting ? '<span class="chip amber"><span class="spinner"></span> STARTING</span>' : '<span class="chip">IDLE</span>'}</div>
          <div class="preview-stage">
            ${previewStreamId ? `<img id="preview-live" src="${esc(liveUrl)}" alt="Deepfake camera preview" draggable="false">` : previewError ? `<div class="preview-placeholder">${esc(previewError)}</div>` : `<div class="preview-placeholder">Select an uploaded face image to preview the camera output.</div>`}
          </div>
          <div class="formrow" style="margin-top:8px">
            <label for="preview-face">Face</label>
            <select id="preview-face">${faces.length ? faces.map(m => `<option value="${esc(m.id)}" ${m.id === face?.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('') : '<option value="">No uploaded faces</option>'}</select>
            <button class="ghost small-btn" data-action="preview-face-upload">Upload image</button>
            <input type="file" id="face-upload" accept="image/jpeg,image/png,image/webp" hidden>
            ${previewStreamId ? '<button class="ghost small-btn" data-action="preview-stop">Stop preview</button>' : `<button class="ghost small-btn" data-action="preview-start" ${!face ? 'disabled' : ''}>Start preview</button>`}
          </div>
          <div class="small muted" style="margin-top:6px">This is the exact camera feed injected into Android apps: Lens, Telegram, WhatsApp, Meet and every preset below.</div>
        </div>
        <div class="panel">
          <h2>Audio preview</h2>
          <div class="small muted">Target voice profile used by the voice converter.</div>
          <div class="formrow" style="margin-top:8px">
            <label for="preview-voice">Voice</label>
            <select id="preview-voice">${voices.length ? voices.map(m => `<option value="${esc(m.id)}" ${m.id === voice?.id ? 'selected' : ''}>${esc(m.label)}${m.duration_ms ? ` · ${(m.duration_ms / 1000).toFixed(1)}s` : ''}</option>`).join('') : '<option value="">No uploaded voices</option>'}</select>
            <button class="ghost small-btn" data-action="voice-preview" data-id="${esc(voice?.id || '')}" ${!voice ? 'disabled' : ''}>▶ Play voice sample</button>
          </div>
          <div class="formrow" style="margin-top:10px"><button class="ghost small-btn" data-action="studio-mic">${studioMic ? 'Stop mic test' : 'Test mic'}</button><span id="studio-mic-status" class="small muted">mic off</span></div>
          <div class="studio-mic-meter" style="margin-top:6px"><i id="studio-mic-bar"></i></div>
          <div class="small muted" style="margin-top:8px">Live mic is processed through Voice FX + uploaded voice profile when a session starts.</div>
          ${videoFxControls()}
        </div>
      </div>
      <div class="panel" style="margin-top:14px">
        <div class="between"><h2>Apps receiving this feed</h2><span class="muted" style="font-size:11px">${videoPresets.length} apps</span></div>
        <div class="app-feed-grid">${videoPresets.map(p => `<span class="app-chip" title="${esc(p.label)}"><span class="app-sym">${esc(appSymbol(p))}</span><span>${esc(p.label)}</span></span>`).join('')}</div>
        <p class="mini-note">The same deepfake camera and voice feed is used in every app above when launched from Video mode.</p>
      </div>`;
}
async function startPreviewVideo() {
  if (previewStarting || previewStreamId) return;
  const faces = videoModels.filter(m => m.has_file);
  const face = faces.find(m => m.id === previewFaceId) || faces[0] || null;
  if (!face) { previewError = 'Upload a face image in Video Studio first'; render(); return; }
  previewFaceId = face.id;
  previewStarting = true; previewError = ''; render();
  try {
    const res = await api('/video/preview', { faceModelId: face.id });
    previewStreamId = res.previewId;
  } catch (error) { previewError = error.message || 'Preview unavailable'; }
  finally { previewStarting = false; render(); }
}
function stopPreviewVideo() {
  const id = previewStreamId; previewStreamId = null;
  if (id) api(`/video/preview/${id}/stop`, {}).catch(() => {});
}

async function startVideoSession() {
  if (busy || current || videoSession) return;
  if (!config?.videoEnabled) return toast('KYC Studio is not enabled on this server');
  if (!videoPresets.some(p=>p.key===videoPresetKey)) return toast('No enabled Android app selected');
  busy = true; render();
  try {
    haptic('medium');
    const created = await api('/video/sessions', { preset:videoPresetKey,app:videoPresetKey });
    stopStudioMic();
    videoSheet = '';
    videoSession = { ...created, host_url: created.host_url || config?.videoHostUrl || null };
    startVideoPolling(videoSession.id);
    render();
  } catch (error) { toast(error.message); }
  finally { busy = false; render(); }
}
let cloudPollInFlight=false;
async function refreshVideoSession() {
  if (!videoSession?.id || cloudPollInFlight) return;
  cloudPollInFlight=true;
  const id=videoSession.id;
  try {
    const sig = s => s ? JSON.stringify([s.state, s.paired_account, s.face_label, s.voice_model_label, s.charge_milli, s.max_seconds, s.error, s.ended_at]) : '';
    const before = sig(videoSession);
    const fresh = await api(`/video/sessions/${id}`, undefined, {timeoutMs:10000});
    if(videoSession?.id!==id)return;
    if (fresh.state !== "ready" || fresh.stream_token !== videoSession.stream_token) stopVideoAudio();
    videoSession=fresh;
    const meter=$("cloud-meter");if(meter)meter.textContent=clock(fresh.verified_call_seconds||0)+" verified call time";
    if (['ended', 'failed'].includes(fresh.state)) {
      if(fresh.state==='failed')toast(fresh.end_reason||'Android session failed');
      stopVideoPolling(); stopVideoAudio(); stopStudioMic(); videoSheet = '';
      postCall = { id: fresh.id, destination: `Cloud ${fresh.app || 'video'} call`, caller_id: fresh.paired_account || '—', started_at: Number(fresh.verified_call_seconds||0)>0?fresh.started_at:null, rate_milli_per_min: fresh.rate_milli_per_min||0, ended_at: fresh.ended_at || new Date().toISOString(), seconds: Number(fresh.verified_call_seconds || 0), charge_milli: fresh.charge_milli || 0, state: 'ended', reason: fresh.end_reason || fresh.state, cnam_preview: fresh.face_label || null };
      videoSession = null;
      await refreshMe().catch(()=>{});
      clearTimeout(postCallTimer);
      postCallTimer = setTimeout(() => { postCall = null; postCallTimer = null; if (tab === 'dialer' && !current) render(); }, 6500);
      render();
      return;
    }
    if (before !== sig(fresh)) render();
  } catch (error) { console.warn('Android status:',error.message); }
  finally { cloudPollInFlight=false; }
}
function startVideoPolling(id) {
  stopVideoPolling();
  videoPoll = setInterval(() => { if (videoSession?.id === id) refreshVideoSession().catch(() => {}); }, 3000);
}
function stopVideoPolling() { if (videoPoll) { clearInterval(videoPoll); videoPoll = null; } }
async function resumeVideoSession() {
  if (!config?.videoEnabled || videoSession?.id) return;
  try {
    const list = await api('/video/sessions');
    const active = Array.isArray(list) ? list.find(s => !['ended', 'failed'].includes(s.state)) : null;
    if (!active) return;
    videoSession = { ...active, host_url: active.host_url || config?.videoHostUrl || null };
    startVideoPolling(active.id);
  } catch {}
}
async function endVideoSession() {
  if (!videoSession?.id) return;
  busy = true; render();
  try {
    stopVideoAudio();
    const ended = await api(`/video/sessions/${videoSession.id}/end`, { reason: 'user ended' });
    stopVideoPolling(); stopVideoAudio(); stopStudioMic(); videoSheet = '';
    videoSession = null;
    await refreshMe().catch(()=>{});
    toast('Android session ended');
    postCall = { id: ended.id, destination: `Cloud ${ended.app || 'video'} call`, caller_id: ended.paired_account || '—', started_at: Number(ended.verified_call_seconds||0)>0?ended.started_at:null, rate_milli_per_min: ended.rate_milli_per_min||0, ended_at: ended.ended_at || new Date().toISOString(), seconds: Number(ended.verified_call_seconds || 0), charge_milli: ended.charge_milli || 0, state: 'ended', reason: ended.end_reason || 'Ended', cnam_preview: ended.face_label || null };
    clearTimeout(postCallTimer);
    postCallTimer = setTimeout(() => { postCall = null; postCallTimer = null; if (tab === 'dialer' && !current) render(); }, 6500);
  } catch (error) { toast(error.message); }
  finally { busy = false; render(); }
}
async function startCall() {
  if (busy || current || videoSession) return;
  if (videoMode) { await startVideoSession(); return; }
  const caller = toE164(dialerCallerId), destination = destinationDraft(dialerDestination);
  if (!validCaller()) return toast('Caller ID must contain 3 to 32 digits');
  if (!validDestination()) return toast('Enter a valid destination number (7 to 15 digits)');
  busy = true; const button = $('start'); if (button) button.disabled = true;
  try {
    haptic('medium');
    const audio = $('remote-audio');
    detachPlayback(audio);
    media.remoteAudioBlocked = false;
    closeWebAudioPlayback();
    stopStudioMic();
    callClock = config.live ? setupClock() : null;
    if (callClock) {
      const label = button?.lastChild;
      const setLabel = text => { if (label?.nodeType === 3) label.textContent = ' ' + text; };
      const clock = callClock;
      let waiting = true;
      setLabel('Waiting for microphone…');
      await ensureMic();
      clock.mark('Mic');
      // Capture first, then wake the call audio context while the tap gesture
      // is still fresh. Opening audio before capture can mute WebView input.
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) { media.toneContext ||= new Ctx(); media.toneContext.resume().catch(() => {}); }
      } catch {}
      startRingback();
      setLabel('Connecting to SIP…');
      await ensureRegistered();
      clock.mark('SIP');
      waiting = false;
      setLabel('Requesting line…');
    }
    media.ending = false;
    fxSettings = { semitones: 0, gain: 1, clarity: 0, drive: 0, ring: 0, mix: 0.72 };
    fxOpen = false;
    media.packets = watchPackets();
    media.earlyAudio = false;
    muted = false; held = false; media.dialPending = true; media.answerError = null;
    localStorage.setItem('dysco-last-caller-id', digitsOf(dialerCallerId));
    if (config.live && (!media.registered || !media.ua?.isConnected())) throw Error('SIP connection dropped before dialing');
    const pending = requestKey(caller, destination, activeScriptVersion()?.id || '');
    const result = await api('/calls', { callerId: caller, destination, voiceUsername: config.live ? media.voiceUsername : undefined, idempotencyKey: pending.key, maxSeconds: Math.round(callAuthMinutes * 60), scriptVersionId: activeScriptVersion()?.id || undefined });
    sessionStorage.removeItem('dysco-call-request');
    clearTimeout(postCallTimer); postCall = null; postCallTimer = null;
    signalSnapshot = null;
    callClock?.mark('Reserved');
    current = result.call;
    if (media.answerError && !current.ended_at) api(`/calls/${current.id}/end`, {}).catch(() => {});
    summary = null; muted = false; held = false; dtmfOpen = false; fxOpen = false; volumeOpen = false;
    ambient?.setMode('active');
    document.body.classList.add('call-enter');
    clearTimeout(callEnterTimer);
    callEnterTimer = setTimeout(() => document.body.classList.remove('call-enter'), 700);
    render(); startCallPolling();
  } catch (error) {
    stopRingback();
    await closeMediaSession();
    toast(error.message);
    if (button) {
      button.disabled = false;
      if (button.lastChild?.nodeType === 3) button.lastChild.textContent = ' INITIATE CALL';
    }
  } finally { media.dialPending = false; busy = false; const end = $('end'); if (end) end.disabled = current?.state === 'ending' || current?.state === 'review'; }
}
function startCallPolling() {
  clearInterval(pollTimer);
  const id=current?.id;
  let inFlight=false;
  const timer=setInterval(async () => {
    if (!id||current?.id!==id||inFlight||busy||pollTimer!==timer) return;
    inFlight=true;
    try {
      let fresh = await api(`/calls/${id}`, undefined, {timeoutMs:10000});
      if(current?.id!==id||busy||pollTimer!==timer)return;
      if (fresh.ended_at) void sendReceipt(fresh);
      else if (['ending','review'].includes(fresh.state) && (media.session || media.micStream)) void closeMediaSession();
      current = fresh; updateCallView();
      if (fresh.ended_at) await handleCallEnded(fresh);
      else if (fresh.state === 'review') updateCallView();
    } catch (error) {
      if(current?.id===id&&pollTimer===timer){const msg = $('call-status'); if (msg) msg.textContent = 'Call status unavailable';}
    } finally { inFlight=false; }
  }, 700);
  pollTimer=timer;
}
async function sendReceipt(call) {
  if (!call?.id || !token) return null;
  const payload = {};
  if (cnamPreviewName) payload.cnamPreview = cnamPreviewName;
  if (signalSnapshot) payload.signal = signalSnapshot;
  if (!Object.keys(payload).length) return null;
  try { return await api(`/calls/${call.id}/receipt`, payload, {timeoutMs:5000}); } catch { return null; }
}
async function endCall() {
  if (!current || busy) return;
  media.ending = true;
  stopRingback();
  busy = true; haptic('medium'); updateCallView();
  try {
    void sendReceipt(current);
    const id = current.id;
    void closeMediaSession();
    const result = await api(`/calls/${id}/end`, {}, {timeoutMs:15000});
    current = result;
    if (result.ended_at) await handleCallEnded(result);
    else updateCallView();
  } catch (error) { toast(error.message); }
  finally { busy = false; updateCallView(); }
}
async function handleCallEnded(call) {
  stopRingback();
  clearInterval(pollTimer); pollTimer = null;
  await closeMediaSession();
  if (scope) { scope.destroy(); scope = null; }
  summary = call; current = null; muted = false; held = false; dtmfOpen = false; fxOpen = false; volumeOpen = false;
  const audio = $('remote-audio'); if (audio) audio.muted = false;
  ambient?.setMode('idle');
  await Promise.allSettled([refreshMe(), refreshCalls()]);
  const toastEl = $('toast'); if (toastEl) toastEl.style.display = 'none';
  cnamPreviewName = null;
  if (lockedCallerId) {
    dialerCallerId = displayDigits(lockedCallerId);
  } else {
    dialerCallerId = '';
    localStorage.removeItem('dysco-last-caller-id');
  }
  if (lockedDestination) {
    dialerDestination = destinationDraft(lockedDestination);
  } else {
    dialerDestination = DEFAULT_DESTINATION;
  }
  const callerInput = $('caller-id'), destInput = $('number');
  if (callerInput) callerInput.value = callerDisplay(dialerCallerId);
  if (destInput) updateDestinationDisplay();
  postCall = call;
  clearTimeout(postCallTimer);
  postCallTimer = setTimeout(() => { postCall = null; postCallTimer = null; if (tab === 'dialer' && !current) render(); }, 6500);
  if (scope) { scope.destroy(); scope = null; }
  render();
}
async function refreshAudioOutputs() {
  try {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    audioOutputs = devices.filter(d => d.kind === 'audiooutput');
    if (audioOutputId && audioOutputs.some(d => d.deviceId) && !audioOutputs.some(d => d.deviceId === audioOutputId)) audioOutputId = '';
  } catch { audioOutputs = []; }
}
async function applyAudioOutput(deviceId) {
  const audio = $('remote-audio');
  if (media.remotePlayback) {
    try { await media.remotePlayback.ctx.setSinkId(deviceId || ''); return true; }
    catch { return false; }
  }
  if (!audio || typeof audio.setSinkId !== 'function') return false;
  try { await audio.setSinkId(deviceId || ''); return true; }
  catch { return false; }
}
navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  const prior = audioOutputId;
  await refreshAudioOutputs();
  if (!prior || audioOutputId || !media.session) return;
  if (await applyAudioOutput('')) {
    retryRemoteAudio();
    toast('Selected speaker disconnected. Using the default output.');
  } else toast('Speaker disconnected. Check the system audio output.');
});
async function toggleSpeaker() {
  await refreshAudioOutputs();
  if (!audioOutputs.length) { toast('No selectable audio outputs on this device'); return; }
  if (audioOutputs.length === 1) { toast('Only one audio output available'); return; }
  const currentIndex = Math.max(0, audioOutputs.findIndex(d => d.deviceId === audioOutputId));
  const next = audioOutputs[(currentIndex + 1) % audioOutputs.length];
  const ok = await applyAudioOutput(next.deviceId);
  if (!ok) { toast('This device cannot switch audio output'); return; }
  audioOutputId = next.deviceId;
  const label = next.label || `Output ${(currentIndex + 1) % audioOutputs.length + 1}`;
  toast(`Audio output: ${label}`);
  haptic(); render();
}
function toggleMute() {
  if (!config.live) return;
  const sender = localSender();
  if (!sender && !media.fx) return toast('Media is not ready yet');
  muted = !muted;
  if (sender?.track) sender.track.enabled = !muted && !held;
  if (media.fx?.originalTrack) media.fx.originalTrack.enabled = !muted && !held;
  if (media.fx?.processedTrack) media.fx.processedTrack.enabled = !muted && !held;
  haptic(); render();
}
function toggleHold() {
  if (current?.state !== 'connected' || !config.live) return;
  held = !held;
  const sender = localSender();
  if (sender?.track) sender.track.enabled = !muted && !held;
  if (media.fx?.originalTrack) media.fx.originalTrack.enabled = !muted && !held;
  const audio = $('remote-audio');
  if (audio) {
    audio.muted = held || Boolean(media.remotePlayback);
    if (!held && audio.srcObject) attachRemoteAudio(media.session);
  }
  if (media.remotePlayback?.gain) media.remotePlayback.gain.gain.value = held ? 0 : 1;
  haptic(); render();
}
function sendDtmf(digit) {
  if (current?.state !== 'connected' || !config.live) return toast('DTMF is available on live media');
  const sender = localSender();
  if (!sender?.dtmf) return toast('DTMF is not negotiated on this call');
  try { sender.dtmf.insertDTMF(digit, 140, 80); } catch { return toast('DTMF unavailable on this connection'); }
  haptic();
}

/* ---------------- stats ---------------- */
function callsFiltered() {
  const maxAge = range === 'all' ? Infinity : Number(range) * 86400000;
  return calls.filter(c => {
    if (filter) {
      const hay = `${c.destination} ${c.caller_id} ${c.cnam_preview || ''} ${callStatusOf(c)} ${c.state}`.toLowerCase();
      if (!hay.includes(filter.toLowerCase())) return false;
    }
    if (maxAge !== Infinity && Date.now() - new Date(c.created_at).getTime() > maxAge) return false;
    return true;
  });
}
function pageSlice(kind, list) {
  const items = list || [];
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const cur = Math.min(Math.max(1, Number(pageState[kind]) || 1), pages);
  pageState[kind] = cur;
  return { items: items.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE), total: items.length, cur, pages };
}
function pager(kind, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pages <= 1) return '';
  const cur = Math.min(Math.max(1, Number(pageState[kind]) || 1), pages);
  return `<div class="pager" data-pager="${kind}">
    <button class="subtle" data-action="page" data-value="${kind}:${cur - 1}" ${cur <= 1 ? 'disabled' : ''}>← Prev</button>
    <span class="mono small">Page ${cur} / ${pages} · ${total} rows</span>
    <button class="subtle" data-action="page" data-value="${kind}:${cur + 1}" ${cur >= pages ? 'disabled' : ''}>Next →</button>
  </div>`;
}
function pagedTable(kind, headers, rows, emptyMsg = 'Nothing here.') {
  if (!rows?.length) return empty(emptyMsg);
  const part = pageSlice(kind, rows);
  return table(headers, part.items) + pager(kind, part.total);
}
function callTable(list) {
  if (!list.length) return empty('No calls match this view.');
  return pagedTable('stats',
    ['Destination', 'Showing as', 'CNAM preview', 'Duration', 'Cost', 'Quality', 'Status', 'Date', ''],
    list.map(c => [
      esc(c.destination), esc(callerDisplay(c.caller_id)), esc(c.cnam_preview || '—'), clock(c.seconds || 0), `${fmtDtk(c.charge_milli || 0)} DTK`,
      `<span class="mono" style="font-size:10px">${esc(qualitySummary(c.signal_quality))}</span>`,
      chipFor(callStatusOf(c)), dateText(c.created_at),
      btn('Redial', 'redial', '', `data-id="${esc(c.id)}"`)
    ]));
}
function statsView() {
  const list = callsFiltered();
  const answered = list.filter(c => c.started_at);
  const seconds = answered.reduce((a, c) => a + Number(c.seconds || 0), 0);
  const spent = list.reduce((a, c) => a + Number(c.charge_milli || 0), 0);
  const values = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() - 6 + i);
    return { label: d.toLocaleDateString(undefined, { weekday: 'short' }), count: list.filter(c => new Date(c.created_at).toDateString() === d.toDateString()).length };
  });
  const max = Math.max(1, ...values.map(v => v.count));
  return `<div class="pagehead"><div><div class="stats-headline"><h1>Call stats</h1><span class="stats-headline-actions">${btn('Send CSV', 'export', 'subtle csv-export-btn')}${btn('Clear stats', 'clear-stats', 'danger stats-clear-btn')}</span></div><p class="muted">Personal analytics and complete call history</p></div></div>`
    + `<div class="formrow" style="margin-bottom:15px">
         <input id="filter" placeholder="Search number or status" value="${esc(filter)}" aria-label="Search call history">
         <select id="range" aria-label="Date range">${[['all', 'All time'], ['7', 'Last 7 days'], ['30', 'Last 30 days']].map(([v, l]) => `<option value="${v}" ${range === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
       </div>
       <div class="metrics">
         ${metric('Total calls', list.length)}
         ${metric('Connected', answered.length)}
         ${metric('Talk time', clock(seconds))}
         ${metric('Spent', `${fmtDtk(spent)} DTK`, usd(Math.round(spent / 1000)))}
         ${metric('Average call', clock(answered.length ? Math.round(seconds / answered.length) : 0))}
         ${metric('Answer rate', list.length ? `${Math.round(answered.length / list.length * 100)}%` : '—')}
       </div>
       <div class="panel" style="margin-bottom:15px"><h2>Call activity · last 7 days</h2><div class="chart">${values.map(v => `<div class="chart-col"><span>${v.count}</span><div class="bar" style="height:${Math.max(2, 82 * v.count / max)}%"></div><span>${v.label}</span></div>`).join('')}</div></div>
       <div class="panel"><h2>Call history</h2>${callTable(list)}</div>`;
}
async function exportCalls() {
  const csvCell = v => '"' + String(v).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""') + '"';
  const body = [['destination', 'caller_id', 'cnam_preview', 'quality', 'seconds', 'dtk', 'status', 'date'], ...callsFiltered().map(c => [c.destination, c.caller_id, c.cnam_preview || '', qualitySummary(c.signal_quality), c.seconds || 0, fmtDtk(c.charge_milli || 0), callStatusOf(c), c.created_at])]
    .map(r => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }));
  const a = document.createElement('a'); a.href = url; a.download = 'dysco-call-history.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  try { await api('/telegram/csv', { csv: body }); toast('CSV downloaded and sent to Telegram'); }
  catch (error) { toast('CSV downloaded · Telegram: ' + error.message); }
}

/* ---------------- wallet ---------------- */
function orderStatusChip(o) {
  if (o.credited_at) return chipFor('paid');
  return chipFor(o.status || 'creating');
}
function packageBonusPct(p) {
  const base = Number(p.milli_tokens || 0) / Math.max(1, Number(p.usd_cents || 0) / 100);
  return Math.round((base / 100000 - 1) * 100);
}
const PACKAGE_BADGES = { pro: 'POPULAR', elite: 'GREAT DEAL', mega: 'BIG SAVER' };
function openInvoices() {
  const now = Date.now();
  return orders.filter(o => !o.credited_at && o.provider_id && o.address && !['failed', 'expired', 'refunded', 'cancelled'].includes(o.status) && (!o.expires_at || new Date(o.expires_at).getTime() > now));
}
function explorerUrl(order) {
  const addr = order.address || '';
  if (!addr) return '';
  if (order.coin === 'btc') return `https://mempool.space/address/${encodeURIComponent(addr)}`;
  if (order.coin === 'ltc') return `https://live.blockcypher.com/ltc/address/${encodeURIComponent(addr)}/`;
  if (order.coin === 'usdttrc20' || order.coin === 'trx') return `https://tronscan.org/#/address/${encodeURIComponent(addr)}`;
  if (order.coin === 'eth') return `https://etherscan.io/address/${encodeURIComponent(addr)}`;
  if (order.coin === 'sol') return `https://solscan.io/account/${encodeURIComponent(addr)}`;
  return '';
}
function walletView() {
  if (!walletData) return head('Wallet', 'Prepaid calling credits') + `<div class="panel">${empty('Loading wallet…')}</div>`;
  const available = me ? (me.wallet.unlimited ? Infinity : (me.wallet.balance_milli - me.wallet.reserved_milli)) : 0;
  const totalPurchased = orders.filter(o => o.credited_at).reduce((a, o) => a + Number(o.milli_tokens || 0), 0);
  const callSpend = calls.reduce((a, c) => a + Number(c.charge_milli || 0), 0);
  const pendingOrder = activeOrder && !activeOrder.credited_at ? activeOrder : null;
  const bestValueId = packages.reduce((best, p) => !best || packageBonusPct(p) > packageBonusPct(best) ? p : best, null)?.id || null;
  const invoices = openInvoices();
  const standardRate=Number(config?.standardVoiceRateMilli??50000);
  const affordable=affordableTalkSeconds(available,standardRate);
  return head('Wallet', 'Prepaid calling credits · 1 DTK = $1 USD')
    + `<div class="wallet-insight panel"><div><span class="overline">Estimated voice time</span><strong>${affordable===Infinity?'∞':clock(affordable)}</strong><small>At the standard ${usd(standardRate/1000)}/min rate; actual destination rates may vary.</small></div><span class="chip violet">Pay as you go</span></div><div class="metrics">
         ${metric('Available balance', me?.wallet.unlimited ? '∞' : fmtDtk(available) + ' DTK', 'DTK')}
         ${metric('Reserved', fmtDtk(me?.wallet.reserved_milli || 0) + ' DTK')}
         ${metric('Total purchased', fmtDtk(totalPurchased) + ' DTK')}
         ${metric('Call spending', fmtDtk(callSpend) + ' DTK')}
       </div>
       <div class="grid">
         <div class="panel">
           <h2>Buy calling credits</h2>
           <div class="packages">${packages.map(p => {
             const bonus = packageBonusPct(p);
             const isBest = bestValueId === p.id && bonus > 0;
             const badge = isBest ? 'BEST DTK VALUE' : (PACKAGE_BADGES[p.id] || '');
             return `<button class="pkg-card ${selectedPackage === p.id ? 'selected' : ''} ${isBest ? 'best-value' : ''}" data-action="package" data-value="${esc(p.id)}">${badge ? `<span class="pkg-badge ${isBest ? 'best' : ''}">${esc(badge)}</span>` : ''}${COIN_ICON}<b>${fmtDtk(p.milli_tokens)}</b><small class="pkg-name">${esc(p.name || p.id)}</small><small class="pkg-usd">${usd(p.usd_cents)}</small>${bonus > 0 ? `<span class="pkg-bonus">+${bonus}% BONUS</span>` : `<span class="pkg-bonus base">BASE</span>`}</button>`;
           }).join('')}</div>
           <p class="mini-note" style="margin-top:8px">Bigger packs include bonus credits. Bonus DTK is added at payment confirmation.</p>
           <div class="overline" style="margin-top:12px">Pay with crypto</div>
           <div class="formrow coin-row" style="margin-top:6px">${Object.entries(config?.coins || {}).map(([coin, meta]) => {
             const usdtBlocked = coin === 'usdttrc20' && Number(packages.find(p => p.id === selectedPackage)?.usd_cents || 0) < 1200;
             return `<button data-action="coin" data-value="${esc(coin)}" class="coin-btn ${selectedCoin === coin ? 'selected' : ''}" ${usdtBlocked ? 'disabled title="USDT TRC-20 needs a $12+ pack"' : ''}><span class="coin-glyph">${esc(coinGlyph(coin))}</span><span>${esc(meta.symbol)}</span></button>`;
           }).join('')}</div>
           <button class="primary wide" data-action="buy" style="margin-top:12px" ${walletLoading || !selectedPackage ? 'disabled' : ''}>${walletLoading ? '<span class="spinner"></span> CREATING INVOICE…' : `CREATE CRYPTO PAYMENT · ${usd(packages.find(p => p.id === selectedPackage)?.usd_cents || 0)}`}</button>
           <p class="mini-note">Crypto payments · select the exact asset and network. Credit appears after exact payment confirmation.</p>
         </div>
         <div class="panel">
           <h2>How credits work</h2>
           <div class="listrow between"><span>1 DTK</span><b>$1 USD</b></div>
           <div class="listrow between"><span>Standard voice rate</span><b>${fmtDtk(config?.standardVoiceRateMilli ?? 50000)} DTK/min (${usd((config?.standardVoiceRateMilli ?? 50000) / 1000)})</b></div>
           <div class="listrow between"><span>Voice billing</span><b>Per second · no minute minimum</b></div>
           <div class="listrow between"><span>Unanswered / failed</span><b>0 DTK</b></div>
           <p class="mini-note">Voice calls are charged only for billable connected seconds, from the first second. DTK is prepaid calling credit.</p>
         </div>
       </div>
       <div class="panel" style="margin-top:14px">
         <h2>Redeem a voucher</h2>
         <div class="formrow"><input id="voucher-code" placeholder="DYSCO-10-XXXXXXXX" autocapitalize="characters" aria-label="Voucher code"><button class="primary" data-action="redeem-voucher">Redeem</button></div>
         <p class="mini-note">One-time code credited to your DTK balance immediately.</p>
       </div>
       ${invoices.length ? `<div class="invoice-list">${invoices.map(o => paymentPanel(o)).join('')}</div>` : ''}
       <div class="panel" style="margin-top:14px">
         <h2>Order history</h2>
         ${pagedTable('orders', ['Order', 'Package', 'Amount', 'Coin', 'Status', 'Date'], orders.map(o => [esc(short(o.id)), esc(o.package_id), usd(o.usd_cents), esc(coinMeta(o.coin).symbol), orderStatusChip(o), dateText(o.created_at)]), 'No orders yet.')}
       </div>
       ${(() => {
         const ledger = walletData.ledger || [];
         if (!ledger.length) return `<div class="panel" style="margin-top:14px"><h2>Token ledger</h2>${empty('No ledger entries yet.')}</div>`;
         const part = pageSlice('ledger', ledger);
         return `<div class="panel" style="margin-top:14px">
           <h2>Token ledger</h2>
           ${table(['Date', 'Type', 'Reference', 'Change'], part.items.map(l => [dateText(l.created_at), esc(l.kind), esc(short(l.reference)), `<span class="${l.delta_milli >= 0 ? 'green' : 'red'}">${l.delta_milli > 0 ? '+' : ''}${fmtDtk(l.delta_milli)} DTK</span>`]))}
           ${pager('ledger', part.total)}
         </div>`;
       })()}`;
}
function paymentPanel(order) {
  const meta = coinMeta(order.coin);
  const id = esc(order.id);
  if (order.provider === 'mock' || String(order.provider_id || '').startsWith('mock:')) {
    return `<div class="panel invoice-panel" id="payment-panel-${id}"><h2>Demo invoice</h2><p class="mini-note">Simulation only — do not send crypto. ${esc(order.status)}</p><button class="ghost" data-action="sync-order" data-id="${id}">Simulate status check</button></div>`;
  }
  const expiresMs = order.expires_at ? new Date(order.expires_at).getTime() : 0;
  const startMs = order.created_at ? new Date(order.created_at).getTime() : Date.now();
  const now = Date.now();
  const left = expiresMs ? Math.max(0, Math.ceil((expiresMs - now) / 1000)) : null;
  const pct = expiresMs && expiresMs > startMs ? Math.max(0, Math.min(100, 100 * (expiresMs - now) / (expiresMs - startMs))) : 0;
  const link = explorerUrl(order);
  return `<div class="panel invoice-panel" id="payment-panel-${id}" data-order-id="${id}" data-expires="${expiresMs || ''}" data-start="${startMs}">
    <div class="between invoice-head">
      <div><div class="overline">Invoice · ${coinGlyph(order.coin)} ${esc(meta.symbol)} · ${esc(order.package_id)}</div><strong>${usd(order.usd_cents)} · ${fmtDtk(order.milli_tokens)} DTK</strong></div>
      <span id="order-status-${id}" class="invoice-status">${orderStatusChip(order)}</span>
    </div>
    ${expiresMs ? `<div class="invoice-timer-row"><span class="small muted">${left > 0 ? 'Invoice expires in' : 'Expired'}</span><strong class="invoice-countdown" data-countdown>${left != null ? clock(left) : '—'}</strong></div><div class="invoice-progress"><i style="width:${pct.toFixed(1)}%"></i></div>` : ''}
    <div class="small muted" style="margin-top:8px">Send exactly this amount on ${esc(order.network || meta.network)} (${esc(meta.symbol)}):</div>
    <div class="payamount" id="pay-amount-${id}">${esc(order.pay_amount || '—')} ${esc(meta.symbol)}</div>
    <div class="qr-wrap qr-live"><span class="qr-scan"></span><canvas id="order-qr-${id}" width="178" height="178" aria-label="Payment address QR code"></canvas></div>
    <div class="overline">Payment address</div><div class="address">${esc(order.address || 'Waiting for provider address')}</div>
    ${link ? `<a class="chain-link" href="${esc(link)}" target="_blank" rel="noopener">View payment on blockchain ↗</a>` : ''}
    ${order.payment_uri ? `<div class="small muted" style="word-break:break-all;margin-top:6px">URI: ${esc(order.payment_uri)}</div>` : ''}
    <div class="small muted" style="margin-top:6px">Network: ${esc(order.network || meta.network)}${order.expires_at ? ` · Expires ${dateText(order.expires_at)}` : ''}</div>
    <div class="actions" style="margin-top:10px"><button class="ghost" data-action="copy-address" data-id="${id}">Copy address</button><button class="ghost" data-action="sync-order" data-id="${id}">I have sent it</button><button class="ghost invoice-cancel" data-action="cancel-order" data-id="${id}">Cancel invoice</button></div>
    <div class="small muted invoice-msg" id="order-message-${id}">${order.credited_at ? 'Payment credited.' : '<span class="spinner"></span> Waiting for payment · checking automatically'}</div>
  </div>`;
}
async function renderQr(address, canvasId = 'order-qr') {
  const canvas = $(canvasId); if (!canvas || !address) return;
  try {
    const { QRCode } = await import('/vendor.js');
    await QRCode.toCanvas(canvas, address, { width: 178, margin: 2, color: { dark: '#090b10', light: '#ffffff' } });
  } catch {}
}
async function createOrder() {
  if (walletLoading || !selectedPackage) return;
  walletLoading = true; render();
  try {
    toast('Creating invoice…');
    const order = await api('/orders', { packageId: selectedPackage, coin: selectedCoin });
    activeOrder = order; await refreshOrders(); await refreshWallet();
    toast('Invoice created · send exact amount before countdown ends'); render(); startOrderPolling();
  } catch (error) { toast(error.message); }
  finally { walletLoading = false; render(); }
}
function setInvoiceMessage(orderId, html) {
  const el = $(`order-message-${orderId}`); if (el) el.innerHTML = html;
}
async function syncOrder(orderId, manual = false) {
  try {
    if (manual) setInvoiceMessage(orderId, '<span class="spinner"></span> Checking blockchain…');
    const order = await api(`/orders/${orderId}/sync`, {});
    const prev = orders.find(o => o.id === orderId);
    const changed = !prev || prev.status !== order.status || prev.credited_at !== order.credited_at || String(prev.actually_paid ?? '') !== String(order.actually_paid ?? '');
    orders = orders.some(o => o.id === orderId) ? orders.map(o => o.id === orderId ? order : o) : [order, ...orders];
    if (order.credited_at) {
      if (activeOrder?.id === orderId) activeOrder = null;
      await Promise.allSettled([refreshMe(), refreshWallet(), refreshOrders()]);
      if (!openInvoices().length) { clearInterval(orderPoll); orderPoll = null; }
      ambient?.setMode('wallet'); toast(`Payment confirmed · +${fmtDtk(order.milli_tokens)} DTK credited`);
      render(); return order;
    }
    if (manual) {
      setInvoiceMessage(orderId, `<span class="spinner"></span> Provider status: ${esc(order.status)}${order.actually_paid ? ` · received ${esc(order.actually_paid)} ${esc(coinMeta(order.coin).symbol)}` : ''}`);
      toast(`Payment status: ${order.status}`);
    }
    if (changed || manual) render();
    return order;
  } catch (error) { if (manual) toast(error.message); throw error; }
}
function startOrderPolling() {
  clearInterval(orderPoll);
  let running = false;
  orderPoll = setInterval(async () => {
    if (tab !== 'wallet' || running) return;
    const pending = openInvoices();
    if (!pending.length) { clearInterval(orderPoll); orderPoll = null; return; }
    running = true;
    try { for (const o of pending) { try { await syncOrder(o.id); } catch {} } }
    finally { running = false; }
  }, 5000);
}
function updateInvoiceTimers() {
  if (tab !== 'wallet') return;
  const panels = document.querySelectorAll('.invoice-panel[data-expires]');
  const now = Date.now();
  const expired = [];
  panels.forEach(panel => {
    const exp = Number(panel.dataset.expires || 0); if (!exp) return;
    const start = Number(panel.dataset.start || 0);
    const left = Math.max(0, Math.ceil((exp - now) / 1000));
    const cd = panel.querySelector('[data-countdown]'); if (cd) cd.textContent = clock(left);
    const bar = panel.querySelector('.invoice-progress i');
    if (bar) { const total = Math.max(1, exp - start); bar.style.width = `${Math.max(0, Math.min(100, 100 * (exp - now) / total)).toFixed(1)}%`; }
    if (left <= 0) expired.push(panel.dataset.orderId);
  });
  if (expired.length) removeExpiredInvoices(expired);
}
function removeExpiredInvoices(ids) {
  const set = new Set(ids);
  orders = orders.filter(o => !set.has(o.id) || o.credited_at);
  if (activeOrder && set.has(activeOrder.id) && !activeOrder.credited_at) activeOrder = null;
  if (!openInvoices().length) { clearInterval(orderPoll); orderPoll = null; }
  render();
  toast('Invoice expired · removed from list');
  refreshOrders().catch(() => {});
}

/* ---------------- admin ---------------- */
function adminView() {
  if (!adminData) return head('Admin command center', 'System operations') + `<div class="panel">${empty('Loading admin data…')}</div>`;
  const sections = [['overview', 'Overview'], ['users', 'Users'], ['finance', 'Finance'], ['vouchers', 'Vouchers'], ['invoices', 'Invoices'], ['calls', 'Live calls'], ['lines', 'Carrier lines'], ['gpu', 'GPU'], ['health', 'Health'], ['controls', 'Controls'], ['audit', 'Audit']];
  return head('Admin command center', 'System operations · live server data')
    + `<div class="tabs" aria-label="Admin sections">${sections.map(([id, label]) => `<button class="${id === adminTab ? 'active' : ''}" data-admin="${id}">${label}</button>`).join('')}</div>`
    + adminContent();
}
function adminContent() {
  const d = adminData;
  if (adminTab === 'overview') {
    return `<div class="metrics">
        ${metric('Users', d.stats?.users ?? 0)}
        ${metric('Calls', d.stats?.calls ?? 0)}
        ${metric('Active calls', d.stats?.active_calls ?? 0)}
        ${metric('Outstanding credits', `${fmtDtk(d.stats?.credits_milli || 0)} DTK`)}
        ${metric('Recent pending invoices', (d.orders||[]).filter(o=>!o.credited_at&&!['expired','failed','cancelled','refunded'].includes(o.status)).length)}
        ${metric('Cloud host', gpuStatus?.state||'unknown', 'Existing Vast instance')}
      </div>
      <div class="grid">
        <div class="panel"><h2>System availability</h2>
          <div class="listrow between"><span>Voice network</span>${chipFor(serviceStatus().key)}</div>
          <div class="listrow between"><span>Payment gateway</span>${chipFor(health?.ok ? 'online' : 'offline')}</div>
          <div class="listrow between"><span>Carrier lines</span><b class="mono">${d.devices.filter(x => x.provider !== 'mock' && x.enabled).length} enabled / ${d.devices.filter(x => x.provider !== 'mock').length}</b></div>
          <div class="listrow between"><span>Carrier API</span>${chipFor(d.services?.sipupConfigured ? 'online' : 'offline')}</div>
        </div>
        <div class="panel"><h2>Financial overview</h2>
          <div class="listrow between"><span>Paid orders</span><b class="mono">${d.orders.filter(o => o.credited_at).length} / ${d.orders.length}</b></div>
          <div class="listrow between"><span>Reconciliation attention</span><b class="mono">${d.mismatches.length}</b></div>
          <div class="listrow between"><span>Rates configured</span><b class="mono">${d.rates.length}</b></div>
          <button class="subtle wide" data-admin="health" style="margin-top:10px">Open health</button>
        </div>
      </div>`;
  }
  if (adminTab === 'users') {
    const list = adminUsers?.users || [];
    return `<div class="panel">
        <div class="between wrap"><h2>User management</h2><button class="subtle" data-action="add-user">Create user</button></div>
        <form id="admin-user-search" class="formrow" style="margin:10px 0">
          <input id="admin-user-q" name="q" placeholder="Search name or Telegram ID" value="${esc(adminUsersQuery.q)}" aria-label="Search users">
          <select name="status" aria-label="Filter user status">
            ${[['', 'All statuses'], ['active', 'Active'], ['suspended', 'Suspended'], ['banned', 'Banned'], ['deleted', 'Deleted']].map(([v, l]) => `<option value="${v}" ${adminUsersQuery.status === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <select name="tier" aria-label="Filter tenant tier">
            ${[['', 'All tiers'], ['customer', 'Customer'], ['vip', 'VIP'], ['tester', 'Tester']].map(([v, l]) => `<option value="${v}" ${(adminUsersQuery.tier || '') === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <button class="ghost">Search</button>
        </form>
        ${pagedTable('adminUsers', ['User', 'Telegram ID', 'Tier', 'Balance', 'Reserved', 'Calls', 'Status', ''], list.map(u => [
          esc(u.name) + (String(u.telegram_id) === String(me?.user?.telegram_id) ? ' <small>(you)</small>' : ''),
          `<span class="mono">${esc(u.telegram_id)}</span>`,
          tierChip(u.tenant_tier || 'customer'),
          `${fmtDtk(u.balance_milli)} DTK`,
          `${fmtDtk(u.reserved_milli)} DTK`,
          String(u.call_count ?? 0),
          chipFor(u.status),
          btn('Manage', 'manage-user', '', `data-id="${esc(u.id)}"`)
        ]), 'No users match this filter.')}
        <p class="mini-note">${adminUsers?.total ?? list.length} user(s). Balance adjustments are ledger-backed and require a reason.</p>
      </div>`;
  }
  if (adminTab === 'finance') {
    const f = adminFinance;
    if (!f) return `<div class="panel">${empty('Loading finance…')}</div>`;
    return `<div class="metrics">
        ${metric('Paid orders', f.paid_orders ?? 0)}
        ${metric('Gross receipts', usd(f.gross_usd_cents || 0), 'credited orders')}
        ${metric('Token liabilities', `${fmtDtk(f.liabilities_milli)} DTK`, `${fmtDtk(f.reserved_milli)} reserved`)}
        ${metric('Call revenue', `${fmtDtk(f.revenue_milli)} DTK`)}
        ${metric('Adjustments', `${fmtDtk(f.adjustments_milli)} DTK`, 'net signed')}
        ${metric('Vouchers redeemed', `${fmtDtk(f.vouchers?.redeemed_milli || 0)} DTK`, `${f.vouchers?.redeemed || 0} redeemed`)}
      </div>
      <div class="panel"><h2>Voucher inventory</h2>
        <div class="metrics">
          ${metric('Available', f.vouchers?.available ?? 0)}
          ${metric('Redeemed', f.vouchers?.redeemed ?? 0)}
          ${metric('Revoked', f.vouchers?.revoked ?? 0)}
          ${metric('Expired', f.vouchers?.expired ?? 0)}
        </div>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Ledger</h2>
        ${pagedTable('adminFinance', ['Date', 'Kind', 'Reference', 'Tenant', 'Change'], (f.ledger || []).map(l => [dateText(l.created_at), esc(l.kind), esc(short(l.reference)), esc(l.tenant_name || '—'), `<span class="${l.delta_milli >= 0 ? 'green' : 'red'}">${l.delta_milli > 0 ? '+' : ''}${fmtDtk(l.delta_milli)} DTK</span>`]), 'No ledger entries yet.')}
      </div>`;
  }
  if (adminTab === 'vouchers') {
    return `<div class="panel voucher-create-panel"><div class="between"><h2>Create voucher</h2><span class="chip violet">ONE-TIME</span></div>
        <div class="voucher-form">
          <label class="voucher-field"><span>Denomination</span><select id="voucher-denomination" aria-label="Voucher denomination"><option value="10">10 DTK</option><option value="15">15 DTK</option><option value="25">25 DTK</option></select></label>
          <label class="voucher-field"><span>Expiry <small>(optional)</small></span><input id="voucher-expires" type="date" aria-label="Optional expiry date"></label>
          <label class="voucher-field voucher-wide"><span>Note <small>(optional)</small></span><input id="voucher-note" placeholder="Who is this voucher for?" maxlength="200" aria-label="Voucher note"></label>
          <button class="primary wide voucher-generate" data-action="create-voucher">Generate voucher</button>
        </div>
        <p class="mini-note">Crypto-random code in the form DYSCO-10-XXXXXXXX. One-time use, atomic redemption, credited as DTK.</p>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Voucher inventory</h2>
        ${pagedTable('adminVouchers', ['Code', 'Value', 'Status', 'Note / expiry', ''], (adminVouchers || []).map(v => [
          `<span class="mono">${esc(v.code)}</span>`,
          `${fmtDtk(v.amount_milli)} DTK`,
          chipFor(v.status),
          `${esc(v.note || '')}${v.expires_at ? ` · exp ${dateText(v.expires_at)}` : ''}${v.redeemer_name ? ` · by ${esc(v.redeemer_name)}` : ''}`,
          `${btn('Copy', 'copy-voucher', '', `data-value="${esc(v.code)}"`)}${v.status === 'available' ? ' ' + btn('Revoke', 'revoke-voucher', '', `data-id="${esc(v.id)}"`) : ''}`
        ]), 'No vouchers yet.')}
      </div>`;
  }
  if (adminTab === 'lines') {
    const lines = d.devices.filter(x => x.provider !== 'mock');
    const lineName = (device, i) => (device.description || `Line ${i + 1}`).replace(/sipup/ig, '').trim() || `Line ${i + 1}`;
    return `<div class="panel">
        <h2>Carrier lines</h2>
        ${lines.map((device, i) => `<div class="listrow between"><div><strong><span class="dot ${device.healthy && device.registered ? 'green' : 'amber'}" style="margin-right:8px"></span>${esc(lineName(device, i))}</strong><small>${device.active_leases}/${device.max_concurrent} busy · ${device.provisioned_caller_id ? `fallback ${esc(callerDisplay(device.provisioned_caller_id))}` : 'per-call spoofing'}</small></div>${chipFor(device.enabled ? (device.registered ? 'active' : 'offline') : 'banned')}</div>`).join('') || empty('No lines configured.')}
        <div class="formrow" style="margin-top:10px"><button class="ghost small-btn" data-action="health-refresh">Refresh carrier health</button><button class="ghost small-btn" data-action="cdr-sync">Sync carrier CDR</button></div>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Line provisioning</h2>
        <form id="line-form" class="stack">
          <select name="deviceId">${lines.map((device, i) => `<option value="${esc(device.id)}">${esc(lineName(device, i))}</option>`).join('')}</select>
          <div class="formrow"><input name="callerId" placeholder="Fallback +number" type="tel"><input name="maxConcurrent" placeholder="Max calls" type="number" min="1" max="100" value="1"></div>
          <input name="description" placeholder="Description">
          <button class="ghost">Update line</button>
        </form>
        <p class="mini-note">Provisioning is optional for spoofing. Per-call caller ID is presented per call; fallback device ID is only a default.</p>
      </div>`;
  }
  if (adminTab === 'gpu') {
    const v = adminVast || { state: 'off', autoStopMinutes: 10, userLimitMinutes: 15 };
    return `<div class="panel">
      <div class="between"><h2>GPU / Vast.ai</h2>${gpuBadgeHtml(v.state)}</div>
      <div class="listrow between"><span>Status</span><b>${esc(v.state || 'off')}${v.enabled ? ' · enabled' : ''}</b></div>
      <div class="listrow between"><span>Instance</span><span class="mono">${esc(v.instanceId || 'not configured')}</span></div>
      <div class="listrow between"><span>Auto-stop when idle</span><b>${v.autoStopMinutes || 10} min</b></div>
      <div class="listrow between"><span>Per-user daily experimental limit</span><b>${v.userLimitMinutes || 15} min</b></div>
      <div class="listrow between"><span>2FA session</span><b>${v.hasAuth && v.state !== 'auth' ? 'ready' : 'needs login'}</b></div>
      ${v.lastError ? `<div class="small muted" style="margin-top:6px">${esc(v.lastError)}</div>` : ''}
      <div class="formrow" style="margin-top:10px"><button class="primary" data-action="vast-on">Turn GPU on</button><button class="danger" data-action="vast-off">Turn GPU off</button><button class="ghost" data-action="vast-warmup">Warm up</button><button class="ghost" data-action="vast-refresh">Refresh</button></div>
      <p class="mini-note">GPU is experimental. Turn it off when not testing. Auto-stop stops the Vast instance after idle; per-user limit is counted while GPU is on.</p>
      <div class="formrow" style="margin-top:10px"><input id="vast-code" placeholder="Vast 2FA email code" inputmode="numeric" maxlength="8"><button class="ghost" data-action="vast-send-code">Send code</button><button class="ghost" data-action="vast-verify">Verify code</button></div>
      <div class="formrow" style="margin-top:10px"><label>Auto-stop min<input id="vast-auto-stop" type="number" min="1" max="240" value="${v.autoStopMinutes || 10}"></label><label>User daily min<input id="vast-user-limit" type="number" min="1" max="240" value="${v.userLimitMinutes || 15}"></label><button class="ghost" data-action="vast-save">Save limits</button></div>
    </div>`;
  }
  if (adminTab === 'rates') {
    const ratesPart = pageSlice('adminRates', d.rates);
    return `<div class="panel"><h2>Destination rates</h2>
        ${ratesPart.items.map(r => {
          const costUsd = r.provider_cost_micros_per_min / 1000000;
          const retailUsd = r.milli_per_min / 100000;
          const multiple = costUsd > 0 ? `${(retailUsd / costUsd).toFixed(1)}x` : '—';
          const minRate = Math.ceil(r.provider_cost_micros_per_min * 3 / 10);
          return `<div class="listrow between"><div><strong>${esc(r.label)}</strong><small>${esc(r.prefix)} · cost $${costUsd.toFixed(4)}/min · minimum 3x = ${fmt(minRate)} milli-NXT/min · margin ${multiple}</small></div><strong class="mono">${fmtDtk(r.milli_per_min)} DTK/min</strong></div>`;
        }).join('') || empty('No rates configured.')}
        ${pager('adminRates', ratesPart.total)}
      </div>
      <div class="panel" style="margin-top:14px"><h2>Add / update rate</h2>
        <form id="rate-form" class="stack">
          <div class="formrow"><input name="prefix" placeholder="+44" required><input name="label" placeholder="United Kingdom" required></div>
          <div class="formrow"><input name="rate" type="number" min="1" placeholder="Retail milli-NXT/min" required><input name="providerCost" type="number" min="0" placeholder="Cost micros/min (8000 = $0.008)" value="0"></div>
          <p class="mini-note">Retail must be at least 3x provider cost. Standard: 50000 milli-NXT/min = 0.50 DTK/min = $0.50/min.</p>
          <button class="ghost">Save rate</button>
        </form>
      </div>`;
  }
  if (adminTab === 'calls') {
    return `<div class="panel"><div class="between"><h2>Active calls</h2><button class="ghost small-btn" data-action="admin-refresh">Refresh</button></div>
      ${pagedTable('adminCalls', ['Caller ID', 'Destination', 'State', 'Line', 'Created', ''], d.activeCalls.map(c => [esc(callerDisplay(c.caller_id)), esc(c.destination), chipFor(c.state), esc(c.gateway_name || '—'), dateText(c.created_at), c.state === 'review' ? btn('Resolve', 'resolve', '', `data-id="${esc(c.id)}"`) : btn('Terminate', 'terminate-call', 'danger', `data-id="${esc(c.id)}"`)]), 'No active calls.')}
    </div>
    <div class="panel" style="margin-top:14px"><h2>Reconciliation attention</h2>
      ${pagedTable('adminMismatch', ['Caller ID', 'Destination', 'CDR', 'State', 'Seconds', 'Charge', ''], d.mismatches.map(c => [esc(c.caller_id), esc(c.destination), esc(c.reconciliation_status), chipFor(c.state), c.seconds ?? '—', `${fmtDtk(c.charge_milli || 0)} DTK`, c.state === 'review' ? btn('Resolve', 'resolve', '', `data-id="${esc(c.id)}"`) : '']), 'Nothing needs attention.')}
    </div>`;
  }
  if (adminTab === 'invoices') {
    const list = d.orders.filter(o => showArchivedOrders || !o.archived_at);
    return `<div class="panel">
      <div class="between wrap"><h2>Invoices / orders</h2><div class="row"><button class="subtle" data-action="toggle-archived">${showArchivedOrders ? 'Hide archived' : 'Show archived'}</button><button class="subtle" data-action="archive-inactive">Archive expired / cancelled</button></div></div>
      <p class="mini-note">Archiving hides inactive invoices from this view; financial and ledger rows are preserved.</p>
      ${pagedTable('adminOrders', ['Order', 'Amount', 'Coin', 'Status', 'Provider', 'Date', ''], list.map(o => [
        esc(short(o.id)) + (o.archived_at ? ' <small>archived</small>' : ''),
        usd(o.usd_cents), esc((o.coin || '').toUpperCase()), orderStatusChip(o), esc(o.provider_id || '—'), dateText(o.created_at),
        o.archived_at ? btn('Restore', 'restore-order', '', `data-id="${esc(o.id)}"`) : ['expired', 'cancelled', 'failed'].includes(o.status) ? btn('Archive', 'archive-order', '', `data-id="${esc(o.id)}"`) : '—'
      ]), 'No orders yet.')}
    </div>`;
  }
  if (adminTab === 'health') {
    const h = adminHealth;
    return `<div class="metrics">
        ${metric('Application API', health?.ok ? 'online' : 'offline')}
        ${metric('Database', h?.db?.ok ? `${h.db.latencyMs} ms` : 'offline', 'ping latency')}
        ${metric('Gateways', h ? `${h.carrier?.registered ?? 0} / ${h.carrier?.gateways ?? 0}` : '—', 'registered / configured')}
        ${metric('Channels', h ? `${h.channels?.active ?? 0} / ${h.channels?.capacity ?? 0}` : '—', 'active / capacity')}
        ${metric('Pending payments', h?.payments?.pending_orders ?? '—')}
        ${metric('Health checked', h?.checkedAt ? dateText(h.checkedAt) : '—', h ? `poll ${h.settings?.poll_seconds || 60}s` : '')}
      </div>
      <div class="panel"><div class="between wrap"><h2>Service topology</h2><div class="row"><button class="ghost small-btn" data-action="health-refresh">Refresh carrier health</button><button class="ghost small-btn" data-action="cdr-sync">Sync carrier CDR</button><button class="ghost small-btn" data-action="admin-refresh">Refresh</button></div></div>
        <div class="listrow between"><span>Voice network</span>${chipFor(h?.carrier?.configured ? 'online' : 'offline')}</div>
        <div class="listrow between"><span>Payment gateway</span>${chipFor(h?.payments?.configured ? 'online' : 'offline')}</div>
        <div class="listrow between"><span>Ledger database</span>${chipFor(h?.db?.ok ? 'online' : 'offline')}</div>
        <div class="listrow between"><span>Runtime state</span>${chipFor(h?.settings?.maintenance ? 'offline' : (h?.settings?.gateway_state || 'online'))}</div>
        <p class="mini-note">Health is computed server-side from database, gateway registration, and live channel counts. No simulated latencies.</p>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Gateway registrations</h2>
        ${(() => { const lines = d.devices.filter(x => x.provider !== 'mock'); const part = pageSlice('adminDevices', lines); return part.items.map((device, i) => `<div class="listrow between"><div><strong>${esc((device.description || `Line ${i + 1}`).replace(/sipup/ig, '').trim() || `Line ${i + 1}`)}</strong><small>${device.active_leases}/${device.max_concurrent} busy</small></div>${chipFor(device.enabled && device.healthy && device.registered ? 'online' : 'offline')}</div>`).join('') + pager('adminDevices', part.total); })()}
      </div>`;
  }
  if (adminTab === 'controls') {
    const st = d.settings || {};
    return `<div class="panel stack"><h2>System controls</h2>
        <div class="formrow"><label for="set-state">Gateway state</label>
          <select id="set-state">${['online', 'busy', 'offline'].map(v => `<option value="${v}" ${st.gateway_state === v ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="formrow"><label for="set-capacity">Channel capacity</label><input id="set-capacity" type="number" min="1" max="2000" placeholder="Auto" value="${st.capacity_limit ?? ''}"></div>
        <div class="formrow"><label for="set-poll">Health poll (seconds)</label><input id="set-poll" type="number" min="15" max="3600" value="${st.poll_seconds ?? 60}"></div>
        <div class="formrow"><label for="set-reason">Reason</label><input id="set-reason" placeholder="Recorded in the audit trail" maxlength="200"></div>
        <div class="between wrap"><div><b>Maintenance mode</b><p class="muted">${st.maintenance ? 'ACTIVE: new calls paused, active sessions continue.' : 'Off. New calls accepted.'}</p></div><button class="${st.maintenance ? 'primary' : 'danger'}" data-action="toggle-maintenance">${st.maintenance ? 'Disable maintenance' : 'Enable maintenance'}</button></div>
        <button class="primary" data-action="save-settings">Save controls (v${st.version ?? 1})</button>
        <p class="mini-note">Gateway state other than online and maintenance mode block new calls; active calls are left alone.</p>
      </div>`;
  }
  if (adminTab === 'audit') {
    const events = adminAudit?.events || [];
    return `<div class="panel">
        <div class="between"><h2>Administrative audit trail</h2><button class="ghost small-btn" data-action="admin-refresh">Refresh</button></div>
        ${pagedTable('adminAudit', ['When', 'Actor', 'Action', 'Target', 'Detail'], events.map(a => [
          dateText(a.created_at), esc(a.actor_name || 'system'), esc(a.action), esc(short(a.target || '')),
          `<span class="mono" style="font-size:10px">${esc(JSON.stringify(a.detail || {}).slice(0, 140))}</span>`
        ]), 'No audit events yet.')}
      </div>`;
  }
  return '';
}

/* ---------------- data refresh ---------------- */
async function refreshMe() {
  me = await api('/me');
  lockedCallerId = me?.user?.locked_caller_id || null;
  lockedDestination = me?.user?.locked_destination || null;
  if (lockedCallerId && !dialerCallerId) dialerCallerId = displayDigits(lockedCallerId);
  if (lockedDestination && isDestinationEmpty(dialerDestination)) dialerDestination = destinationDraft(lockedDestination);
}
async function refreshCalls() {
  calls = await api('/calls');
  recentCallerIds = [...new Set(calls.map(c => c.caller_id).filter(Boolean))].slice(0, 8);
  if (!summary) summary = calls.find(c => c.ended_at && c.started_at) || null;
}
async function refreshContacts() { contacts = await api('/contacts'); }
async function refreshRecordings() { recordings = await api('/recordings').catch(() => []); }
async function refreshRecordingBlob(audio, id) {
  try {
    const res = await fetch(`${API_BASE}/recordings/${id}/audio`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw Error('Audio not available');
    const blob = await res.blob();
    if(audio.src.startsWith('blob:'))URL.revokeObjectURL(audio.src);
    audio.src = URL.createObjectURL(blob);
  } catch (error) { toast(error.message); }
}
async function toggleCallerLock() {
  try {
    if (lockedCallerId) {
      await api('/me/locked-caller-id', { callerId: null });
      lockedCallerId = null; toast('Caller ID unlocked');
    } else {
      if (!validCaller()) throw Error('Enter a caller ID first');
      const res = await api('/me/locked-caller-id', { callerId: toE164(dialerCallerId) });
      lockedCallerId = res.locked_caller_id; toast(`Caller ID locked: ${formatDestination(lockedCallerId)}`);
    }
    render();
  } catch (error) { toast(error.message); }
}
async function toggleDestinationLock() {
  try {
    if (lockedDestination) {
      await api('/me/locked-destination', { destination: null });
      lockedDestination = null; toast('Destination unlocked');
    } else {
      if (!validDestination()) throw Error('Enter a valid destination first');
      const res = await api('/me/locked-destination', { destination: destinationDraft(dialerDestination) });
      lockedDestination = res.locked_destination; toast(`Destination locked: ${displayDigits(lockedDestination)}`);
    }
    render();
  } catch (error) { toast(error.message); }
}
async function refreshVideoModels() {
  if (!config?.videoEnabled) return;
  videoModels=[];videoVoices=[];
  videoPresets=await api('/video/presets').catch(()=>[]);
  if(!videoPresets.some(p=>p.key===videoPresetKey))videoPresetKey=videoPresets[0]?.key||'';
}
async function refreshWallet() { walletData = await api('/wallet'); }
async function refreshOrders() { orders = await api('/orders'); }
async function refreshPackages() { packages = await api('/packages'); }
async function refreshActiveOrder() {
  const invoices = openInvoices();
  const pending = invoices[0] || null;
  if (!activeOrder || activeOrder.credited_at || !orders.some(o => o.id === activeOrder.id)) activeOrder = pending;
  if (activeOrder) activeOrder = orders.find(o => o.id === activeOrder.id) || activeOrder;
  if (invoices.length) startOrderPolling();
}
async function loadWalletData() {
  await Promise.all([refreshWallet(), refreshPackages(), refreshOrders(), refreshCalls()]);
  if (!selectedPackage || !packages.some(p => p.id === selectedPackage)) selectedPackage = packages.find(p => p.id === 'pro')?.id || packages[0]?.id || null;
  if (!config?.coins?.[selectedCoin]) selectedCoin = config?.coins?.ltc ? 'ltc' : (Object.keys(config?.coins || {})[0] || 'ltc');
  const selectedPkgObj = packages.find(p => p.id === selectedPackage);
  if (selectedCoin === 'usdttrc20' && selectedPkgObj && Number(selectedPkgObj.usd_cents) < 1200) selectedCoin = 'ltc';
  await refreshActiveOrder();
}
async function loadAdmin() {
  const [overview, users, vouchers, finance, audit, healthData, vastData] = await Promise.all([
    api('/admin'),
    api(`/admin/users?limit=200&q=${encodeURIComponent(adminUsersQuery.q)}&status=${encodeURIComponent(adminUsersQuery.status)}&tier=${encodeURIComponent(adminUsersQuery.tier || '')}`),
    api('/admin/vouchers'),
    api('/admin/finance'),
    api('/admin/audit?limit=100'),
    api('/admin/health'),
    api('/admin/vast').catch(() => null)
  ]);
  adminData = overview; adminUsers = users; adminVouchers = vouchers; adminFinance = finance; adminAudit = audit; adminHealth = healthData; adminVast = vastData;
  lastAdminHealthFetch = Date.now();
}

async function go(nextTab) {
  if(nextTab!==tab) stopStudioMic();
  if (nextTab !== 'dialer') { clearTimeout(postCallTimer); postCall = null; postCallTimer = null; if (videoAudio) stopVideoAudio(); }
  if (nextTab !== 'preview') { if (previewStreamId) stopPreviewVideo(); previewUserStopped = false; }
  if (nextTab === 'dialer' || nextTab === 'preview') await refreshVideoModels();
  if (current && !current.ended_at) {
    tab = nextTab; render(); return;
  }
  tab = nextTab; haptic();
  try {
    if (tab === 'dialer') { await refreshMe(); await refreshCalls(); }
    else if (tab === 'stats') { await refreshCalls(); render(); }
    else if (tab === 'wallet') { await refreshMe(); await loadWalletData(); render(); if (openInvoices().length) startOrderPolling(); }
    else if (tab === 'preview') {
      const faces = videoModels.filter(m => m.has_file);
      const voices = videoVoices.filter(m => m.has_file);
      if (!previewFaceId || !faces.some(m => m.id === previewFaceId)) previewFaceId = faces[0]?.id || '';
      if (!previewVoiceId || !voices.some(m => m.id === previewVoiceId)) previewVoiceId = voices[0]?.id || '';
      previewError = ''; previewUserStopped = false; render();
    }
    else if (tab === 'profile') { await refreshMe(); await refreshContacts(); await refreshRecordings(); render(); }
    else if (tab === 'admin') { await loadAdmin(); render(); }
  } catch (error) { toast(error.message); render(); }
  if (tab === 'dialer') render();
}

function openAddUser() {
  info('Create user', `<div class="stack">
    <label>Telegram ID<input id="new-user-tg" type="text" inputmode="numeric" placeholder="123456789" aria-label="Telegram ID"></label>
    <label>Display name<input id="new-user-name" maxlength="100" placeholder="Caller name" aria-label="Display name"></label>
    <label>Tenant tier<select id="new-user-tier">
      <option value="customer">Customer · 10 min max call</option>
      <option value="vip">VIP · 30 min max call</option>
      <option value="tester">Tester · 3 min max call</option>
    </select></label>
    <button class="primary wide" data-action="save-user">Create user</button>
  </div>
  <p class="mini-note">Each user gets an isolated personal tenant. The account is matched by Telegram ID when this user opens the Mini App.</p>`);
}
function openUserDetail(detail) {
  const u = detail.user;
  adminUserDetail = detail;
  info(`Manage ${u.name}`, `<p class="muted">Telegram ID <span class="mono">${esc(u.telegram_id)}</span> · ${chipFor(u.status)} · ${tierChip(u.tier || 'customer')}${u.unlimited_calls ? ' · unlimited' : ''}</p>
    <div class="small muted">Tenant ${esc(u.tenant_name || '—')} · Balance ${fmtDtk(u.balance_milli)} DTK · Reserved ${fmtDtk(u.reserved_milli)} DTK · ${detail.calls.length} recent calls · ${detail.contacts.length} contacts</div>
    <div class="stack" style="margin-top:10px">
      <label>Display name<input id="edit-user-name" value="${esc(u.name)}" maxlength="100"></label>
      <label>Status<select id="edit-user-status">${['active', 'suspended', 'banned', 'deleted'].map(st => `<option value="${st}" ${u.status === st ? 'selected' : ''}>${st}</option>`).join('')}</select></label>
      <label>Tenant tier<select id="edit-user-tier">${[['customer','Customer · 10 min max call'],['vip','VIP · 30 min max call'],['tester','Tester · 3 min max call']].map(([v,l]) => `<option value="${v}" ${(u.tier || 'customer') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <input id="edit-user-reason" placeholder="Status reason (optional)" maxlength="200">
      <button class="ghost" data-action="update-user" data-id="${esc(u.id)}">Save user</button>
      <label style="margin-top:6px">Adjust tokens (DTK, signed)<input id="adjust-delta" type="number" step="0.01" placeholder="e.g. 10 or -5"></label>
      <input id="adjust-reason" placeholder="Adjustment reason (required)" maxlength="200">
      <button class="primary" data-action="adjust-user" data-id="${esc(u.id)}">Apply balance change</button>
    </div>
    ${detail.contacts.length ? `<div class="overline" style="margin-top:12px">Saved contacts / numbers</div><div class="small">${detail.contacts.slice(0, 10).map(c => `${esc(c.name)} · <span class="mono">${esc(c.number)}</span>`).join('<br>')}</div>` : ''}
    ${detail.callerIds?.length ? `<div class="overline" style="margin-top:12px">Recent caller IDs</div><div class="small mono">${detail.callerIds.slice(0, 8).map(c => esc(callerDisplay(c.caller_id))).join(' · ')}</div>` : ''}`);
}

/* ---------------- profile ---------------- */
function profileView() {
  if (!me) return head('Profile', 'Account and saved contacts') + empty('Loading profile…');
  return head('Profile', 'Account and saved contacts')
    + `<button class="guide-entry" data-action="user-guide"><span class="guide-entry-icon" aria-hidden="true">?</span><span><strong>Instructions &amp; user guide</strong><small>Learn how to dial, add credits and use KYC Studio.</small></span><span class="guide-chevron" aria-hidden="true">›</span></button><div class="grid">
        <div class="panel">
          <h2>${esc(me.user.name)}</h2>
          <div class="listrow between"><span class="muted">Access</span><b>${me.admin ? 'Platform owner' : 'Member'}</b></div>
          <div class="listrow between"><span class="muted">Account tier</span><b>${tierChip(me.tenant.tier || 'customer')}</b></div>
          <div class="listrow between"><span class="muted">Workspace</span><b>${esc(me.tenant.name)}</b></div>
          <div class="listrow between"><span class="muted">Telegram ID</span><span class="mono">${esc(me.user.telegram_id)}</span></div>
          <div class="listrow between"><span class="muted">Balance</span><b>${availableDtkText()} DTK</b></div>
        </div>
        <div class="panel">
          <h2>Service</h2>
          <div class="listrow between"><span class="muted">Voice network</span><b>Live</b></div>
          <div class="listrow between"><span class="muted">Payments</span><b>Crypto</b></div>
          <div class="listrow between"><span class="muted">Coins</span><b>BTC · LTC · USDT · ETH · SOL · TRX</b></div>
          <p class="mini-note">Caller ID is free-form on every call. Saved contacts are for quick dialing.</p>
        </div>
      </div>
      <div class="panel" style="margin-top:14px">
        <h2>Calling options</h2>
        <div class="pref-row"><label for="pref-mic">Microphone volume</label><input id="pref-mic" type="range" min="0" max="2" step="0.05" value="${micVolume}"><output id="pref-mic-out">${Math.round(micVolume*100)}%</output></div>
        <div class="pref-row"><label for="pref-speaker">Speaker volume</label><input id="pref-speaker" type="range" min="0" max="1" step="0.05" value="${speakerVolume}"><output id="pref-speaker-out">${Math.round(speakerVolume*100)}%</output></div>
        <div class="pref-row"><label for="pref-duration">Call authorization</label><select id="pref-duration">${[1,5,10,15,30,45,60].map(m=>`<option value="${m}" ${Number(callAuthMinutes)===m?'selected':''}>${m} min</option>`).join('')}</select><output id="pref-duration-out">${Number(callAuthMinutes)} min</output></div>
        <label class="listrow between pref-toggle"><span><b>CNAM caller lookup</b><small class="muted">Resolve names for destination numbers when available.</small></span><input id="pref-cnam" type="checkbox" ${cnamEnabled?'checked':''}></label>
        <p class="mini-note">These settings stay on this device. Volume changes apply to the next call; speaker volume also applies live.</p>
      </div>
      <div class="panel" style="margin-top:14px">
        <div class="between"><h2>Call recordings</h2><span class="muted" style="font-size:11px">last 3 kept unless saved</span></div>
        ${recordings.length ? recordings.map(r => `<div class="listrow rec-row">
          <div class="rec-head">
            <div class="rec-title"><b class="mono">${esc(r.destination || 'call')}</b><small class="muted">${dateText(r.created_at)} · ${clock(r.seconds || r.call_seconds || 0)} · ${(Number(r.bytes || 0) / 1024).toFixed(0)} KB</small></div>
            <span class="rec-chip ${r.saved ? 'saved' : ''}">${r.saved ? 'Saved' : 'Auto'}</span>
          </div>
          <div class="rec-actions">
            <button class="rec-btn rec-play" data-action="play-recording" data-id="${esc(r.id)}">▶ Play</button>
            <button class="rec-btn rec-export" data-action="export-recording" data-id="${esc(r.id)}">Export</button>
            <button class="rec-btn rec-save ${r.saved ? 'active' : ''}" data-action="toggle-save-recording" data-id="${esc(r.id)}" data-value="${r.saved ? '0' : '1'}">${r.saved ? '★ Saved' : '☆ Save'}</button>
            <button class="rec-btn rec-del" data-action="delete-recording" data-id="${esc(r.id)}">✕ Delete</button>
          </div>
          <audio id="rec-audio-${esc(r.id)}" controls preload="none"  style="display:none;width:100%;margin-top:8px"></audio>
        </div>`).join('') : empty('No recordings yet.')}
        <p class="mini-note">Recordings start automatically when a call connects. Older unsaved recordings are removed automatically after the newest ${3}.</p>
      </div>
      <div class="panel contacts-panel" style="margin-top:14px">
        <div class="between contacts-title"><h2>Contacts</h2><span class="chip cyan">${contacts.length} saved</span></div>
        ${(() => {
          if (!contacts.length) return `<div class="contacts-empty"><span>☏</span><b>No contacts yet</b><small>Add a name and number once, then call in a tap.</small></div>`;
          const part = pageSlice('contacts', contacts);
          return `<div class="contact-grid">${part.items.map(c => `<div class="contact-card"><div class="contact-avatar" aria-hidden="true">${esc(initialsFor(c.name))}</div><div class="contact-body"><b>${esc(c.name)}</b><small class="mono">${esc(formatDestination(c.number))}</small></div><button class="contact-call" data-action="dial-contact" data-value="${esc(c.number)}" aria-label="Call ${esc(c.name)}">${icon('call')}<span>Call</span></button></div>`).join('')}</div>${pager('contacts', part.total)}`;
        })()}
        <form id="contact-form" class="contact-form">
          <div class="contact-form-head"><b>Add a contact</b><span>No + needed for local numbers</span></div>
          <div class="contact-form-row">
            <input name="name" maxlength="100" placeholder="Name" aria-label="Contact name" required>
            <input name="number" id="contact-number" type="tel" inputmode="tel" autocomplete="tel" placeholder="587 335 8767" aria-label="Contact number" required>
          </div>
          <button class="primary wide">Add contact</button>
        </form>
      </div>
      <button class="danger wide logout-btn" data-action="logout" style="margin-top:18px">Sign out of this session</button>`;
}

/* ---------------- modal ---------------- */
function info(title, html) {
  modalAction = null;
  $('modal-body').innerHTML = `<h2>${esc(title)}</h2>${html}`;
  $('modal').showModal();
}
function openProfile() {
  if (!me) return;
  info('Profile', `<p><strong>${esc(me.user.name)}</strong><br><span class="muted">${me.admin ? 'Platform owner' : esc(me.tenant.role)} · ${esc(me.tenant.name)}</span></p>
    <p class="muted">Telegram ID ${esc(me.user.telegram_id)} · Role ${esc(me.tenant.role)}</p>
    <p class="muted">Workspace ${esc(me.tenant.name)} · wallet ${esc(availableDtkText())} DTK</p>
    <button class="danger wide logout-btn" data-action="logout" style="margin-top:10px">Sign out of this session</button>`);
}
function openStatus() {
  const st = serviceStatus();
  info('Service status', `<p>${chipFor(st.key)}</p>
    <p class="muted">Network: live · Payments: crypto</p>
    <p class="muted">${health?.ok ? 'API and database healthy.' : 'Health check unavailable or failing.'}</p>
    <p class="muted">Checked ${lastHealthCheck ? dateText(lastHealthCheck) : '—'}</p>`);
}

function bindRendered() {
  if (tab === 'wallet') {
    for (const o of openInvoices()) if (o.address) renderQr(o.address, `order-qr-${o.id}`);
  }
  if (tab === 'dialer' && !current) {
    updateActiveField();
    syncStartButton();
    resumeCnam();
  }
  if (tab === 'dialer' && videoSession) {
    bindVideoTouch(); refreshCloudCapabilities();
    // audio needs a user gesture; do not auto-start here
  }
  if (tab === 'dialer' && current && fxOpen) {
    const sem = $('fx-sem'), gain = $('fx-gain'), clarity = $('fx-clarity'), drive = $('fx-drive'), ring = $('fx-ring');
    if (sem) sem.oninput = e => { fxSettings.semitones = Number(e.target.value); applyFxSettings().catch(() => {}); };
    if (gain) gain.oninput = e => { fxSettings.gain = Number(e.target.value); applyFxSettings().catch(() => {}); };
    if (clarity) clarity.oninput = e => { fxSettings.clarity = Number(e.target.value); if (fxSettings.clarity > 0 && !fxOpen) { fxOpen = true; dtmfOpen = false; } applyFxSettings().catch(() => {}); };
    if (drive) drive.oninput = e => { fxSettings.drive = Number(e.target.value); if (!fxOpen) { fxOpen = true; dtmfOpen = false; } applyFxSettings().catch(() => {}); };
    if (ring) ring.oninput = e => { fxSettings.ring = Number(e.target.value); if (!fxOpen) { fxOpen = true; dtmfOpen = false; } applyFxSettings().catch(() => {}); };
    const mix = $('fx-mix');
    if (mix) mix.oninput = e => { fxSettings.mix = Number(e.target.value); if (!fxOpen) { fxOpen = true; dtmfOpen = false; } applyFxSettings().catch(() => {}); };
  }
}

/* ---------------- events ---------------- */
document.addEventListener('input', e => {
  if (e.target.id === 'pref-mic') {
    micVolume = Math.max(0, Math.min(2, Number(e.target.value) || 0));
    const out = $('pref-mic-out'); if (out) out.textContent = Math.round(micVolume * 100) + '%';
    saveAudioPrefs();
    if (media.session) applyFxSettings().catch(() => {});
  }
  if (e.target.id === 'pref-speaker') {
    speakerVolume = Math.max(0, Math.min(1, Number(e.target.value) || 0));
    const out = $('pref-speaker-out'); if (out) out.textContent = Math.round(speakerVolume * 100) + '%';
    saveAudioPrefs();
    applyAudioPrefs();
  }
  if (e.target.id === 'pref-duration') {
    callAuthMinutes = Math.max(1, Math.min(60, Number(e.target.value) || 10));
    const out = $('pref-duration-out'); if (out) out.textContent = Number(callAuthMinutes) + ' min';
    saveAudioPrefs();
  }
  if (e.target.id === 'script-pressure') scriptDraft.pressure = e.target.value;
  if (e.target.id === 'script-context') scriptDraft.context = e.target.value;
  if (e.target.id === 'script-outcome') scriptDraft.outcome = e.target.value;
  if (e.target.id === 'script-details') scriptDraft.details = e.target.value;
  if (e.target.id === 'script-third-feedback') scriptThirdFeedback = e.target.value;
  if (e.target.id === 'script-editor') { scriptEditBody = e.target.value; scheduleScriptAutosave(); }
  if (e.target.id === 'call-mic') {
    micVolume = Math.max(0, Math.min(2, Number(e.target.value) || 0));
    const out = $('call-mic-out'); if (out) out.textContent = Math.round(micVolume * 100) + '%';
    saveAudioPrefs();
    if (media.session) applyFxSettings().catch(() => {});
  }
  if (e.target.id === 'call-speaker') {
    speakerVolume = Math.max(0, Math.min(1, Number(e.target.value) || 0));
    const out = $('call-speaker-out'); if (out) out.textContent = Math.round(speakerVolume * 100) + '%';
    saveAudioPrefs();
    applyAudioPrefs();
  }
});
document.addEventListener('change', async e => {
  if (e.target.id === 'script-attach-input' && e.target.files?.length) {
    for (const file of [...e.target.files]) {
      if (file.size > 5 * 1024 * 1024) { toast(`${file.name} is over 5 MB`); continue; }
      toast(`Reading ${file.name}…`);
      try {
        const res = await fetch(`${API_BASE}/scripts/attachment?filename=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: await file.arrayBuffer() });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Error(data.error || 'Attachment failed');
        scriptAttachments.push({ name: data.name || file.name, text: data.text });
        render();
      } catch (error) { toast(`${file.name}: ${error.message}`); }
    }
    e.target.value = '';
    if (scriptAttachments.length) toast('Attachment added to brief');
    return;
  }
  if (e.target.id === 'pref-cnam') {
    cnamEnabled = Boolean(e.target.checked);
    saveAudioPrefs();
    if (!cnamEnabled) { stopCnamCycle(); clearCnamOverlay(); setCnamChip('none', 'cnam off'); }
    else onCallerChanged();
  }
});
document.addEventListener('click', async e => {
  const dialInput = e.target.closest('.dial-input');
  if (dialInput) {
    activeField = dialInput.dataset.field === 'destination' ? 'destination' : 'caller';
    updateActiveField();
    haptic();
    return;
  }
  const scriptBanner = e.target.closest('[data-action="open-reader"]');
  const bannerButton = e.target.closest('button[data-action]');
  if (scriptBanner && (!bannerButton || bannerButton === scriptBanner)) { await openScriptReader(); return; }
  const b = e.target.closest('button');
  if (!b) return;
  const a = b.dataset.action, id = b.dataset.id, v = b.dataset.value;
  try {
    if (b.dataset.tab) { await go(b.dataset.tab); return; }
    if (b.dataset.admin) { if (!me?.admin) throw Error('Admin role required'); adminTab = b.dataset.admin; render(); return; }
    switch (a) {
      case 'choose-country': openCountryPicker(); break;
      case 'quick-destinations': openQuickDestinations(); break;
      case 'set-country': {const prefix=selectDialingPrefix(v);if(prefix){dialerDestination=prefix;activeField='destination';$('modal').close();updateDestinationDisplay();updateActiveField();syncStartButton();}break;}
      case 'select-destination': {if(validDestinationNumber(v)){dialerDestination=destinationDraft(v);activeField='destination';$('modal').close();if(videoMode){videoMode=false;render();}else{updateDestinationDisplay();updateActiveField();syncStartButton();}}break;}
      case 'close-overlay': dtmfOpen=false; fxOpen=false; volumeOpen=false; render(); break;
      case 'iris-mode': irisMode = v === 'fx' ? 'fx' : 'remote'; try { localStorage.setItem('dysco-iris-mode', irisMode); } catch {} attachScopeStreams(); updateIrisReadouts(); render(); break;
      case 'key': pressKey(v); break;
      case 'backspace': backspaceKey(); break;
      case 'caller-chip': dialerCallerId = v; { const input = $('caller-id'); if (input) input.value = callerDisplay(v); localStorage.setItem('dysco-last-caller-id', v); onCallerChanged(); } syncStartButton(); break;
      case 'call': await startCall(); break;
      case 'end': await endCall(); break;
      case 'volume': volumeOpen = !volumeOpen; if (volumeOpen) { dtmfOpen = false; fxOpen = false; } render(); break;
      case 'restore-mic': await media.uplink?.tick(true); break;
      case 'enable-sound': retryRemoteAudio(); break;
      case 'mute': toggleMute(); break;
      case 'hold': toggleHold(); break;
      case 'dtmf': dtmfOpen = !dtmfOpen; if (dtmfOpen) { fxOpen = false; volumeOpen = false; } render(); break;
      case 'fx': fxOpen = !fxOpen; if (fxOpen) { dtmfOpen = false; volumeOpen = false; } render();  break;
      case 'fx-preset': applyFxPreset(v); break;
      case 'send-dtmf': sendDtmf(v); break;
      case 'speaker': await toggleSpeaker(); break;
      case 'toggle-lock': await toggleCallerLock(); break;
      case 'export-recording': {
        await api(`/recordings/${id}/telegram`, {});
        toast('Recording sent to your Telegram chat');
        break;
      }
      case 'play-recording': { const audio = $(`rec-audio-${id}`); if (audio) { const show = audio.style.display === 'none'; audio.style.display = show ? 'block' : 'none'; if (show) { await refreshRecordingBlob(audio, id); audio.play().catch(() => {}); } } break; }
      case 'toggle-save-recording': await api(`/recordings/${id}/save`, { saved: v === '1' }); toast(v === '1' ? 'Recording saved' : 'Recording unsaved'); await refreshRecordings(); render(); break;
      case 'delete-recording': await api(`/recordings/${id}`, undefined, { method: 'DELETE' }); toast('Recording deleted'); await refreshRecordings(); render(); break;
      case 'toggle-dest-lock': await toggleDestinationLock(); break;
      case 'redial': { const c = calls.find(x => x.id === id); if (c) { dialerDestination = destinationDraft(c.destination); dialerCallerId = c.caller_id; localStorage.setItem('dysco-last-caller-id', digitsOf(dialerCallerId)); await go('dialer'); syncStartButton(); } break; }
      case 'dial-contact': dialerDestination = destinationDraft(v); await go('dialer'); syncStartButton(); break;
      case 'tab-stats': await go('stats'); break;
      case 'generate-script': await generateScript(); break;
      case 'generate-third-script': await generateThirdScript(); break;
      case 'maximize-script': await maximizeScriptFieldPrompt(id || b.dataset.field); break;
      case 'compare-scripts': openScriptCompare(); break;
      case 'open-script-library': await openScriptLibrary(); break;
      case 'select-script': await selectScriptVersion(id); break;
      case 'save-script': await saveScriptEdits(); break;
      case 'download-script': await downloadSelectedScript(); break;
      case 'open-reader': await openScriptReader(); break;
      case 'use-script-call': scriptAttachedAt = Date.now(); try { localStorage.setItem('dysco-script-attached-at', String(scriptAttachedAt)); } catch {} scriptMode = false; toast('Script attached — choose destination and call'); render(); break;
      case 'clear-script': scriptJob = null; scriptVersions = []; scriptEditBody = ''; render(); break;
      case 'edit-attached-script': scriptMode = true; scriptEditBody = activeScriptVersion()?.body || scriptEditBody; render(); setTimeout(() => $('script-editor')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60); break;
      case 'remove-script-attachment': scriptAttachments.splice(Number(id), 1); render(); break;
      case 'new-script': scriptJob = null; scriptVersions = []; scriptEditBody = ''; scriptBusy = false; scriptThirdBusy = false; scriptThirdFeedback = ''; scriptRequestKey = ''; clearTimeout(scriptPoll); render(); break;
      case 'dial-mode': scriptMode = v === 'script'; if (!scriptMode) { videoMode = false; } else { await loadScriptStudio(); } render(); break;
      case 'video-preset': videoPresetKey = v; haptic(); render(); break;
      case 'video-sheet': videoSheet = (videoSheet === v ? '' : v); haptic(); render(); break;
      case 'studio-mic': await toggleStudioMic(); break;
      case 'preview-start': previewUserStopped = false; previewError = ''; await startPreviewVideo(); break;
      case 'preview-stop': previewUserStopped = true; stopPreviewVideo(); render(); break;
      case 'vast-on': case 'vast-off': case 'vast-warmup': case 'vast-refresh': {
        const map = { 'vast-on': 'on', 'vast-off': 'off', 'vast-warmup': 'warmup', 'vast-refresh': 'refresh' };
        adminVast = await api('/admin/vast/action', { action: map[a] });
        gpuStatus = adminVast; updateHeader(); toast(`GPU ${adminVast.state || 'updated'}`); render(); break;
      }
      case 'vast-send-code': {
        const r = await api('/admin/vast/action', { action: 'send-code' });
        toast(r.ok ? 'Vast 2FA code sent to your email' : (r.error || 'Could not send code')); break;
      }
      case 'vast-verify': {
        const code = ($('vast-code')?.value || '').trim();
        if (!code) { toast('Enter the Vast 2FA code'); break; }
        const r = await api('/admin/vast/action', { action: 'verify', code });
        if (r.ok) { toast('Vast 2FA verified'); adminVast = r.status || await api('/admin/vast'); gpuStatus = adminVast; updateHeader(); render(); }
        else toast(r.error || 'Invalid code');
        break;
      }
      case 'vast-save': {
        adminVast = await api('/admin/vast/action', { action: 'config', autoStopMinutes: Number($('vast-auto-stop')?.value || 10), userLimitMinutes: Number($('vast-user-limit')?.value || 15) });
        gpuStatus = adminVast; updateHeader(); toast('GPU limits saved'); render(); break;
      }
      case 'preview-face-upload': $('face-upload')?.click(); break;
      case 'pick-face-file': $('face-upload')?.click(); break;
      case 'pick-voice-file': $('voice-upload')?.click(); break;
      case 'studio-pick-face': studioFaceId = id; previewFaceId = id; previewUserStopped = false; previewError = ''; if (previewStreamId) stopPreviewVideo(); updateStudioPreview(); render(); break;
      case 'studio-pick-voice': studioVoiceId = id; updateStudioPreview(); render(); break;
      case 'voice-preview': previewVoice(id); break;
      case 'video-face-delete': {
        await api(`/video/models/${id}`, undefined, { method: 'DELETE' });
        await refreshVideoModels();
        if (studioFaceId === id) studioFaceId = videoModels[0]?.id || '';
        toast('Face image deleted'); render(); break;
      }
      case 'video-voice-delete': {
        try { voicePreviewAudio?.pause(); } catch {}
        await api(`/video/voices/${id}`, undefined, { method: 'DELETE' });
        await refreshVideoModels();
        if (studioVoiceId === id) studioVoiceId = videoVoices[0]?.id || '';
        toast('Voice sample deleted'); render(); break;
      }
      case 'video-end': await endVideoSession(); break;
      case 'video-refresh': { const hadAudio=Boolean(videoAudio); stopVideoAudio(); cloudStreamRevision++; if(hadAudio) void startVideoAudio(); await refreshVideoSession(); render(); break; }
      case 'video-key': await videoInput({ type: 'key', key: v }); break;
      case 'video-audio': if (videoAudio) { stopVideoAudio(); render(); } else await startVideoAudio(); render(); break;
      case 'video-ready': {
        if (!videoSession?.id) break;
        const updated = await api(`/video/sessions/${videoSession.id}`, { state: 'ready' });
        videoSession = { ...videoSession, ...updated, host_url: videoSession.host_url };
        toast('Session marked ready'); render(); break;
      }
      case 'page': {
        const [kind, page] = String(v || '').split(':');
        if (kind) pageState[kind] = Math.max(1, Number(page) || 1);
        render();
        const panel = document.querySelector(`[data-pager="${kind}"]`); panel?.scrollIntoView({ block: 'nearest' });
        break;
      }
      case 'export': await exportCalls(); break;
      case 'clear-stats': {
        info('Clear call stats', '<p>Clear all completed call history and recording entries for this account?</p><p class="mini-note">Wallet balance, ledger history, contacts and any active call are kept. This cannot be undone.</p><div class="row" style="justify-content:flex-end;gap:8px;margin-top:14px"><button class="ghost" data-action="close-modal">Cancel</button><button class="danger" data-action="confirm">Clear stats</button></div>');
        modalAction = async () => {
          const res = await api('/calls', undefined, { method: 'DELETE' });
          await Promise.all([refreshCalls(), refreshRecordings?.() || Promise.resolve()]);
          toast(`Cleared ${res.deleted || 0} calls`);
          render();
        };
        break;
      }
      case 'surge': ambient?.burst(18); break;
      case 'motion': if (ambient) { ambient.setEnabled(!ambient.enabled); if (scope) scope.enabled = ambient.enabled; updateMotionButton(); } break;
      case 'profile': await go('profile'); break;
      case 'status': openStatus(); break;
      case 'user-guide': openUserGuide({ cloudEnabled: Boolean(config?.videoEnabled), meterConfigured: Boolean(config?.videoCallMeterConfigured), admin: Boolean(me?.admin) }); break;
      case 'close-modal': $('modal').close(); modalAction = null; break;
      case 'confirm': { const fn = modalAction; modalAction = null; $('modal').close(); if (fn) await fn(); render(); break; }
      case 'post-call-done': { clearTimeout(postCallTimer); postCallTimer = null; postCall = null; render(); break; }
      case 'package': selectedPackage = v; { const p = packages.find(x => x.id === v); if (selectedCoin === 'usdttrc20' && p && Number(p.usd_cents) < 1200) selectedCoin = 'ltc'; } render(); break;
      case 'coin': selectedCoin = v; render(); break;
      case 'buy': await createOrder(); break;
      case 'sync-order': await syncOrder(id, true); break;
      case 'copy-address': { const order = orders.find(o => o.id === id) || activeOrder; const addr = order?.address || ''; try { await navigator.clipboard.writeText(addr); toast('Address copied'); } catch { info('Payment address', `<input readonly value="${esc(addr)}" aria-label="Payment address">`); } break; }
      case 'cancel-order': {
        const order = orders.find(o => o.id === id);
        if (!order) break;
        info('Cancel invoice', `<p>Remove this ${esc(order.coin.toUpperCase())} invoice from your list? You can create a new one right away. If funds were already sent, the network payment is still detected and credited.</p><button class="danger wide" data-action="confirm">Cancel invoice</button>`);
        modalAction = async () => {
          await api(`/orders/${id}`, undefined, { method: 'DELETE' });
          orders = orders.filter(o => o.id !== id);
          if (activeOrder?.id === id) activeOrder = null;
          if (!openInvoices().length) { clearInterval(orderPoll); orderPoll = null; }
          toast('Invoice cancelled · removed from list');
          render();
        };
        break;
      }
      case 'health-refresh': await api('/admin/carrier/health', {}); toast('Carrier health refreshed'); await refreshHealth(); await loadAdmin(); render(); break;
      case 'cdr-sync': { const result = await api('/admin/cdr/sync', { days: 1 }); toast(`CDR rows processed: ${result.imported}`); await loadAdmin(); render(); break; }
      case 'admin-refresh': await loadAdmin(); render(); break;
      case 'add-user': openAddUser(); break;
      case 'save-user': {
        const tg = ($('new-user-tg')?.value || '').trim(), name = ($('new-user-name')?.value || '').trim();
        const tier = $('new-user-tier')?.value || 'customer';
        if (!tg || !name) throw Error('Telegram ID and name are required');
        await api('/admin/users', { telegramId: tg, name, tier });
        $('modal').close(); toast('User created'); await loadAdmin(); render(); break;
      }
      case 'manage-user': { const detail = await api(`/admin/users/${id}`); openUserDetail(detail); break; }
      case 'update-user': {
        const name = ($('edit-user-name')?.value || '').trim();
        const status = $('edit-user-status')?.value;
        const tier = $('edit-user-tier')?.value;
        const reason = ($('edit-user-reason')?.value || '').trim();
        await api(`/admin/users/${id}`, { name, status, tier, reason });
        $('modal').close(); toast('User updated'); await loadAdmin(); render(); break;
      }
      case 'adjust-user': {
        const raw = ($('adjust-delta')?.value || '').trim();
        const reason = ($('adjust-reason')?.value || '').trim();
        const dtk = Number(raw);
        if (!raw || !Number.isFinite(dtk) || dtk === 0) throw Error('Enter a non-zero DTK adjustment');
        if (!reason) throw Error('Adjustment reason required');
        const deltaMilli = Math.round(dtk * 100000);
        const result = await api(`/admin/users/${id}/adjust`, { deltaMilli, reason, idempotencyKey: crypto.randomUUID() });
        $('modal').close(); toast(`${result.replayed ? 'Already applied: ' : ''}${dtk > 0 ? '+' : ''}${dtk} DTK`); await loadAdmin(); render(); break;
      }
      case 'create-voucher': {
        const amountDtk = Number($('voucher-denomination')?.value || 10);
        const note = ($('voucher-note')?.value || '').trim();
        const dateVal = $('voucher-expires')?.value || '';
        const expiresAt = dateVal ? new Date(`${dateVal}T23:59:59`).toISOString() : undefined;
        const voucher = await api('/admin/vouchers', { amountDtk, note, expiresAt });
        await loadAdmin(); render();
        info('Voucher created', `<p class="muted">${fmtDtk(voucher.amount_milli)} DTK</p><div class="address" style="margin:8px 0"><strong>${esc(voucher.code)}</strong></div>${btn('Copy code', 'copy-voucher', 'primary wide', `data-value="${esc(voucher.code)}"`)}`);
        break;
      }
      case 'copy-voucher': try { await navigator.clipboard.writeText(v); toast('Voucher copied'); } catch { info('Voucher code', `<input readonly value="${esc(v)}" aria-label="Voucher code">`); } break;
      case 'revoke-voucher': await api(`/admin/vouchers/${id}/revoke`, {}); toast('Voucher revoked'); await loadAdmin(); render(); break;
      case 'redeem-voucher': {
        const code = ($('voucher-code')?.value || '').trim();
        if (!code) throw Error('Enter a voucher code');
        const res = await api('/vouchers/redeem', { code, idempotencyKey: crypto.randomUUID() });
        toast(`+${fmtDtk(res.amount_milli)} DTK redeemed`); await Promise.all([refreshMe(), refreshWallet()]); render(); break;
      }
      case 'toggle-archived': showArchivedOrders = !showArchivedOrders; render(); break;
      case 'archive-inactive': { const r = await api('/admin/orders/archive', { scope: 'inactive' }); toast(`Archived ${r.updated} order(s)`); await loadAdmin(); render(); break; }
      case 'archive-order': await api(`/admin/orders/${id}/archive`, {}); await loadAdmin(); render(); break;
      case 'restore-order': await api(`/admin/orders/${id}/restore`, {}); await loadAdmin(); render(); break;
      case 'terminate-call': {
        const why = window.prompt('Reason for terminating this call:', 'Admin terminated');
        if (why === null) return;
        await api(`/admin/calls/${id}/terminate`, { reason: why || 'Admin terminated' });
        toast('Call terminated'); await Promise.all([refreshCalls(), loadAdmin()]); render(); break;
      }
      case 'toggle-maintenance': {
        const current = Boolean(adminData?.settings?.maintenance);
        const reason = ($('set-reason')?.value || '').trim() || (current ? 'Maintenance disabled by admin' : 'Maintenance enabled by admin');
        await api('/admin/settings', { maintenance: !current, reason, version: adminData?.settings?.version });
        toast(`Maintenance ${!current ? 'enabled' : 'disabled'}`); await loadAdmin(); render(); break;
      }
      case 'save-settings': {
        const st = adminData?.settings || {};
        const reason = ($('set-reason')?.value || '').trim();
        if (!reason) throw Error('Reason required');
        const capacityRaw = ($('set-capacity')?.value || '').trim();
        const capacityLimit = capacityRaw === '' ? null : Number(capacityRaw);
        const pollSeconds = Number($('set-poll')?.value);
        const gatewayState = $('set-state')?.value;
        await api('/admin/settings', { maintenance: Boolean(st.maintenance), gatewayState, capacityLimit, pollSeconds, reason, version: st.version });
        toast('System controls saved'); await loadAdmin(); render(); break;
      }
      case 'resolve': { const raw = window.prompt('Verified billable seconds for this call:', '0'); if (raw === null) return; await api(`/admin/calls/${id}/resolve`, { seconds: Number(raw) }); toast('Call settled'); await loadAdmin(); render(); break; }
      case 'logout': {
        info('Sign out', '<p>Sign out of this session on this device?</p><p class="mini-note">The active call, if any, will end. Your account, credits and history stay intact.</p><div class="row" style="justify-content:flex-end;gap:8px;margin-top:14px"><button class="ghost" data-action="close-modal">Cancel</button><button class="danger" data-action="confirm">Sign out</button></div>');
        modalAction = async () => { await stopMedia(); token = null; sessionStorage.removeItem('dysco-session'); localStorage.removeItem('dysco-last-caller-id'); localStorage.removeItem(CNAM_STORE_KEY); location.reload(); };
        break;
      }
    }
  } catch (error) { toast(error.message || 'Action failed'); }
});

document.addEventListener('submit', async e => {
  if (e.target.dataset?.videoForm === 'text') {
    e.preventDefault();
    const input = $('vf-text-input'); const text = (input?.value || '').trim();
    if (!text) return;
    await videoInput({ type: 'text', text });
    if (input) input.value = '';
    toast('Text sent to Android');
    return;
  }
  if (e.target.dataset?.videoForm === 'url') {
    e.preventDefault();
    const input = $('vf-url-input'); let url = (input?.value || '').trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    await videoInput({ type: 'openUrl', url });
    videoSheet = ''; render();
    toast('Opening URL on Android');
    return;
  }
  if (e.target.id === 'contact-form') {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    const number = contactNumber(data.number);
    if (!number || number.replace(/\D/g, '').length < 7) { toast('Enter a valid phone number'); return; }
    try { await api('/contacts', { ...data, number }); toast('Contact saved'); await refreshContacts(); render(); }
    catch (error) { toast(error.message.replace(/international number with \+ and country code/i, 'phone number')); }
  } else if (e.target.id === 'rate-form') {
    e.preventDefault(); const form = new FormData(e.target);
    try {
      await api('/admin/rates', { prefix: form.get('prefix'), label: form.get('label'), rate: Number(form.get('rate')), providerCost: Number(form.get('providerCost')), enabled: true });
      toast('Rate saved'); await loadAdmin(); render();
    } catch (error) { toast(error.message); }
  } else if (e.target.id === 'admin-user-search') {
    e.preventDefault(); const form = new FormData(e.target);
    adminUsersQuery = { q: String(form.get('q') || '').trim(), status: String(form.get('status') || ''), tier: String(form.get('tier') || '') };
    try { await loadAdmin(); render(); } catch (error) { toast(error.message); }
  } else if (e.target.id === 'line-form') {
    e.preventDefault(); const form = new FormData(e.target);
    try {
      await api(`/admin/carrier/${form.get('deviceId')}/provision`, { callerId: form.get('callerId') || undefined, description: form.get('description') || undefined, maxConcurrent: Number(form.get('maxConcurrent') || 1) });
      toast('Carrier line updated'); await loadAdmin(); render();
    } catch (error) { toast(error.message); }
  }
});
document.addEventListener('input', e => {
  if (e.target.id === 'filter') {
    filter = e.target.value; pageState.stats = 1; const cursor = e.target.selectionStart; render();
    const el = $('filter'); if (el) { el.focus(); el.setSelectionRange(cursor, cursor); }
  }
  if (e.target.id === 'studio-face-ref') { studioFaceRef = e.target.value; updateStudioPreview(); }
  if (e.target.id === 'studio-voice-ref') { studioVoiceRef = e.target.value; updateStudioPreview(); }
  if (['video-sem', 'video-gain', 'video-clarity'].includes(e.target.id)) {
    const key = e.target.id === 'video-sem' ? 'semitones' : e.target.id === 'video-gain' ? 'gain' : 'clarity';
    videoFxSettings[key] = Number(e.target.value);
    const out = e.target.nextElementSibling; if (out) out.textContent = Number(e.target.value).toFixed(key === 'semitones' ? 1 : 2);
    applyVideoFxParams();
  }
});
document.addEventListener('change', async e => {
  if (e.target.id === 'face-upload') { const f = e.target.files?.[0]; e.target.value = ''; await uploadFaceFile(f); return; }
  if (e.target.id === 'voice-upload') { const f = e.target.files?.[0]; e.target.value = ''; await uploadVoiceFile(f); return; }
  if (e.target.id === 'preview-face') { previewFaceId = e.target.value; previewUserStopped = false; previewError = ''; if (previewStreamId) stopPreviewVideo(); render(); return; }
  if (e.target.id === 'preview-voice') { previewVoiceId = e.target.value; render(); return; }
  if (e.target.id === 'range') { range = e.target.value; pageState.stats = 1; render(); }
  if (e.target.id === 'studio-face') { studioFaceId = e.target.value; previewFaceId = studioFaceId; previewUserStopped = false; previewError = ''; if (previewStreamId) stopPreviewVideo(); updateStudioPreview(); render(); }
  if (e.target.id === 'studio-voice') { studioVoiceId = e.target.value; updateStudioPreview(); }
  if (e.target.id === 'video-model' && videoSession?.id) {
    try {
      const label = videoModels.find(x => x.id === e.target.value)?.label || null;
      await api(`/video/sessions/${videoSession.id}`, { faceModelId: e.target.value, faceLabel: label });
      await refreshVideoSession();
    } catch (error) { toast(error.message); }
  }
  if (e.target.id === 'video-voice' && videoSession?.id) {
    try { const label = videoVoices.find(x => x.id === e.target.value)?.label || null; await api(`/video/sessions/${videoSession.id}`, { voiceModelId: e.target.value, voiceLabel: label }); await refreshVideoSession(); } catch (error) { toast(error.message); }
  }
});
if ($('modal')) $('modal').addEventListener('cancel', () => { modalAction = null; });
for (const event of ['pointerdown', 'touchstart', 'keydown']) {
  document.addEventListener(event, () => { unlockRemoteAudio(); retryRemoteAudio(); }, { capture: true, passive: true });
}

function resumeCallAudio() {
  if (document.hidden || !media.session || media.ending) return;
  scope?.resume?.();
  retryRemoteAudio();
  media.uplink?.tick();
}
document.addEventListener('visibilitychange', resumeCallAudio);
window.addEventListener('pageshow', resumeCallAudio);
window.addEventListener('pagehide', () => {
  disposeCallAudio();
  media.stopMonitor?.(); media.stopMonitor = null;
  stopRingback(); releaseMic(media); cleanupFx();
  media.session?.sessionDescriptionHandler?.peerConnection?.close();
  stopVideoAudio(); stopStudioMic();
  if (!current || current.ended_at || !token) return;
  try {
    fetch(`${API_BASE}/calls/${current.id}/end`, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
  } catch {}
});

/* ---------------- boot ---------------- */
async function boot() {
  try {
    config = await api('/config');
    setupTelegram();
    const signIn = async () => {
      const payload = {};
      if (tg?.initData) payload.initData = tg.initData;
      const result = await api('/auth', payload);
      token = result.token; sessionStorage.setItem('dysco-session', token);
    };
    if (!token) await signIn();
    try { await refreshMe(); }
    catch (error) {
      if (error.status !== 401) throw error;
      await signIn(); await refreshMe();
    }
    await refreshHealth();
    await Promise.all([refreshCalls(), refreshContacts()]);
    await loadScriptStudio().catch(() => {});
    await refreshGpuStatus();
    setInterval(() => { refreshGpuStatus().catch(() => {}); }, 15000);
    await resumeVideoSession();
    ambient = new AmbientEngine($('ambient'));
    ambient.setEnabled(ambient.enabled);
    const refreshAmbient = () => {
      if (!ambient) return;
      const canvas = $('ambient');
      if (canvas) { canvas.style.width = '100%'; canvas.style.height = '100%'; canvas.width = Math.max(1, Math.round((window.visualViewport?.width || window.innerWidth || 1) * Math.min(devicePixelRatio || 1, 1.75))); canvas.height = Math.max(1, Math.round((window.visualViewport?.height || window.innerHeight || 1) * Math.min(devicePixelRatio || 1, 1.75))); }
      ambient.resize();
      if (ambient.enabled && !document.hidden) ambient.draw();
    };
    let ambientTimer = null;
    let lastViewportHeight = window.innerHeight || window.visualViewport?.height || 800;
    const setAppHeight = () => {
      const vv = window.visualViewport;
      const vvH = Number(vv?.height || 0);
      const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
      let h = Number(window.innerHeight || 0);
      // Ignore transient visualViewport shrink after minimize/resume unless an input is focused for the keyboard.
      if (typing && vvH > 200 && vvH < h - 140) h = vvH;
      if (!h || h < 320) h = lastViewportHeight;
      if (!h || h < 320) h = 800;
      lastViewportHeight = h;
      document.documentElement.style.setProperty('--app-height', Math.round(h) + 'px');
    };
    const scheduleAmbient = () => { setAppHeight(); clearTimeout(ambientTimer); ambientTimer = setTimeout(refreshAmbient, 120); };
    setAppHeight();
    window.addEventListener('resize', scheduleAmbient, { passive: true });
    window.addEventListener('orientationchange', scheduleAmbient, { passive: true });
    window.visualViewport?.addEventListener('resize', scheduleAmbient, { passive: true });
    window.visualViewport?.addEventListener('scroll', scheduleAmbient, { passive: true });
    window.addEventListener('pageshow', scheduleAmbient);
    window.addEventListener('focus', scheduleAmbient);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      [0, 180, 600, 1400].forEach(delay => setTimeout(() => { setAppHeight(); refreshAmbient(); }, delay));
    });
    try { tg?.onEvent?.('viewportChanged', scheduleAmbient); } catch {}
    const updateKeyboardState = () => {
      const vv = window.visualViewport;
      const shrunk = vv ? (window.innerHeight - vv.height > 140) : false;
      const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
      const coarse = window.matchMedia?.('(pointer: coarse)')?.matches;
      document.body.classList.toggle('keyboard-open', Boolean(typing && (shrunk || coarse)));
    };
    window.visualViewport?.addEventListener('resize', updateKeyboardState, { passive: true });
    window.visualViewport?.addEventListener('scroll', updateKeyboardState, { passive: true });
    document.addEventListener('focusin', () => setTimeout(updateKeyboardState, 80));
    document.addEventListener('focusout', () => setTimeout(updateKeyboardState, 80));
    current = calls.find(c => !c.ended_at) || null;
    if (current && config.live && !['review','ending'].includes(current.state)) {
      try { await ensureRegistered(); } catch (error) { toast(`SIP registration: ${error.message}`); }
    }
    render();
    if (current) startCallPolling();
    healthTimer = setInterval(async () => { await refreshHealth(); updateHeader(); updateSide(); }, 60000);
  } catch (error) {
    const main = $('main');
    if (main) main.innerHTML = `<div class="panel login-screen"><h1>Unable to initialize</h1><p class="muted" style="margin:10px 0">${esc(error.message)}</p><button class="primary wide" id="retry">Retry</button></div>`;
    const retry = $('retry'); if (retry) retry.onclick = () => location.reload();
  }
}
boot();
