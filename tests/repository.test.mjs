import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testConfig, seedMockDevices, fund } from './helpers.mjs';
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
    await fund(repo, user, 500000);
    const quote = await repo.quote(user, '+1 (212) 555-0148');
    assert.equal(quote.rate_milli_per_min, 10000);
    assert.equal(quote.available_lines, 4);

    const key = uuid();
    const call = await repo.reserveCall(user, { callerId: '+44 20 7183 8750', destination: '+12125550148', idempotencyKey: key });
    assert.equal(call.caller_id, '+442071838750');
    assert.equal(call.hold_milli, 100000);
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
    assert.equal(wallet.reserved_milli, 100000);

    const settled = await repo.settleCall(call.id, 30, 'completed');
    assert.equal(settled.state, 'ended');
    assert.equal(settled.charge_milli, 5000);
    assert.equal(settled.provider_cost_micros, 4000);
    const again = await repo.settleCall(call.id, 60, 'duplicate');
    assert.equal(again.charge_milli, 5000);
    wallet = (await pool.query('select * from wallets where tenant_id=$1', [user.tenant_id])).rows[0];
    assert.equal(wallet.balance_milli, 495000);
    assert.equal(wallet.reserved_milli, 0);
    assert.equal(Number((await pool.query('select sum(amount_milli) n from ledger_postings')).rows[0].n), 0);
    await assert.rejects(pool.query("update ledger_entries set kind='refund'"));
    await assert.rejects(pool.query('delete from audit_logs'));
  } finally { await pool.end(); }
});

test('gateway capacity is atomic across concurrent callers and supports different caller IDs', async () => {
  const { pool, repo } = await setup();
  try {
    await pool.query("update carrier_devices set enabled=false where gateway_name<>'mock_01'");
    const a = await repo.bootstrapUser({ id: '2001', name: 'A' });
    const b = await repo.bootstrapUser({ id: '2002', name: 'B' });
    await fund(repo, a, 500000); await fund(repo, b, 500000);
    const results = await Promise.allSettled([
      repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() }),
      repo.reserveCall(b, { callerId: '+61255550199', destination: '+12125550148', idempotencyKey: uuid() })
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
  } finally { await pool.end(); }
});

test('calls are user scoped and review keeps the hold until resolved', async () => {
  const { pool, repo } = await setup();
  try {
    const a = await repo.bootstrapUser({ id: '3001', name: 'A' });
    const b = await repo.bootstrapUser({ id: '3002', name: 'B' });
    await fund(repo, a, 20000); await fund(repo, b, 20000);
    const call = await repo.reserveCall(a, { callerId: '+17805550100', destination: '+12125550148', idempotencyKey: uuid() });
    await assert.rejects(repo.getCall(b, call.id), error => error.status === 404);
    const review = await repo.settleCall(call.id, call.max_seconds + 1, 'over cap');
    assert.equal(review.state, 'review');
    const held = (await pool.query('select reserved_milli from wallets where tenant_id=$1', [a.tenant_id])).rows[0];
    assert.equal(held.reserved_milli, call.hold_milli);
    const resolved = await repo.resolveReview(call.id, call.max_seconds);
    assert.equal(resolved.state, 'ended');
    assert.equal((await pool.query('select reserved_milli from wallets where tenant_id=$1', [a.tenant_id])).rows[0].reserved_milli, 0);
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
