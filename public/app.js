const $ = s => document.querySelector(s);
const root = $('#app');
const tg = window.Telegram?.WebApp;
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => (Number(n || 0) / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 });
const money = (milli, unlimited) => unlimited ? '∞' : fmt(milli);
const usd = c => `$${(Number(c || 0) / 100).toFixed(2)}`;
const clock = s => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const dateText = t => t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const short = n => { const s = String(n || ''); return s.length > 13 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };
const SAME_ORIGIN_BACKENDS = new Set(['148.116.71.38.nip.io', '127.0.0.1', 'localhost']);
const API_BASE = window.DYSCO_API_BASE || `${SAME_ORIGIN_BACKENDS.has(location.hostname) ? '' : 'https://148.116.71.38.nip.io'}/api`;

let config, token = sessionStorage.getItem('dysco-session'), me = null, tab = 'dialer';
let current = null, receipt = null, quote = null, quoteSeq = 0, quoteTimer = null, busy = false, pollTimer = null;
let recentCallerIds = [], dialerDestination = '+', dialerCallerId = localStorage.getItem('dysco-last-caller-id') || '';
let walletData = null, packages = [], orders = [], selectedPackage = null, selectedCoin = 'btc', activeOrder = null, orderPoll = null, walletLoading = false;
let contacts = [], adminData = null, toastTimer = null, dtmfOpen = false, fxOpen = false, muted = false, audioInfoOpen = false;
let fxSettings = { semitones: 0, gain: 1 };

const media = {
  ua: null, registerer: null, registered: false, registerPromise: null, session: null,
  fx: null, fxLoading: null, audioContext: null, micStream: null, micPromise: null, ringback: null,
  remoteAudioBlocked: false
};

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

function attachRemoteAudio(session) {
  const audio = $('#remote-audio');
  const pc = session?.sessionDescriptionHandler?.peerConnection;
  if (!audio || !pc) return false;
  const tracks = pc.getReceivers().map(r => r.track).filter(t => t && t.kind === 'audio' && t.readyState !== 'ended');
  if (!tracks.length) return false;
  const stream = new MediaStream(tracks);
  if (audio.srcObject !== stream) audio.srcObject = stream;
  audio.autoplay = true;
  audio.playsInline = true;
  audio.muted = false;
  media.remoteAudioBlocked = false;
  const played = audio.play();
  if (played?.catch) played.catch(() => {
    if (media.session !== session) return;
    media.remoteAudioBlocked = true;
    toast('Tap screen to enable call audio');
  });
  return true;
}
function unlockRemoteAudio() {
  const audio = $('#remote-audio');
  if (!audio || media.session || audio.dataset.unlocked) return;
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
    }).catch(() => { audio.muted = false; audio.removeAttribute('src'); });
  } catch { audio.muted = false; }
}
function retryRemoteAudio() {
  const audio = $('#remote-audio');
  if (!audio || !media.session) return;
  if (media.remoteAudioBlocked || !audio.srcObject) {
    if (!attachRemoteAudio(media.session)) return;
  } else if (audio.paused) {
    audio.play().catch(() => {});
  }
}

function ensureMic() {
  if (media.micStream && media.micStream.getAudioTracks().some(track => track.readyState === 'live')) {
    return Promise.resolve(media.micStream);
  }
  if (media.micPromise) return media.micPromise;
  media.micPromise = navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
    media.micStream = stream;
    return stream;
  }).finally(() => { media.micPromise = null; });
  return media.micPromise;
}

async function persistentMediaStreamFactory() {
  const base = await ensureMic();
  // Each SIP session gets clones so SIP.js stopping its own tracks never kills the mic permission.
  return new MediaStream(base.getAudioTracks().map(track => track.clone()));
}

function haptic(type = 'light') {
  try { tg?.HapticFeedback?.impactOccurred(type); } catch {}
}
function toast(message) {
  const el = $('#toast'); el.textContent = message; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}
function confirmDialog(message) {
  return new Promise(resolve => {
    if (tg?.showConfirm) {
      try { tg.showConfirm(message, ok => resolve(Boolean(ok))); return; } catch {}
    }
    resolve(window.confirm(message));
  });
}

async function api(path, body, options = {}) {
  const method = options.method || (body === undefined ? 'GET' : 'POST');
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}) };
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

function syncBackButton() {
  try {
    if (current && !current.ended_at || tab !== 'dialer') tg?.BackButton?.show();
    else tg?.BackButton?.hide();
  } catch {}
}

function setupTelegram() {
  if (!tg) return;
  try {
    tg.ready(); tg.expand(); tg.setHeaderColor?.('#080d18'); tg.setBackgroundColor?.('#080d18');
    tg.onEvent?.('backButtonClicked', async () => {
      if (current && !current.ended_at) {
        if (await confirmDialog('End the active call?')) await endCall();
      } else if (tab !== 'dialer') {
        go('dialer');
      }
    });
  } catch {}
}

function navItems() {
  return [['dialer', '☎', 'Dialer'], ['history', '◷', 'History'], ['wallet', '▣', 'Wallet'], ['contacts', '◎', 'Contacts'], ['profile', '◉', 'Profile'], ...(me?.admin ? [['admin', '⬡', 'Admin']] : [])];
}

function header() {
  return `<header class="header"><div class="brand"><div class="logo">◉</div><div><strong>DYSCO DIALER</strong><div class="online">● CALLER ID CONTROL</div></div></div><span class="badge">${config?.carrier === 'freeswitch' ? 'LIVE SIP' : 'LOCAL CARRIER'}</span></header>`;
}

function nav() {
  return `<nav class="nav" aria-label="Main navigation">${navItems().map(([id, icon, label]) => `<button data-tab="${id}" class="${tab === id ? 'active' : ''}" ${tab === id ? 'aria-current="page"' : ''}><i aria-hidden="true">${icon}</i>${label}</button>`).join('')}</nav>`;
}

function screen(html) {
  root.classList.remove('call-mode');
  root.innerHTML = header() + `<section class="view">${html}</section>` + nav();
  document.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => go(button.dataset.tab));
  syncBackButton();
}

async function refreshMe() { me = await api('/me'); }

