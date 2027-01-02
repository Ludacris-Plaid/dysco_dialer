import { assertDisposableDatabase } from './test-db-safety.mjs';
import { createPool, migrate, withTransaction } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createRepository } from '../src/repository.mjs';
import { createApp } from '../src/app.mjs';
import { MockProvider } from '../src/voice/freeswitch.mjs';
import { CallWorker } from '../src/voice/worker.mjs';
import { MockPaymentsClient } from '../src/carriers/nowpayments.mjs';
import { randomUUID } from 'node:crypto';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://dysco:dysco@127.0.0.1:55432/dysco_test';

export async function freshDb() {
  const pool = createPool(assertDisposableDatabase(TEST_DATABASE_URL), { max: 6 });
  try {
    await pool.query('drop schema if exists public cascade');
    await pool.query('create schema public');
    await migrate(pool);
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export function testConfig(overrides = {}) {
  return loadConfig({
    NODE_ENV: 'development',
    HOST: '127.0.0.1', PORT: '8790', PUBLIC_ORIGIN: 'http://127.0.0.1:8790',
    DATABASE_URL: TEST_DATABASE_URL, SESSION_SECRET: 'test-session-secret-that-is-long-enough-123456',
    DEV_AUTH: 'true', DEV_TELEGRAM_ID: '900000001', DEV_NAME: 'Test Operator',
    OWNER_TELEGRAM_ID: '900000001', CALL_PROVIDER: 'mock', PAYMENTS_PROVIDER: 'mock',
    MAX_CALL_SECONDS: '600', CALL_WORKER_POLL_MS: '30', PAYMENT_POLL_MIN_MS: '0',
    ...overrides
  });
}

export async function seedMockDevices(repo, count = 4, tenantId = null) {
  await repo.syncDevices(Array.from({ length: count }, (_, index) => ({
    provider: 'mock', gateway_name: `mock_0${index + 1}`, provider_device_id: `mock-${index + 1}`,
    description: `Virtual line ${index + 1}`, provisioned_caller_id: null,
    max_concurrent: 1, enabled: true, healthy: true, registered: true,
    ...(tenantId ? { tenant_id: tenantId } : {})
  })));
}

export async function assignTenantDevices(repo, tenantId, gatewayNames = null) {
  if (gatewayNames) {
    await repo.pool.query(
      'update carrier_devices set tenant_id=$1 where gateway_name = any($2::text[])',
      [tenantId, gatewayNames]
    );
  } else {
    await repo.pool.query('update carrier_devices set tenant_id=$1', [tenantId]);
  }
}

export async function fund(repo, user, amount) {
  await withTransaction(repo.pool, async client => {
    await repo.ledger(client, user.tenant_id, `test-grant:${randomUUID()}`, 'grant', amount, 'clearing:test');
    await client.query('update wallets set balance_milli=balance_milli+$1 where tenant_id=$2', [amount, user.tenant_id]);
  });
}

export async function setupTestApp({ configOverrides = {}, paymentProvider = new MockPaymentsClient(), seedDevices = true } = {}) {
  const pool = await freshDb();
  const config = testConfig(configOverrides);
  const repo = createRepository(pool, config);
  if (seedDevices) {
    await seedMockDevices(repo);
    // The dev/owner tenant owns the seeded demo lines in test apps.
    const owner = await repo.bootstrapUser({ id: config.devTelegramId || '900000001', name: config.devName || 'Test Operator' });
    await repo.pool.query('update carrier_devices set tenant_id=$1 where tenant_id is null', [owner.tenant_id]);
  }
  const provider = new MockProvider();
  const worker = new CallWorker({ repo, provider, config, logger: { error() {} } });
  const app = createApp({ config, repo, provider, paymentProvider, logger: { error() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  worker.start();
  return {
    pool, config, repo, provider, worker, app, base,
    async close() {
      await worker.stop();
      await new Promise(resolve => app.server.close(resolve));
      await pool.end();
    }
  };
}

export async function httpClient(base) {
  let token = '';
  async function request(path, { body, method, headers = {} } = {}) {
    const response = await fetch(`${base}/api${path}`, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    let data = null;
    try { data = await response.json(); } catch {}
    return { status: response.status, data, headers: response.headers };
  }
  return {
    request,
    setToken(value) { token = value; },
    get token() { return token; }
  };
}
