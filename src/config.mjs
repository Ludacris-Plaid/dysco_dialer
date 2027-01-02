import { relayConfig, mediaAddress } from './voice/network.mjs';
import { secureHostUrl } from './cloud-android.mjs';
const bool = (value, fallback = false) => value === undefined ? fallback : /^(1|true|yes)$/i.test(String(value));
const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] }
];
function parseIceServers(value) {
  if (!value) return DEFAULT_ICE_SERVERS;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) throw Error();
    if (!parsed.length) return DEFAULT_ICE_SERVERS;
    for (const server of parsed) {
      const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls;
      if (!Array.isArray(urls) || !urls.length || urls.some(url => typeof url !== 'string' || !/^(stun|stuns|turn|turns):[^\s]+$/i.test(url))) throw Error();
      if (urls.some(url => /^turns?:/i.test(url)) && (!server.username || !server.credential)) throw Error();
    }
    return parsed;
  } catch { throw Error('ICE_SERVERS_JSON must contain valid STUN/TURN entries and TURN credentials'); }
}

function required(value, name, errors) {
  if (!value) errors.push(`${name} is required`);
}

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const production = nodeEnv === 'production';
  const dev = !production;
  const port = Number(env.PORT || 8787);
  const origin = (env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`).replace(/\/$/, '');
  const callProvider = env.CALL_PROVIDER || (env.FREESWITCH_ESL_PASSWORD ? 'freeswitch' : dev ? 'mock' : '');
  const paymentsProvider = env.PAYMENTS_PROVIDER || (env.NOWPAYMENTS_API_KEY && env.NOWPAYMENTS_IPN_SECRET ? 'nowpayments' : dev ? 'mock' : '');
  const maxCallSeconds = Number(env.MAX_CALL_SECONDS || 600);
  const config = {
    nodeEnv,
    production,
    dev,
    host: env.HOST || '127.0.0.1',
    port,
    origin,
    allowedOrigins: [...new Set([origin, ...String(env.ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean)])],
    databaseUrl: env.DATABASE_URL || '',
    databaseSsl: bool(env.DATABASE_SSL, false) ? { rejectUnauthorized: false } : false,
    sessionSecret: env.SESSION_SECRET || (dev ? 'development-only-session-secret-change-me-32chars' : ''),
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramBotUsername: env.TELEGRAM_BOT_USERNAME || '',
    parseApiKey: env.PARSEAPI_KEY || '',
    telnyxApiKey: env.TELNYX_API_KEY || '',
    videoEnabled: bool(env.VIDEO_ENABLED, false),
    videoHostUrl: (env.VIDEO_HOST_URL || '').replace(/\/$/, ''),
    videoHostName: env.VIDEO_HOST_NAME || 'android-host',
    videoHostToken: env.VIDEO_HOST_TOKEN || '',
    videoCallMeterToken: env.VIDEO_CALL_METER_TOKEN || '',
    videoAgentToken: env.VIDEO_AGENT_TOKEN || '',
    videoMilliPerMin: Number(env.VIDEO_PRICE_MILLI_PER_MIN ?? 200000),
    faceEngineUrl: (env.FACE_ENGINE_URL || '').replace(/\/$/, ''),
    vast: {
      apiKey: env.VAST_API_KEY || '',
      instanceId: env.VAST_INSTANCE_ID || '',
      tfaKey: env.VAST_TFA_KEY || '',
      statePath: env.VAST_STATE_PATH || '',
      userLimitMinutes: Math.max(1, Number(env.VAST_USER_LIMIT_MINUTES || 15)),
      autoStopMinutes: Math.max(1, Number(env.VAST_AUTO_STOP_MINUTES || 10))
    },
    recordingsDir: env.RECORDINGS_DIR || '/var/lib/docker/volumes/freeswitch_recordings/_data',
    uploadsDir: env.UPLOADS_DIR || '',
    freeswitchRecordingsPath: env.FREESWITCH_RECORDINGS_PATH || '/var/lib/freeswitch/recordings',
    vriApiKey: env.VRI_API_KEY || '',
    trestleApiKey: env.TRESTLE_API_KEY || '',
    ownerTelegramId: env.OWNER_TELEGRAM_ID || '',
    devAuth: dev && bool(env.DEV_AUTH, false),
    devTelegramId: env.DEV_TELEGRAM_ID || '900000001',
    devName: env.DEV_NAME || 'MVP Operator',
    callProvider,
    maxCallSeconds,
    workerId: env.CALL_WORKER_ID || `worker-${process.pid}`,
    workerPollMs: Math.max(50, Number(env.CALL_WORKER_POLL_MS || 300)),
    sipDomain: env.SIP_DOMAIN || 'dysco.local',
    sipWssUrl: env.SIP_WSS_URL || '',
    iceServers: parseIceServers(env.ICE_SERVERS_JSON),
    freeswitch: {
      host: env.FREESWITCH_ESL_HOST || '127.0.0.1',
      port: Number(env.FREESWITCH_ESL_PORT || 8021),
      password: env.FREESWITCH_ESL_PASSWORD || '',
      xmlUsername: env.FREESWITCH_XML_USERNAME || 'dysco-xml',
      xmlPassword: env.FREESWITCH_XML_PASSWORD || ''
    },
    sipup: {
      apiKey: env.SIPUP_API_KEY || '',
      apiBase: env.SIPUP_API_BASE || 'https://sipup.org'
    },
    nowpayments: {
      apiKey: env.NOWPAYMENTS_API_KEY || '',
      ipnSecret: env.NOWPAYMENTS_IPN_SECRET || '',
      baseUrl: env.NOWPAYMENTS_BASE || 'https://api.nowpayments.io/v1',
      ipnUrl: `${origin}/hooks/nowpayments`
    },
    paymentsProvider,
    paymentReconcileMs: Math.max(1000, Number(env.PAYMENT_RECONCILE_MS || 15000)),
    paymentPollMinMs: Math.max(0, Number(env.PAYMENT_POLL_MIN_MS || 3000)),
    scriptStudio: {
      llmUrl: env.SCRIPT_LLM_URL || 'http://127.0.0.1:8080/v1/chat/completions',
      model: env.SCRIPT_LLM_MODEL || 'phi3-uncensored',
      apiKey: env.SCRIPT_LLM_API_KEY || '',
      timeoutMs: Math.max(30000, Number(env.SCRIPT_LLM_TIMEOUT_MS || 300000)),
      priceMilli: 250000
    },
    supabase: {
      url: env.SUPABASE_URL || '',
      publishableKey: env.SUPABASE_PUBLISHABLE_KEY || '',
      secretKey: env.SUPABASE_SECRET_KEY || '',
      jwksUrl: env.SUPABASE_JWKS_URL || '',
      storageBucket: env.SUPABASE_STORAGE_BUCKET || 'dysco-recordings'
    }
  };

  const errors = [];
  if (!secureHostUrl(origin,dev)) errors.push('PUBLIC_ORIGIN must be a valid secure origin (loopback HTTP only for development)');
  if (config.videoHostUrl && !secureHostUrl(config.videoHostUrl,dev)) errors.push('VIDEO_HOST_URL must be a secure origin');
  if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(config.videoHostName)) errors.push('VIDEO_HOST_NAME is invalid');
  if (!Number.isSafeInteger(config.videoMilliPerMin) || config.videoMilliPerMin < 0 || config.videoMilliPerMin > Math.floor(Number.MAX_SAFE_INTEGER/21600)) errors.push('VIDEO_PRICE_MILLI_PER_MIN must be a nonnegative safe integer');
  if(config.videoCallMeterToken && config.videoCallMeterToken===config.videoAgentToken)errors.push('VIDEO_CALL_METER_TOKEN must differ from VIDEO_AGENT_TOKEN');
  if (!['mock', 'freeswitch'].includes(config.callProvider)) errors.push('CALL_PROVIDER must be mock or freeswitch');
  if (!['mock', 'nowpayments'].includes(config.paymentsProvider)) errors.push('PAYMENTS_PROVIDER must be mock or nowpayments');
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('PORT is invalid');
  if (!Number.isInteger(config.freeswitch.port) || config.freeswitch.port < 1 || config.freeswitch.port > 65535) errors.push('FREESWITCH_ESL_PORT is invalid');
  for (const [name, value] of [
    ['CALL_WORKER_POLL_MS', config.workerPollMs],
    ['PAYMENT_RECONCILE_MS', config.paymentReconcileMs],
    ['PAYMENT_POLL_MIN_MS', config.paymentPollMinMs]
  ]) {
    if (!Number.isFinite(Number(env[name] || value)) || value > 2147483647) errors.push(`${name} must be a finite timer interval`);
  }
  for (const [name, value] of [
    ['VAST_USER_LIMIT_MINUTES', config.vast.userLimitMinutes],
    ['VAST_AUTO_STOP_MINUTES', config.vast.autoStopMinutes]
  ]) {
    if (!Number.isFinite(Number(env[name] || value))) errors.push(`${name} must be finite`);
  }
  if (!Number.isInteger(maxCallSeconds) || maxCallSeconds < 60 || maxCallSeconds > 3600) errors.push('MAX_CALL_SECONDS must be 60 to 3600');
  required(config.databaseUrl, 'DATABASE_URL', errors);
  if (config.devAuth) {
    const loopbackHosts = ['127.0.0.1', 'localhost', '::1', '[::1]'];
    let originHost = '';
    try { originHost = new URL(origin).hostname; } catch {}
    if (!loopbackHosts.includes(config.host) || !loopbackHosts.includes(originHost)) {
      errors.push('DEV_AUTH requires a loopback HOST and PUBLIC_ORIGIN');
    }
    if (config.callProvider !== 'mock') errors.push('DEV_AUTH requires CALL_PROVIDER=mock');
    try {
      if (!loopbackHosts.includes(new URL(config.databaseUrl).hostname)) {
        errors.push('DEV_AUTH requires a local database');
      }
    } catch { errors.push('DEV_AUTH requires a valid local DATABASE_URL'); }
  }
  config.relay = relayConfig(env, config.iceServers, production && config.callProvider === "freeswitch");
  if (production && config.callProvider === "freeswitch") mediaAddress(env.PUBLIC_IP);
  if (production) {
    required(config.sessionSecret, 'SESSION_SECRET', errors);
    if (config.sessionSecret.length < 32) errors.push('SESSION_SECRET must be at least 32 characters');
    if (!origin.startsWith('https://')) errors.push('PUBLIC_ORIGIN must be HTTPS in production');
    if (!config.devAuth) {
      required(config.telegramBotToken, 'TELEGRAM_BOT_TOKEN', errors);
      required(config.ownerTelegramId, 'OWNER_TELEGRAM_ID', errors);
    }
    if (config.paymentsProvider !== 'nowpayments') errors.push('Production requires PAYMENTS_PROVIDER=nowpayments');
    required(config.nowpayments.apiKey, 'NOWPAYMENTS_API_KEY', errors);
    required(config.nowpayments.ipnSecret, 'NOWPAYMENTS_IPN_SECRET', errors);
    if (config.callProvider !== 'freeswitch') errors.push('Production requires CALL_PROVIDER=freeswitch');
    required(config.freeswitch.password, 'FREESWITCH_ESL_PASSWORD', errors);
    required(config.freeswitch.xmlPassword, 'FREESWITCH_XML_PASSWORD', errors);
    required(config.sipDomain, 'SIP_DOMAIN', errors);
    required(config.sipWssUrl, 'SIP_WSS_URL', errors);
    required(config.supabase.url, 'SUPABASE_URL', errors);
    required(config.supabase.secretKey, 'SUPABASE_SECRET_KEY', errors);
  }
  if (config.sipWssUrl) {
    try {
      const wss = new URL(config.sipWssUrl);
      const local = ['localhost','127.0.0.1','[::1]'].includes(wss.hostname);
      if (wss.username || wss.password || wss.hash || (wss.protocol !== 'wss:' && !(dev && local && wss.protocol === 'ws:'))) throw Error();
    } catch { errors.push('SIP_WSS_URL must use a trusted WSS endpoint (loopback WS only in development)'); }
  }
  if (config.callProvider === 'freeswitch' && !dev) {
    required(config.freeswitch.password, 'FREESWITCH_ESL_PASSWORD', errors);
  }
  if (config.paymentsProvider === 'nowpayments') {
    required(config.nowpayments.apiKey, 'NOWPAYMENTS_API_KEY', errors);
    required(config.nowpayments.ipnSecret, 'NOWPAYMENTS_IPN_SECRET', errors);
  }
  if (errors.length) throw new Error(`Configuration error: ${errors.join('; ')}`);
  return config;
}