async function boot() {
  try {
    config = await api('/config');
    setupTelegram();
    if (!token) await login();
    await refreshMe();
    const calls = await api('/calls');
    recentCallerIds = [...new Set(calls.map(c => c.caller_id).filter(Boolean))].slice(0, 8);
    current = calls.find(c => !c.ended_at) || null;
    if (current) {
      if (config.carrier === 'freeswitch') {
        try { await ensureRegistered(); } catch (error) { toast(`SIP registration: ${error.message}`); }
      }
      renderCall(); startCallPolling();
    } else {
      renderDialer();
    }
  } catch (error) {
    root.innerHTML = `<div class="card" style="margin-top:20vh"><h1 class="heading">Unable to initialize</h1><p class="small">${esc(error.message)}</p><button class="ghost" id="retry">Retry</button></div>`;
    $('#retry').onclick = () => location.reload();
  }
}

async function login() {
  const data = {};
  if (tg?.initData) data.initData = tg.initData;
  const result = await api('/auth', data);
  token = result.token;
  sessionStorage.setItem('dysco-session', token);
}

async function go(nextTab) {
  if (current && !current.ended_at) { toast('End the active call first'); return; }
  tab = nextTab;
  haptic();
  try {
    await refreshMe();
    if (tab === 'dialer') renderDialer();
    else if (tab === 'history') await renderHistory();
    else if (tab === 'wallet') await renderWallet();
    else if (tab === 'contacts') await renderContacts();
    else if (tab === 'profile') renderProfile();
    else if (tab === 'admin') await renderAdmin();
  } catch (error) { toast(error.message); }
}

function renderDialer() {
  tab = 'dialer';
  screen(`
    <div class="card balance"><div><div class="label">Available calling credits${me.wallet.unlimited ? ' · Admin unlimited' : ''}</div><div class="amount">${money(me.wallet.balance_milli - me.wallet.reserved_milli, me.wallet.unlimited)} <small>NXT</small></div></div><button class="ghost small-btn" id="topup">Top up</button></div>
    <div class="card">
      <div class="spoof-tag">CALLER ID SPOOFING ACTIVE</div>
      <div class="field"><span class="tiny-label">SHOW THIS CALLER ID</span><input id="caller-id" type="tel" inputmode="tel" autocomplete="off" value="${esc(dialerCallerId)}" placeholder="Any number, e.g. +17805550100" aria-label="Caller ID to display"></div>
      <div id="caller-chips" class="chips"></div>
      <div class="field" style="margin-top:17px"><span class="tiny-label">DESTINATION NUMBER</span><input id="destination" type="tel" inputmode="tel" autocomplete="off" value="${esc(dialerDestination)}" placeholder="+12125550148" aria-label="Destination number"></div>
      <div class="chips" style="margin-top:8px"><button class="chip" id="plus-chip">+</button><span class="small" style="align-self:center">Destination must include country code</span></div>
      <div id="quote" class="quote">Enter the caller ID you want displayed and the number to call.</div>
    </div>
    <div class="keypad" aria-label="Dial pad">${[['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']].map(([digit, letters]) => `<button class="key" data-digit="${digit}"><strong>${digit}</strong><span>${letters}</span></button>`).join('')}</div>
    <button id="start" class="primary" disabled>☎ &nbsp; START SPOOFED CALL</button>
    <div class="small" style="text-align:center;margin-top:9px">${config.carrier === 'freeswitch' ? 'Browser media is encrypted over WebRTC and routed through SIPUP.' : 'Local carrier adapter active. Production uses FreeSWITCH + SIPUP.'}</div>
  `);
  $('#topup').onclick = () => go('wallet');
  const callerInput = $('#caller-id'), destInput = $('#destination'), startBtn = $('#start'), quoteBox = $('#quote');
  callerInput.oninput = event => { dialerCallerId = event.target.value; localStorage.setItem('dysco-last-caller-id', dialerCallerId); updateQuote(); };
  destInput.oninput = event => { dialerDestination = event.target.value; updateQuote(); };
  const chips = $('#caller-chips');
  if (recentCallerIds.length) {
    chips.innerHTML = recentCallerIds.slice(0, 5).map(id => `<button class="chip" data-caller="${esc(id)}">${esc(id)}</button>`).join('');
    chips.querySelectorAll('[data-caller]').forEach(button => button.onclick = () => {
      dialerCallerId = button.dataset.caller; callerInput.value = dialerCallerId; localStorage.setItem('dysco-last-caller-id', dialerCallerId); updateQuote();
    });
  }
  document.querySelectorAll('[data-digit]').forEach(button => button.onclick = () => {
    haptic();
    const digit = button.dataset.digit;
    if (digit === '*') return;
    if (digit === '0') {
      // regular tap adds zero; the separate plus chip handles +.
    }
    dialerDestination += digit === '+' ? '+' : digit;
    destInput.value = dialerDestination; updateQuote();
  });
  $('#plus-chip').onclick = () => {
    if (!dialerDestination.startsWith('+')) dialerDestination = `+${dialerDestination}`;
    destInput.value = dialerDestination; destInput.focus(); updateQuote();
  };
  quoteBox.textContent = 'Enter the caller ID you want displayed and the number to call.';
  if (dialerDestination && dialerDestination !== '+') updateQuote();
  startBtn.onclick = startCall;
  syncBackButton();
}

