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
  COINS, COIN_META, centsToDecimal, compareDecimal, normalizeNumber, safeEqual, telegramIdentity,
  verifyIpn, verifySessionToken, sessionToken, uuid, bill
} from './core.mjs';
import { publicCall, httpError } from './repository.mjs';
import { createVastManager } from './vast.mjs';

const publicDir = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json'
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
    try { return JSON.parse(raw); } catch { throw httpError('Invalid JSON body', 400); }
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

export function createApp({ config, repo, provider, paymentProvider, sipupClient = null, logger = console }) {
  const isAdmin = user => Boolean(config.ownerTelegramId)
    ? String(user.telegram_id) === String(config.ownerTelegramId)
    : Boolean(config.dev && config.devAuth);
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
    const raw = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || (url?.searchParams?.get('token') || '');
    if (!raw) throw httpError('Unauthorized', 401);
    let session;
    try { session = verifySessionToken(raw, config.sessionSecret); } catch (error) { throw httpError(error.message || 'Unauthorized', 401); }
    const user = await repo.getSessionUser(session.uid);
    if (Number(session.sv) !== Number(user.session_version)) throw httpError('Session revoked', 401);
    if (user.status === 'banned') throw httpError('Account banned by operator', 403);
    if (user.status === 'deleted') throw httpError('Account deleted by operator', 403);
    return user;
  }

  async function validatePayment(order, payment) {
    if (!payment.providerId || String(payment.providerId) !== String(order.provider_id)) throw httpError('Payment ID mismatch', 409);
    if (String(payment.orderId || '') !== String(order.id)) throw httpError('Payment order mismatch', 409);
    if (String(payment.payCurrency || '').toLowerCase() !== order.coin) throw httpError('Payment asset mismatch', 409);
    if (String(payment.priceCurrency || '').toLowerCase() !== 'usd') throw httpError('Payment fiat currency mismatch', 409);
    if (!payment.priceAmount || compareDecimal(payment.priceAmount, centsToDecimal(order.usd_cents)) !== 0) throw httpError('Payment price mismatch', 409);
    if (payment.status === 'finished') {
      if (!payment.payAmount || !payment.actuallyPaid) throw httpError('Payment amount missing', 409);
      if (compareDecimal(payment.actuallyPaid, payment.payAmount) < 0) {
        return { ...payment, status: 'partially_paid' };
      }
    }
    return payment;
  }

  async function syncOrderById(orderId, { force = false } = {}) {
    const order = await repo.getOrderById(orderId);
    if (order.credited_at) return order;
    if (!order.provider_id) throw httpError('Payment provider has not created this order yet', 409);
    if (!force && order.last_checked_at && Date.now() - new Date(order.last_checked_at).getTime() < config.paymentPollMinMs) return order;
    const payment = await paymentProvider.getPayment(order.provider_id);
    const validated = await validatePayment(order, payment);
    if (validated.status === 'finished') return repo.creditOrder(order.id, validated);
    return repo.updateOrderStatus(order.id, validated);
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
    if (path.startsWith('/api/') && requestOrigin && originAllowed) {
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
      return sendJson(res, 200, { ok: dbOk, billingProbe: bill(100000, 2) });
    }

    if (path.startsWith('/hooks/') === false && path !== '/freeswitch/xml' && !path.startsWith('/api/')) {
      let relative;
      if (path === '/') relative = config.uiVariant === 'classic' ? 'index.html' : 'ghost/index.html';
      else if (path === '/ghost' || path === '/ghost/') relative = 'ghost/index.html';
      else if (path === '/classic' || path === '/classic/') relative = 'index.html';
      else relative = decodeURIComponent(path.slice(1));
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
        videoEnabled: Boolean(config.videoEnabled),
        videoHostUrl: config.videoHostUrl || null,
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

    if (path.startsWith('/api/video/agent/') && config.videoAgentToken) {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(token, config.videoAgentToken)) throw httpError('Forbidden', 403);
      if (path === '/api/video/agent/claim' && method === 'POST') {
        const body = await readBody(req);
        const slot = String(body.slot || '').slice(0, 40);
        const host = String(body.host || '').slice(0, 80);
        const candidate = (await repo.pool.query(
          `select * from video_sessions where state='allocating' and host is null order by created_at limit 1`
        )).rows[0];
        if (!candidate) return sendJson(res, 200, { session: null });
        const updated = (await repo.pool.query(
          `update video_sessions set state='booting', host=$2, slot=$3, started_at=coalesce(started_at,now()), updated_at=now()
           where id=$1 returning *`, [candidate.id, host, slot]
        )).rows[0];
        const voice = updated.voice_model_id
          ? (await repo.pool.query('select ref,engine,normalized_path,storage_path,duration_ms,meta from voice_models where id=$1', [updated.voice_model_id])).rows[0]
          : null;
        const face = updated.face_model_id
          ? (await repo.pool.query('select id,label,ref,storage_path,mime,source_kind from video_face_models where id=$1', [updated.face_model_id])).rows[0]
          : null;
        let preset = null;
        if (updated.preset_id) {
          preset = (await repo.pool.query(
            'select key,label,category,mode,package,alt_packages,activity,url,camera,kyc_steps from video_app_presets where id=$1',
            [updated.preset_id]
          )).rows[0] || null;
        }
        if (!preset) {
          preset = (await repo.pool.query(
            'select key,label,category,mode,package,alt_packages,activity,url,camera,kyc_steps from video_app_presets where key=$1',
            [updated.app]
          )).rows[0] || null;
        }
        return sendJson(res, 200, { session: {
          ...repo.videoPublic(updated), tenant_id: updated.tenant_id,
          voice_ref: voice?.normalized_path || voice?.ref || null,
          voice_engine: voice?.engine || null,
          voice_pitch_hz: Number(voice?.meta?.pitch_hz) || null,
          face_asset: face?.storage_path ? { id: face.id, label: face.label, path: face.storage_path, mime: face.mime || 'image/jpeg' } : null,
          face_ref: face && !face.storage_path ? (face.ref || null) : null,
          preset: preset || null
        } });
      }
      if (path === '/api/video/agent/heartbeat' && method === 'POST') {
        const body = await readBody(req);
        const session = (await repo.pool.query('select * from video_sessions where id=$1', [body.sessionId])).rows[0];
        if (!session) return sendJson(res, 200, { ok: true, ignored: true });
        if (['ended', 'failed'].includes(session.state)) return sendJson(res, 200, { session: repo.videoPublic(session) });
        if (body.state === 'ended' || body.state === 'failed') {
          const ended = await repo.settleVideoSessionById(session.id, body.state, body.reason || 'agent released');
          return sendJson(res, 200, { session: repo.videoPublic(ended) });
        }
        // enforce max duration server-side; agent sees ended state and wipes the slot
        if (session.started_at && !['ending'].includes(session.state)) {
          const elapsed = (Date.now() - new Date(session.started_at).getTime()) / 1000;
          if (elapsed >= Number(session.max_seconds || 0)) {
            const ended = await repo.settleVideoSessionById(session.id, 'ended', 'Session limit reached');
            return sendJson(res, 200, { session: repo.videoPublic(ended) });
          }
        }
        const nextState = ['booting', 'pairing', 'ready', 'ending'].includes(body.state) ? body.state : session.state;
        const updated = (await repo.pool.query(
          `update video_sessions set state=$2, paired_account=coalesce($3,paired_account), last_heartbeat_at=now(), updated_at=now()
           where id=$1 and state not in ('ended','failed') returning *`,
          [session.id, nextState, body.pairedAccount || null]
        )).rows[0];
        if (!updated) {
          const current = (await repo.pool.query('select * from video_sessions where id=$1', [session.id])).rows[0];
          return sendJson(res, 200, { session: repo.videoPublic(current) });
        }
        return sendJson(res, 200, { session: repo.videoPublic(updated) });
      }
      throw httpError('Not found', 404);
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
    if (path === '/api/calls' && method === 'GET') {
      return sendJson(res, 200, await repo.listCalls(user));
    }
    if (path === '/api/calls' && method === 'POST') {
      const body = await readBody(req);
      const call = await repo.reserveCall(user, {
        callerId: body.callerId, destination: body.destination, idempotencyKey: body.idempotencyKey
      });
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
        if (!payment.providerId || !payment.address || !payment.payAmount) throw httpError('Payment provider returned incomplete instructions', 502);
        return sendJson(res, 201, publicOrder(await repo.attachOrderProvider(order.id, payment)));
      } catch (error) {
        await repo.failOrder(order.id, error.message, payment);
        throw httpError(error.message, error.status || 502);
      }
    }
    const orderSync = path.match(/^\/api\/orders\/([\w-]+)\/sync$/);
    if (orderSync && method === 'POST') {
      await repo.getOrder(user, orderSync[1]);
      return sendJson(res, 200, publicOrder(await syncOrderById(orderSync[1], { force: true })));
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
      if (path === '/api/video/preview' && method === 'POST') {
        const body = await readBody(req);
        if (!config.faceEngineUrl) throw httpError('Face engine is not configured', 503);
        if (vast.isOn() && vast.remainingSeconds(user.id) < 10) throw httpError(`Daily GPU trial limit reached (${vast.publicStatus(user.id).userLimitMinutes} min). Try again tomorrow.`, 429);
        const row = (await repo.pool.query(
          'select id,label,storage_path,mime from video_face_models where id=$1 and enabled and (tenant_id is null or tenant_id=$2)',
          [String(body.faceModelId || ''), user.tenant_id]
        )).rows[0];
        if (!row) throw httpError('Face model not found', 404);
        if (!row.storage_path || !existsSync(row.storage_path)) throw httpError('Face image file not available; upload an image in Video Studio first', 400);
        const imageBase64 = readFileSync(row.storage_path).toString('base64');
        let engineRes;
        try {
          engineRes = await fetch(`${config.faceEngineUrl}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageBase64, mime: row.mime || 'image/jpeg' })
          });
        } catch { throw httpError('Face engine offline', 503); }
        const data = await engineRes.json().catch(() => ({}));
        if (!engineRes.ok || !data.previewId) throw httpError(data.error || 'Face preview failed', 502);
        if (vast.isOn()) { vast.touch(); vast.addUsage(user.id, 20); }
        return sendJson(res, 200, { previewId: data.previewId, size: data.size || [480, 640], gpu: vast.publicStatus(user.id) });
      }
      const previewStream = path.match(/^\/api\/video\/preview\/([\w]+)\/stream$/);
      if (previewStream && method === 'GET') {
        if (!config.faceEngineUrl) throw httpError('Face engine is not configured', 503);
        const ac = new AbortController();
        req.on('close', () => ac.abort());
        let upstream;
        try { upstream = await fetch(`${config.faceEngineUrl}/preview/${previewStream[1]}/stream`, { signal: ac.signal }); }
        catch { throw httpError('Face engine offline', 503); }
        if (!upstream.ok || !upstream.body) throw httpError('Preview not found', 404);
        res.writeHead(200, {
          'Content-Type': upstream.headers.get('content-type') || 'multipart/x-mixed-replace; boundary=frame',
          'Cache-Control': 'no-store, no-cache', 'Connection': 'keep-alive'
        });
        Readable.fromWeb(upstream.body).on('error', () => { try { res.end(); } catch {} }).pipe(res);
        return;
      }
      const previewStop = path.match(/^\/api\/video\/preview\/([\w]+)\/stop$/);
      if (previewStop && method === 'POST') {
        if (config.faceEngineUrl) {
          await fetch(`${config.faceEngineUrl}/preview/stop`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ previewId: previewStop[1] })
          }).catch(() => {});
        }
        return sendJson(res, 200, { ok: true });
      }
      if (path === '/api/video/models/upload' && method === 'POST') {
        const up = await readUpload(req, url, MAX_IMAGE_BYTES);
        const sniff = sniffImage(up.buf);
        if (!sniff) throw httpError('Upload a JPEG, PNG or WebP image (max 8 MB)', 400);
        const dir = tenantMediaDir(user.tenant_id, 'faces');
        const fileId = uuid();
        const filePath = join(dir, `${fileId}${sniff.ext}`);
        writeFileSync(filePath, up.buf);
        try {
          const label = (up.label && up.label !== 'upload' ? up.label : up.filename || 'Face upload').replace(/\.[^.]+$/, '').slice(0, 80) || 'Face upload';
          const model = await repo.createFaceUpload(user, {
            label, filename: up.filename || `${fileId}${sniff.ext}`, mime: sniff.mime, bytes: up.buf.length,
            storagePath: filePath, meta: { source: 'upload' }
          });
          return sendJson(res, 201, model);
        } catch (error) { try { unlinkSync(filePath); } catch {} throw error; }
      }
      if (path === '/api/video/voices/upload' && method === 'POST') {
        const up = await readUpload(req, url, MAX_AUDIO_BYTES);
        if (!up.buf || up.buf.length < 64) throw httpError('Upload an audio sample (wav, mp3, m4a, ogg, webm; max 40 MB)', 400);
        const tmpDir = await mkdtemp(join(tmpdir(), 'dysco-voice-'));
        const dir = tenantMediaDir(user.tenant_id, 'voices');
        const fileId = uuid();
        const outPath = join(dir, `${fileId}.wav`);
        try {
          const rawExt = extname(up.filename || '').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin';
          const rawPath = join(tmpDir, `input${rawExt}`);
          await writeFile(rawPath, up.buf);
          const info = await normalizeAudio(rawPath, outPath).catch(error => {
            logger.error?.('voice normalize failed', error.message);
            throw httpError('Audio normalize failed; upload a valid audio sample', 400);
          });
          const size = existsSync(outPath) ? statSync(outPath).size : 0;
          if (size < 200) throw httpError('Audio normalize produced an empty file', 400);
          const label = (up.label && up.label !== 'upload' ? up.label : up.filename || 'Voice upload').replace(/\.[^.]+$/, '').slice(0, 80) || 'Voice upload';
          const model = await repo.createVoiceUpload(user, {
            label, filename: up.filename || `${fileId}.wav`, mime: 'audio/wav', bytes: size,
            storagePath: outPath, normalizedPath: outPath, durationMs: info.durationMs, ref: outPath,
            meta: { source_mime: up.mime || '', source_bytes: up.buf.length, pitch_hz: info.pitchHz || null }
          });
          return sendJson(res, 201, model);
        } catch (error) {
          try { unlinkSync(outPath); } catch {}
          throw error;
        } finally { rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
      }
      const videoModelFile = path.match(/^\/api\/video\/models\/([\w-]+)\/file$/);
      if (videoModelFile && method === 'GET') {
        const row = (await repo.pool.query(
          'select storage_path,mime from video_face_models where id=$1 and (tenant_id is null or tenant_id=$2)',
          [videoModelFile[1], user.tenant_id]
        )).rows[0];
        if (!row?.storage_path || !existsSync(row.storage_path)) throw httpError('Image not found', 404);
        const stat = statSync(row.storage_path);
        res.writeHead(200, { 'Content-Type': row.mime || 'image/jpeg', 'Content-Length': stat.size, 'Cache-Control': 'private, max-age=300' });
        return createReadStream(row.storage_path).pipe(res);
      }
      const videoModelOne = path.match(/^\/api\/video\/models\/([\w-]+)$/);
      if (videoModelOne && method === 'DELETE') {
        const row = await repo.deleteFaceModel(user, videoModelOne[1]);
        if (row.storage_path) { try { unlinkSync(row.storage_path); } catch {} }
        return sendJson(res, 200, { deleted: true });
      }
      const voiceFile = path.match(/^\/api\/video\/voices\/([\w-]+)\/file$/);
      if (voiceFile && method === 'GET') {
        const row = (await repo.pool.query(
          'select storage_path,normalized_path,mime from voice_models where id=$1 and (tenant_id is null or tenant_id=$2)',
          [voiceFile[1], user.tenant_id]
        )).rows[0];
        const file = row?.normalized_path || row?.storage_path;
        if (!file || !existsSync(file)) throw httpError('Voice sample not found', 404);
        const stat = statSync(file);
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size, 'Cache-Control': 'private, max-age=300' });
        return createReadStream(file).pipe(res);
      }
      const voiceOne = path.match(/^\/api\/video\/voices\/([\w-]+)$/);
      if (voiceOne && method === 'DELETE') {
        const row = await repo.deleteVoiceModel(user, voiceOne[1]);
        for (const p of new Set([row.storage_path, row.normalized_path].filter(Boolean))) { try { unlinkSync(p); } catch {} }
        return sendJson(res, 200, { deleted: true });
      }
      if (path === '/api/video/models' && method === 'GET') {
        return sendJson(res, 200, await repo.listFaceModels(user));
      }
      if (path === '/api/video/models' && method === 'POST') {
        const body = await readBody(req);
        const model = await repo.createFaceModel(user, { label: body.label, sourceKind: body.sourceKind, ref: body.ref });
        return sendJson(res, 201, model);
      }
      if (path === '/api/video/voices' && method === 'GET') return sendJson(res, 200, await repo.listVoiceModels(user));
      if (path === '/api/video/voices' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 201, await repo.createVoiceModel(user, { label: body.label, engine: body.engine, ref: body.ref }));
      }
      if (path === '/api/video/sessions' && method === 'GET') {
        return sendJson(res, 200, await repo.listVideoSessions(user));
      }
      if (path === '/api/video/sessions' && method === 'POST') {
        const body = await readBody(req);
        if (vast.isOn() && vast.remainingSeconds(user.id) < 60) throw httpError(`Daily GPU trial limit reached (${vast.publicStatus(user.id).userLimitMinutes} min). Try again tomorrow.`, 429);
        const session = await repo.allocateVideoSession(user, { app: body.app || 'telegram', preset: body.preset || null, faceModelId: body.faceModelId || null, voiceModelId: body.voiceModelId || null });
        if (vast.isOn()) { vast.touch(); vast.addUsage(user.id, 60); }
        return sendJson(res, 201, { ...repo.videoPublic(session), host_url: config.videoHostUrl || null });
      }
      const videoSession = path.match(/^\/api\/video\/sessions\/([\w-]+)$/);
      if (videoSession && method === 'GET') {
        const row = await repo.getVideoSession(user, videoSession[1]);
        return sendJson(res, 200, { ...repo.videoPublic(row), host_url: config.videoHostUrl || null });
      }
      if (videoSession && method === 'POST') {
        const body = await readBody(req);
        const row = await repo.updateVideoSession(user, videoSession[1], {
          state: body.state, faceLabel: body.faceLabel, faceModelId: body.faceModelId || null,
          voiceModelId: body.voiceModelId || null, voiceLabel: body.voiceLabel || null,
          pairedAccount: body.pairedAccount, host: body.host, slot: body.slot,
          endReason: body.endReason, error: body.error
        });
        return sendJson(res, 200, repo.videoPublic(row));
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
        if (action === 'off') return sendJson(res, 200, await vast.stop());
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

  const vastIdleTimer = setInterval(() => { vast.checkIdle().catch(() => {}); }, 30000);
  vastIdleTimer.unref?.();
  return { server, syncOrderById, syncCdr, isAdmin, publicUser, publicOrder };
}
