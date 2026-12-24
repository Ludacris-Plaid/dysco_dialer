import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const uuid = () => randomUUID();
export const nowIso = () => new Date().toISOString();
export const COINS = ['btc', 'ltc', 'usdttrc20', 'eth', 'sol', 'trx'];
export const COIN_META = {
  btc: { name: 'Bitcoin', network: 'Bitcoin', symbol: 'BTC' },
  ltc: { name: 'Litecoin', network: 'Litecoin', symbol: 'LTC' },
  usdttrc20: { name: 'Tether USD', network: 'TRON TRC-20', symbol: 'USDT' },
  eth: { name: 'Ethereum', network: 'Ethereum', symbol: 'ETH' },
  sol: { name: 'Solana', network: 'Solana', symbol: 'SOL' },
  trx: { name: 'TRON', network: 'TRON', symbol: 'TRX' }
};

export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
export const hmac = (alg, key, data, enc = 'hex') => createHmac(alg, key).update(data).digest(enc);
export const sha256 = data => createHash('sha256').update(data).digest('hex');

export const sorted = x => Array.isArray(x)
  ? x.map(sorted)
  : x && typeof x === 'object'
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])]))
    : x;

export const verifyIpn = (body, sig, key) =>
  Boolean(key) && safeEqual(hmac('sha512', key, JSON.stringify(sorted(body))), sig || '');

function fresh(date, now) {
  const n = Number(date);
  return Number.isInteger(n) && n <= now + 30 && n >= now - 300;
}

export function telegramIdentity(raw, botToken, now = Math.floor(Date.now() / 1000)) {
  if (!raw || !botToken) throw new Error('Telegram authorization required');
  const p = new URLSearchParams(raw);
  if (new Set(p.keys()).size !== [...p.keys()].length) throw new Error('Duplicate auth fields');
  const hash = p.get('hash');
  p.delete('hash');
  const data = [...p].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  if (!hash || !safeEqual(hmac('sha256', secret, data), hash) || !fresh(p.get('auth_date'), now)) {
    throw new Error('Invalid Telegram authorization');
  }
  const user = JSON.parse(p.get('user') || 'null');
  if (!user || !/^\d+$/.test(String(user.id))) throw new Error('Invalid Telegram identity');
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Telegram user';
  return {
    id: String(user.id),
    name: String(name).slice(0, 100),
    username: user.username ? String(user.username).slice(0, 64) : null,
    auth_date: Number(p.get('auth_date')),
    hash
  };
}

export function normalizeNumber(n) {
  const s = String(n || '').replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(s)) throw Error('Enter an international number with + and country code');
  return s;
}

export function normalizeCallerId(value) {
  const raw = String(value || '').trim();
  const plus = raw.startsWith('+');
  const digits = raw.replace(/[\s().+-]/g, '');
  if (!/^\d{3,32}$/.test(digits)) throw Error('Caller ID must contain 3 to 32 digits');
  return `${plus ? '+' : ''}${digits}`;
}

export const NXT_USD_MICROS = 10000; // Package pricing: 1 NXT = USD 0.01.
export const minRetailMilliPerMin = (providerCostMicrosPerMin, multiplier = 3) =>
  Math.ceil(Math.max(0, Number(providerCostMicrosPerMin) || 0) * multiplier / (NXT_USD_MICROS / 1000));

export const bill = (rateMilliPerMin, seconds) =>
  seconds > 0 ? Math.ceil(rateMilliPerMin * Math.max(60, seconds) / 60) : 0;
export const maxSeconds = (rateMilliPerMin, availableMilli, cap = 600) => {
  if (rateMilliPerMin <= 0 || availableMilli < rateMilliPerMin) return 0;
  return Math.max(60, Math.min(cap, Math.floor(availableMilli * 60 / rateMilliPerMin)));
};
export const providerCostMicros = (microsPerMin, seconds) =>
  Math.round(microsPerMin * Math.max(0, seconds) / 60);

export function sessionToken(user, secret, ttlSeconds = 7200, surface = 'telegram') {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    uid: user.id,
    sv: user.session_version || 1,
    surface,
    iat: now,
    exp: now + ttlSeconds,
    nonce: uuid()
  })).toString('base64url');
  return `${payload}.${hmac('sha256', secret, payload, 'base64url')}`;
}

export function verifySessionToken(token, secret) {
  const [payload, sig, ...rest] = String(token || '').split('.');
  if (!payload || !sig || rest.length) throw new Error('Unauthorized');
  if (!safeEqual(hmac('sha256', secret, payload, 'base64url'), sig)) throw new Error('Unauthorized');
  let value;
  try { value = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { throw new Error('Unauthorized'); }
  const now = Math.floor(Date.now() / 1000);
  if (!value || !value.uid || !Number.isInteger(value.exp) || value.exp <= now) throw new Error('Session expired');
  return value;
}

function canonicalDecimal(value) {
  const s = String(value ?? '').trim();
  if (!/^(?:\d+)(?:\.\d+)?$/.test(s)) throw new Error('Invalid decimal value');
  const [whole, fraction = ''] = s.split('.');
  const integer = whole.replace(/^0+(?=\d)/, '');
  const frac = fraction.replace(/0+$/, '');
  return frac ? `${integer}.${frac}` : integer;
}

export function compareDecimal(a, b) {
  const x = canonicalDecimal(a).split('.');
  const y = canonicalDecimal(b).split('.');
  if (x[0].length !== y[0].length) return x[0].length < y[0].length ? -1 : 1;
  if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1;
  const digits = Math.max((x[1] || '').length, (y[1] || '').length);
  const xf = (x[1] || '').padEnd(digits, '0');
  const yf = (y[1] || '').padEnd(digits, '0');
  return xf === yf ? 0 : xf < yf ? -1 : 1;
}

export function centsToDecimal(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error('Invalid cents');
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export function decimalToCents(value) {
  const c = canonicalDecimal(value).split('.');
  const frac = (c[1] || '').padEnd(3, '0');
  if (frac[2] !== '0') throw new Error('Amount has sub-cent precision');
  return Number(c[0]) * 100 + Number(frac.slice(0, 2));
}

export function redactNumber(number) {
  const s = String(number || '');
  return s.length > 6 ? `${s.slice(0, 3)}${'•'.repeat(Math.max(2, s.length - 5))}${s.slice(-2)}` : s;
}

export function xmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}
