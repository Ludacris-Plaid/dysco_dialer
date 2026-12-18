/* Dysco Dialer — Ghost Protocol (live backend integration)
   Presentation layer only: all calls, billing, orders, ledger and admin
   mutations are verified by the existing Node API. */

const $ = id => document.getElementById(id);
const tg = window.Telegram?.WebApp;
const SAME_ORIGIN_BACKENDS = new Set(['148.116.71.38.nip.io', '127.0.0.1', 'localhost']);
const API_BASE = window.DYSCO_API_BASE || `${SAME_ORIGIN_BACKENDS.has(location.hostname) ? '' : 'https://148.116.71.38.nip.io'}/api`;
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => (Number(n || 0) / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 });
const fmtDtk = milli => (Number(milli || 0) / 100000).toLocaleString(undefined, { maximumFractionDigits: 2 });
const usd = cents => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const clock = s => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const dateText = t => t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const short = n => { const s = String(n || ''); return s.length > 13 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };
const digitsOf = v => String(v || '').replace(/\D/g, '');
function toE164(raw) {
  const d = digitsOf(raw);
  if (!d) return '';
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return `+${d}`;
}
function displayDigits(value) {
  const d = digitsOf(value);
  if (d.length === 11 && d.startsWith('1')) return d.slice(1);
  return d;
}

let config = null, token = sessionStorage.getItem('dysco-session'), me = null;
let tab = 'dialer', adminTab = 'overview';
let calls = [], current = null, summary = null, quote = null, quoteSeq = 0, quoteTimer = null, busy = false, pollTimer = null;
let recentCallerIds = [], dialerDestination = '', dialerCallerId = displayDigits(localStorage.getItem('dysco-last-caller-id') || '');
let walletData = null, packages = [], orders = [], selectedPackage = null, selectedCoin = 'btc', activeOrder = null, orderPoll = null, walletLoading = false;
let contacts = [], adminData = null, health = null, healthTimer = null;
let activeField = 'destination';
let muted = false, held = false, dtmfOpen = false, fxOpen = false, fxSettings = { semitones: 0, gain: 1 };
let filter = '', range = 'all';
let toastTimer = null, modalAction = null, lastHealthCheck = null;
let ambient = null, scope = null, timerLoop = null, rtcBusy = false;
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
  fx: null, fxLoading: null, audioContext: null, micStream: null, micPromise: null, ringback: null
};

function haptic(type = 'light') { try { tg?.HapticFeedback?.impactOccurred(type); } catch {} }
function toast(message) {
  const el = $('toast'); if (!el) return;
  el.textContent = message; el.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3400);
}

async function api(path, body, options = {}) {
  const method = options.method || (body === undefined ? 'GET' : 'POST');
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const init = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const response = await fetch(`${API_BASE}${path}`, init);
  let data = {};
  try { data = await response.json(); } catch {}
  if (response.status === 401 && path !== '/auth') {
    token = null; sessionStorage.removeItem('dysco-session');
    throw Error('Session expired. Reopen the Mini App.');
  }
  if (!response.ok) throw Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function refreshHealth() {
  try {
    const response = await fetch(`${API_BASE.replace(/\/api$/, '')}/health`, { cache: 'no-store' });
    health = response.ok ? await response.json() : null;
  } catch { health = null; }
  lastHealthCheck = new Date();
}

/* ---------------- ringback + media ---------------- */
function startRingback() {
  if (media.ringback) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = new Ctx();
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
    cycle();
    media.ringback = { ctx, gain, o1, o2, timer: setInterval(cycle, 6000) };
  } catch {}
}
function stopRingback() {
  const rb = media.ringback; if (!rb) return;
  media.ringback = null;
  clearInterval(rb.timer);
  try { rb.gain.gain.value = 0; rb.o1.stop(); rb.o2.stop(); rb.ctx.close(); } catch {}
}
function ensureMic() {
  if (media.micStream && media.micStream.getAudioTracks().some(track => track.readyState === 'live')) return Promise.resolve(media.micStream);
  if (media.micPromise) return media.micPromise;
  media.micPromise = navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => { media.micStream = stream; return stream; })
    .finally(() => { media.micPromise = null; });
  return media.micPromise;
}
async function persistentMediaStreamFactory() {
  const base = await ensureMic();
  return new MediaStream(base.getAudioTracks().map(track => track.clone()));
}

async function ensureRegistered() {
  if (config.carrier === 'mock') return true;
  if (media.ua && media.registered) return true;
  if (media.registerPromise) return media.registerPromise;
  media.registerPromise = (async () => {
    const sip = await import('/vendor.js');
    const credentials = await api('/voice/credentials', {});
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
      delegate: { onInvite: invite => receiveInvite(invite, sip) }
    });
    try {
      await ua.start();
      const registerer = new sip.Registerer(ua);
      registerer.stateChange.addListener(state => {
        if (state === sip.RegistererState.Registered) media.registered = true;
        if (state === sip.RegistererState.Unregistered || state === sip.RegistererState.Terminated) media.registered = false;
      });
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; reject(Error('SIP registration timed out')); } }, 12000);
        const listener = state => {
          if (settled) return;
          if (state === sip.RegistererState.Registered) { settled = true; clearTimeout(timer); resolve(); }
          if (state === sip.RegistererState.Terminated) { settled = true; clearTimeout(timer); reject(Error('SIP registration rejected')); }
        };
        registerer.stateChange.addListener(listener);
        registerer.register().catch(error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
      });
      media.ua = ua; media.registerer = registerer; media.registered = true;
      return true;
    } catch (error) {
      media.registered = false;
      try { await ua.stop(); } catch {}
      throw error;
    }
  })().finally(() => { media.registerPromise = null; });
  return media.registerPromise;
}

function receiveInvite(invite, sip) {
  if (media.session) { try { invite.reject(); } catch {} return; }
  media.session = invite;
  invite.stateChange.addListener(state => {
    if (state === sip.SessionState.Established) onSessionEstablished(invite);
    if (state === sip.SessionState.Terminated) onSessionTerminated(invite);
  });
  invite.accept({ sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } } })
    .catch(error => {
      toast(`Could not answer call media: ${error.message}`);
      if (current && !current.ended_at) api(`/calls/${current.id}/end`, {}).catch(() => {});
    });
}
function onSessionEstablished(invite) {
  try {
    const pc = invite.sessionDescriptionHandler?.peerConnection;
    const remoteTrack = pc?.getReceivers().map(r => r.track).find(track => track?.kind === 'audio');
    const audio = $('remote-audio');
    if (remoteTrack && audio) { audio.srcObject = new MediaStream([remoteTrack]); audio.play().catch(() => {}); }
    attachScopeStreams();
    updateCallView();
  } catch (error) { toast(`Audio attachment failed: ${error.message}`); }
}
function onSessionTerminated(invite) {
  if (media.session !== invite) return;
  cleanupFx();
  media.session = null;
  const audio = $('remote-audio'); if (audio) audio.srcObject = null;
  updateCallView();
}
async function closeMediaSession() {
  const session = media.session; media.session = null;
  if (!session) return;
  try {
    const sip = await import('/vendor.js');
    if (session.state === sip.SessionState.Established) await session.bye();
    else if (session.state === sip.SessionState.Initial || session.state === sip.SessionState.Establishing) await session.reject?.();
  } catch {}
  cleanupFx();
  const audio = $('remote-audio'); if (audio) audio.srcObject = null;
}
async function stopMedia() {
  stopRingback();
  if (scope) { scope.destroy(); scope = null; }
  await closeMediaSession();
  try { await media.registerer?.unregister(); } catch {}
  try { await media.ua?.stop(); } catch {}
  try { media.micStream?.getTracks().forEach(track => track.stop()); } catch {}
  media.micStream = null;
  media.ua = null; media.registerer = null; media.registered = false;
}
function localSender() {
  const pc = media.session?.sessionDescriptionHandler?.peerConnection;
  return pc?.getSenders().find(sender => sender.track?.kind === 'audio') || null;
}

