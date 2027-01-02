import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { requestJson } from '../public/api-client.js';
import { NowPaymentsClient, PaymentProviderError } from '../src/carriers/nowpayments.mjs';
import { createPool, withTransaction } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { scheduleMaintenance } from '../src/maintenance.mjs';

const pendingUntilAbort = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('browser API request and response-body stalls time out without implicit retries', async () => {
  let attempts = 0;
  await assert.rejects(requestJson('/api', '/sample', { method: 'POST' }, (_, { signal }) => {
    attempts++;
    return pendingUntilAbort(signal);
  }, 15), /timed out.*status before retrying/);
  assert.equal(attempts, 1);
  await assert.rejects(requestJson('/api', '/sample', {}, async (_, { signal }) => ({
    ok: true, json: () => pendingUntilAbort(signal)
  }), 15), /timed out/);
});

test('browser API preserves externally requested cancellation', async () => {
  const controller = new AbortController();
  const error = new Error('cancelled by caller');
  const request = requestJson('/api', '/sample', { signal: controller.signal }, (_, { signal }) => pendingUntilAbort(signal), 1000);
  controller.abort(error);
  await assert.rejects(request, failure => failure === error);
  await assert.rejects(requestJson('/api', '/sample', { signal: controller.signal }, (_, { signal }) => pendingUntilAbort(signal), 1000), failure => failure === error);
});

test('payment transport rejects broken success payloads and wraps response read failures', async () => {
  for (const body of ['null', '[]', '42', '<html>proxy error</html>', '']) {
    const client = new NowPaymentsClient({ apiKey: 'test', fetchImpl: async () => new Response(body) });
    await assert.rejects(client.getPayment('test'), error => error instanceof PaymentProviderError && error.status === 502);
  }
  const client = new NowPaymentsClient({ apiKey: 'test', fetchImpl: async () => ({
    ok: true, text: async () => { throw new Error('network disconnected'); }
  }) });
  await assert.rejects(client.getPayment('test'), { name: 'PaymentProviderError', status: 502, message: /network disconnected/ });
  const failed = new NowPaymentsClient({ apiKey: 'test', fetchImpl: async () => new Response('unavailable', { status: 503 }) });
  await assert.rejects(failed.getPayment('test'), error => error instanceof PaymentProviderError && error.details.raw === 'unavailable');
});

test('database transaction commits and releases on success; original exception survives rollback failure', async () => {
  for (const rollbackFails of [false, true]) {
    const statements = [];
    const original = new Error('original query failure');
    const rollbackError = new Error('connection closed');
    const client = {
      query: async sql => { statements.push(sql); if (sql === 'rollback' && rollbackFails) throw rollbackError; },
      release: error => statements.push(error)
    };
    const pool = { connect: async () => client };
    assert.equal(await withTransaction(pool, async () => 'result'), 'result');
    assert.deepEqual(statements.splice(0), ['begin', 'commit', undefined]);
    await assert.rejects(withTransaction(pool, async () => { throw original; }), error => error === original);
    assert.deepEqual(statements, ['begin', 'rollback', rollbackFails ? rollbackError : undefined]);
  }
});

test('database pool handles idle connection errors without crashing', async () => {
  const messages = [];
  const pool = createPool('postgresql://test:test@127.0.0.1:55432/dysco_test', {
    logger: { error: (...args) => messages.push(args) }
  });
  pool.emit('error', new Error('connection interrupted'));
  assert.equal(messages.length, 1);
  assert.match(messages[0].join(' '), /connection interrupted/);
  await pool.end();
});

test('configuration rejects non-finite timers and invalid ports while preserving existing valid defaults', () => {
  const env = { DATABASE_URL: 'postgresql://test:test@127.0.0.1:55432/dysco_test' };
  const config = loadConfig(env);
  assert.equal(config.workerPollMs, 300);
  assert.equal(config.paymentReconcileMs, 15000);
  for (const name of ['CALL_WORKER_POLL_MS', 'PAYMENT_RECONCILE_MS', 'PAYMENT_POLL_MIN_MS']) {
    for (const value of ['NaN', 'Infinity', '-Infinity', '2147483648']) {
      assert.throws(() => loadConfig({ ...env, [name]: value }), new RegExp(name));
    }
  }
  for (const name of ['VAST_USER_LIMIT_MINUTES', 'VAST_AUTO_STOP_MINUTES']) {
    assert.throws(() => loadConfig({ ...env, [name]: 'Infinity' }), new RegExp(name));
  }
  assert.throws(() => loadConfig({ ...env, FREESWITCH_ESL_PORT: '0' }), /FREESWITCH_ESL_PORT/);
  assert.equal(loadConfig({ ...env, CALL_WORKER_POLL_MS: '10' }).workerPollMs, 50);
});

test('maintenance does not overlap and stop drains the active task without starting another', async () => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const job = scheduleMaintenance(5, async () => { calls++; started(); await blocked; });
  try {
    await Promise.race([entered, sleep(200).then(() => { throw new Error('maintenance did not start'); })]);
    await sleep(25);
    assert.equal(calls, 1);
    let stopped = false;
    const stopping = job.stop().then(() => { stopped = true; });
    await sleep(10);
    assert.equal(stopped, false);
    release();
    await stopping;
    await sleep(15);
    assert.equal(calls, 1);
  } finally {
    release();
    await job.stop();
  }
});

test('maintenance catches synchronous throws and continues at its normal interval', async () => {
  let calls = 0;
  const errors = [];
  let entered;
  const second = new Promise(resolve => { entered = resolve; });
  const job = scheduleMaintenance(5, () => {
    if (++calls === 1) throw new Error('failed synchronously');
    entered();
  }, error => errors.push(error.message));
  try {
    await Promise.race([second, sleep(200).then(() => { throw new Error('maintenance did not recover'); })]);
    assert.deepEqual(errors, ['failed synchronously']);
  } finally {
    await job.stop();
  }
});