function updateQuote() {
  quote = null; const seq = ++quoteSeq; clearTimeout(quoteTimer);
  const q = $('#quote'), b = $('#start'); if (!q || !b) return;
  b.disabled = true;
  const dest = (dialerDestination || '').replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(dest) || (dialerCallerId || '').replace(/\D/g, '').length < 3) {
    q.className = 'quote'; q.textContent = 'Enter 3 to 32 caller-ID digits and a destination in international format.'; return;
  }
  q.className = 'quote'; q.textContent = 'Checking destination and line capacity…';
  quoteTimer = setTimeout(async () => {
    try {
      const result = await api('/quote', { destination: dest, callerId: dialerCallerId });
      if (seq !== quoteSeq || !$('#quote')) return;
      quote = result;
      q.className = 'quote ready';
      q.textContent = `${quote.label} · ${fmt(quote.rate_milli_per_min)} NXT/min · Up to ${clock(quote.max_seconds)} · ${quote.available_lines} line${quote.available_lines === 1 ? '' : 's'} configured`;
      b.disabled = quote.max_seconds < 1 || quote.available_lines < 1;
    } catch (error) {
      if (seq === quoteSeq && $('#quote')) { q.className = 'quote'; q.textContent = error.message; }
    }
  }, 180);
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
  if (!quote || quote.max_seconds < 1 || busy) return;
  const caller = (dialerCallerId || '').trim(), destination = (dialerDestination || '').replace(/[\s().-]/g, '');
  busy = true; const button = $('#start'); if (button) button.disabled = true;
  try {
    haptic('medium');
    const audio = $('#remote-audio');
    if (audio) { try { audio.pause(); } catch {} audio.srcObject = null; audio.muted = false; }
    media.remoteAudioBlocked = false;
    startRingback();
    if (config.carrier === 'freeswitch') await ensureRegistered();
    const pending = requestKey(caller, destination);
    const result = await api('/calls', { callerId: caller, destination, idempotencyKey: pending.key });
    sessionStorage.removeItem('dysco-call-request');
    current = result.call; receipt = null; muted = false; dtmfOpen = false; fxOpen = false; audioInfoOpen = false;
    renderCall(); startCallPolling();
  } catch (error) {
    toast(error.message);
    if (button) button.disabled = false;
  } finally { busy = false; }
}

async function ensureRegistered() {
  if (config.carrier === 'mock') return true;
  if (media.ua && media.registered) return true;
  if (media.registerPromise) return media.registerPromise;
  media.registerPromise = (async () => {
    const sip = await import('./vendor.js');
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
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: credentials.ice_servers || [] }
      },
      delegate: {
        onInvite: invite => receiveInvite(invite, sip)
      }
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
  invite.accept({
    sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } }
  }).catch(error => {
    toast(`Could not answer call media: ${error.message}`);
    if (current && !current.ended_at) api(`/calls/${current.id}/end`, {}).catch(() => {});
  });
}

function onSessionEstablished(invite) {
  try {
    const pc = invite.sessionDescriptionHandler?.peerConnection;
    if (pc && !invite.__dyscoTrackBound) {
      invite.__dyscoTrackBound = true;
      pc.addEventListener('track', () => { if (media.session === invite) attachRemoteAudio(invite); });
    }
    attachRemoteAudio(invite);
    setTimeout(() => { if (media.session === invite) attachRemoteAudio(invite); }, 200);
    updateCallView();
  } catch (error) { toast(`Audio attachment failed: ${error.message}`); }
}

function onSessionTerminated(invite) {
  if (media.session !== invite) return;
  cleanupFx();
  media.session = null;
  media.remoteAudioBlocked = false;
  const audio = $('#remote-audio');
  if (audio) { try { audio.pause(); } catch {} audio.srcObject = null; audio.muted = false; }
  updateCallView();
}

async function closeMediaSession() {
  const session = media.session; media.session = null;
  if (!session) return;
  try {
    const sip = await import('./vendor.js');
    if (session.state === sip.SessionState.Established) await session.bye();
    else if (session.state === sip.SessionState.Initial || session.state === sip.SessionState.Establishing) await session.reject?.();
  } catch {}
  cleanupFx();
  media.remoteAudioBlocked = false;
  const audio = $('#remote-audio');
  if (audio) { try { audio.pause(); } catch {} audio.srcObject = null; audio.muted = false; }
}