function ensureScope() {
  const canvas = $('scope');
  if (!canvas) { if (scope) { scope.destroy(); scope = null; } return; }
  if (scope && scope.canvas === canvas) return scope;
  if (scope) scope.destroy();
  scope = new AudioScope(canvas);
  scope.enabled = ambient?.enabled !== false;
  scope.active = current?.state === 'connected';
  scope.muted = muted; scope.held = held;
  attachScopeStreams();
  return scope;
}
async function attachScopeStreams() {
  if (!scope || !media.session) return;
  const pc = media.session.sessionDescriptionHandler?.peerConnection;
  if (!pc) return;
  const localTracks = pc.getSenders().map(s => s.track).filter(t => t && t.kind === 'audio');
  const remoteTracks = pc.getReceivers().map(r => r.track).filter(t => t && t.kind === 'audio');
  const local = localTracks.length ? new MediaStream(localTracks) : null;
  const remote = remoteTracks.length ? new MediaStream(remoteTracks) : null;
  try { await scope.attachStreams(local, remote); } catch { scope.mode = 'live'; }
}

/* ---------------- voice FX ---------------- */
async function ensureFx() {
  if (media.fx) return media.fx;
  if (config.carrier === 'mock') throw Error('Voice FX needs live browser media');
  if (media.fxLoading) return media.fxLoading;
  media.fxLoading = (async () => {
    if (!media.session) throw Error('Wait for the browser media session to connect');
    const sender = localSender();
    if (!sender?.track) throw Error('Microphone track is not attached');
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass || !window.AudioWorkletNode) throw Error('AudioWorklet is not supported by this WebView');
    const ctx = new AudioContextClass();
    await ctx.resume();
    await ctx.audioWorklet.addModule('/voice-fx-worklet.js');
    const node = new AudioWorkletNode(ctx, 'dysco-fx', { parameterData: { semitones: fxSettings.semitones, gain: fxSettings.gain } });
    const originalTrack = sender.track;
    const source = ctx.createMediaStreamSource(new MediaStream([originalTrack]));
    const destination = ctx.createMediaStreamDestination();
    source.connect(node); node.connect(destination);
    const processedTrack = destination.stream.getAudioTracks()[0];
    await sender.replaceTrack(processedTrack);
    media.fx = { ctx, node, source, destination, sender, originalTrack, processedTrack };
    return media.fx;
  })().finally(() => { media.fxLoading = null; });
  return media.fxLoading;
}
async function applyFxSettings() {
  try {
    const fx = await ensureFx();
    fx.node.parameters.get('semitones').value = fxSettings.semitones;
    fx.node.parameters.get('gain').value = fxSettings.gain;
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
    fx.sender?.replaceTrack(fx.originalTrack).catch(() => {});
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
  return Math.min(call.max_seconds, Math.floor((Date.now() - new Date(call.started_at).getTime()) / 1000));
}
function projectedMilli(call, seconds) {
  if (!call) return 0;
  const rate = Number(call.rate_milli_per_min || 0);
  const connected = Boolean(call.started_at);
  if (!connected) return 0;
  return Math.ceil(rate * Math.max(60, seconds) / 60);
}
function callStatusOf(c) {
  if (!c.ended_at) return c.state === 'connected' ? 'connected' : c.state === 'ringing' ? 'ringing' : 'connecting';
  if (c.state === 'review') return 'review';
  return c.started_at ? 'answered' : 'unanswered';
}
function chipFor(v) {
  const map = { online: 'green', active: 'green', connected: 'green', answered: 'green', finished: 'green', paid: 'green', ready: 'green', redeemed: 'violet', busy: 'amber', suspended: 'amber', expired: 'amber', missed: 'amber', waiting: 'amber', confirming: 'amber', sending: 'amber', partially_paid: 'amber', queued: 'violet', connecting: 'violet', ringing: 'violet', ending: 'amber', review: 'amber', banned: 'red', deleted: 'red', offline: 'red', cancelled: 'red', failed: 'red', revoked: 'red', unanswered: 'amber', creating: 'violet' };
  return `<span class="chip ${map[v] || 'violet'}">${esc(v)}</span>`;
}
function activeBalance() { return me ? (me.wallet.unlimited ? Infinity : (me.wallet.balance_milli - me.wallet.reserved_milli)) : 0; }
function availableDtkText() { if (!me) return '—'; return me.wallet.unlimited ? '∞' : fmtDtk(me.wallet.balance_milli - me.wallet.reserved_milli); }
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
    tg.onEvent?.('backButtonClicked', async () => {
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
  const numText = digitsOf(dialerCallerId) || key.replace(/^\+1/, '');
  const label = (name ? String(name).toUpperCase().replace(/\s+/g, ' ').trim().slice(0, 32) : 'UNLISTED') || 'UNLISTED';
  stage.hidden = false;
  input.classList.add('cnam-on');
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
  if (current) return;
  const key = cnamKey();
  if (!key) return;
  if (hasCnam(key)) { renderCnam(key, cachedCnam(key)); return; }
  markCnamScanning(true);
  cnamTimer = setTimeout(() => requestCnam(key), 300);
}
function resumeCnam() {
  stopCnamCycle();
  const key = cnamKey();
  if (!key) { clearCnamOverlay(); return; }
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
  if (name) name.innerHTML = `${esc(me.user.name)}<small>${me.admin ? 'Platform owner' : esc(me.tenant.role || 'caller')} · ${esc(me.tenant.name)}</small>`;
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
  if (me?.admin) entries.push(['admin', 'settings', 'Admin']);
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
      <div class="between muted"><span>Carrier (${esc(config?.carrier || '—')})</span><span class="mono">${esc(st.key)}</span></div>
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
  updateHeader(); updateNav();
  document.body.classList.toggle('dialer-page', tab === 'dialer' && !current);
  const main = $('main'); if (!main) return;
  if (tab === 'dialer') main.innerHTML = current ? callScreen() : dialer();
  else if (tab === 'stats') main.innerHTML = statsView();
  else if (tab === 'wallet') main.innerHTML = walletView();
  else if (tab === 'profile') main.innerHTML = profileView();
  else if (tab === 'admin') main.innerHTML = adminView();
  else main.innerHTML = '';
  updateSide();
  if (tab === 'dialer' && current) ensureScope();
  else if (scope) { scope.destroy(); scope = null; }
  updateCallView();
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
function dialer() {
  return `<div class="dial-wrap">
    <div class="panel dial">
      <div class="dialer-top"><button class="balance dialer-balance" data-tab="wallet" aria-label="Wallet balance"><img src="/ghost/assets/dtk-coin.svg" alt=""><span id="balance">${availableDtkText()}</span><small>DTK</small><span id="active-call-dot" class="call-dot" hidden title="Call active"></span></button></div>
      <div class="field-stack" data-field-wrap="caller">
        <div class="field-label-row"><label for="caller-id">Show this caller ID</label><span class="cnam-chip" id="cnam-chip" hidden></span></div>
        <div class="input-wrap">
          <input id="caller-id" class="dial-input" type="text" readonly inputmode="none" autocomplete="off" value="${esc(dialerCallerId)}" placeholder="7805550100" data-field="caller" aria-label="Caller ID to display">
          <div class="cnam-stage" id="cnam-stage" aria-hidden="true" hidden></div>
        </div>
      </div>
      <div class="field-stack" data-field-wrap="destination">
        <label for="number">Destination number</label>
        <input id="number" class="dial-input" type="text" readonly inputmode="none" autocomplete="off" maxlength="25" aria-label="Destination number" placeholder="5873358767" value="${esc(dialerDestination)}" data-field="destination">
      </div>
      ${dialKeys()}
      <button class="primary wide" data-action="call" id="start" disabled>${icon('call')} &nbsp; INITIATE CALL</button>
    </div>
  </div>`;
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
    if (digitsOf(dialerDestination).length < 15) dialerDestination = digitsOf(dialerDestination) + v;
  }
  const callerInput = $('caller-id'), destInput = $('number');
  if (callerInput) callerInput.value = dialerCallerId;
  if (destInput) destInput.value = dialerDestination;
  if (activeField === 'caller') onCallerChanged();
  haptic(); syncStartButton();
}

function backspaceKey() {
  if (activeField === 'caller') dialerCallerId = digitsOf(dialerCallerId).replace(/.$/, '');
  else dialerDestination = digitsOf(dialerDestination).replace(/.$/, '');
  const callerInput = $('caller-id'), destInput = $('number');
  if (callerInput) callerInput.value = dialerCallerId;
  if (destInput) destInput.value = dialerDestination;
  if (activeField === 'caller') onCallerChanged();
  syncStartButton();
}
function callScreen() {
  const c = current, active = c.state === 'connected';
  const callMinute = c.started_at ? c.rate_milli_per_min / 100000 : 0;
  return head('Live communications', 'Dysco Signal Intelligence · live media') + `
  <div class="active-call stack">
    <div class="panel center">
      <div class="overline">${active ? 'Active session' : c.state === 'ringing' ? 'Destination ringing' : 'Establishing connection'}</div>
      <h1 style="margin:8px 0">${esc(c.destination)}</h1>
      <div class="call-meta">
        <div class="small muted">Showing as <strong class="violet">${esc(c.caller_id)}</strong></div>
        <div class="timer" id="timer">${clock(callElapsed(c))}</div>
        <div class="row wrap" style="justify-content:center">
          <span id="call-status" class="chip ${active ? 'green' : 'amber'}">${esc(stateLabel(c.state))}</span>
          <span id="est-charge" class="mono violet">≈ ${fmtDtk(projectedMilli(c, callElapsed(c)))} DTK</span>
          <span id="next-charge" class="muted small"></span>
        </div>
        <div class="small muted">Available ${availableDtkText()} DTK · ${clock(c.max_seconds)} cap</div>
      </div>
    </div>
    <div class="panel">
      <div class="between"><h2>Dysco Signal Intelligence</h2><span class="chip cyan">${media.session ? 'LIVE' : 'WAITING'}</span></div>
      <canvas id="scope" class="scope" width="720" height="210" aria-label="Outbound and inbound audio waveform"></canvas>
      <div class="between"><span class="violet overline">● Outbound</span><span class="cyan overline">● Inbound</span></div>
      <div class="scope-metrics">
        <div class="panel metric"><div class="overline">Voice energy</div><strong id="metric-energy">—</strong><small>RMS outbound</small></div>
        <div class="panel metric"><div class="overline">Latency</div><strong id="metric-rtt">—</strong><small>RTT ms</small></div>
        <div class="panel metric"><div class="overline">Packet loss</div><strong id="metric-loss">—</strong><small>Inbound %</small></div>
        <div class="panel metric"><div class="overline">Jitter</div><strong id="metric-jitter">—</strong><small>ms</small></div>
        <div class="panel metric"><div class="overline">Codec</div><strong id="metric-codec" style="font-size:16px">—</strong><small>Negotiated</small></div>
      </div>
      <div class="call-controls">
        ${btn(muted ? 'Unmute' : 'Mute', 'mute', '', `aria-pressed="${muted}" ${(!active || config.carrier === 'mock') ? 'disabled' : ''}`)}
        ${btn(held ? 'Resume' : 'Hold', 'hold', '', `aria-pressed="${held}" ${(!active || config.carrier === 'mock') ? 'disabled' : ''}`)}
        ${btn('Keypad', 'dtmf', '', `aria-pressed="${dtmfOpen}" ${(!active || config.carrier === 'mock') ? 'disabled' : ''}`)}
        ${btn('Voice FX', 'fx', '', `aria-pressed="${fxOpen}" ${(!active || config.carrier === 'mock') ? 'disabled' : ''}`)}
        ${btn('Speaker', 'speaker', '', `aria-pressed="false" ${!active ? 'disabled' : ''}`)}
        ${config.carrier === 'mock' ? '' : btn('Media info', 'media-info', '', 'disabled title="Shown in the Signal Intelligence panel"')}
      </div>
      ${dtmfOpen ? keys('send-dtmf') : ''}
      ${fxOpen ? `<div class="fx-grid">
        <label>Semitones <input id="fx-sem" type="range" min="-9" max="9" step="0.5" value="${fxSettings.semitones}"></label>
        <label>Gain <input id="fx-gain" type="range" min="0.2" max="2.5" step="0.05" value="${fxSettings.gain}"></label>
      </div>` : ''}
      ${c.state === 'review' ? `<div class="notice" style="margin-top:10px">Settlement under operator review. Support will reconcile this call.</div>` : ''}
      <button class="danger wide" data-action="end" id="end" ${busy || c.state === 'ending' || c.state === 'review' ? 'disabled' : ''}>${active ? 'END CALL' : 'CANCEL / END'}</button>
    </div>
  </div>`;
}
function updateCallView() {
  if (!current) return;
  const active = current.state === 'connected';
  if (current.state === 'ringing' || current.state === 'connecting' || current.state === 'queued' || current.state === 'reserved') startRingback();
  else stopRingback();
  const timer = $('timer'); if (timer) timer.textContent = clock(callElapsed(current));
  const status = $('call-status');
  if (status) { status.textContent = stateLabel(current.state); status.className = `chip ${active ? 'green' : 'amber'}`; }
  const est = $('est-charge');
  if (est) est.textContent = `≈ ${fmtDtk(projectedMilli(current, callElapsed(current)))} DTK`;
  const next = $('next-charge');
  if (next) next.textContent = active ? `Next minute in ${Math.max(0, Math.ceil((callElapsed(current) + 1) / 60) * 60 - callElapsed(current))}s` : '';
  const end = $('end'); if (end) end.disabled = busy || current.state === 'ending' || current.state === 'review';
  if (scope) { scope.active = active; scope.muted = muted; scope.held = held; }
  const dot = $('active-call-dot'); if (dot) dot.hidden = !(current && !current.ended_at);
}
function ensureTimerLoop() {
  if (timerLoop) return;
  timerLoop = setInterval(async () => {
    if (current && !current.ended_at) {
      updateCallView();
      if (current.state === 'connected' && tab === 'dialer') {
        updateSignalMetrics().catch(() => {});
        const energy = $('metric-energy');
        if (energy && scope) { const v = scope.energy(0); energy.textContent = v == null ? '—' : `${Math.round(v * 100)}%`; }
      }
    } else if (tab === 'admin' && adminTab === 'health') {
      /* nothing periodic needed; health refreshes on action */
    }
  }, 500);
}
async function updateSignalMetrics() {
  if (rtcBusy) return;
  const pc = media.session?.sessionDescriptionHandler?.peerConnection;
  if (!pc) return;
  rtcBusy = true;
  try {
    const stats = await pc.getStats();
    let inbound = null, outbound = null, pair = null, codec = null;
    stats.forEach(r => {
      if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) inbound = r;
      if (r.type === 'outbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) outbound = r;
      if (r.type === 'candidate-pair' && (r.selected || r.nominated || r.state === 'succeeded')) pair = r;
    });
    const codecId = inbound?.codecId || outbound?.codecId;
    if (codecId) stats.forEach(r => { if (r.type === 'codec' && r.id === codecId) codec = r; });
    const loss = $('metric-loss');
    if (loss) {
      if (inbound && Number.isFinite(inbound.packetsLost) && Number.isFinite(inbound.packetsReceived)) {
        const total = inbound.packetsLost + inbound.packetsReceived;
        loss.textContent = total > 0 ? `${(inbound.packetsLost / total * 100).toFixed(1)}%` : '0.0%';
      } else loss.textContent = '—';
    }
    const jitter = $('metric-jitter');
    if (jitter) jitter.textContent = inbound && Number.isFinite(inbound.jitter) ? `${(inbound.jitter * 1000).toFixed(0)} ms` : '—';
    const rtt = $('metric-rtt');
    if (rtt) {
      const val = pair?.currentRoundTripTime ?? pair?.roundTripTime;
      rtt.textContent = Number.isFinite(val) ? `${Math.round(val * 1000)} ms` : '—';
    }
    const codecEl = $('metric-codec');
    if (codecEl) codecEl.textContent = codec?.mimeType ? codec.mimeType.replace(/^audio\//, '').toUpperCase() : (inbound?.codec ? String(inbound.codec).toUpperCase() : '—');
  } catch { /* keep dashes */ }
  finally { rtcBusy = false; }
}

/* ---------------- dialer events ---------------- */
function validCaller() {
  const length = digitsOf(dialerCallerId).length;
  return length >= 3 && length <= 32;
}
function validDestination() {
  const e164 = toE164(dialerDestination);
  return /^\+[1-9]\d{6,14}$/.test(e164);
}
function syncStartButton() {
  const b = $('start');
  if (b) b.disabled = busy || !validCaller() || !validDestination();
}
function requestKey(caller, destination) {
  const cached = sessionStorage.getItem('dysco-call-request');
  if (cached) {
    try { const v = JSON.parse(cached); if (v.caller === caller && v.destination === destination && Date.now() - v.at < 120000) return v; } catch {}
  }
  const value = { key: crypto.randomUUID(), caller, destination, at: Date.now() };
  sessionStorage.setItem('dysco-call-request', JSON.stringify(value));
  return value;
}
async function startCall() {
  if (busy) return;
  const caller = toE164(dialerCallerId), destination = toE164(dialerDestination);
  if (!validCaller()) return toast('Caller ID must contain 3 to 32 digits');
  if (!validDestination()) return toast('Enter a valid destination number (7 to 15 digits)');
  busy = true; const button = $('start'); if (button) button.disabled = true;
  try {
    haptic('medium');
    startRingback();
    if (config.carrier === 'freeswitch') await ensureRegistered();
    localStorage.setItem('dysco-last-caller-id', digitsOf(dialerCallerId));
    const pending = requestKey(caller, destination);
    const result = await api('/calls', { callerId: caller, destination, idempotencyKey: pending.key });
    sessionStorage.removeItem('dysco-call-request');
    current = result.call; summary = null; muted = false; held = false; dtmfOpen = false; fxOpen = false;
    ambient?.setMode('active');
    render(); startCallPolling();
  } catch (error) {
    stopRingback();
    toast(error.message);
    if (button) button.disabled = false;
  } finally { busy = false; const end = $('end'); if (end) end.disabled = current?.state === 'ending' || current?.state === 'review'; }
}
function startCallPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!current) return;
    try {
      const fresh = await api(`/calls/${current.id}`);
      current = fresh; updateCallView();
      if (fresh.ended_at) await handleCallEnded(fresh);
      else if (fresh.state === 'review') updateCallView();
    } catch (error) { const msg = $('call-status'); if (msg) msg.textContent = 'Call status unavailable'; }
  }, 700);
}
async function endCall() {
  if (!current || busy) return;
  stopRingback();
  busy = true; haptic('medium'); updateCallView();
  try {
    const result = await api(`/calls/${current.id}/end`, {});
    current = result;
    await closeMediaSession();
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
  summary = call; current = null; muted = false; held = false; dtmfOpen = false; fxOpen = false;
  ambient?.setMode('idle');
  await Promise.allSettled([refreshMe(), refreshCalls()]);
  render();
  const connected = Boolean(call.started_at);
  toast(connected ? `Call ended · ${fmtDtk(call.charge_milli || 0)} DTK charged` : 'Session ended · no charge');
}
function toggleMute() {
  if (current?.state !== 'connected' || config.carrier === 'mock') return;
  const sender = localSender();
  if (!sender?.track) return toast('Media is not ready yet');
  muted = !muted;
  sender.track.enabled = !muted && !held;
  if (media.fx?.originalTrack) media.fx.originalTrack.enabled = !muted && !held;
  haptic(); render();
}
function toggleHold() {
  if (current?.state !== 'connected' || config.carrier === 'mock') return;
  held = !held;
  const sender = localSender();
  if (sender?.track) sender.track.enabled = !muted && !held;
  if (media.fx?.originalTrack) media.fx.originalTrack.enabled = !muted && !held;
  const audio = $('remote-audio'); if (audio) audio.muted = held;
  haptic(); render();
}
function sendDtmf(digit) {
  if (current?.state !== 'connected' || config.carrier === 'mock') return toast('DTMF is available on live media');
  const sender = localSender();
  if (!sender?.dtmf) return toast('DTMF is not negotiated on this call');
  sender.dtmf.insertDTMF(digit, 140, 80);
  haptic();
}

/* ---------------- stats ---------------- */
function callsFiltered() {
  const maxAge = range === 'all' ? Infinity : Number(range) * 86400000;
  return calls.filter(c => {
    if (filter) {
      const hay = `${c.destination} ${c.caller_id} ${callStatusOf(c)} ${c.state}`.toLowerCase();
      if (!hay.includes(filter.toLowerCase())) return false;
    }
    if (maxAge !== Infinity && Date.now() - new Date(c.created_at).getTime() > maxAge) return false;
    return true;
  });
}
function callTable(list) {
  if (!list.length) return empty('No calls match this view.');
  return table(['Destination', 'Showing as', 'Duration', 'Cost', 'Status', 'Date', ''],
    list.map(c => [
      esc(c.destination), esc(c.caller_id), clock(c.seconds || 0), `${fmtDtk(c.charge_milli || 0)} DTK`,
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
  return head('Call stats', 'Personal analytics and complete call history', btn('Export CSV', 'export', 'subtle'))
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
function exportCalls() {
  const csvCell = v => '"' + String(v).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""') + '"';
  const body = [['destination', 'caller_id', 'seconds', 'dtk', 'status', 'date'], ...callsFiltered().map(c => [c.destination, c.caller_id, c.seconds || 0, fmtDtk(c.charge_milli || 0), callStatusOf(c), c.created_at])]
    .map(r => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }));
  const a = document.createElement('a'); a.href = url; a.download = 'dysco-call-history.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- wallet ---------------- */
function orderStatusChip(o) {
  if (o.credited_at) return chipFor('paid');
  return chipFor(o.status || 'creating');
}
function walletView() {
  if (!walletData) return head('Wallet', 'Prepaid calling credits') + `<div class="panel">${empty('Loading wallet…')}</div>`;
  const available = me ? (me.wallet.unlimited ? Infinity : (me.wallet.balance_milli - me.wallet.reserved_milli)) : 0;
  const totalPurchased = orders.filter(o => o.credited_at).reduce((a, o) => a + Number(o.milli_tokens || 0), 0);
  const callSpend = calls.reduce((a, c) => a + Number(c.charge_milli || 0), 0);
  const pendingOrder = activeOrder && !activeOrder.credited_at ? activeOrder : null;
  return head('Wallet', 'Prepaid calling credits · 1 DTK = $1 USD')
    + `<div class="metrics">
         ${metric('Available balance', me?.wallet.unlimited ? '∞' : fmtDtk(available) + ' DTK', 'DTK')}
         ${metric('Reserved', fmtDtk(me?.wallet.reserved_milli || 0) + ' DTK')}
         ${metric('Total purchased', fmtDtk(totalPurchased) + ' DTK')}
         ${metric('Call spending', fmtDtk(callSpend) + ' DTK')}
       </div>
       <div class="grid">
         <div class="panel">
           <h2>Buy calling credits</h2>
           <div class="packages">${packages.map(p => `<button data-action="package" data-value="${esc(p.id)}" class="${selectedPackage === p.id ? 'selected' : ''}">${COIN_ICON}<b>${fmtDtk(p.milli_tokens)}</b><small style="display:block">DTK · ${usd(p.usd_cents)}</small><small style="display:block">${esc(p.name || p.id)}</small></button>`).join('')}</div>
           <div class="overline" style="margin-top:12px">Pay with crypto</div>
           <div class="formrow" style="margin-top:6px">${Object.entries(config?.coins || {}).map(([coin, meta]) => `<button data-action="coin" data-value="${esc(coin)}" class="${selectedCoin === coin ? 'selected' : ''}">${esc(meta.symbol)}</button>`).join('')}</div>
           <button class="primary wide" data-action="buy" style="margin-top:12px" ${walletLoading || !selectedPackage ? 'disabled' : ''}>${walletLoading ? 'CREATING PAYMENT…' : `CREATE CRYPTO PAYMENT · ${usd(packages.find(p => p.id === selectedPackage)?.usd_cents || 0)}`}</button>
           <p class="mini-note">Powered by NOWPayments · BTC, LTC and USDT TRC-20. Credit appears after exact payment confirmation.</p>
         </div>
         <div class="panel">
           <h2>How credits work</h2>
           <div class="listrow between"><span>1 DTK</span><b>$1 USD</b></div>
           <div class="listrow between"><span>Billing</span><b>1 DTK / started minute</b></div>
           <div class="listrow between"><span>Minimum connected call</span><b>1 DTK</b></div>
           <div class="listrow between"><span>Unanswered / failed</span><b>0 DTK</b></div>
           <p class="mini-note">Connected time rounds up to the next whole minute. DTK is a prepaid calling credit.</p>
         </div>
       </div>
       ${pendingOrder ? paymentPanel(pendingOrder) : ''}
       <div class="panel" style="margin-top:14px">
         <h2>Order history</h2>
         ${orders.length ? table(['Order', 'Package', 'Amount', 'Coin', 'Status', 'Date'], orders.map(o => [esc(short(o.id)), esc(o.package_id), usd(o.usd_cents), esc(coinMeta(o.coin).symbol), orderStatusChip(o), dateText(o.created_at)])) : empty('No orders yet.')}
       </div>
       <div class="panel" style="margin-top:14px">
         <h2>Token ledger</h2>
         ${walletData.ledger?.length ? table(['Date', 'Type', 'Reference', 'Change'], walletData.ledger.map(l => [dateText(l.created_at), esc(l.kind), esc(short(l.reference)), `<span class="${l.delta_milli >= 0 ? 'green' : 'red'}">${l.delta_milli > 0 ? '+' : ''}${fmtDtk(l.delta_milli)} DTK</span>`])) : empty('No ledger entries yet.')}
       </div>`;
}
function paymentPanel(order) {
  const meta = coinMeta(order.coin);
  return `<div class="panel" style="margin-top:14px" id="payment-panel">
    <div class="between"><div><div class="overline">Crypto payment</div><strong>${usd(order.usd_cents)} · ${esc(order.package_id)}</strong></div><span id="order-status">${orderStatusChip(order)}</span></div>
    <div class="small muted" style="margin-top:8px">Send exactly this amount on ${esc(order.network || meta.network)} (${esc(meta.symbol)}):</div>
    <div class="payamount" id="pay-amount">${esc(order.pay_amount || '—')} ${esc(meta.symbol)}</div>
    <div class="qr-wrap"><canvas id="order-qr" width="178" height="178" aria-label="Payment address QR code"></canvas></div>
    <div class="overline">Payment address</div><div class="address">${esc(order.address || 'Waiting for provider address')}</div>
    ${order.payment_uri ? `<div class="small muted" style="word-break:break-all;margin-top:6px">URI: ${esc(order.payment_uri)}</div>` : ''}
    <div class="small muted" style="margin-top:6px">Network: ${esc(order.network || meta.network)}${order.expires_at ? ` · Expires ${dateText(order.expires_at)}` : ''}</div>
    <div class="actions" style="margin-top:10px"><button class="ghost" data-action="copy-address">Copy address</button><button class="ghost" data-action="sync-order" data-id="${esc(order.id)}">I have sent it</button></div>
    <div class="small muted" id="order-message" style="margin-top:8px">${order.credited_at ? 'Payment credited.' : 'Status updates automatically.'}</div>
  </div>`;
}
async function renderQr(address) {
  const canvas = $('order-qr'); if (!canvas || !address) return;
  try {
    const { QRCode } = await import('/vendor.js');
    await QRCode.toCanvas(canvas, address, { width: 178, margin: 2, color: { dark: '#090b10', light: '#ffffff' } });
  } catch {}
}
async function createOrder() {
  if (walletLoading || !selectedPackage) return;
  walletLoading = true; render();
  try {
    const order = await api('/orders', { packageId: selectedPackage, coin: selectedCoin });
    activeOrder = order; await refreshOrders(); await refreshWallet();
    toast('Payment invoice created'); render(); startOrderPolling(order.id);
  } catch (error) { toast(error.message); }
  finally { walletLoading = false; render(); }
}
async function syncOrder(orderId, manual = false) {
  try {
    const order = await api(`/orders/${orderId}/sync`, {});
    activeOrder = order;
    await refreshOrders();
    if (order.credited_at) {
      clearInterval(orderPoll); orderPoll = null; activeOrder = null;
      await Promise.allSettled([refreshMe(), refreshWallet()]);
      ambient?.setMode('wallet'); toast(`Payment credited: +${fmtDtk(order.milli_tokens)} DTK`);
      render(); return order;
    }
    const statusEl = $('order-status'); if (statusEl) statusEl.innerHTML = orderStatusChip(order);
    const msg = $('order-message'); if (msg) msg.textContent = `Provider status: ${order.status}${order.actually_paid ? ` · received ${order.actually_paid} ${coinMeta(order.coin).symbol}` : ''}`;
    if (manual) toast(`Payment status: ${order.status}`);
    render();
    return order;
  } catch (error) { if (manual) toast(error.message); throw error; }
}
function startOrderPolling(orderId) {
  clearInterval(orderPoll);
  orderPoll = setInterval(() => { if (tab === 'wallet' && activeOrder && !activeOrder.credited_at) syncOrder(orderId).catch(() => {}); }, 4000);
}

/* ---------------- admin ---------------- */
function adminView() {
  if (!adminData) return head('Admin command center', 'System operations') + `<div class="panel">${empty('Loading admin data…')}</div>`;
  const sections = [['overview', 'Overview'], ['lines', 'Carrier lines'], ['rates', 'Rates'], ['calls', 'Live calls'], ['invoices', 'Orders'], ['health', 'Health']];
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
      </div>
      <div class="grid">
        <div class="panel"><h2>System availability</h2>
          <div class="listrow between"><span>Carrier (${esc(d.services?.carrier || '—')})</span>${chipFor(serviceStatus().key)}</div>
          <div class="listrow between"><span>Payments (${esc(d.services?.payments || '—')})</span>${chipFor(health?.ok ? 'online' : 'offline')}</div>
          <div class="listrow between"><span>Carrier lines</span><b class="mono">${d.devices.filter(x => x.enabled).length} enabled / ${d.devices.length}</b></div>
          <div class="listrow between"><span>SIPUP API</span>${chipFor(d.services?.sipupConfigured ? 'online' : 'offline')}</div>
        </div>
        <div class="panel"><h2>Financial overview</h2>
          <div class="listrow between"><span>Paid orders</span><b class="mono">${d.orders.filter(o => o.credited_at).length} / ${d.orders.length}</b></div>
          <div class="listrow between"><span>Reconciliation attention</span><b class="mono">${d.mismatches.length}</b></div>
          <div class="listrow between"><span>Rates configured</span><b class="mono">${d.rates.length}</b></div>
          <button class="subtle wide" data-admin="health" style="margin-top:10px">Open health</button>
        </div>
      </div>`;
  }
  if (adminTab === 'lines') {
    return `<div class="panel">
        <h2>Carrier lines</h2>
        ${d.devices.map(device => `<div class="listrow between"><div><strong><span class="dot ${device.healthy && device.registered ? 'green' : 'amber'}" style="margin-right:8px"></span>${esc(device.gateway_name)}</strong><small>${esc(device.description || device.provider_device_id)} · ${device.active_leases}/${device.max_concurrent} busy · ${device.provisioned_caller_id ? `fallback ${esc(device.provisioned_caller_id)}` : 'per-call spoofing'}</small></div>${chipFor(device.enabled ? (device.registered ? 'active' : 'offline') : 'banned')}</div>`).join('')}
        <div class="formrow" style="margin-top:10px"><button class="ghost small-btn" data-action="health-refresh">Refresh carrier health</button><button class="ghost small-btn" data-action="cdr-sync">Sync SIPUP CDR</button></div>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Line provisioning</h2>
        <form id="line-form" class="stack">
          <select name="deviceId">${d.devices.map(device => `<option value="${esc(device.id)}">${esc(device.gateway_name)}</option>`).join('')}</select>
          <div class="formrow"><input name="callerId" placeholder="Fallback +number" type="tel"><input name="maxConcurrent" placeholder="Max calls" type="number" min="1" max="100" value="1"></div>
          <input name="description" placeholder="Description">
          <button class="ghost">Update line</button>
        </form>
        <p class="mini-note">Provisioning is optional for spoofing. Per-call caller ID is presented per call; fallback device ID is only a default.</p>
      </div>`;
  }
  if (adminTab === 'rates') {
    return `<div class="panel"><h2>Destination rates</h2>
        ${d.rates.map(r => {
          const costUsd = r.provider_cost_micros_per_min / 1000000;
          const retailUsd = r.milli_per_min / 100000;
          const multiple = costUsd > 0 ? `${(retailUsd / costUsd).toFixed(1)}x` : '—';
          const minRate = Math.ceil(r.provider_cost_micros_per_min * 3 / 10);
          return `<div class="listrow between"><div><strong>${esc(r.label)}</strong><small>${esc(r.prefix)} · cost $${costUsd.toFixed(4)}/min · minimum 3x = ${fmt(minRate)} milli-NXT/min · margin ${multiple}</small></div><strong class="mono">${fmtDtk(r.milli_per_min)} DTK/min</strong></div>`;
        }).join('')}
      </div>
      <div class="panel" style="margin-top:14px"><h2>Add / update rate</h2>
        <form id="rate-form" class="stack">
          <div class="formrow"><input name="prefix" placeholder="+44" required><input name="label" placeholder="United Kingdom" required></div>
          <div class="formrow"><input name="rate" type="number" min="1" placeholder="Retail milli-NXT/min" required><input name="providerCost" type="number" min="0" placeholder="Cost micros/min (8000 = $0.008)" value="0"></div>
          <p class="mini-note">Retail must be at least 3x provider cost. 100000 milli-NXT/min = 1 DTK/min.</p>
          <button class="ghost">Save rate</button>
        </form>
      </div>`;
  }
  if (adminTab === 'calls') {
    return `<div class="panel"><div class="between"><h2>Active calls</h2><button class="ghost small-btn" data-action="admin-refresh">Refresh</button></div>
      ${d.activeCalls.length ? table(['Caller ID', 'Destination', 'State', 'Line', 'Created', ''], d.activeCalls.map(c => [esc(c.caller_id), esc(c.destination), chipFor(c.state), esc(c.gateway_name || '—'), dateText(c.created_at), c.state === 'review' ? btn('Resolve', 'resolve', '', `data-id="${esc(c.id)}"`) : ''])) : empty('No active calls.')}
    </div>
    <div class="panel" style="margin-top:14px"><h2>Reconciliation attention</h2>
      ${d.mismatches.length ? table(['Caller ID', 'Destination', 'CDR', 'State', 'Seconds', 'Charge', ''], d.mismatches.map(c => [esc(c.caller_id), esc(c.destination), esc(c.reconciliation_status), chipFor(c.state), c.seconds ?? '—', `${fmtDtk(c.charge_milli || 0)} DTK`, c.state === 'review' ? btn('Resolve', 'resolve', '', `data-id="${esc(c.id)}"`) : ''])) : empty('Nothing needs attention.')}
    </div>`;
  }
  if (adminTab === 'invoices') {
    return `<div class="panel"><h2>Orders</h2>
      ${d.orders.length ? table(['Order', 'Amount', 'Coin', 'Status', 'Provider', 'Date'], d.orders.map(o => [esc(short(o.id)), usd(o.usd_cents), esc(o.coin.toUpperCase()), orderStatusChip(o), esc(o.provider_id || '—'), dateText(o.created_at)])) : empty('No orders yet.')}
    </div>`;
  }
  if (adminTab === 'health') {
    return `<div class="metrics">
        ${metric('App health', chipFor(health?.ok ? 'online' : 'offline'))}
        ${metric('Carrier', esc(health?.carrier || config?.carrier || '—'))}
        ${metric('Payments', esc(health?.payments || config?.payments || '—'))}
        ${metric('Health checked', lastHealthCheck ? dateText(lastHealthCheck) : '—')}
      </div>
      <div class="panel"><div class="between"><h2>Service topology</h2><div class="row"><button class="ghost small-btn" data-action="health-refresh">Refresh carrier health</button><button class="ghost small-btn" data-action="cdr-sync">Sync SIPUP CDR</button></div></div>
        ${['Application API', 'Ledger database', 'Carrier signaling', 'Payment callbacks'].map((x, i) => `<div class="listrow between"><span><span class="dot ${health?.ok ? 'green' : 'amber'}" style="margin-right:9px"></span>${x}</span>${chipFor(health?.ok ? 'online' : 'offline')}</div>`).join('')}
        <p class="mini-note">Health derived from /health and live gateway registration; no simulated telemetry.</p>
      </div>
      <div class="panel" style="margin-top:14px"><h2>Gateway registrations</h2>
        ${d.devices.map(device => `<div class="listrow between"><div><strong>${esc(device.gateway_name)}</strong><small>${esc(device.provider)} · ${esc(device.provider_device_id)} · ${device.active_leases}/${device.max_concurrent} busy</small></div>${chipFor(device.healthy && device.registered ? 'online' : 'offline')}</div>`).join('')}
      </div>`;
  }
  return '';
}

/* ---------------- data refresh ---------------- */
async function refreshMe() { me = await api('/me'); }
async function refreshCalls() {
  calls = await api('/calls');
  recentCallerIds = [...new Set(calls.map(c => c.caller_id).filter(Boolean))].slice(0, 8);
  if (!summary) summary = calls.find(c => c.ended_at && c.started_at) || null;
}
async function refreshContacts() { contacts = await api('/contacts'); }
async function refreshWallet() { walletData = await api('/wallet'); }
async function refreshOrders() { orders = await api('/orders'); }
async function refreshPackages() { packages = await api('/packages'); }
async function refreshActiveOrder() {
  const pending = orders.find(o => o.provider_id && !o.credited_at && !['failed', 'expired'].includes(o.status));
  if (!activeOrder || activeOrder.credited_at) activeOrder = pending || null;
  if (activeOrder) activeOrder = orders.find(o => o.id === activeOrder.id) || activeOrder;
}
async function loadWalletData() {
  await Promise.all([refreshWallet(), refreshPackages(), refreshOrders(), refreshCalls()]);
  if (!selectedPackage || !packages.some(p => p.id === selectedPackage)) selectedPackage = packages[0]?.id || null;
  if (!config?.coins?.[selectedCoin]) selectedCoin = Object.keys(config?.coins || {})[0] || 'btc';
  await refreshActiveOrder();
}
async function loadAdmin() { adminData = await api('/admin'); }

async function go(nextTab) {
  if (current && !current.ended_at) {
    tab = nextTab; render(); return;
  }
  tab = nextTab; haptic();
  try {
    if (tab === 'dialer') { await refreshMe(); await refreshCalls(); }
    else if (tab === 'stats') { await refreshCalls(); render(); }
    else if (tab === 'wallet') { await refreshMe(); await loadWalletData(); render(); if (activeOrder?.address) { renderQr(activeOrder.address); startOrderPolling(activeOrder.id); } }
    else if (tab === 'profile') { await refreshMe(); await refreshContacts(); render(); }
    else if (tab === 'admin') { await loadAdmin(); render(); }
  } catch (error) { toast(error.message); render(); }
  if (tab === 'dialer') render();
}

/* ---------------- profile ---------------- */
function profileView() {
  if (!me) return head('Profile', 'Account and saved contacts') + empty('Loading profile…');
  return head('Profile', 'Account and saved contacts')
    + `<div class="grid">
        <div class="panel">
          <h2>${esc(me.user.name)}</h2>
          <div class="listrow between"><span class="muted">Role</span><b>${me.admin ? 'Platform owner' : esc(me.tenant.role || 'caller')}</b></div>
          <div class="listrow between"><span class="muted">Workspace</span><b>${esc(me.tenant.name)}</b></div>
          <div class="listrow between"><span class="muted">Telegram ID</span><span class="mono">${esc(me.user.telegram_id)}</span></div>
          <div class="listrow between"><span class="muted">Balance</span><b>${availableDtkText()} DTK</b></div>
          <button class="ghost wide" data-action="logout" style="margin-top:10px">Sign out of this session</button>
        </div>
        <div class="panel">
          <h2>Service</h2>
          <div class="listrow between"><span class="muted">Carrier</span><b>${esc(config?.carrier === 'freeswitch' ? 'FreeSWITCH → SIPUP' : 'Local adapter')}</b></div>
          <div class="listrow between"><span class="muted">Payments</span><b>${esc(config?.payments === 'nowpayments' ? 'NOWPayments' : 'Local adapter')}</b></div>
          <div class="listrow between"><span class="muted">Coins</span><b>BTC · LTC · USDT</b></div>
          <p class="mini-note">Caller ID is free-form on every call. Saved contacts are for quick dialing.</p>
        </div>
      </div>
      <div class="panel" style="margin-top:14px">
        <div class="between"><h2>Contacts</h2><span class="muted" style="font-size:11px">${contacts.length} saved</span></div>
        ${contacts.length ? contacts.map(c => `<div class="listrow between contact-row"><div><b>${esc(c.name)}</b><small class="mono">${esc(c.number)}</small></div>${btn('Call', 'dial-contact', '', `data-value="${esc(c.number)}"`)}</div>`).join('') : empty('No contacts yet.')}
        <form id="contact-form" class="formrow" style="margin-top:10px">
          <input name="name" maxlength="100" placeholder="Contact name" aria-label="Contact name" required>
          <input name="number" type="tel" inputmode="tel" placeholder="+ international number" aria-label="Contact number" required>
          <button class="ghost">Save</button>
        </form>
      </div>`;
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
    <button class="primary wide" data-action="logout" style="margin-top:10px">Sign out of this session</button>`);
}
function openStatus() {
  const st = serviceStatus();
  info('Service status', `<p>${chipFor(st.key)}</p>
    <p class="muted">Carrier: ${esc(config?.carrier || '—')} · Payments: ${esc(config?.payments || '—')}</p>
    <p class="muted">${health?.ok ? 'API and database healthy.' : 'Health check unavailable or failing.'}</p>
    <p class="muted">Checked ${lastHealthCheck ? dateText(lastHealthCheck) : '—'}</p>`);
}

function bindRendered() {
  if (tab === 'wallet' && activeOrder && !activeOrder.credited_at && activeOrder.address) renderQr(activeOrder.address);
  if (tab === 'dialer' && !current) {
    updateActiveField();
    syncStartButton();
    resumeCnam();
  }
  if (tab === 'dialer' && current && fxOpen) {
    const sem = $('fx-sem'), gain = $('fx-gain');
    if (sem) sem.oninput = e => { fxSettings.semitones = Number(e.target.value); applyFxSettings().catch(() => {}); };
    if (gain) gain.oninput = e => { fxSettings.gain = Number(e.target.value); applyFxSettings().catch(() => {}); };
  }
}

/* ---------------- events ---------------- */
document.addEventListener('click', async e => {
  const dialInput = e.target.closest('.dial-input');
  if (dialInput) {
    activeField = dialInput.dataset.field === 'destination' ? 'destination' : 'caller';
    updateActiveField();
    haptic();
    return;
  }
  const b = e.target.closest('button');
  if (!b) return;
  const a = b.dataset.action, id = b.dataset.id, v = b.dataset.value;
  try {
    if (b.dataset.tab) { await go(b.dataset.tab); return; }
    if (b.dataset.admin) { if (!me?.admin) throw Error('Admin role required'); adminTab = b.dataset.admin; render(); return; }
    switch (a) {
      case 'key': pressKey(v); break;
      case 'backspace': backspaceKey(); break;
      case 'caller-chip': dialerCallerId = v; { const input = $('caller-id'); if (input) input.value = v; localStorage.setItem('dysco-last-caller-id', v); onCallerChanged(); } syncStartButton(); break;
      case 'call': await startCall(); break;
      case 'end': await endCall(); break;
      case 'mute': toggleMute(); break;
      case 'hold': toggleHold(); break;
      case 'dtmf': dtmfOpen = !dtmfOpen; render(); break;
      case 'fx': fxOpen = !fxOpen; render(); if (fxOpen) applyFxSettings().catch(error => toast(error.message)); break;
      case 'send-dtmf': sendDtmf(v); break;
      case 'speaker': toast('Audio output follows this device'); break;
      case 'redial': { const c = calls.find(x => x.id === id); if (c) { dialerDestination = displayDigits(c.destination); dialerCallerId = displayDigits(c.caller_id); localStorage.setItem('dysco-last-caller-id', dialerCallerId); await go('dialer'); syncStartButton(); } break; }
      case 'dial-contact': dialerDestination = displayDigits(v); await go('dialer'); syncStartButton(); break;
      case 'tab-stats': await go('stats'); break;
      case 'export': exportCalls(); break;
      case 'surge': ambient?.burst(18); break;
      case 'motion': if (ambient) { ambient.setEnabled(!ambient.enabled); if (scope) scope.enabled = ambient.enabled; updateMotionButton(); } break;
      case 'profile': await go('profile'); break;
      case 'status': openStatus(); break;
      case 'close-modal': $('modal').close(); modalAction = null; break;
      case 'confirm': { const fn = modalAction; modalAction = null; $('modal').close(); if (fn) await fn(); render(); break; }
      case 'package': selectedPackage = v; render(); break;
      case 'coin': selectedCoin = v; render(); break;
      case 'buy': await createOrder(); break;
      case 'sync-order': await syncOrder(id, true); break;
      case 'copy-address': try { await navigator.clipboard.writeText(activeOrder.address); toast('Address copied'); } catch { info('Payment address', `<input readonly value="${esc(activeOrder.address)}" aria-label="Payment address">`); } break;
      case 'health-refresh': await api('/admin/carrier/health', {}); toast('Carrier health refreshed'); await refreshHealth(); await loadAdmin(); render(); break;
      case 'cdr-sync': { const result = await api('/admin/cdr/sync', { days: 1 }); toast(`CDR rows processed: ${result.imported}`); await loadAdmin(); render(); break; }
      case 'admin-refresh': await loadAdmin(); render(); break;
      case 'resolve': { const raw = window.prompt('Verified billable seconds for this call:', '0'); if (raw === null) return; await api(`/admin/calls/${id}/resolve`, { seconds: Number(raw) }); toast('Call settled'); await loadAdmin(); render(); break; }
      case 'logout': { await stopMedia(); token = null; sessionStorage.removeItem('dysco-session'); location.reload(); break; }
    }
  } catch (error) { toast(error.message || 'Action failed'); }
});

document.addEventListener('submit', async e => {
  if (e.target.id === 'contact-form') {
    e.preventDefault();
    try { await api('/contacts', Object.fromEntries(new FormData(e.target))); toast('Contact saved'); await refreshContacts(); render(); }
    catch (error) { toast(error.message); }
  } else if (e.target.id === 'rate-form') {
    e.preventDefault(); const form = new FormData(e.target);
    try {
      await api('/admin/rates', { prefix: form.get('prefix'), label: form.get('label'), rate: Number(form.get('rate')), providerCost: Number(form.get('providerCost')), enabled: true });
      toast('Rate saved'); await loadAdmin(); render();
    } catch (error) { toast(error.message); }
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
    filter = e.target.value; const cursor = e.target.selectionStart; render();
    const el = $('filter'); if (el) { el.focus(); el.setSelectionRange(cursor, cursor); }
  }
});
document.addEventListener('change', e => { if (e.target.id === 'range') { range = e.target.value; render(); } });
if ($('modal')) $('modal').addEventListener('cancel', () => { modalAction = null; });

window.addEventListener('pagehide', () => {
  if (!current || current.ended_at || !token) return;
  try {
    fetch(`${API_BASE}/calls/${current.id}/end`, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  } catch {}
});

/* ---------------- boot ---------------- */
async function boot() {
  try {
    config = await api('/config');
    setupTelegram();
    if (!token) {
      const payload = {};
      if (tg?.initData) payload.initData = tg.initData;
      const result = await api('/auth', payload);
      token = result.token; sessionStorage.setItem('dysco-session', token);
    }
    await refreshHealth();
    await Promise.all([refreshMe(), refreshCalls(), refreshContacts()]);
    ambient = new AmbientEngine($('ambient'));
    ambient.setEnabled(ambient.enabled);
    current = calls.find(c => !c.ended_at) || null;
    if (current && config.carrier === 'freeswitch') {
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
