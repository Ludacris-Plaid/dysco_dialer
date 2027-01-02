import { scheduleMaintenance } from './maintenance.mjs';
import { cloudAppAllowed, secureHostUrl, CLOUD_APP_KEYS } from './cloud-android.mjs';
import { validatePaymentSnapshot } from './payment-validation.mjs';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, createReadStream, writeFileSync } from 'node:fs';
import { writeFile, unlink, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COINS, COIN_META, STANDARD_VOICE_RATE_MILLI, normalizeNumber, safeEqual, telegramIdentity,
  verifyIpn, verifySessionToken, sessionToken, uuid, bill
} from './core.mjs';
import { publicCall, httpError } from './repository.mjs';
import { createVastManager } from './vast.mjs';
import { generateScriptVariants, maximizeScriptField, generateThirdVariant } from './script-studio.mjs';

const publicDir = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.map': 'application/json'
};

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readRawBody(req, maxBytes = 16 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw httpError('File too large', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, maxBytes = 65536) {
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString('utf8');
  if (!raw) return {};
  const type = req.headers['content-type'] || '';
  if (type.includes('application/json')) {
    try { const body=JSON.parse(raw);if(!body||typeof body!=='object'||Array.isArray(body))throw new Error('Object required');return body; } catch { throw httpError('Invalid JSON object body', 400); }
  }
  if (type.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw);
    if (new Set(params.keys()).size !== [...params.keys()].length) throw httpError('Duplicate form fields', 400);
    return Object.fromEntries(params);
  }
  return raw;
}

function basicAuth(header) {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const index = decoded.indexOf(':');
  return index < 0 ? null : [decoded.slice(0, index), decoded.slice(index + 1)];
}

function digitsOfCnam(value) {
  return String(value || '').replace(/\D/g, '');
}

function xmlParams(body) {
  const out = {};
  for (const match of body.matchAll(/<param\s+name=["']([^"']+)["']\s+value=["']([^"']*)["']\s*\/?>/gi)) out[match[1]] = match[2];
  return out;
}

