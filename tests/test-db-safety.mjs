export function assertDisposableDatabase(connectionString) {
  let url;
  try { url = new URL(connectionString); } catch { throw new Error('Invalid TEST_DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !/^\/[a-zA-Z0-9_-]+_test$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('Refusing destructive test reset: TEST_DATABASE_URL must point to a disposable local database ending in _test (no URL query overrides).');
  }
  return connectionString;
}
