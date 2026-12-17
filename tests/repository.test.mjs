import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testConfig, seedMockDevices, fund, assignTenantDevices } from './helpers.mjs';
import { createRepository } from '../src/repository.mjs';
import { withTransaction } from '../src/db.mjs';
import { MockPaymentsClient } from '../src/carriers/nowpayments.mjs';
import { uuid } from '../src/core.mjs';

async function setup() {
  const pool = await freshDb();
  const config = testConfig();
  const repo = createRepository(pool, config);
  await seedMockDevices(repo);
  return { pool, repo };
}

test('any caller ID is accepted, idempotency is exact, and settlement is once', async () => {
  const { pool, repo } = await setup();
  try {
    const user = await repo.bootstrapUser({ id: '1001', name: 'Alice' });
    await assignTenantDevices(repo, user.tenant_id);
    await fund(repo, user, 500000);
    const quote = await repo.quote(user, '+1 (212) 555-0148');
    assert.equal(quote.rate_milli_per_min, 100000);
    assert.equal(quote.available_lines, 4);

    const key = uuid();
    const call = await repo.reserveCall(user, { callerId: '+44 20 7183 8750', destination: '+12125550148', idempotencyKey: key });
    assert.equal(call.caller_id, '+442071838750');
    assert.equal(call.max_seconds, 300);
    assert.equal(call.hold_milli, 500000);
    assert.equal(call.state, 'queued');
    const duplicate = await repo.reserveCall(user, { callerId: '+442071838750', destination: '+12125550148', idempotencyKey: key });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.id, call.id);
    await assert.rejects(
      repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: key }),
      error => error.status === 409
    );
    await assert.rejects(
      repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() }),
      error => error.status === 409
    );
    let wallet = (await pool.query('select * from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    assert.equal(wallet.reserved_milli, 500000);

    const settled = await repo.settleCall(call.id, 30, 'completed');
    assert.equal(settled.state, 'ended');
    assert.equal(settled.charge_milli, 100000);
    assert.equal(settled.provider_cost_micros, 4000);
    const again = await repo.settleCall(call.id, 60, 'duplicate');
    assert.equal(again.charge_milli, 100000);
    wallet = (await pool.query('select * from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    assert.equal(wallet.balance_milli, 400000);
    assert.equal(wallet.reserved_milli, 0);
    assert.equal(Number((await pool.query('select sum(amount_milli) n from ledger_postings')).rows[0].n), 0);
    await assert.rejects(pool.query("update ledger_entries set kind='refund'"));
    await assert.rejects(pool.query('delete from audit_logs'));

    const shortId = await repo.reserveCall(user, { callerId: '+12345', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(shortId.caller_id, '+12345');
    await repo.settleCall(shortId.id, 0, 'short caller ID');
    const local = await repo.reserveCall(user, { callerId: '020 7123 4567', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(local.caller_id, '02071234567');
    await repo.settleCall(local.id, 0, 'local caller ID');
  } finally { await pool.end(); }
});

test('a late carrier leg update cannot resurrect a cancelled call', async () => {
  const { pool, repo } = await setup();
  try {
    const user = await repo.bootstrapUser({ id: '1501', name: 'Race' });
    await assignTenantDevices(repo, user.tenant_id);
    await fund(repo, user, 500000);
    const call = await repo.reserveCall(user, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    const settled = await repo.settleCall(call.id, 0, 'Cancelled before origination');
    assert.equal(settled.state, 'ended');
    assert.ok(settled.ended_at);
    const afterLate = await repo.setLeg(call.id, { aLegUuid: uuid(), state: 'connecting' });
    assert.equal(afterLate.state, 'ended');
    assert.ok(afterLate.a_leg_uuid);
    assert.ok(afterLate.ended_at);
    const next = await repo.reserveCall(user, { callerId: '+17805550101', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(next.state, 'queued');
  } finally { await pool.end(); }
});

test('gateway capacity is atomic across concurrent callers and supports different caller IDs', async () => {
  const { pool, repo } = await setup();
  try {
    const a = await repo.bootstrapUser({ id: '2001', name: 'A' });
    const b = await repo.bootstrapUser({ id: '2002', name: 'B' });
    await assignTenantDevices(repo, a.tenant_id, ['mock_01']);
    await assignTenantDevices(repo, b.tenant_id, ['mock_02']);
    await fund(repo, a, 500000); await fund(repo, b, 500000);
    const [callA, callB] = await Promise.all([
      repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() }),
      repo.reserveCall(b, { callerId: '+61255550199', destination: '+12125550148', idempotencyKey: uuid() })
    ]);
    assert.equal(callA.gateway_name, 'mock_01');
    assert.equal(callB.gateway_name, 'mock_02');
    assert.notEqual(callA.id, callB.id);
    await repo.settleCall(callA.id, 0, 'test cleanup');
    await repo.settleCall(callB.id, 0, 'test cleanup');

    // Same tenant, single device, concurrent reservations: only one may hold the line.
    const results = await Promise.allSettled([
      repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() }),
      repo.reserveCall(a, { callerId: '+61255550199', destination: '+12125550148', idempotencyKey: uuid() })
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.status, 409);
    const first = fulfilled[0].value;
    assert.equal(first.gateway_name, 'mock_01');
    await repo.settleCall(first.id, 0, 'test cleanup');
    const other = await repo.reserveCall(a, { callerId: '+99912345678', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(other.gateway_name, 'mock_01');
    assert.equal(other.caller_id, '+99912345678');
    await repo.settleCall(other.id, 0, 'test cleanup');

    // A tenant cannot lease another tenant's line.
    const c = await repo.bootstrapUser({ id: '2003', name: 'C' });
    await fund(repo, c, 500000);
    await assert.rejects(
      repo.reserveCall(c, { callerId: '+11111111111', destination: '+12125550148', idempotencyKey: uuid() }),
      error => error.status === 409
    );

    // Different tenants using their own lines concurrently are independent.
    const e = await repo.bootstrapUser({ id: '2004', name: 'D' });
    await assignTenantDevices(repo, e.tenant_id, ['mock_03']);
    await fund(repo, e, 500000);
    const [callA2, callE] = await Promise.all([
      repo.reserveCall(a, { callerId: '+11111111111', destination: '+12125550148', idempotencyKey: uuid() }),
      repo.reserveCall(e, { callerId: '+22222222222', destination: '+12125550148', idempotencyKey: uuid() })
    ]);
    assert.equal(callA2.gateway_name, 'mock_01');
    assert.equal(callE.gateway_name, 'mock_03');
    assert.notEqual(callA2.id, callE.id);
  } finally { await pool.end(); }
});

test('calls are user scoped and review keeps the hold until resolved', async () => {
  const { pool, repo } = await setup();
  try {
    const a = await repo.bootstrapUser({ id: '3001', name: 'A' });
    const b = await repo.bootstrapUser({ id: '3002', name: 'B' });
    await assignTenantDevices(repo, a.tenant_id);
    await fund(repo, a, 100000); await fund(repo, b, 100000);
    const call = await repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    await assert.rejects(repo.getCall(b, call.id), error => error.status === 404);
    const review = await repo.settleCall(call.id, call.max_seconds + 1, 'over cap');
    assert.equal(review.state, 'review');
    const held = (await pool.query('select reserved_milli from wallets where tenant_id=$1', [a.tenant_id])).rows[0];
    assert.equal(held.reserved_milli, call.hold_milli);
    const resolved = await repo.resolveReview(call.id, call.max_seconds);
    assert.equal(resolved.state, 'ended');
    assert.equal((await pool.query('select reserved_milli from wallets where tenant_id=$1', [a.tenant_id])).rows[0].reserved_milli, 0);
    await assert.rejects(repo.resolveReview(call.id, 10), error => error.status === 409);

    const poor = await repo.bootstrapUser({ id: '3003', name: 'Poor' });
    await assignTenantDevices(repo, poor.tenant_id, ['mock_01']);
    await fund(repo, poor, 100000);
    const small = await repo.reserveCall(poor, { callerId: '+17805550102', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(small.max_seconds, 60);
    await repo.settleCall(small.id, 70, 'over cap');
    const capped = await repo.resolveReview(small.id, 70);
    assert.equal(capped.state, 'ended');
    assert.equal(capped.charge_milli, 100000);
    const poorWallet = (await pool.query('select * from wallets where tenant_id=$1', [poor.tenant_id])).rows[0];
    assert.equal(poorWallet.balance_milli, 0);
    assert.equal(poorWallet.reserved_milli, 0);
  } finally { await pool.end(); }
});

test('payment orders credit exactly once and ledger rejects malformed journals', async () => {
  const { pool, repo } = await setup();
  try {
    const user = await repo.bootstrapUser({ id: '4001', name: 'Payer' });
    const order = await repo.createOrder(user, 'starter', 'btc');
    const provider = new MockPaymentsClient();
    const payment = await provider.createPayment({ amountUsd: order.usd_cents / 100, coin: 'btc', orderId: order.id });
    await repo.attachOrderProvider(order.id, payment);
    const finished = await provider.getPayment(payment.providerId);
    await repo.creditOrder(order.id, finished);
    await repo.creditOrder(order.id, finished);
    const balance = (await pool.query('select balance_milli from wallets where tenant_id=$1', [user.tenant_id])).rows[0].balance_milli;
    assert.equal(balance, 500000);
    assert.equal((await pool.query('select count(*)::int n from ledger_entries where reference=$1', [`payment:${order.id}`])).rows[0].n, 1);

    const orphan = await repo.createOrder(user, 'plus', 'ltc');
    const orphanPayment = await provider.createPayment({ amountUsd: orphan.usd_cents / 100, coin: 'ltc', orderId: orphan.id });
    await repo.failOrder(orphan.id, 'simulated attach failure', orphanPayment);
    const saved = await repo.getOrderById(orphan.id);
    assert.equal(saved.provider_id, orphanPayment.providerId);
    assert.equal(saved.address, orphanPayment.address);
    assert.equal(saved.status, 'waiting');

    const tenant = user.tenant_id;
    await assert.rejects(withTransaction(pool, async client => {
      const entry = await client.query(`insert into ledger_entries(tenant_id,reference,kind) values($1,$2,'adjustment') returning id`, [tenant, `bad:${uuid()}`]);
      await client.query(`insert into ledger_postings(entry_id,account,amount_milli) values($1,'wallet:x',100)`, [entry.rows[0].id]);
    }), /unbalanced/);

    const rls = (await pool.query(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' and not c.relrowsecurity`)).rows[0].n;
    assert.equal(rls, 0);
  } finally { await pool.end(); }
});

test('tenant isolation: lines are tenant owned and never shared across tenants', async () => {
  const { pool, repo } = await setup();
  try {
    const a = await repo.bootstrapUser({ id: '8001', name: 'Tenant A' });
    const b = await repo.bootstrapUser({ id: '8002', name: 'Tenant B' });
    await assignTenantDevices(repo, a.tenant_id, ['mock_01']);
    await assignTenantDevices(repo, b.tenant_id, ['mock_02']);
    await fund(repo, a, 500000); await fund(repo, b, 500000);

    const quoteA = await repo.quote(a, '+12125550148');
    const quoteB = await repo.quote(b, '+12125550148');
    assert.equal(quoteA.available_lines, 1);
    assert.equal(quoteB.available_lines, 1);

    const callA = await repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    const callB = await repo.reserveCall(b, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(callA.gateway_name, 'mock_01');
    assert.equal(callB.gateway_name, 'mock_02');
    await repo.settleCall(callA.id, 0, 'cleanup');
    await repo.settleCall(callB.id, 0, 'cleanup');

    // Tenant B cannot see Tenant A's call.
    const callA2 = await repo.reserveCall(a, { callerId: '+17805550101', destination: '+12125550148', idempotencyKey: uuid() });
    await assert.rejects(repo.getCall(b, callA2.id), error => error.status === 404);
    await assert.rejects(repo.requestEnd(b, callA2.id), error => error.status === 404);
    await repo.settleCall(callA2.id, 0, 'cleanup');

    // A tenant with no lines cannot place calls at all.
    const c = await repo.bootstrapUser({ id: '8003', name: 'Tenant C' });
    await fund(repo, c, 500000);
    const quoteC = await repo.quote(c, '+12125550148');
    assert.equal(quoteC.available_lines, 0);
    await assert.rejects(
      repo.reserveCall(c, { callerId: '+17805550102', destination: '+12125550148', idempotencyKey: uuid() }),
      error => error.status === 409
    );
  } finally { await pool.end(); }
});

test('SIPUP devices are capped at one concurrent call regardless of max_concurrent', async () => {
  const pool = await freshDb();
  try {
    const config = testConfig({ CALL_PROVIDER: 'freeswitch', SIP_DOMAIN: 'dysco.local', SIP_WSS_URL: 'wss://example.test:7443' });
    const repo = createRepository(pool, config);
    const a = await repo.bootstrapUser({ id: '8101', name: 'A' });
    await repo.syncDevices([{
      provider: 'sipup', gateway_name: 'sipup_01', provider_device_id: '123', description: 'Line',
      provisioned_caller_id: null, max_concurrent: 4, enabled: true, healthy: true, registered: true,
      tenant_id: a.tenant_id
    }]);
    await fund(repo, a, 500000);
    await repo.voiceCredentials(a);
    const call = await repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    assert.equal(call.gateway_name, 'sipup_01');
    // Hold the SIPUP device with an active lease; another call cannot use it until released.
    await pool.query("update calls set state='ended',ended_at=now() where id=$1", [call.id]);
    await pool.query("update wallets set reserved_milli=0,balance_milli=balance_milli+$2 where tenant_id=$1", [a.tenant_id, call.hold_milli]);
    await pool.query("update gateway_leases set released_at=null,expires_at=now()+interval '1 hour' where call_id=$1", [call.id]);
    await assert.rejects(
      repo.reserveCall(a, { callerId: '+17805550101', destination: '+12125550148', idempotencyKey: uuid() }),
      error => error.status === 409
    );
  } finally { await pool.end(); }
});