export function createApp({ config, repo, provider, paymentProvider, sipupClient = null, onCallQueued, logger = console }) {
  const isAdmin = user => Boolean(config.ownerTelegramId)
    ? String(user.telegram_id) === String(config.ownerTelegramId)
    : Boolean(config.dev && config.devAuth && String(user.telegram_id) === String(config.devTelegramId));
  const publicUser = user => ({
    id: user.id, name: user.name, telegram_id: user.telegram_id, locked_caller_id: user.locked_caller_id || null, locked_destination: user.locked_destination || null,
    admin: isAdmin(user), tenant_id: user.tenant_id, tenant_name: user.tenant_name, role: user.role, tier: user.tenant_tier || 'customer'
  });
  const vast = createVastManager({
    apiKey: config.vast?.apiKey || '', instanceId: config.vast?.instanceId || '', tfaKey: config.vast?.tfaKey || '',
    statePath: config.vast?.statePath || '', userLimitMinutes: config.vast?.userLimitMinutes || 15, autoStopMinutes: config.vast?.autoStopMinutes || 10
  });
  const uploadsDir = resolve(config.uploadsDir || resolve(process.cwd(), 'uploads'));
  const execFileAsync = promisify(execFile);
  const maximizeHits = new Map();
  let scriptQueue = Promise.resolve();
  function enqueueScriptWork(job) {
    scriptQueue = scriptQueue.then(async () => {
      await repo.markScriptGenerating(job.id);
      let variants;
      try {
        variants = await generateScriptVariants(config.scriptStudio, job);
      } catch (firstError) {
        try { variants = await generateScriptVariants(config.scriptStudio, job); }
        catch (error) { await repo.failScriptJob(job.id, error.message).catch(() => {}); return; }
      }
      await repo.completeScriptJob(job.id, variants, JSON.stringify(variants)).catch(async error => {
        await repo.failScriptJob(job.id, error.message).catch(() => {});
      });
    }).catch(() => {});
  }
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  const MAX_AUDIO_BYTES = 40 * 1024 * 1024;
  const LIBRARY_LIMIT = 12;
  function tenantMediaDir(tenantId, kind) {
    const safeTenant = String(tenantId || 'shared').replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = join(uploadsDir, safeTenant, kind);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  function sniffImage(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mime: 'image/jpeg', ext: '.jpg' };
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return { mime: 'image/png', ext: '.png' };
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
    return null;
  }
  async function readUpload(req, url, maxBytes) {
    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    if (ctype.includes('application/json')) {
      const body = await readBody(req, Math.ceil(maxBytes * 1.45) + 4096);
      let b64 = String(body.dataBase64 || body.data || '');
      let mime = String(body.mime || '').toLowerCase();
      if (/^data:([^;]+);base64,/i.test(b64)) {
        const m = b64.match(/^data:([^;]+);base64,(.*)$/is);
        mime = (m?.[1] || mime).toLowerCase();
        b64 = m?.[2] || '';
      }
      return { buf: Buffer.from(b64, 'base64'), mime, label: String(body.label || '').slice(0, 80), filename: String(body.filename || '').slice(0, 200) };
    }
    const buf = await readRawBody(req, maxBytes);
    const mime = ctype.split(';')[0].trim();
    const label = (url.searchParams.get('label') || url.searchParams.get('filename') || 'upload').slice(0, 80);
    const filename = (url.searchParams.get('filename') || 'upload').slice(0, 200);
    return { buf, mime, label, filename };
  }
  async function probeAudioDuration(path) {
    try {
      const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path], { timeout: 20000 });
      const sec = Number(String(stdout).trim());
      return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null;
    } catch { return null; }
  }
  async function normalizeAudio(rawPath, outPath) {
    await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', rawPath, '-vn', '-ac', '1', '-ar', '48000',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-c:a', 'pcm_s16le', outPath], { timeout: 180000 });
    const durationMs = await probeAudioDuration(outPath);
    let pitchHz = null;
    try {
      const script = fileURLToPath(new URL('../scripts/detect_pitch.py', import.meta.url));
      const { stdout } = await execFileAsync('python3', [script, outPath], { timeout: 30000 });
      const hz = Number(String(stdout).trim());
      if (Number.isFinite(hz) && hz >= 50 && hz <= 500) pitchHz = hz;
    } catch {}
    return { durationMs, pitchHz };
  }
  const photoCache = new Map();
  async function telegramPhoto(user) {
    const id = String(user.telegram_id || '');
    if (!/^\d+$/.test(id) || !config.telegramBotToken) return null;
    const cached = photoCache.get(id);
    if (cached && Date.now() - cached.at < 6 * 3600e3) return cached;
    const base = `https://api.telegram.org/bot${config.telegramBotToken}`;
    const listRes = await fetch(`${base}/getUserProfilePhotos?user_id=${id}&limit=1`);
    const list = await listRes.json();
    const sizes = list?.result?.photos?.[0];
    if (!list.ok || !sizes?.length) return null;
    const fileId = sizes[sizes.length - 1].file_id;
    const fileRes = await fetch(`${base}/getFile?file_id=${encodeURIComponent(fileId)}`);
    const file = await fileRes.json();
    const filePath = file?.result?.file_path;
    if (!file.ok || !filePath) return null;
    const imgRes = await fetch(`https://api.telegram.org/file/bot${config.telegramBotToken}/${filePath}`);
    if (!imgRes.ok) return null;
    const body = Buffer.from(await imgRes.arrayBuffer());
    if (!body.length || body.length > 4_000_000) return null;
    const entry = { body, type: imgRes.headers.get('content-type') || 'image/jpeg', at: Date.now() };
    photoCache.set(id, entry);
    return entry;
  }

  const cnamCache = new Map();
  const cnamInflight = new Map();
  let cnamChain = Promise.resolve();
  let cnamLastCall = 0;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function cleanCnam(value) {
    const caller = typeof value === 'string' ? value.trim() : '';
    if (!caller || caller.length > 40 || /[<>]/.test(caller)) return null;
    return caller.toUpperCase().slice(0, 32);
  }
  const PARSEAPI_UNLISTED = new Set(['unavailable', 'unknown', 'unknown caller', 'no caller id', 'none']);
  async function lookupParseApi(q10) {
    if (!config.parseApiKey) return { ok: false, name: null, error: null };
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://api.parseapi.com/caller/${encodeURIComponent('+1' + q10)}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'X-API-Key': config.parseApiKey, 'X-API-Version': '2.5.0' }
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload && typeof payload === 'object') {
        if (payload.valid === false) return { ok: true, name: null, error: null };
        const caller = typeof payload.caller === 'string' ? payload.caller.trim() : '';
        const name = caller && !PARSEAPI_UNLISTED.has(caller.toLowerCase()) ? cleanCnam(caller) : null;
        return { ok: true, name, error: null };
      }
      if (response.status === 404) return { ok: true, name: null, error: null };
      return { ok: false, name: null, error: payload?.code === 'plan_required' ? 'sandbox' : 'upstream' };
    } catch {
      return { ok: false, name: null, error: 'upstream' };
    } finally {
      clearTimeout(abort);
    }
  }
  async function lookupTelnyx(q10) {
    if (!config.telnyxApiKey) return { ok: false, name: null, error: null };
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://api.telnyx.com/v2/number_lookup/${encodeURIComponent('+1' + q10)}?type=caller-name`, {
        signal: controller.signal,
        headers: { Accept: 'application/json', Authorization: `Bearer ${config.telnyxApiKey}` }
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload && typeof payload === 'object') {
        const caller = payload.data?.caller_name?.caller_name;
        return { ok: true, name: cleanCnam(caller), error: null };
      }
      if (response.status === 404) return { ok: true, name: null, error: null };
      const code = payload?.errors?.[0]?.code;
      return { ok: false, name: null, error: code === '10038' ? 'sandbox' : 'upstream' };
    } catch {
      return { ok: false, name: null, error: 'upstream' };
    } finally {
      clearTimeout(abort);
    }
  }
  async function lookupVeriRoute(q10) {
    if (!config.vriApiKey) return { ok: false, name: null, error: null };
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch('https://verirouteintel.com/api/v1/cnam', {
        method: 'POST',
        signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${config.vriApiKey}` },
        body: JSON.stringify({ phone_number: `1${q10}` })
      });
      const payload = await response.json().catch(() => null);
      if (response.ok || response.status === 404) return { ok: true, name: cleanCnam(payload?.data?.cnam), error: null };
      return { ok: false, name: null, error: payload?.sandbox ? 'sandbox' : 'upstream' };
    } catch {
      return { ok: false, name: null, error: 'upstream' };
    } finally {
      clearTimeout(abort);
    }
  }
  async function lookupTrestle(q10) {
    if (!config.trestleApiKey) return { ok: false, name: null, error: null };
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `https://api.trestleiq.com/3.1/cnam?phone=${q10}&phone.country_hint=US`;
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'x-api-key': config.trestleApiKey }
      });
      const payload = await response.json().catch(() => null);
      if (response.ok) {
        const name = payload?.belongs_to?.name || [payload?.belongs_to?.firstname, payload?.belongs_to?.lastname].filter(Boolean).join(' ');
        return { ok: true, name: cleanCnam(name), error: null };
      }
      if (response.status === 404) return { ok: true, name: null, error: null };
      return { ok: false, name: null, error: 'upstream' };
    } catch {
      return { ok: false, name: null, error: 'upstream' };
    } finally {
      clearTimeout(abort);
    }
  }
  const CALLERAPI_UNLISTED = new Set(['unknown caller', 'no reports', 'not a real number', 'forged caller id']);
  async function lookupCallerApi(q10) {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://www.callerapi.com/who-called/1${q10}`, {
        signal: controller.signal,
        headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' }
      });
      if (!response.ok) return { ok: false, name: null, error: 'upstream' };
      const html = await response.text();
      const h1 = html.match(/<h1[^>]*>([^<]*)<\/h1>/i)?.[1] || '';
      const title = html.match(/<title>[^<]*\?\s*([^|<]+)/i)?.[1] || '';
      const raw = (h1 || title).replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").trim();
      if (!raw || CALLERAPI_UNLISTED.has(raw.toLowerCase())) return { ok: true, name: null, error: null };
      return { ok: true, name: cleanCnam(raw), error: null };
    } catch {
      return { ok: false, name: null, error: 'upstream' };
    } finally {
      clearTimeout(abort);
    }
  }
  function lookupCnam(q10) {
    const cached = cnamCache.get(q10);
    if (cached && cached.expires > Date.now()) return Promise.resolve(cached);
    if (cnamInflight.has(q10)) return cnamInflight.get(q10);
    const task = cnamChain.then(async () => {
      const wait = Math.max(0, 350 - (Date.now() - cnamLastCall));
      if (wait) await sleep(wait);
      cnamLastCall = Date.now();
      let result = await lookupParseApi(q10);
      if (!result.name) {
        const telnyx = await lookupTelnyx(q10);
        if (telnyx.name || (telnyx.ok && !result.ok)) result = telnyx;
      }
      if (!result.name) {
        const vri = await lookupVeriRoute(q10);
        if (vri.name || (vri.ok && !result.ok)) result = vri;
      }
      if (!result.name) {
        const trestle = await lookupTrestle(q10);
        if (trestle.name || (trestle.ok && !result.ok)) result = trestle;
      }
      if (!result.name) {
        const fallback = await lookupCallerApi(q10);
        if (fallback.ok || !result.ok) result = fallback;
      }
      const { name, ok, error } = result;
      const ttl = name ? 7 * 24 * 3600e3 : ok ? 24 * 3600e3 : 5 * 60e3;
      const entry = { name, ok, error, expires: Date.now() + ttl };
      cnamCache.set(q10, entry);
      if (cnamCache.size > 1000) cnamCache.delete(cnamCache.keys().next().value);
      return entry;
    });
    cnamChain = task.catch(() => {});
    cnamInflight.set(q10, task);
    task.finally(() => { if (cnamInflight.get(q10) === task) cnamInflight.delete(q10); });
    return task;
  }

  const publicOrder = order => ({
    id: order.id, package_id: order.package_id, usd_cents: order.usd_cents, milli_tokens: order.milli_tokens,
    coin: order.coin, status: order.status, provider: order.provider, provider_id: order.provider_id,
    address: order.address, pay_amount: order.pay_amount, actually_paid: order.actually_paid,
    price_amount: order.price_amount, price_currency: order.price_currency, payment_uri: order.payment_uri,
    network: order.network, expires_at: order.expires_at, created_at: order.created_at,
    credited_at: order.credited_at, last_checked_at: order.last_checked_at, error: order.error
  });

  async function authenticate(req, url = null) {
    const raw = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1] || '';
    if (!raw) throw httpError('Unauthorized', 401);
    let session;
    try { session = verifySessionToken(raw, config.sessionSecret); } catch (error) { throw httpError(error.message || 'Unauthorized', 401); }
    const user = await repo.getSessionUser(session.uid);
    if (Number(session.sv) !== Number(user.session_version)) throw httpError('Session revoked', 401);
    if (user.status === 'banned') throw httpError('Account banned by operator', 403);
    if (user.status === 'deleted') throw httpError('Account deleted by operator', 403);
    return user;
  }

  const paymentChecks = new Map();
  async function syncOrderById(orderId, { force = false } = {}) {
    const order = await repo.getOrderById(orderId);
    if (order.credited_at) return order;
    if (!order.provider_id) throw httpError('Payment provider has not created this order yet', 409);
    if (!force && order.last_checked_at && Date.now() - new Date(order.last_checked_at).getTime() < config.paymentPollMinMs) return order;
    if (paymentChecks.has(order.id)) return paymentChecks.get(order.id);
    const check = (async () => {
      const payment = await paymentProvider.getPayment(order.provider_id);
      const validated = validatePaymentSnapshot(order, payment);
      if (validated.status === 'finished') return repo.creditOrder(order.id, validated);
      return repo.updateOrderStatus(order.id, validated);
    })();
    paymentChecks.set(order.id, check);
    try { return await check; } finally { paymentChecks.delete(order.id); }
  }

  async function syncCdr(days = 1) {
    if (!sipupClient) throw httpError('SIPUP API key is not configured', 409);
    const end = new Date();
    const start = new Date(end.getTime() - Math.max(1, Math.min(31, days)) * 86400000);
    const format = date => date.toISOString().slice(0, 19).replace('T', ' ');
    let cursor = null;
    let imported = 0;
    for (let page = 0; page < 20; page++) {
      const result = await sipupClient.cdr({ date_from: format(start), date_to: format(end), limit: 500, ...(cursor ? { cursor } : {}) });
      for (const row of result.data || []) {
        await repo.importCdrRow(row);
        imported++;
      }
      cursor = result.meta?.next_cursor || null;
      if (!cursor) break;
    }
    return { imported };
  }

  async function route(req, res, url) {
    const method = req.method || 'GET';
    const path = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    res.setHeader('Content-Security-Policy',
      `default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; ` +
      `img-src 'self' data: blob: https: ${config.videoHostUrl || ''}; media-src 'self' blob: data: https: ${config.videoHostUrl || ''}; connect-src 'self' ${config.sipWssUrl || ''} ${config.videoHostUrl || ''} wss:; frame-ancestors https://web.telegram.org https://*.telegram.org 'self'`);

    const requestOrigin = req.headers.origin;
    const originAllowed = !requestOrigin || config.allowedOrigins.includes(requestOrigin);
    if ((path.startsWith('/api/') || path === '/health') && requestOrigin && originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
    }
    if (path.startsWith('/api/') && method === 'OPTIONS') {
      if (!originAllowed) throw httpError('Cross-origin request rejected', 403);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204); return res.end();
    }
    if (path.startsWith('/api/') && method !== 'GET' && requestOrigin && !originAllowed) {
      throw httpError('Cross-origin request rejected', 403);
    }

    if (path === '/health' && method === 'GET') {
      const dbOk = await repo.pool.query('select 1').then(() => true).catch(() => false);
      return sendJson(res, dbOk ? 200 : 503, { ok: dbOk, billingProbe: bill(STANDARD_VOICE_RATE_MILLI, 2) });
    }

    if (path.startsWith('/hooks/') === false && path !== '/freeswitch/xml' && !path.startsWith('/api/')) {
      const relative = ['/','/classic','/classic/','/ghost','/ghost/','/ghost/index.html'].includes(path)
        ? 'index.html' : decodeURIComponent(path.slice(1));
      const file = resolve(publicDir, relative);
      if (!file.startsWith(publicDir + sep) || !existsSync(file) || !statSync(file).isFile()) throw httpError('Not found', 404);
      return sendText(res, 200, readFileSync(file), MIME[extname(file)] || 'application/octet-stream');
    }

    if (path === '/api/config' && method === 'GET') {
      return sendJson(res, 200, {
        devAuth: config.devAuth,
        telegramBotUsername: config.telegramBotUsername,
        live: config.callProvider === 'freeswitch',
        coins: COIN_META,
        maxCallSeconds: config.maxCallSeconds,
        standardVoiceRateMilli: STANDARD_VOICE_RATE_MILLI,
        voiceBillingIncrementSeconds: 1,
        voiceMinimumBillableSeconds: 0,
        videoEnabled: Boolean(config.videoEnabled),
        videoHostUrl: config.videoHostUrl || null,
        videoCallMeterConfigured: Boolean(config.videoCallMeterToken && config.videoCallMeterToken !== config.videoAgentToken),
        currency: 'NXT'
      });
    }

    if (path === '/api/auth' && method === 'POST') {
      const body = await readBody(req);
      let identity;
      if (config.devAuth && !body.initData) {
        identity = { id: config.devTelegramId, name: config.devName, hash: null };
      } else {
        try { identity = telegramIdentity(body.initData, config.telegramBotToken); }
        catch (error) { throw httpError(error.message || 'Authentication failed', 401); }
        await repo.authReplay(identity.hash);
      }
      const user = await repo.bootstrapUser(identity);
      if (user.status === 'banned') throw httpError('Account banned by operator', 403);
      if (user.status === 'deleted') throw httpError('Account deleted by operator', 403);
      return sendJson(res, 200, { token: sessionToken(user, config.sessionSecret), user: publicUser(user) });
    }

    if (path === '/freeswitch/xml' && method === 'POST') {
      const credentials = basicAuth(req.headers.authorization || '');
      if (!config.freeswitch.xmlPassword || !credentials ||
          !safeEqual(credentials[0], config.freeswitch.xmlUsername) ||
          !safeEqual(credentials[1], config.freeswitch.xmlPassword)) throw httpError('Forbidden', 403);
      const body = await readBody(req, 262144);
      const params = body && typeof body === 'object' ? body : xmlParams(String(body));
      const section = params.section || '';
      logger.info?.(`freeswitch xml ${section || 'unknown'} ${params.user || params.username || ''}`.trim());
      if (section === 'directory') {
        const username = params.user || params.username || '';
        const credential = await repo.getSipCredential(username);
        const wrongPassword = params.pass && credential && !safeEqual(credential.password, params.pass);
        if (!credential || wrongPassword) {
          return sendText(res, 200, '<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>', 'text/xml');
        }
        return sendText(res, 200, provider.directoryXml({ username: credential.username, password: credential.password, name: credential.name }), 'text/xml');
      }
      if (section === 'dialplan') {
        return sendText(res, 200, provider.emptyDialplanXml ? provider.emptyDialplanXml() : '<document type="freeswitch/xml"><section name="dialplan"></section></document>', 'text/xml');
      }
      return sendText(res, 200, '<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>', 'text/xml');
    }

    if (path === '/hooks/nowpayments' && method === 'POST') {
      if (config.paymentsProvider !== 'nowpayments') throw httpError('Payment hook disabled', 403);
      const body = await readBody(req);
      if (!verifyIpn(body, req.headers['x-nowpayments-sig'], config.nowpayments.ipnSecret)) throw httpError('Invalid payment signature', 403);
      const order = (await repo.pool.query('select id from orders where provider_id=$1', [String(body.payment_id || '')])).rows[0];
      if (!order) return sendJson(res, 200, { ok: true, ignored: true });
      const updated = await syncOrderById(order.id, { force: true });
      return sendJson(res, 200, { ok: true, status: updated.status });
    }

    if (path === '/api/video/meter/connected-seconds' && method === 'POST') {
      const meterToken = config.videoCallMeterToken;
      if (!config.videoEnabled || !meterToken || meterToken === config.videoAgentToken ||
          !safeEqual((req.headers.authorization || '').replace(/^Bearer\s+/i,''), meterToken)) throw httpError('Forbidden', 403);
      const body = await readBody(req);
      if (!/^[a-f0-9-]{36}$/i.test(String(body.sessionId || ''))) throw httpError('Invalid session ID',400);
      return sendJson(res,200,repo.videoPublic(await repo.reportVideoCallSeconds(body.sessionId,body.connectedSeconds)));
    }

    if (path.startsWith('/api/video/agent/')) {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!config.videoEnabled || !config.videoAgentToken || !safeEqual(token, config.videoAgentToken)) throw httpError('Forbidden', 403);
      if (path === '/api/video/agent/claim' && method === 'POST') {
        const body = await readBody(req);
        const slot = String(body.slot || '').slice(0,40), host = String(body.host || '').slice(0,80);
        if (slot!=='slot-1' || host!==config.videoHostName || body.protocol!=='android-remote-v1') throw httpError('Updated Android agent required', 400);
        await repo.reapCloudSessions();
        const updated = (await repo.pool.query(`with candidate as (
          select id from video_sessions where state='allocating' and host is null and app=any($3::text[])
          order by created_at limit 1 for update skip locked
        ) update video_sessions v set state='booting',host=$1,slot=$2,claimed_at=now(),last_heartbeat_at=now(),updated_at=now()
        from candidate where v.id=candidate.id returning v.*`,[host,slot,CLOUD_APP_KEYS])).rows[0];
        if (!updated) return sendJson(res,200,{session:null});
        return sendJson(res,200,{session:{ id:updated.id, app:updated.app, stream_token:updated.stream_token, max_seconds:updated.max_seconds }});
      }
      if (path === '/api/video/agent/heartbeat' && method === 'POST') {
        const body = await readBody(req);
        if (!/^[a-f0-9-]{36}$/i.test(String(body.sessionId || '')) || body.host!==config.videoHostName || body.slot!=='slot-1') throw httpError('Invalid Android lease identity',400);
        await repo.reapCloudSessions();
        const session = (await repo.pool.query('select * from video_sessions where id=$1 and host=$2 and slot=$3',[body.sessionId,body.host,body.slot])).rows[0];
        if (!session) return sendJson(res,200,{session:{state:'failed',end_reason:'Lease not found'}});
        if (['ended','failed'].includes(session.state)) return sendJson(res,200,{session:repo.videoPublic(session)});
        if (['ended','failed'].includes(body.state)) return sendJson(res,200,{session:repo.videoPublic(await repo.settleVideoSessionById(session.id,body.state,String(body.reason || 'Android disconnected').slice(0,200)))});
        const nextState = session.state === 'ready' || body.state === 'ready' ? 'ready' : 'booting';
        const row = (await repo.pool.query(`update video_sessions set state=$2,
          started_at=case when $2='ready' then coalesce(started_at,now()) else started_at end,
          last_heartbeat_at=now(),updated_at=now() where id=$1 and state not in ('ended','failed') returning *`,[session.id,nextState])).rows[0];
        return sendJson(res,200,{session:repo.videoPublic(row || (await repo.pool.query('select * from video_sessions where id=$1',[session.id])).rows[0])});
      }
      throw httpError('Not found',404);
    }

    const user = await authenticate(req, url);
    const admin = isAdmin(user);

    if (path === '/api/me' && method === 'GET') {
      const data = await repo.me(user);
      return sendJson(res, 200, { ...data, user: { ...data.user, admin }, admin });
    }
    if (path === '/api/me/locked-caller-id' && method === 'POST') {
      const body = await readBody(req);
      const locked = await repo.setLockedCallerId(user, body.callerId === null || body.callerId === '' ? null : body.callerId);
      return sendJson(res, 200, { locked_caller_id: locked });
    }
    if (path === '/api/me/locked-destination' && method === 'POST') {
      const body = await readBody(req);
      const locked = await repo.setLockedDestination(user, body.destination === null || body.destination === '' ? null : body.destination);
      return sendJson(res, 200, { locked_destination: locked });
    }
    if (path === '/api/me/photo' && method === 'GET') {
      const photo = await telegramPhoto(user).catch(() => null);
      if (!photo) return sendJson(res, 404, { error: 'No profile photo' });
      res.writeHead(200, { 'Content-Type': photo.type, 'Content-Length': photo.body.length, 'Cache-Control': 'private, max-age=3600' });
      return res.end(photo.body);
    }
    if (path === '/api/video/gpu-status' && method === 'GET') return sendJson(res, 200, vast.publicStatus(user.id));
    if (path === '/api/cnam' && method === 'GET') {
      const raw = digitsOfCnam(url.searchParams.get('number') || '');
      let q10 = null;
      if (/^1\d{10}$/.test(raw)) q10 = raw.slice(1);
      else if (/^\d{10}$/.test(raw) && !raw.startsWith('1')) q10 = raw;
      if (!q10) return sendJson(res, 200, { supported: false, name: null });
      const entry = await lookupCnam(q10);
      return sendJson(res, 200, { supported: true, number: `+1${q10}`, name: entry.name, ok: entry.ok, error: entry.error || null });
    }
    if (path === '/api/rates' && method === 'GET') {
      return sendJson(res, 200, (await repo.pool.query('select prefix,label,milli_per_min from rates where enabled order by label')).rows);
    }
    if (path === '/api/voice/credentials' && method === 'POST') {
      return sendJson(res, 200, await repo.voiceCredentials(user));
    }
    if (path === '/api/quote' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, await repo.quote(user, body.destination));
    }
    if (path === '/api/scripts' && method === 'GET') {
      return sendJson(res, 200, await repo.listScriptJobs(user));
    }
    if (path === '/api/scripts/maximize' && method === 'POST') {
      const now = Date.now();
      const hits = (maximizeHits.get(user.id) || []).filter(t => now - t < 60000);
      if (hits.length >= 10) throw httpError('Slow down for a moment', 429);
      hits.push(now); maximizeHits.set(user.id, hits);
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) throw httpError('Add some text first', 400);
      if (text.length > 4000) throw httpError('Text is too long', 400);
      const expanded = await maximizeScriptField(config.scriptStudio, { field: body.field, text, pressure: body.pressure });
      return sendJson(res, 200, { text: expanded });
    }
    if (path === '/api/scripts/attachment' && method === 'POST') {
      const filename = String(url.searchParams.get('filename') || 'attachment.txt').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 160);
      const ext = (filename.split('.').pop() || '').toLowerCase();
      const buf = await readRawBody(req, 5 * 1024 * 1024);
      if (!buf.length) throw httpError('Attachment is empty', 400);
      let text = '';
      if (ext === 'pdf') {
        const dir = await mkdtemp(join(tmpdir(), 'dysco-attach-'));
        const file = join(dir, 'upload.pdf');
        try {
          await writeFile(file, buf);
          const { stdout } = await execFileAsync('pdftotext', ['-layout', file, '-'], { timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
          text = String(stdout || '');
        } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
      } else if (['txt','md','csv','json','log','rtf','xml'].includes(ext)) {
        text = buf.toString('utf8');
      } else {
        throw httpError('Unsupported attachment type (use txt, md, csv, json or pdf)', 415);
      }
      text = text.replace(/\u0000/g, '').trim().slice(0, 12000);
      if (!text) throw httpError('No readable text found in attachment', 422);
      return sendJson(res, 200, { name: filename, text });
    }
    if (path === '/api/scripts/generate' && method === 'POST') {
      const body = await readBody(req);
      const job = await repo.createScriptJob(user, body);
      if (job.duplicate) return sendJson(res, 200, await repo.getScriptJob(user, job.id));
      enqueueScriptWork(job);
      return sendJson(res, 201, { ...job, versions: [] });
    }
    const scriptThird = path.match(/^\/api\/scripts\/([\w-]+)\/third$/);
    if (scriptThird && method === 'POST') {
      const job = await repo.getScriptJob(user, scriptThird[1]);
      if (job.status !== 'ready') throw httpError('Script is not ready yet', 409);
      if ((job.versions || []).length >= 3) return sendJson(res, 200, { versions: job.versions });
      const body = await readBody(req).catch(() => ({}));
      const variant = await generateThirdVariant(config.scriptStudio, job, job.versions || [], String(body.feedback || '').slice(0, 2000));
      const versions = await repo.addThirdVariant(job.id, variant);
      return sendJson(res, 200, { versions });
    }
    const scriptSelect = path.match(/^\/api\/scripts\/([\w-]+)\/select$/);
    if (scriptSelect && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { versions: await repo.selectScriptVersion(user, scriptSelect[1], body.versionId) });
    }
    const scriptVersion = path.match(/^\/api\/scripts\/([\w-]+)\/versions\/([\w-]+)$/);
    if (scriptVersion && (method === 'PATCH' || method === 'POST')) {
      const body = await readBody(req);
      return sendJson(res, 200, await repo.saveScriptVersion(user, scriptVersion[1], scriptVersion[2], body.body));
    }
    const scriptTelegram = path.match(/^\/api\/scripts\/([\w-]+)\/telegram$/);
    if (scriptTelegram && method === 'POST') {
      if (!config.telegramBotToken) throw httpError('Telegram bot is not configured', 503);
      const body = await readBody(req);
      const job = await repo.getScriptJob(user, scriptTelegram[1]);
      const version = (job.versions || []).find(v => v.id === body.versionId) || (job.versions || []).find(v => v.selected) || (job.versions || [])[0];
      if (!version) throw httpError('Script version not found', 404);
      const text = String(body.body || version.body || '').trim();
      if (!text) throw httpError('Script body is empty', 400);
      if (text.length > 20000) throw httpError('Script too large for Telegram', 413);
      const form = new FormData();
      form.append('chat_id', String(user.telegram_id));
      form.append('caption', `Dysco script · ${version.title || 'Version ' + version.variant} · V${version.variant}`);
      form.append('document', new Blob([text], { type: 'text/plain' }), `dysco-script-${job.id.slice(0, 8)}-v${version.variant}.txt`);
      const upload = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendDocument`, { method: 'POST', body: form });
      const payload = await upload.json().catch(() => null);
      if (!upload.ok || payload?.ok === false) throw httpError(payload?.description || 'Telegram upload failed', 502);
      return sendJson(res, 200, { ok: true, telegram: true });
    }
    const scriptGet = path.match(/^\/api\/scripts\/([\w-]+)$/);
    if (scriptGet && method === 'GET') {
      return sendJson(res, 200, await repo.getScriptJob(user, scriptGet[1]));
    }
    if (path === '/api/calls' && method === 'GET') {
      return sendJson(res, 200, await repo.listCalls(user));
    }
    if (path === '/api/calls' && method === 'DELETE') {
      const cleared = await repo.clearCallHistory(user);
      for (const name of cleared.files || []) {
        try {
          const dir = resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data');
          const safe = String(name).replace(/[^A-Za-z0-9._-]/g, '');
          const file = resolve(dir, safe);
          if (file.startsWith(dir + sep) && existsSync(file)) unlinkSync(file);
        } catch {}
      }
      return sendJson(res, 200, { ok: true, deleted: cleared.deleted });
    }
    if (path === '/api/calls' && method === 'POST') {
      if (provider.eventsReady && !provider.eventsReady()) throw httpError('Voice service reconnecting. Try again shortly.', 503);
      const body = await readBody(req);
      const call = await repo.reserveCall(user, {
        callerId: body.callerId, destination: body.destination, voiceUsername: body.voiceUsername, idempotencyKey: body.idempotencyKey, maxSeconds: body.maxSeconds, scriptVersionId: body.scriptVersionId
      });
      if (!call.duplicate) onCallQueued?.();
      return sendJson(res, call.duplicate ? 200 : 201, { call: publicCall(call), duplicate: call.duplicate });
    }
    const callReceipt = path.match(/^\/api\/calls\/([\w-]+)\/receipt$/);
    if (callReceipt && method === 'POST') {
      const body = await readBody(req);
      const updated = await repo.updateCallReceipt(user, callReceipt[1], {
        cnamPreview: body.cnamPreview, signal: body.signal
      });
      return sendJson(res, 200, publicCall(updated));
    }
    const callEnd = path.match(/^\/api\/calls\/([\w-]+)\/end$/);
    if (callEnd && method === 'POST') {
      const result = await repo.requestEnd(user, callEnd[1]);
      if (result.action === 'none' || result.action === 'settled') return sendJson(res, 200, publicCall(result.call));
      if (config.callProvider === 'mock') {
        const seconds = result.call.started_at
          ? Math.min(result.call.max_seconds, Math.floor((Date.now() - new Date(result.call.started_at).getTime()) / 1000)) : 0;
        return sendJson(res, 200, publicCall(await repo.settleCall(result.call.id, seconds, 'User ended')));
      }
      try { await provider.hangup(result.call); }
      catch (error) { throw httpError(`Carrier hangup unconfirmed: ${error.message}`, 502); }
      return sendJson(res, 202, publicCall(result.call));
    }
    const callScript = path.match(/^\/api\/calls\/([\w-]+)\/script$/);
    if (callScript && method === 'GET') {
      return sendJson(res, 200, await repo.getCallScript(user, callScript[1]));
    }
    const callGet = path.match(/^\/api\/calls\/([\w-]+)$/);
    if (callGet && method === 'GET') {
      return sendJson(res, 200, publicCall(await repo.getCall(user, callGet[1])));
    }
    if (path === '/api/wallet' && method === 'GET') return sendJson(res, 200, await repo.wallet(user));
    if (path === '/api/packages' && method === 'GET') {
      return sendJson(res, 200, (await repo.pool.query('select * from packages where enabled order by usd_cents')).rows);
    }
    if (path === '/api/contacts' && method === 'GET') return sendJson(res, 200, await repo.listContacts(user));
    if (path === '/api/contacts' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 201, await repo.saveContact(user, body.name, body.number));
    }
    if (path === '/api/orders' && method === 'GET') return sendJson(res, 200, (await repo.listOrders(user)).map(publicOrder));
    if (path === '/api/orders' && method === 'POST') {
      const body = await readBody(req);
      if (!COINS.includes(body.coin)) throw httpError('Unsupported coin', 400);
      const order = await repo.createOrder(user, body.packageId, body.coin);
      let payment = null;
      try {
        payment = await paymentProvider.createPayment({
          amountUsd: order.usd_cents / 100, coin: order.coin, orderId: order.id,
          ipnUrl: config.nowpayments.ipnUrl, description: `Dysco Dialer ${order.package_id} calling credits`
        });
        // Never store/display mismatched or unverified deposit instructions.
        const validated = validatePaymentSnapshot(order, payment, { initial: true });
        payment = validated;
        const attached = await repo.attachOrderProvider(order.id, validated);
        if (validated.status === 'finished') {
          return sendJson(res, 201, publicOrder(await repo.creditOrder(order.id, validated)));
        }
        return sendJson(res, 201, publicOrder(attached));
      } catch (error) {
        await repo.failOrder(order.id, error.message, error.status === 409 ? null : payment);
        throw httpError(error.message, error.status || 502);
      }
    }
    const orderSync = path.match(/^\/api\/orders\/([\w-]+)\/sync$/);
    if (orderSync && method === 'POST') {
      await repo.getOrder(user, orderSync[1]);
      return sendJson(res, 200, publicOrder(await syncOrderById(orderSync[1])));
    }
    const orderGet = path.match(/^\/api\/orders\/([\w-]+)$/);
    if (orderGet && method === 'GET') return sendJson(res, 200, publicOrder(await repo.getOrder(user, orderGet[1])));
    if (orderGet && method === 'DELETE') return sendJson(res, 200, publicOrder(await repo.cancelOrder(user, orderGet[1])));

    if (path === '/api/recordings' && method === 'GET') {
      return sendJson(res, 200, await repo.listRecordings(user));
    }
    const recAudio = path.match(/^\/api\/recordings\/([\w-]+)\/audio$/);
    if (recAudio && method === 'GET') {
      const rec = await repo.getRecording(user, recAudio[1]);
      const safeName = rec.filename.replace(/[^A-Za-z0-9._-]/g, '');
      const file = resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data', safeName);
      if (!file.startsWith(resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data') + sep) || !existsSync(file)) throw httpError('Recording file not found', 404);
      const stat = statSync(file);
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size, 'Content-Disposition': `inline; filename="dysco-${safeName}"`, 'Cache-Control': 'private, no-store' });
      return createReadStream(file).pipe(res);
    }
    const recExport = path.match(/^\/api\/recordings\/([\w-]+)\/export$/);
    if (recExport && method === 'GET') {
      const rec = await repo.getRecording(user, recExport[1]);
      const dir = resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data');
      const safeName = rec.filename.replace(/[^A-Za-z0-9._-]/g, '');
      const file = resolve(dir, safeName);
      if (!file.startsWith(dir + sep) || !existsSync(file)) throw httpError('Recording file not found', 404);
      const stat = statSync(file);
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size, 'Content-Disposition': `attachment; filename="dysco-${safeName}"`, 'Cache-Control': 'private, no-store' });
      return createReadStream(file).pipe(res);
    }
    const recTelegram = path.match(/^\/api\/recordings\/([\w-]+)\/telegram$/);
    if (recTelegram && method === 'POST') {
      if (!config.telegramBotToken) throw httpError('Telegram bot is not configured', 503);
      const rec = await repo.getRecording(user, recTelegram[1]);
      const dir = resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data');
      const safeName = rec.filename.replace(/[^A-Za-z0-9._-]/g, '');
      const file = resolve(dir, safeName);
      if (!file.startsWith(dir + sep) || !existsSync(file)) throw httpError('Recording file not found', 404);
      const stat = statSync(file);
      if (stat.size > 45 * 1024 * 1024) throw httpError('Recording is too large for Telegram', 413);
      const caption = `Dysco recording · ${rec.destination || 'call'} · ${rec.seconds || rec.call_seconds || 0}s`;
      const tmp = await mkdtemp(join(tmpdir(), 'dysco-rec-'));
      const mp3 = join(tmp, 'recording.mp3');
      let playable = false;
      try {
        await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000',
          '-c:a', 'libmp3lame', '-b:a', '64k', mp3], { timeout: 120000 });
        playable = existsSync(mp3);
      } catch {}
      try {
        const form = new FormData();
        form.append('chat_id', String(user.telegram_id));
        form.append('caption', caption);
        if (playable) {
          form.append('title', `Dysco ${rec.destination || 'call'}`);
          form.append('performer', 'Dysco');
          form.append('audio', new Blob([readFileSync(mp3)], { type: 'audio/mpeg' }), `dysco-${safeName.replace(/\.wav$/i, '')}.mp3`);
        } else {
          form.append('document', new Blob([readFileSync(file)], { type: 'audio/wav' }), `dysco-${safeName}`);
        }
        const upload = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/${playable ? 'sendAudio' : 'sendDocument'}`, { method: 'POST', body: form });
        const payload = await upload.json().catch(() => null);
        if (!upload.ok || payload?.ok === false) throw httpError(payload?.description || 'Telegram upload failed', 502);
        return sendJson(res, 200, { ok: true, telegram: true, playable });
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (path === '/api/telegram/csv' && method === 'POST') {
      if (!config.telegramBotToken) throw httpError('Telegram bot is not configured', 503);
      const body = await readBody(req);
      const csv = String(body.csv || '');
      if (!csv || csv.length > 5 * 1024 * 1024) throw httpError('CSV is empty or too large', 413);
      const stamp = new Date().toISOString().slice(0, 10);
      const form = new FormData();
      form.append('chat_id', String(user.telegram_id));
      form.append('caption', 'Dysco call history · ' + stamp);
      form.append('document', new Blob([csv], { type: 'text/csv' }), `dysco-call-history-${stamp}.csv`);
      const upload = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendDocument`, { method: 'POST', body: form });
      const payload = await upload.json().catch(() => null);
      if (!upload.ok || payload?.ok === false) throw httpError(payload?.description || 'Telegram upload failed', 502);
      return sendJson(res, 200, { ok: true, telegram: true });
    }
    const recSave = path.match(/^\/api\/recordings\/([\w-]+)\/save$/);
    if (recSave && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, await repo.setRecordingSaved(user, recSave[1], body.saved !== false));
    }
    const recDelete = path.match(/^\/api\/recordings\/([\w-]+)$/);
    if (recDelete && method === 'DELETE') {
      const rec = await repo.deleteRecording(user, recDelete[1]);
      try {
        const dir = resolve(config.recordingsDir || '/var/lib/docker/volumes/freeswitch_recordings/_data');
        const safeName = rec.filename.replace(/[^A-Za-z0-9._-]/g, '');
        const file = resolve(dir, safeName);
        if (file.startsWith(dir + sep) && existsSync(file)) unlinkSync(file);
      } catch {}
      return sendJson(res, 200, { deleted: true });
    }

    if (path.startsWith('/api/video') && config.videoEnabled) {
      if (path === '/api/video/presets' && method === 'GET') return sendJson(res, 200, await repo.listVideoPresets());
      if (path === '/api/video/sessions' && method === 'GET') {
        await repo.reapCloudSessions();
        return sendJson(res, 200, await repo.listVideoSessions(user));
      }
      if (path === '/api/video/sessions' && method === 'POST') {
        const body = await readBody(req);
        if (!config.videoAgentToken || !secureHostUrl(config.videoHostUrl,config.dev)) throw httpError('Cloud Android host is not configured with a secure URL and agent token',503);
        if (!cloudAppAllowed(body.preset || body.app || 'telegram')) throw httpError('Unsupported cloud Android app',400);
        if (body.faceModelId || body.voiceModelId) throw httpError('Cloud Android uses authentic accounts and media only',400);
        await repo.reapCloudSessions();
        const session = await repo.allocateVideoSession(user,{ app:body.app || 'telegram',preset:body.preset || null });
        return sendJson(res,201,{...repo.videoPublic(session),host_url:config.videoHostUrl});
      }
      const videoSession = path.match(/^\/api\/video\/sessions\/([\w-]+)$/);
      if (videoSession && method === 'GET') {
        await repo.reapCloudSessions();
        const row=await repo.getVideoSession(user,videoSession[1]);
        return sendJson(res,200,{...repo.videoPublic(row),host_url:config.videoHostUrl || null});
      }
      const videoEnd = path.match(/^\/api\/video\/sessions\/([\w-]+)\/end$/);
      if (videoEnd && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, repo.videoPublic(await repo.endVideoSession(user, videoEnd[1], body.reason)));
      }
      throw httpError('Not found', 404);
    }

    if (path === '/api/vouchers/redeem' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, await repo.redeemVoucher(user, { code: body.code, idempotencyKey: body.idempotencyKey }));
    }

    if (path.startsWith('/api/admin')) {
      if (!admin) throw httpError('Forbidden', 403);
      if (path === '/api/admin' && method === 'GET') {
        return sendJson(res, 200, { ...(await repo.adminOverview()), services: { carrier: config.callProvider, payments: config.paymentsProvider, sipupConfigured: Boolean(sipupClient) } });
      }
      if (path === '/api/admin/users' && method === 'GET') {
        return sendJson(res, 200, await repo.adminListUsers({
          q: url.searchParams.get('q') || '',
          status: url.searchParams.get('status') || '',
          tier: url.searchParams.get('tier') || '',
          includeDeleted: url.searchParams.get('includeDeleted') === 'true' || url.searchParams.get('includeDeleted') === '1',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0
        }));
      }
      if (path === '/api/admin/users' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.adminCreateUser({ actorId: user.id, telegramId: body.telegramId, name: body.name, tier: body.tier || 'customer' }));
      }
      const adminUserAdjust = path.match(/^\/api\/admin\/users\/([\w-]+)\/adjust$/);
      if (adminUserAdjust && method === 'POST') {
        const body = await readBody(req);
        const deltaMilli = body.deltaMilli !== undefined ? Number(body.deltaMilli) : Math.round(Number(body.deltaDtk) * 100000);
        return sendJson(res, 200, await repo.adminAdjustBalance(adminUserAdjust[1], {
          actorId: user.id, deltaMilli, reason: body.reason, idempotencyKey: body.idempotencyKey
        }));
      }
      const adminUserGet = path.match(/^\/api\/admin\/users\/([\w-]+)$/);
      if (adminUserGet && method === 'GET') return sendJson(res, 200, await repo.adminUserDetail(adminUserGet[1]));
      if (adminUserGet && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await repo.adminUpdateUser(adminUserGet[1], {
          actorId: user.id, name: body.name, status: body.status, reason: body.reason, tier: body.tier
        }));
      }
      if (path === '/api/admin/vouchers' && method === 'GET') {
        return sendJson(res, 200, await repo.adminListVouchers({ status: url.searchParams.get('status') || '', limit: url.searchParams.get('limit') || 300 }));
      }
      if (path === '/api/admin/vouchers' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.adminCreateVoucher({
          actorId: user.id, amountDtk: body.amountDtk, note: body.note, expiresAt: body.expiresAt
        }));
      }
      const voucherRevoke = path.match(/^\/api\/admin\/vouchers\/([\w-]+)\/revoke$/);
      if (voucherRevoke && method === 'POST') {
        return sendJson(res, 200, await repo.adminRevokeVoucher(voucherRevoke[1], user.id));
      }
      if (path === '/api/admin/finance' && method === 'GET') return sendJson(res, 200, await repo.adminFinance());
      if (path === '/api/admin/audit' && method === 'GET') {
        return sendJson(res, 200, await repo.adminAudit({
          before: url.searchParams.get('before') || null,
          action: url.searchParams.get('action') || '',
          limit: url.searchParams.get('limit') || 50
        }));
      }
      if (path === '/api/admin/health' && method === 'GET') return sendJson(res, 200, await repo.adminHealth());
      if (path === '/api/admin/video/presets' && method === 'GET') return sendJson(res, 200, await repo.adminListVideoPresets());
      if (path === '/api/admin/video/presets' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.adminUpsertVideoPreset({ ...body, actorId: user.id }));
      }
      const adminPreset = path.match(/^\/api\/admin\/video\/presets\/([\w-]+)$/);
      if (adminPreset && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await repo.adminUpsertVideoPreset({ ...body, id: adminPreset[1], actorId: user.id }));
      }
      if (adminPreset && method === 'DELETE') return sendJson(res, 200, await repo.adminDeleteVideoPreset(adminPreset[1]));
      if (path === '/api/admin/video/sessions' && method === 'GET') return sendJson(res, 200, await repo.adminVideoSessions());
      if (path === '/api/admin/video/models' && method === 'GET') return sendJson(res, 200, await repo.adminVideoModels());
      if (path === '/api/admin/video/models' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.adminCreateVideoModel({
          actorId: user.id, label: body.label, sourceKind: body.sourceKind, ref: body.ref, tenantId: body.tenantId || null
        }));
      }
      if (path === '/api/admin/video/voices' && method === 'GET') return sendJson(res, 200, await repo.adminListVoiceModels());
      if (path === '/api/admin/video/voices' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.adminCreateVoiceModel({
          actorId: user.id, label: body.label, engine: body.engine, ref: body.ref, tenantId: body.tenantId || null
        }));
      }
      if (path === '/api/admin/vast' && method === 'GET') return sendJson(res, 200, await vast.status());
      if (path === '/api/admin/vast/action' && method === 'POST') {
        const body = await readBody(req);
        const action = String(body.action || '');
        if (action === 'on' || action === 'warmup') return sendJson(res, 200, await vast.start());
        if (action === 'off') {
          if(config.videoEnabled){await repo.reapCloudSessions();const active=(await repo.pool.query("select id from video_sessions where state in ('allocating','booting','pairing','ready','ending') limit 1")).rows[0];if(active)throw httpError('End active Android sessions before stopping the GPU',409);}
          return sendJson(res, 200, await vast.stop());
        }
        if (action === 'refresh') return sendJson(res, 200, await vast.status());
        if (action === 'send-code') return sendJson(res, 200, await vast.sendEmailCode());
        if (action === 'verify') return sendJson(res, 200, await vast.verifyCode({ code: body.code, methodType: body.methodType || 'email' }));
        if (action === 'config') return sendJson(res, 200, vast.setConfig({ autoStopMinutes: body.autoStopMinutes, userLimitMinutes: body.userLimitMinutes }));
        throw httpError('Unknown vast action', 400);
      }
      if (path === '/api/admin/settings' && method === 'GET') return sendJson(res, 200, await repo.getSettings());
      if (path === '/api/admin/settings' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await repo.adminUpdateSettings({
          actorId: user.id, maintenance: body.maintenance, gatewayState: body.gatewayState,
          capacityLimit: body.capacityLimit, pollSeconds: body.pollSeconds, reason: body.reason, version: body.version
        }));
      }
      if (path === '/api/admin/orders/archive' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await repo.adminArchiveOrders({ actorId: user.id, ids: body.ids, scope: body.scope || 'inactive' }));
      }
      const orderArchive = path.match(/^\/api\/admin\/orders\/([\w-]+)\/(archive|restore)$/);
      if (orderArchive && method === 'POST') {
        return sendJson(res, 200, await repo.adminSetOrderArchived(orderArchive[1], orderArchive[2] === 'archive', user.id));
      }
      const adminCallTerminate = path.match(/^\/api\/admin\/calls\/([\w-]+)\/terminate$/);
      if (adminCallTerminate && method === 'POST') {
        const body = await readBody(req);
        const result = await repo.adminRequestEnd(adminCallTerminate[1], user.id, body.reason || 'Admin terminated');
        if (result.action === 'none' || result.action === 'settled') return sendJson(res, 200, publicCall(result.call));
        if (config.callProvider === 'mock') {
          const seconds = result.call.started_at
            ? Math.min(result.call.max_seconds, Math.floor((Date.now() - new Date(result.call.started_at).getTime()) / 1000)) : 0;
          return sendJson(res, 200, publicCall(await repo.settleCall(result.call.id, seconds, body.reason || 'Admin terminated')));
        }
        try { await provider.hangup(result.call); }
        catch (error) { throw httpError(`Carrier hangup unconfirmed: ${error.message}`, 502); }
        return sendJson(res, 202, publicCall(result.call));
      }
      if (path === '/api/admin/rates' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await repo.adminSetRate(body));
      }
      const provision = path.match(/^\/api\/admin\/carrier\/([\w-]+)\/provision$/);
      if (provision && method === 'POST') {
        const body = await readBody(req);
        const device = (await repo.pool.query('select * from carrier_devices where id=$1', [provision[1]])).rows[0];
        if (!device) throw httpError('Carrier line not found', 404);
        const busy = (await repo.pool.query(
          `select count(*)::int n from gateway_leases where carrier_device_id=$1 and released_at is null and expires_at>now()`, [device.id]
        )).rows[0].n;
        if (body.callerId && busy > 0) throw httpError('Line is busy; wait before changing its provisioned caller ID', 409);
        let callerId = null;
        if (body.callerId) {
          callerId = normalizeNumber(body.callerId).replace(/^\+/, '');
        }
        if (body.callerId && device.provider === 'sipup') {
          if (!sipupClient) throw httpError('SIPUP API key not configured', 409);
          await sipupClient.updateDeviceCallerId(device.provider_device_id, callerId, body.description || '');
        }
        let tenantId = null;
        if (body.tenantId !== undefined) {
          if (body.tenantId === null || body.tenantId === '') tenantId = null;
          else {
            const tenant = (await repo.pool.query('select id from tenants where id=$1', [body.tenantId])).rows[0];
            if (!tenant) throw httpError('Tenant not found', 404);
            tenantId = tenant.id;
          }
        }
        const updated = await repo.updateDevice(device.id, {
          provisionedCallerId: body.callerId ? normalizeNumber(body.callerId) : null,
          description: body.description,
          maxConcurrent: body.maxConcurrent === undefined ? null : Number(body.maxConcurrent),
          enabled: body.enabled === undefined ? null : Boolean(body.enabled),
          tenantId
        });
        return sendJson(res, 200, updated);
      }
      const resolve = path.match(/^\/api\/admin\/calls\/([\w-]+)\/resolve$/);
      if (resolve && method === 'POST') {
        const body = await readBody(req);
        if (!Number.isInteger(body.seconds) || body.seconds < 0) throw httpError('seconds must be a non-negative integer', 400);
        return sendJson(res, 200, publicCall(await repo.resolveReview(resolve[1], body.seconds)));
      }
      if (path === '/api/admin/cdr/sync' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await syncCdr(Number(body.days || 1)));
      }
      if (path === '/api/admin/carrier/health' && method === 'POST') {
        const devices = await repo.listDevices();
        for (const device of devices) {
          if (device.provider === 'sipup' && device.enabled && provider.gatewayRegistered) {
            const registered = await provider.gatewayRegistered(device.gateway_name);
            await repo.setDeviceHealth(device.gateway_name, { healthy: registered, registered });
          }
        }
        return sendJson(res, 200, { devices: await repo.listDevices() });
      }
    }

    throw httpError('Not found', 404);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', config.origin);
      await route(req, res, url);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : error.code === '23505' ? 409 : 400;
      if (status >= 500) logger.error?.('request error', error.message);
      if (!res.headersSent) {
        const message = status >= 500 ? 'Service temporarily unavailable' : error.code === '23505' ? 'Request already exists' : error.code === '23514' ? 'Invalid request' : error.message;
        sendJson(res, status, { error: message || 'Request failed' });
      } else if (!res.writableEnded) res.end();
    }
  });

  const vastIdleTask = scheduleMaintenance(30000, async () => {
    if (config.videoEnabled) {
      await repo.reapCloudSessions();
      const active = (await repo.pool.query("select id from video_sessions where state in ('allocating','booting','pairing','ready','ending') limit 1")).rows[0];
      if (active) { vast.touch(); return; }
    }
    await vast.checkIdle();
  }, error => logger.error?.('Android maintenance:',error.message));
  const stopMaintenance = () => vastIdleTask.stop();
  server.once('close', stopMaintenance);
  return { server, syncOrderById, syncCdr, isAdmin, publicUser, publicOrder, stopMaintenance };
}
