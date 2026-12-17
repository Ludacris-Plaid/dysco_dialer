const DEFAULT_BASE = 'https://sipup.org';

function retryDelayMs(value, attempt, baseMs) {
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return Math.min(500 * (2 ** attempt) + Math.floor(Math.random() * 150), 10000);
}

export class SipupError extends Error {
  constructor(status, details, retryAfter) {
    super(`SIPUP API ${status}`);
    this.name = 'SipupError';
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export class SipupClient {
  constructor({ apiKey, baseUrl = DEFAULT_BASE, fetchImpl = fetch, timeoutMs = 12000, sleep = ms => new Promise(r => setTimeout(r, ms)), maxAttempts = 3 } = {}) {
    if (!apiKey) throw new Error('SIPUP_API_KEY is required');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
    this.maxAttempts = maxAttempts;
  }

  async request(path, { method = 'GET', body, retry = method === 'GET', text = false } = {}) {
    const attempts = retry ? this.maxAttempts : 1;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: text ? 'text/csv, text/plain' : 'application/json',
            ...(body ? { 'Content-Type': 'application/json' } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        if (!response.ok) {
          const raw = await response.text();
          let details;
          try { details = JSON.parse(raw); } catch { details = { raw: raw.slice(0, 1000) }; }
          throw new SipupError(response.status, details, response.headers.get('retry-after'));
        }
        if (text) return response.text();
        const raw = await response.text();
        return raw ? JSON.parse(raw) : null;
      } catch (error) {
        lastError = error;
        const retryable = error.name === 'TimeoutError' || error.name === 'AbortError' || error.status === 429 || error.status >= 500;
        if (!retryable || attempt === attempts - 1) break;
        await this.sleep(retryDelayMs(error.retryAfter, attempt));
      }
    }
    throw lastError;
  }

  accountBalance() { return this.request('/api/v1/account/balance'); }
  listDevices() { return this.request('/api/v1/external/devices'); }
  device(deviceId) { return this.request(`/api/v1/external/devices/${encodeURIComponent(deviceId)}`); }
  updateDeviceCallerId(deviceId, number, name = '') {
    return this.request(`/api/v1/external/devices/${encodeURIComponent(deviceId)}/caller-id`, {
      method: 'PATCH', retry: false, body: { number, ...(name ? { name } : {}) }
    });
  }
  updateDeviceSrtp(deviceId, enabled) {
    return this.request(`/api/v1/external/devices/${encodeURIComponent(deviceId)}/srtp-encryption`, {
      method: 'PATCH', retry: false, body: { enabled: Boolean(enabled) }
    });
  }
  cdr(params = {}) {
    return this.request(`/api/v1/cdr${this.#query(params)}`);
  }
  cdrExport(params = {}) { return this.request(`/api/v1/cdr/export.csv${this.#query(params)}`, { text: true }); }
  validationQuote(body) { return this.request('/api/v1/validation/quote', { method: 'POST', retry: false, body }); }
  createValidationJob(body) { return this.request('/api/v1/validation/jobs', { method: 'POST', retry: false, body }); }
  validationJobs(params = {}) { return this.request(`/api/v1/validation/jobs${this.#query(params)}`); }
  validationJob(id) { return this.request(`/api/v1/validation/jobs/${encodeURIComponent(id)}`); }
  validationItems(id, params = {}) { return this.request(`/api/v1/validation/jobs/${encodeURIComponent(id)}/items${this.#query(params)}`); }
  validationExport(id) { return this.request(`/api/v1/validation/jobs/${encodeURIComponent(id)}/export.csv`, { text: true }); }
  #query(params) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== ''));
    return query.size ? `?${query}` : '';
  }
}