async function stopMedia() {
  stopRingback();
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

function stateLabel(state) {
  return ({ queued: 'QUEUED FOR CARRIER', reserved: 'AUTHORIZING', connecting: 'CONNECTING TO CARRIER', ringing: 'RINGING DESTINATION', connected: '● CALL CONNECTED', ending: 'ENDING / SETTLING', review: 'SETTLEMENT UNDER REVIEW', ended: 'CALL ENDED', failed: 'CALL FAILED' })[state] || String(state || '').toUpperCase();
}

function renderCall() {
  if (!current) return;
  root.classList.add('call-mode');
  root.innerHTML = header() + `
    <section class="call-view">
      <div class="call-hero">
        <div class="spoof-tag">SPOOFED CALLER ID</div>
        <div class="call-as">Showing as ${esc(current.caller_id)}</div>
        <div class="call-target">${esc(current.destination)}</div>
        <div class="state" id="call-state">${esc(stateLabel(current.state))}</div>
        <div class="timer" id="call-timer">${clock(callElapsed(current))}</div>
        <div class="call-message" id="call-message">${esc(callMessage())}</div>
        <canvas class="core" id="core" width="520" height="200" aria-label="Call activity"></canvas>
        <div class="stats">
          <div class="stat"><div class="label">Destination rate</div><strong>${fmt(current.rate_milli_per_min)} NXT/min</strong></div>
          <div class="stat"><div class="label">Authorized cap</div><strong>${clock(current.max_seconds)}</strong></div>
        </div>
        <div class="controls">
          <button id="mute" aria-pressed="false"><b>◉</b>Mute</button>
          <button id="keypad" aria-pressed="false"><b>▦</b>Keypad</button>
          <button id="fx" aria-pressed="false"><b>✦</b>Voice FX</button>
          <button id="audio" aria-pressed="false" style="grid-column:span 3"><b>◈</b>Audio &amp; media info</button>
        </div>
        <div id="dtmf" class="dtmf" hidden>${'123456789*0#'.split('').map(d => `<button data-tone="${d}">${d}</button>`).join('')}</div>
        <div id="fx-panel" class="fx-panel" hidden>
          <div class="label">Voice presets</div>
          <div class="chips" id="fx-presets">
            ${[['Clean', 0, 1], ['Deep', -3.5, 1], ['Warm', -1.5, 1.05], ['Bright', 3, 1], ['Chipmunk', 6, 1], ['Giant', -6, 1]].map(([label, pitch, gain]) => `<button class="chip" data-fx-label="${label}" data-pitch="${pitch}" data-gain="${gain}">${label}</button>`).join('')}
          </div>
          <div class="row"><span class="small">Pitch <span id="pitch-val">${fxSettings.semitones.toFixed(1)}</span> st</span><input id="pitch" type="range" min="-7" max="7" step="0.5" value="${fxSettings.semitones}" style="max-width:190px"></div>
          <div class="row"><span class="small">Output gain <span id="gain-val">${fxSettings.gain.toFixed(2)}</span>×</span><input id="gain" type="range" min="0.4" max="2" step="0.05" value="${fxSettings.gain}" style="max-width:190px"></div>
          <div class="small">Live browser-side pitch shifting. Clean audio is restored automatically if processing cannot start.</div>
        </div>
        <div id="audio-info" class="fx-panel" hidden></div>
      </div>
      <div class="end-bar"><button class="primary red" id="end">☎ &nbsp; END CALL</button></div>
    </section>`;
  $('#end').onclick = endCall;
  $('#mute').onclick = toggleMute;
  $('#keypad').onclick = () => {
    dtmfOpen = !dtmfOpen; const pad = $('#dtmf'); pad.hidden = !dtmfOpen; $('#keypad').classList.toggle('on', dtmfOpen);
    haptic(); syncBackButton();
  };
  $('#fx').onclick = async () => {
    fxOpen = !fxOpen; $('#fx-panel').hidden = !fxOpen; $('#fx').classList.toggle('on', fxOpen);
    if (fxOpen) { try { await ensureFx(); } catch (error) { toast(`Voice FX unavailable: ${error.message}`); } }
    updateCallView();
  };
  $('#audio').onclick = () => { audioInfoOpen = !audioInfoOpen; $('#audio-info').hidden = !audioInfoOpen; $('#audio').classList.toggle('on', audioInfoOpen); updateCallView(); };
  document.querySelectorAll('[data-tone]').forEach(button => button.onclick = () => sendDtmf(button.dataset.tone));
  document.querySelectorAll('[data-fx-label]').forEach(button => button.onclick = () => {
    fxSettings.semitones = Number(button.dataset.pitch); fxSettings.gain = Number(button.dataset.gain);
    const pitch = $('#pitch'), gain = $('#gain'); if (pitch) pitch.value = fxSettings.semitones; if (gain) gain.value = fxSettings.gain;
    applyFxSettings().catch(error => toast(error.message)); updateCallView();
  });
  if ($('#pitch')) $('#pitch').oninput = event => {
    fxSettings.semitones = Number(event.target.value); $('#pitch-val').textContent = fxSettings.semitones.toFixed(1);
    applyFxSettings().catch(error => toast(error.message));
  };
  if ($('#gain')) $('#gain').oninput = event => {
    fxSettings.gain = Number(event.target.value); $('#gain-val').textContent = fxSettings.gain.toFixed(2);
    applyFxSettings().catch(error => toast(error.message));
  };
  updateCallView();
  syncBackButton();
}

function callElapsed(call) {
  if (!call?.started_at) return 0;
  return Math.min(call.max_seconds, Math.floor((Date.now() - new Date(call.started_at).getTime()) / 1000));
}
function callMessage() {
  if (!current) return '';
  if (current.state === 'queued' || current.state === 'connecting') return 'Preparing the carrier leg';
  if (current.state === 'ringing') return 'Destination is ringing';
  if (current.state === 'connected') {
    if (config.carrier === 'mock') return 'Connected through local carrier adapter';
    return media.session ? 'Encrypted media active' : 'Waiting for browser media session';
  }
  if (current.state === 'ending') return 'Waiting for carrier confirmation';
  if (current.state === 'review') return 'Operator review required before settlement';
  return current.reason || '';
}

function updateCallView() {
  if (!current || !$('#call-state')) return;
  const stateEl = $('#call-state'); if (!stateEl) return;
  if (current.state === 'ringing' || current.state === 'connecting' || current.state === 'queued') startRingback();
  else stopRingback();
  stateEl.textContent = stateLabel(current.state); stateEl.className = `state ${current.state === 'connected' ? 'live' : ''}`;
  const timer = $('#call-timer'); if (timer) timer.textContent = clock(callElapsed(current));
  const message = $('#call-message'); if (message) message.textContent = callMessage();
  const muteButton = $('#mute'); if (muteButton) {
    muteButton.classList.toggle('on', muted); muteButton.setAttribute('aria-pressed', String(muted));
    muteButton.disabled = current.state !== 'connected' || config.carrier === 'mock';
  }
  const keypadButton = $('#keypad'); if (keypadButton) keypadButton.disabled = current.state !== 'connected' || config.carrier === 'mock';
  const endButton = $('#end'); if (endButton) endButton.disabled = current.state === 'ending' || current.state === 'review' || busy;
  const info = $('#audio-info'); if (info && audioInfoOpen) {
    const sender = localSender();
    info.innerHTML = `<div class="row"><span class="small">Carrier</span><strong>${esc(config.carrier === 'freeswitch' ? 'FreeSWITCH → SIPUP' : 'Local adapter')}</strong></div>
      <div class="row"><span class="small">SIP registration</span><strong>${media.registered ? 'Registered' : config.carrier === 'mock' ? 'Not required' : 'Pending'}</strong></div>
      <div class="row"><span class="small">Browser media session</span><strong>${media.session ? 'Active' : config.carrier === 'mock' ? 'Simulated' : 'Waiting'}</strong></div>
      <div class="row"><span class="small">Microphone track</span><strong>${sender?.track ? (sender.track.enabled ? 'Live' : 'Muted') : 'Not attached'}</strong></div>
      <div class="row"><span class="small">Voice FX</span><strong>${media.fx ? `${fxSettings.semitones.toFixed(1)} st / ${fxSettings.gain.toFixed(2)}×` : `${fxSettings.semitones.toFixed(1)} st (not loaded)`}</strong></div>`;
  }
  drawPulse();
  syncBackButton();
}

function drawPulse() {
  const canvas = $('#core'); if (!canvas) return;
  const ctx = canvas.getContext('2d'); const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const t = performance.now() / 1000;
  const connected = current?.state === 'connected';
  const color = connected ? '#5ff1ce' : current?.state === 'ringing' ? '#a38aff' : '#65c6ff';
  ctx.strokeStyle = '#253a50'; ctx.lineWidth = 2;
  for (let ring = 0; ring < 3; ring++) { ctx.beginPath(); ctx.arc(w / 2, h / 2, 28 + ring * 17, 0, Math.PI * 2); ctx.stroke(); }
  for (let i = 0; i < 42; i++) {
    const x = i * (w - 44) / 41 + 22;
    const amp = connected ? 12 + Math.abs(Math.sin(i * 0.62 + t * 5.2)) * 30 : 5 + Math.sin(i * 0.4 + t * 2) * 3;
    ctx.fillStyle = i % 7 === 0 ? '#355a70' : color;
    ctx.fillRect(x - 1.5, h / 2 - amp / 2, 3, amp);
  }
  ctx.beginPath(); ctx.arc(w / 2, h / 2, connected ? 46 + Math.sin(t * 3) * 3 : 44, 0, Math.PI * 2);
  ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.stroke();
}

function startCallPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!current) return;
    try {
      const fresh = await api(`/calls/${current.id}`);
      current = fresh; updateCallView();
      if (fresh.ended_at) await showReceipt(fresh);
      else if (fresh.state === 'review') updateCallView();
    } catch (error) { const msg = $('#call-message'); if (msg) msg.textContent = 'Call status unavailable. Server caps remain active.'; }
  }, 700);
  if (!window.__dyscoPulse) {
    window.__dyscoPulse = setInterval(() => {
      if (current && !current.ended_at) {
        const timer = $('#call-timer'); if (timer) timer.textContent = clock(callElapsed(current));
        drawPulse();
      }
    }, 280);
  }
}

