/** Shared, deployment-neutral API URL and response handling for both skins. */
export function resolveApiBase(configured, currentOrigin) {
  if (!configured) return '/api';
  const url = new URL(configured, currentOrigin);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('Invalid API endpoint: use a trusted HTTPS origin or local HTTP');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/api')) throw new Error('API endpoint must end in /api');
  return url.origin === currentOrigin ? path : url.origin + path;
}

export async function requestJson(base, path, init, fetchImpl = fetch, timeoutMs = 120000) {
  const controller = new AbortController();
  const parent = init?.signal;
  const onAbort = () => controller.abort(parent.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const r = await fetchImpl(base + path, { ...init, signal: controller.signal });
    let result;
    try { result = await r.json(); } catch (error) {
      if (controller.signal.aborted) throw error;
      if (r.ok) throw new Error('API returned a non-JSON response. Check the API endpoint and reverse proxy.');
    }
    if (!r.ok) {
      throw Object.assign(new Error(result?.error || `Request failed (${r.status})`), { status: r.status });
    }
    if (result === null || typeof result !== 'object') {
      throw new Error('API returned an invalid JSON response.');
    }
    return result;
  } catch (error) {
    if (timedOut) throw new Error('Request timed out. Refresh its status before retrying.');
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }
}
