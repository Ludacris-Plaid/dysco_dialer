const DEFAULT_BASE = 'https://sipup.org';

export class SipupClient {
  constructor({ apiKey, baseUrl = DEFAULT_BASE, fetchImpl = fetch, timeoutMs = 12000 } = {}) {
    if (!apiKey) throw new Error('SIPUP_API_KEY is required');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = 'GET', body, retry = method === 'GET' } = {}) {
    const attempts = retry ? 3 : 1;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: 'application/json',
            ...(body ? { 'Content-Type': 'application/json' } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 1000) }; }
        if (!response.ok) {
          const error = new Error(`SIPUP API ${response.status}`);
          error.status = response.status;
          error.retryAfter = response.headers.get('retry-after');
          error.details = data;
          if (response.status === 429 || response.status >= 500) throw error;
          throw error;
        }
        return data;
      } catch (error) {
        lastError = error;
        const retryable = error.name === 'TimeoutError' || error.name === 'AbortError' || error.status === 429 || error.status >= 500;
        if (!retryable || attempt === attempts - 1) break;
        const retryAfter = Number(error.retryAfter);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : Math.min(250 * (2 ** attempt) + Math.floor(Math.random() * 150), 2500);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  accountBalance() { return this.request('/api/v1/account/balance'); }
  listDevices() { return this.request('/api/v1/external/devices'); }
  device(deviceId) { return this.request(`/api/v1/external/devices/${encodeURIComponent(deviceId)}`); }
  cdr(params = {}) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null));
    return this.request(`/api/v1/cdr${query.size ? `?${query}` : ''}`);
  }
  updateDeviceCallerId(deviceId, callerId) {
    return this.request(`/api/v1/external/devices/${encodeURIComponent(deviceId)}/caller-id`, {
      method: 'PATCH', retry: false, body: { caller_id: callerId }
    });
  }
}
