import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, httpClient } from './helpers.mjs';
import { uuid } from '../src/core.mjs';

test('admin users, vouchers, controls, archive, finance, health and audit', async () => {
  const ctx = await setupTestApp();
  try {
    const client = await httpClient(ctx.base);
    const auth = await client.request('/auth', { body: {} });
    assert.equal(auth.status, 200);
    client.setToken(auth.data.token);

    const createdUser = await client.request('/admin/users', { body: { telegramId: '123456789', name: 'Voucher Tester' } });
    assert.equal(createdUser.status, 201);
    const userId = createdUser.data.user.id;
    const list = await client.request('/admin/users?q=Voucher');
    assert.equal(list.data.users.length, 1);
    assert.equal(list.data.users[0].telegram_id, '123456789');

    const updated = await client.request(`/admin/users/${userId}`, { body: { name: 'Voucher Tester 2', status: 'suspended', reason: 'test hold' } });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.name, 'Voucher Tester 2');
    assert.equal(updated.data.status, 'suspended');

    const adjustKey = uuid();
    const adj1 = await client.request(`/admin/users/${userId}/adjust`, { body: { deltaMilli: 2000000, reason: 'Goodwill', idempotencyKey: adjustKey } });
    assert.equal(adj1.status, 200);
    assert.equal(Number(adj1.data.wallet.balance_milli), 2000000);
    const adj2 = await client.request(`/admin/users/${userId}/adjust`, { body: { deltaMilli: 2000000, reason: 'Goodwill', idempotencyKey: adjustKey } });
    assert.equal(adj2.status, 200);
    assert.equal(adj2.data.replayed, true);
    assert.equal(Number(adj2.data.wallet.balance_milli), 2000000);
    const adjBad = await client.request(`/admin/users/${userId}/adjust`, { body: { deltaMilli: -5000000, reason: 'Too much', idempotencyKey: uuid() } });
    assert.equal(adjBad.status, 400);

    const voucher = await client.request('/admin/vouchers', { body: { amountDtk: 10, note: 'test' } });
    assert.equal(voucher.status, 201);
    assert.match(voucher.data.code, /^DYSCO-10-[A-Z2-9]{8}$/);
    const redeemKey = uuid();
    const r1 = await client.request('/vouchers/redeem', { body: { code: voucher.data.code, idempotencyKey: redeemKey } });
    assert.equal(r1.status, 200);
    assert.equal(Number(r1.data.amount_milli), 1000000);
    const r2 = await client.request('/vouchers/redeem', { body: { code: voucher.data.code, idempotencyKey: redeemKey } });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.replayed, true);
    const r3 = await client.request('/vouchers/redeem', { body: { code: voucher.data.code, idempotencyKey: uuid() } });
    assert.equal(r3.status, 409);

    const voucher2 = await client.request('/admin/vouchers', { body: { amountDtk: 15 } });
    const revoked = await client.request(`/admin/vouchers/${voucher2.data.id}/revoke`, { body: {} });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.data.status, 'revoked');
    const r4 = await client.request('/vouchers/redeem', { body: { code: voucher2.data.code, idempotencyKey: uuid() } });
    assert.equal(r4.status, 409);

    const settings = await client.request('/admin/settings');
    assert.equal(settings.status, 200);
    const set = await client.request('/admin/settings', { body: { maintenance: true, reason: 'test maintenance', version: settings.data.version } });
    assert.equal(set.status, 200);
    assert.equal(set.data.maintenance, true);
    const blocked = await client.request('/calls', { body: { callerId: '+15551234567', destination: '+12125550148', idempotencyKey: uuid() } });
    assert.equal(blocked.status, 503);
    const stale = await client.request('/admin/settings', { body: { maintenance: false, reason: 'stale', version: settings.data.version } });
    assert.equal(stale.status, 409);
    const cleared = await client.request('/admin/settings', { body: { maintenance: false, gatewayState: 'online', reason: 'done', version: set.data.version } });
    assert.equal(cleared.status, 200);
    const call = await client.request('/calls', { body: { callerId: '+15551234567', destination: '+12125550148', idempotencyKey: uuid() } });
    assert.equal(call.status, 201);
    const terminated = await client.request(`/admin/calls/${call.data.call.id}/terminate`, { body: { reason: 'test terminate' } });
    assert.ok([200, 202].includes(terminated.status));

    const order = await client.request('/orders', { body: { packageId: 'starter', coin: 'btc' } });
    assert.equal(order.status, 201);
    const archived = await client.request('/admin/orders/archive', { body: { ids: [order.data.id] } });
    assert.equal(archived.status, 200);
    assert.equal(archived.data.updated, 1);
    const restored = await client.request(`/admin/orders/${order.data.id}/restore`, { body: {} });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.archived_at, null);

    const finance = await client.request('/admin/finance');
    assert.equal(finance.status, 200);
    assert.ok(Array.isArray(finance.data.ledger));
    assert.ok(finance.data.vouchers.redeemed >= 1);
    const health = await client.request('/admin/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.db.ok, true);
    assert.ok(health.data.channels.capacity >= 4);
    const audit = await client.request('/admin/audit');
    assert.equal(audit.status, 200);
    const actions = audit.data.events.map(e => e.action);
    assert.ok(actions.includes('voucher.create'));
    assert.ok(actions.includes('voucher.redeem'));
    assert.ok(actions.includes('user.adjust'));
    assert.ok(actions.includes('settings.update'));
  } finally {
    await ctx.close();
  }
});

test('call receipt persists cnam preview and signal snapshot', async () => {
  const ctx = await setupTestApp();
  try {
    const client = await httpClient(ctx.base);
    const auth = await client.request('/auth', { body: {} });
    client.setToken(auth.data.token);
    const created = await client.request('/calls', { body: { callerId: '+15551234567', destination: '+12125550148', idempotencyKey: uuid() } });
    const id = created.data.call.id;
    const saved = await client.request(`/calls/${id}/receipt`, { body: { cnamPreview: '  fedex  ', signal: { rttMs: 74.6, jitterMs: 2.2, lossPct: 0.4, codec: 'PCMU', packetsIn: 1200, packetsOut: 1180, energyPct: 37.5 } } });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.cnam_preview, 'FEDEX');
    assert.equal(saved.data.signal_quality.rttMs, 74.6);
    assert.equal(saved.data.signal_quality.codec, 'PCMU');
    assert.equal(saved.data.signal_quality.packetsIn, 1200);
    const stripped = await client.request(`/calls/${id}/receipt`, { body: { signal: { rttMs: -5, lossPct: 999, codec: '<script>' } } });
    assert.equal(stripped.status, 200);
    assert.equal(stripped.data.signal_quality.rttMs, 0);
    assert.equal(stripped.data.signal_quality.lossPct, 100);
    assert.equal(stripped.data.signal_quality.codec, undefined);
  } finally { await ctx.close(); }
});