function toggleMute() {
  if (current?.state !== 'connected' || config.carrier === 'mock') return;
  const sender = localSender();
  if (!sender?.track) return toast('Media is not ready yet');
  muted = !muted;
  sender.track.enabled = !muted;
  if (media.fx?.originalTrack) media.fx.originalTrack.enabled = !muted;
  haptic(); updateCallView();
}

function sendDtmf(digit) {
  if (current?.state !== 'connected' || config.carrier === 'mock') return toast('DTMF is available on live media');
  const sender = localSender();
  if (!sender?.dtmf) return toast('DTMF is not negotiated on this call');
  sender.dtmf.insertDTMF(digit, 140, 80);
  haptic();
}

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
  const fx = await ensureFx();
  fx.node.parameters.get('semitones').value = fxSettings.semitones;
  fx.node.parameters.get('gain').value = fxSettings.gain;
  if (fx.ctx.state !== 'running') await fx.ctx.resume();
  try { if (media.session) media.session.unmute?.(); } catch {}
  const sender = localSender();
  if (sender?.track && fx.processedTrack) sender.track.enabled = !muted;
  updateCallView();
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

async function endCall() {
  if (!current || busy) return;
  stopRingback();
  busy = true; haptic('medium'); updateCallView();
  try {
    const result = await api(`/calls/${current.id}/end`, {});
    current = result;
    await closeMediaSession();
    if (result.ended_at) await showReceipt(result);
    else updateCallView();
  } catch (error) { toast(error.message); }
  finally { busy = false; updateCallView(); }
}

async function showReceipt(call) {
  stopRingback();
  clearInterval(pollTimer); pollTimer = null;
  await closeMediaSession();
  const audio = $('#remote-audio'); if (audio) audio.muted = false;
  try { await refreshMe(); } catch {}
  receipt = call; current = null; tab = 'dialer';
  const wallet = me.wallet;
  root.classList.remove('call-mode');
  root.innerHTML = header() + `<section class="view call-receipt">
    <div class="card">
      <div class="receipt-check">✓</div>
      <div class="label">Call settled</div>
      <h1 class="heading">${esc(call.reason || 'Call ended')}</h1>
      <div class="timer">${clock(call.seconds || 0)}</div>
      <div class="call-as">Showing as ${esc(call.caller_id)}</div>
      <div class="call-target">${esc(call.destination)}</div>
      <div class="stats">
        <div class="stat"><div class="label">Final charge</div><strong>${fmt(call.charge_milli || 0)} NXT</strong></div>
        <div class="stat"><div class="label">Balance</div><strong>${money(wallet.balance_milli - wallet.reserved_milli, wallet.unlimited)} NXT</strong></div>
        <div class="stat"><div class="label">Duration billed</div><strong>${clock(call.seconds || 0)}</strong></div>
        <div class="stat"><div class="label">Reference</div><strong>${esc(String(call.id).slice(0, 8))}</strong></div>
      </div>
      <div class="small">${dateText(call.created_at)} · ${call.reconciliation_status === 'matched' ? 'Carrier CDR matched' : call.reconciliation_status === 'mismatch' ? 'CDR mismatch under review' : 'CDR reconciliation pending'}</div>
      <div class="actions"><button class="primary slim" id="return-dialer">New call</button><button class="ghost" id="redial">Redial</button></div>
    </div>
    ${nav()}
  </section>`;
  document.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => go(button.dataset.tab));
  $('#return-dialer').onclick = () => { receipt = null; dialerDestination = '+'; dialerCallerId = call.caller_id; renderDialer(); };
  $('#redial').onclick = () => {
    receipt = null; dialerDestination = call.destination; dialerCallerId = call.caller_id;
    localStorage.setItem('dysco-last-caller-id', dialerCallerId); renderDialer(); updateQuote();
  };
  syncBackButton();
}

async function renderHistory() {
  const calls = await api('/calls');
  recentCallerIds = [...new Set(calls.map(c => c.caller_id).filter(Boolean))].slice(0, 8);
  screen(`<h1 class="heading">Call history</h1><div class="small">Every receipt records the caller ID actually transmitted.</div>
    <div class="card">${calls.length ? calls.map(call => `<div class="row">
      <div><strong>${esc(call.destination)}</strong><div class="small">Showing as ${esc(call.caller_id)}</div>
      <div class="small">${dateText(call.created_at)} · ${esc(stateLabel(call.state))} · ${clock(call.seconds || 0)} · ${fmt(call.charge_milli || 0)} NXT</div></div>
      <button class="ghost small-btn" data-redial="${esc(call.destination)}" data-caller="${esc(call.caller_id)}">Redial</button>
    </div>`).join('') : '<div class="empty">No calls yet.</div>'}</div>`);
  document.querySelectorAll('[data-redial]').forEach(button => button.onclick = () => {
    dialerDestination = button.dataset.redial; dialerCallerId = button.dataset.caller || dialerCallerId;
    localStorage.setItem('dysco-last-caller-id', dialerCallerId); renderDialer(); updateQuote();
  });
}

