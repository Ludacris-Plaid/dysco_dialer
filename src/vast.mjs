// Experimental Vast.ai GPU lifecycle + per-user experimental budget.
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';

const API = 'https://console.vast.ai/api/v0';

export function createVastManager({ apiKey = '', instanceId = '', tfaKey = '', statePath = '', userLimitMinutes = 15, autoStopMinutes = 10 } = {}) {
  const defaults = () => ({
    enabled: false, status: 'off', instanceId: instanceId || '', tfaKey: tfaKey || '',
    pendingSecret: '', lastActivityAt: 0, lastError: '',
    autoStopMinutes: Number(autoStopMinutes) || 10,
    userLimitMinutes: Number(userLimitMinutes) || 15,
    usage: {}
  });
  let state = defaults();
  if (statePath && existsSync(statePath)) {
    try { state = { ...state, ...JSON.parse(readFileSync(statePath, 'utf8') || '{}') }; } catch {}
  }
  if (instanceId && !state.instanceId) state.instanceId = instanceId;
  if (tfaKey && !state.tfaKey) state.tfaKey = tfaKey;
  const save = () => { if (!statePath) return; try { const temp=statePath+'.tmp';writeFileSync(temp,JSON.stringify(state,null,2),{mode:0o600});chmodSync(temp,0o600);renameSync(temp,statePath); } catch {} };
  const today = () => new Date().toISOString().slice(0, 10);
  const authKey = () => state.tfaKey || apiKey;

  async function vastFetch(path, { method = 'GET', body = null, auth = 'session' } = {}) {
    const key = auth === 'api' ? apiKey : authKey();
    if (!key) return { ok: false, status: 0, data: {}, error: 'Vast API key not configured' };
    try {
      const res = await fetch(`${API}${path}`, {
        method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data, error: res.ok ? '' : (data?.msg || data?.error || `Vast API ${res.status}`) };
    } catch (error) { return { ok: false, status: 0, data: {}, error: error.message }; }
  }

  function instanceInfo(data) {
    return data?.instances || data?.instance || data || {};
  }

  async function status() {
    let remote = null, error = '';
    if (state.instanceId) {
      const r = await vastFetch(`/instances/${state.instanceId}/?owner=me`);
      if (r.ok) remote = instanceInfo(r.data);
      else error = r.message || r.error;
      if (r.status === 401) { state.status = 'auth'; state.lastError = '2FA session required'; save(); return publicStatus(); }
      if (!r.ok) { state.lastError = r.error; state.status = 'error'; save(); return publicStatus(); }
    }
    const actual = String(remote?.actual_status || remote?.status || remote?.cur_state || '').toLowerCase();
    const running = ['running', 'loading'].includes(actual);
    if (running) {
      state.enabled = true;
      state.status = actual === 'running' ? 'online' : 'warming';
      state.lastError = '';
    } else {
      if(['stopped','exited','offline'].includes(actual)){state.enabled=false;state.status='off';state.lastError='';}
      else if(state.instanceId){state.status='unknown';state.lastError='Provider has not confirmed the instance state';}
      else{state.enabled=false;state.status='off';}
    }
    save();
    return publicStatus();
  }

  function userUsage(userId) {
    const entry = state.usage?.[String(userId)];
    if (!entry || entry.day !== today()) return 0;
    return Number(entry.seconds) || 0;
  }
  function publicStatus(userId = null) {
    const limit = Math.max(1, Number(state.userLimitMinutes) || 15) * 60;
    const used = userId ? userUsage(userId) : 0;
    return {
      state: state.status || 'off', enabled: Boolean(state.enabled), instanceId: state.instanceId,
      autoStopMinutes: Number(state.autoStopMinutes) || 10, userLimitMinutes: Number(state.userLimitMinutes) || 15,
      userUsedSeconds: used, userRemainingSeconds: Math.max(0, limit - used),
      lastActivityAt: state.lastActivityAt || null, lastError: state.lastError || '',
      hasAuth: Boolean(state.tfaKey || apiKey), configured: Boolean(apiKey && state.instanceId)
    };
  }
  const isOn = () => state.enabled || ['online', 'warming'].includes(state.status);
  function touch() { if (isOn()) { state.lastActivityAt = Date.now(); save(); } }
  function addUsage(userId, seconds) {
    if (!userId || !isOn()) return;
    const key = String(userId);
    const day = today();
    const cur = state.usage?.[key];
    const base = cur && cur.day === day ? Number(cur.seconds) || 0 : 0;
    state.usage = state.usage || {};
    state.usage[key] = { day, seconds: base + Math.max(0, Math.round(seconds)) };
    save();
  }
  function remainingSeconds(userId) {
    if (!isOn()) return Infinity;
    const limit = (Number(state.userLimitMinutes) || 15) * 60;
    return Math.max(0, limit - userUsage(userId));
  }
  function setConfig({ autoStopMinutes: auto, userLimitMinutes: limit }) {
    if (auto !== undefined && Number.isFinite(Number(auto))) state.autoStopMinutes = Math.max(1, Math.min(240, Number(auto)));
    if (limit !== undefined && Number.isFinite(Number(limit))) state.userLimitMinutes = Math.max(1, Math.min(240, Number(limit)));
    save();
    return publicStatus();
  }
  async function start() {
    if (!apiKey || !state.instanceId) { state.lastError = 'Vast API key or instance ID missing'; state.status = 'error'; save(); return publicStatus(); }
    const r = await vastFetch(`/instances/${state.instanceId}/`, { method: 'PUT', body: { state: 'running' } });
    if (!r.ok) { state.lastError = r.error; state.status = r.status === 401 ? 'auth' : 'error'; save(); return publicStatus(); }
    state.enabled = true; state.status = 'warming'; state.lastActivityAt = Date.now(); state.lastError = ''; save();
    return status();
  }
  async function stop() {
    if (!state.instanceId) { state.enabled = false; state.status = 'off'; save(); return publicStatus(); }
    const r = await vastFetch(`/instances/${state.instanceId}/`, { method: 'PUT', body: { state: 'stopped' } });
    if(!r.ok){state.lastError=r.error;state.status=r.status===401?'auth':'error';save();return publicStatus();}
    state.lastError='';state.status='stopping';save();
    return status();
  }
  async function sendEmailCode() {
    const r = await vastFetch('/tfa/email/', { method: 'POST', body: {}, auth: 'api' });
    if (!r.ok || !r.data?.secret) return { ok: false, error: r.error || 'Could not send code' };
    state.pendingSecret = r.data.secret; save();
    return { ok: true };
  }
  async function verifyCode({ code, methodType = 'email' } = {}) {
    if (!code || !state.pendingSecret) return { ok: false, error: 'Send a code and enter the 6-digit code' };
    const r = await vastFetch('/tfa/', { method: 'POST', body: { tfa_method: methodType, secret: state.pendingSecret, code: String(code).trim() }, auth: 'api' });
    if (!r.ok || !r.data?.session_key) return { ok: false, error: r.error || 'Invalid code' };
    state.tfaKey = r.data.session_key; state.pendingSecret = ''; save();
    return { ok: true, status: await status() };
  }
  async function checkIdle() {
    if (!state.enabled || !state.instanceId) return;
    const idleMs = (Number(state.autoStopMinutes) || 10) * 60000;
    if (state.lastActivityAt && Date.now() - state.lastActivityAt > idleMs) {
      const result=await stop();
      if(result.state==='off')state.lastError = `Auto-stopped after ${state.autoStopMinutes} min idle`;
      save();
    }
  }
  return { publicStatus, status, start, stop, sendEmailCode, verifyCode, setConfig, isOn, touch, addUsage, remainingSeconds, checkIdle };
}