function coinMeta(coin) { return config.coins?.[coin] || { name: coin.toUpperCase(), network: coin, symbol: coin.toUpperCase() }; }

async function renderWallet() {
  tab = 'wallet';
  clearInterval(orderPoll); orderPoll = null;
  const [wallet, pkgList, orderList] = await Promise.all([api('/wallet'), api('/packages'), api('/orders')]);
  walletData = wallet; packages = pkgList; orders = orderList;
  if (!selectedPackage || !packages.some(p => p.id === selectedPackage)) selectedPackage = packages[0]?.id || null;
  if (!activeOrder || !activeOrder.credited_at) {
    const pending = orders.find(o => o.provider_id && !o.credited_at && !['failed', 'expired'].includes(o.status));
    if (pending) activeOrder = pending;
  }
  if (activeOrder) activeOrder = orders.find(o => o.id === activeOrder.id) || activeOrder;
  const available = wallet.balance_milli - wallet.reserved_milli;
  screen(`<h1 class="heading">Wallet</h1><div class="small">Buy NXT calling credits with crypto, inside Telegram.</div>
    <div class="card balance"><div><div class="label">Available balance${wallet.unlimited ? ' · Admin unlimited' : ''}</div><div class="amount">${money(available, wallet.unlimited)} <small>NXT</small></div><div class="small">Reserved: ${fmt(wallet.reserved_milli)} NXT</div></div></div>
    <div id="payment-slot">${activeOrder ? paymentPanel(activeOrder) : ''}</div>
    <div class="subhead">Choose credit package</div>
    <div class="package-grid">${packages.map(p => `<button class="choice ${selectedPackage === p.id ? 'selected' : ''}" data-package="${esc(p.id)}"><small>${esc(p.name || p.id)}</small><strong>${usd(p.usd_cents)}</strong><small>${fmt(p.milli_tokens)} NXT</small></button>`).join('')}</div>
    <div class="subhead">Pay with crypto</div>
    <div class="coin-grid">${Object.entries(config.coins || {}).map(([coin, meta]) => `<button class="coin ${selectedCoin === coin ? 'selected' : ''}" data-coin="${coin}"><b>${esc(meta.symbol)}</b><small>${esc(meta.name)}</small><small>${esc(meta.network)}</small></button>`).join('')}</div>
    <div style="margin-top:12px"><button class="primary" id="buy" ${walletLoading || !selectedPackage ? 'disabled' : ''}>${walletLoading ? 'CREATING PAYMENT…' : 'CREATE CRYPTO PAYMENT'}</button></div>
    <div class="small" style="margin-top:8px">Powered by NOWPayments · BTC, LTC and USDT TRC-20 only</div>
    <div class="subhead">Orders</div>
    <div class="card">${orders.length ? orders.map(o => `<div class="row"><div><strong>${usd(o.usd_cents)} · ${esc(coinMeta(o.coin).symbol)}</strong><div class="small">${esc(o.status)} · ${dateText(o.created_at)} · ${fmt(o.milli_tokens)} NXT</div></div>${o.address && !o.credited_at ? `<button class="ghost small-btn" data-view-order="${esc(o.id)}">View</button>` : ''}</div>`).join('') : '<div class="empty">No orders yet.</div>'}</div>
    <div class="subhead">Ledger</div>
    <div class="card">${wallet.ledger?.length ? wallet.ledger.map(l => `<div class="row"><div><strong>${esc(l.kind)}</strong><div class="small">${dateText(l.created_at)}</div></div><strong style="color:${l.delta_milli >= 0 ? 'var(--mint)' : 'var(--text)'}">${l.delta_milli > 0 ? '+' : ''}${fmt(l.delta_milli)} NXT</strong></div>`).join('') : '<div class="empty">No ledger entries yet.</div>'}</div>`);
  const bindWallet = () => {
    document.querySelectorAll('[data-package]').forEach(button => button.onclick = () => { selectedPackage = button.dataset.package; renderWallet(); });
    document.querySelectorAll('[data-coin]').forEach(button => button.onclick = () => { selectedCoin = button.dataset.coin; renderWallet(); });
    document.querySelectorAll('[data-view-order]').forEach(button => button.onclick = () => { activeOrder = orders.find(o => o.id === button.dataset.viewOrder); renderWallet(); });
    const buy = $('#buy'); if (buy) buy.onclick = createOrder;
    bindPaymentPanel();
  };
  bindWallet();
  if (activeOrder && !activeOrder.credited_at && activeOrder.address) {
    renderQr(activeOrder.address);
    startOrderPolling(activeOrder.id);
  }
}

function paymentPanel(order) {
  const meta = coinMeta(order.coin);
  return `<div class="card payment">
    <div class="row" style="border:0;padding-top:0"><div><div class="label">Crypto payment</div><strong>${usd(order.usd_cents)} · ${esc(order.package_id)}</strong></div><span class="badge" id="order-status">${esc(String(order.status).toUpperCase())}</span></div>
    <div class="small">Send exactly this amount on ${esc(meta.network)} (${esc(meta.symbol)}):</div>
    <div class="pay-amount" id="pay-amount">${esc(order.pay_amount || '—')} ${esc(meta.symbol)}</div>
    <div class="qr-wrap"><canvas id="order-qr" width="178" height="178" aria-label="Payment address QR code"></canvas></div>
    <div class="label">Payment address</div><div class="address">${esc(order.address || 'Waiting for provider address')}</div>
    ${order.payment_uri ? `<div class="small" style="word-break:break-all">URI: ${esc(order.payment_uri)}</div>` : ''}
    <div class="small">Network: ${esc(order.network || meta.network)}${order.expires_at ? ` · Expires ${dateText(order.expires_at)}` : ''}</div>
    <div class="notice" style="margin-top:10px">Send only ${esc(meta.symbol)} on ${esc(meta.network)}. Credit appears after NOWPayments confirms the exact payment.</div>
    <div class="actions"><button class="ghost" id="copy-address">Copy address</button><button class="ghost" id="sync-order">I have sent it</button></div>
    <div class="small" id="order-message" style="margin-top:8px">${order.credited_at ? 'Payment credited.' : 'Status updates automatically.'}</div>
  </div>`;
}

function bindPaymentPanel() {
  const copy = $('#copy-address'); if (copy) copy.onclick = async () => {
    try { await navigator.clipboard.writeText(activeOrder.address); toast('Address copied'); }
    catch { toast('Copy unavailable'); }
  };
  const sync = $('#sync-order'); if (sync) sync.onclick = () => syncOrder(activeOrder.id, true).catch(error => toast(error.message));
}

async function renderQr(address) {
  try {
    const { QRCode } = await import('./vendor.js');
    const canvas = $('#order-qr'); if (canvas && address) await QRCode.toCanvas(canvas, address, { width: 178, margin: 2, color: { dark: '#07101c', light: '#ffffff' } });
  } catch {}
}

async function createOrder() {
  if (walletLoading || !selectedPackage) return;
  walletLoading = true; haptic('medium');
  const buy = $('#buy'); if (buy) { buy.disabled = true; buy.textContent = 'CREATING PAYMENT…'; }
  try {
    const order = await api('/orders', { packageId: selectedPackage, coin: selectedCoin });
    activeOrder = order; walletLoading = false; await renderWallet();
  } catch (error) { toast(error.message); walletLoading = false; await renderWallet(); }
  finally { walletLoading = false; }
}

async function syncOrder(orderId, manual = false) {
  try {
    const before = activeOrder?.status;
    const order = await api(`/orders/${orderId}/sync`, {});
    activeOrder = order;
    if (order.credited_at) {
      clearInterval(orderPoll); orderPoll = null; activeOrder = null;
      await refreshMe(); toast(`Payment credited: +${fmt(order.milli_tokens)} NXT`);
      await renderWallet(); return order;
    }
    const status = $('#order-status'); if (status) status.textContent = String(order.status).toUpperCase();
    const msg = $('#order-message'); if (msg) msg.textContent = `Provider status: ${order.status}${order.actually_paid ? ` · received ${order.actually_paid} ${coinMeta(order.coin).symbol}` : ''}`;
    if (manual) toast(`Payment status: ${order.status}`);
    return order;
  } catch (error) { if (manual) toast(error.message); throw error; }
}
function startOrderPolling(orderId) {
  clearInterval(orderPoll);
  orderPoll = setInterval(() => { if (tab === 'wallet' && activeOrder && !activeOrder.credited_at) syncOrder(orderId).catch(() => {}); }, 4000);
}

async function renderContacts() {
  contacts = await api('/contacts');
  screen(`<h1 class="heading">Contacts</h1><div class="small">Save destinations for faster spoofed calls.</div>
    <div class="card"><form id="contact-form" class="form-grid"><input name="name" maxlength="100" placeholder="Contact name" required><input name="number" type="tel" inputmode="tel" placeholder="+ international number" required><button class="ghost">Save contact</button></form></div>
    <div class="card">${contacts.length ? contacts.map(c => `<div class="row"><div><strong>${esc(c.name)}</strong><div class="small">${esc(c.number)}</div></div><button class="ghost small-btn" data-call-contact="${esc(c.number)}">Call</button></div>`).join('') : '<div class="empty">No contacts yet.</div>'}</div>`);
  $('#contact-form').onsubmit = async event => {
    event.preventDefault();
    try { await api('/contacts', Object.fromEntries(new FormData(event.target))); toast('Contact saved'); await renderContacts(); }
    catch (error) { toast(error.message); }
  };
  document.querySelectorAll('[data-call-contact]').forEach(button => button.onclick = () => {
    dialerDestination = button.dataset.callContact; renderDialer(); updateQuote();
  });
}

function renderProfile() {
  screen(`<h1 class="heading">Profile</h1>
    <div class="card"><h2 style="margin:0 0 4px">${esc(me.user.name)}</h2><div class="small">${me.admin ? 'Platform owner' : 'Dysco caller'} · Telegram ${esc(me.user.telegram_id)}</div><div class="small" style="margin-top:8px">Workspace: ${esc(me.tenant.name)} · ${esc(me.tenant.role)}</div></div>
    <div class="card"><div class="label">Spoofing behavior</div><div class="small">Caller ID is free-form on every call. No ownership verification or approval queue limits what number you present. Saved caller IDs are recent suggestions only.</div></div>
    <div class="card"><div class="label">Carrier &amp; payments</div><div class="row"><span class="small">Call carrier</span><strong>${esc(config.carrier === 'freeswitch' ? 'FreeSWITCH → SIPUP' : 'Local adapter')}</strong></div><div class="row"><span class="small">Payment provider</span><strong>${esc(config.payments === 'nowpayments' ? 'NOWPayments' : 'Local adapter')}</strong></div><div class="row"><span class="small">Coins</span><strong>BTC · LTC · USDT</strong></div></div>
    <button class="ghost" id="logout" style="width:100%">Sign out of this session</button>`);
  $('#logout').onclick = async () => { await stopMedia(); token = null; sessionStorage.removeItem('dysco-session'); location.reload(); };
}

async function renderAdmin() {
  adminData = await api('/admin');
  const d = adminData;
  screen(`<h1 class="heading">Command center</h1><div class="small">Owner controls for carrier capacity, rates, orders and reconciliation.</div>
    <div class="stats">
      <div class="stat"><div class="label">Users</div><strong>${d.stats.users}</strong></div>
      <div class="stat"><div class="label">Calls</div><strong>${d.stats.calls}</strong></div>
      <div class="stat"><div class="label">Active calls</div><strong>${d.stats.active_calls}</strong></div>
      <div class="stat"><div class="label">Outstanding credits</div><strong>${fmt(d.stats.credits_milli)} NXT</strong></div>
    </div>
    <div class="subhead">Carrier lines</div>
    <div class="card">${d.devices.map(device => `<div class="row"><div><strong><span class="dot ${device.healthy && device.registered ? 'ok' : 'warn'}"></span>${esc(device.gateway_name)}</strong><div class="small">${esc(device.description || device.provider_device_id)} · ${device.active_leases}/${device.max_concurrent} busy · ${device.provisioned_caller_id ? `fallback ${esc(device.provisioned_caller_id)}` : 'per-call spoofing'}</div></div><span class="badge">${device.enabled ? (device.registered ? 'REGISTERED' : 'OFFLINE') : 'DISABLED'}</span></div>`).join('')}
      <div class="actions"><button class="ghost small-btn" id="health">Refresh carrier health</button><button class="ghost small-btn" id="cdr-sync">Sync SIPUP CDR</button></div>
    </div>
    <div class="subhead">Line provisioning</div>
    <div class="card"><form id="line-form" class="form-grid"><select name="deviceId">${d.devices.map(device => `<option value="${device.id}">${esc(device.gateway_name)}</option>`).join('')}</select><div class="form-grid two"><input name="callerId" placeholder="Fallback +number" type="tel"><input name="maxConcurrent" placeholder="Max calls" type="number" min="1" max="100" value="1"></div><input name="description" placeholder="Description"><button class="ghost">Update line</button></form><div class="small">Provisioning is optional for spoofing. Per-call caller ID is sent in SIP headers; the device ID is only a fallback.</div></div>
    <div class="subhead">Destination rates</div>
    <div class="card">${d.rates.map(r => {
      const costUsd = r.provider_cost_micros_per_min / 1000000;
      const retailUsd = r.milli_per_min / 100000;
      const multiple = costUsd > 0 ? `${(retailUsd / costUsd).toFixed(1)}x` : '—';
      const minRate = Math.ceil(r.provider_cost_micros_per_min * 3 / 10);
      return `<div class="row"><div><strong>${esc(r.label)}</strong><div class="small">${esc(r.prefix)} · cost $${costUsd.toFixed(4)}/min · minimum 3x = ${fmt(minRate)} NXT/min · margin ${multiple}</div></div><strong>${fmt(r.milli_per_min)} NXT/min</strong></div>`;
    }).join('')}</div>
    <div class="card"><form id="rate-form" class="form-grid"><div class="form-grid two"><input name="prefix" placeholder="+44" required><input name="label" placeholder="United Kingdom" required></div><div class="form-grid two"><input name="rate" type="number" min="1" placeholder="Retail milli-NXT/min" required><input name="providerCost" type="number" min="0" placeholder="Cost micros/min (8000 = $0.008)" value="0"></div><div class="small">Retail must be at least 3x provider cost. 1 NXT = $0.01.</div><button class="ghost">Save rate</button></form></div>
    <div class="subhead">Active calls</div>
    <div class="card">${d.activeCalls.length ? d.activeCalls.map(c => `<div class="row"><div><strong>${esc(c.caller_id)} → ${esc(c.destination)}</strong><div class="small">${esc(stateLabel(c.state))} · ${esc(c.gateway_name || '—')} · ${dateText(c.created_at)}</div></div>${c.state === 'review' ? `<button class="ghost small-btn" data-resolve="${c.id}">Resolve</button>` : ''}</div>`).join('') : '<div class="empty">No active calls.</div>'}</div>
    <div class="subhead">Reconciliation attention</div>
    <div class="card">${d.mismatches.length ? d.mismatches.map(c => `<div class="row"><div><strong>${esc(c.caller_id)} → ${esc(c.destination)}</strong><div class="small">CDR ${esc(c.reconciliation_status)} · ${esc(c.state)} · ${c.seconds ?? '—'}s · ${fmt(c.charge_milli || 0)} NXT</div></div>${c.state === 'review' ? `<button class="ghost small-btn" data-resolve="${c.id}">Resolve</button>` : ''}</div>`).join('') : '<div class="empty">Nothing needs attention.</div>'}</div>
    <div class="subhead">Recent orders</div>
    <div class="card">${d.orders.length ? d.orders.map(o => `<div class="row"><div><strong>${usd(o.usd_cents)} · ${esc(o.coin.toUpperCase())}</strong><div class="small">${esc(o.status)} · ${dateText(o.created_at)} · ${esc(o.provider_id || 'no provider id')}</div></div><span class="badge">${o.credited_at ? 'CREDITED' : 'PENDING'}</span></div>`).join('') : '<div class="empty">No orders yet.</div>'}</div>
  `);
  $('#health').onclick = async () => { try { await api('/admin/carrier/health', {}); toast('Carrier health refreshed'); await renderAdmin(); } catch (error) { toast(error.message); } };
  $('#cdr-sync').onclick = async () => { try { const result = await api('/admin/cdr/sync', { days: 1 }); toast(`CDR rows processed: ${result.imported}`); await renderAdmin(); } catch (error) { toast(error.message); } };
  $('#rate-form').onsubmit = async event => {
    event.preventDefault(); const form = new FormData(event.target);
    try {
      await api('/admin/rates', { prefix: form.get('prefix'), label: form.get('label'), rate: Number(form.get('rate')), providerCost: Number(form.get('providerCost')), enabled: true });
      toast('Rate saved'); await renderAdmin();
    } catch (error) { toast(error.message); }
  };
  $('#line-form').onsubmit = async event => {
    event.preventDefault(); const form = new FormData(event.target);
    try {
      await api(`/admin/carrier/${form.get('deviceId')}/provision`, { callerId: form.get('callerId') || undefined, description: form.get('description') || undefined, maxConcurrent: Number(form.get('maxConcurrent') || 1) });
      toast('Carrier line updated'); await renderAdmin();
    } catch (error) { toast(error.message); }
  };
  document.querySelectorAll('[data-resolve]').forEach(button => button.onclick = async () => {
    const raw = window.prompt('Verified billable seconds for this call:', '0');
    if (raw === null) return;
    try { await api(`/admin/calls/${button.dataset.resolve}/resolve`, { seconds: Number(raw) }); toast('Call settled'); await renderAdmin(); }
    catch (error) { toast(error.message); }
  });
}

for (const event of ['pointerdown', 'touchstart', 'keydown']) {
  document.addEventListener(event, () => { unlockRemoteAudio(); retryRemoteAudio(); }, { capture: true, passive: true });
}

window.addEventListener('pagehide', () => {
  if (!current || current.ended_at || !token) return;
  try {
    fetch(`${API_BASE}/calls/${current.id}/end`, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  } catch {}
});

boot();
