import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, httpClient, fund } from './helpers.mjs';
import { createHmac } from 'node:crypto';
import { uuid } from '../src/core.mjs';

function initDataFor(botToken, user, queryId = uuid()) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: queryId, user: JSON.stringify(user) };
  const data = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  fields.hash = createHmac('sha256', secret).update(data).digest('hex');
  return new URLSearchParams(fields).toString();
}

test('tenant tiers isolate users and admin is only the configured owner', async () => {
  const ctx = await setupTestApp({ configOverrides: { TELEGRAM_BOT_TOKEN: 'test-bot-token-123' } });
  try {
    const owner = await ctx.repo.bootstrapUser({ id: '900000001', name: 'Test Operator' });
    const alice = await ctx.repo.bootstrapUser({ id: '111111111', name: 'Alice Tester' });
    const bob = await ctx.repo.bootstrapUser({ id: '222222222', name: 'Bob VIP' });
    assert.notEqual(alice.tenant_id, bob.tenant_id);

    // initData auth for real non-owner users
    const client = await httpClient(ctx.base);
    const aliceAuth = await client.request('/auth', { body: { initData: initDataFor('test-bot-token-123', { id: 111111111, first_name: 'Alice Tester' }) } });
    assert.equal(aliceAuth.status, 200);
    assert.equal(aliceAuth.data.user.admin, false);
    client.setToken(aliceAuth.data.token);
    const aliceMe = await client.request('/me');
    assert.equal(aliceMe.data.admin, false);
    assert.equal(aliceMe.data.tenant.tier, 'customer');

    const bobClient = await httpClient(ctx.base);
    const bobAuth = await bobClient.request('/auth', { body: { initData: initDataFor('test-bot-token-123', { id: 222222222, first_name: 'Bob VIP' }) } });
    assert.equal(bobAuth.status, 200);
    assert.equal(bobAuth.data.user.admin, false);
    bobClient.setToken(bobAuth.data.token);

    // owner admin updates tier to tester and vip
    await ctx.pool.query('update tenants set tier=$1 where id=$2', ['tester', alice.tenant_id]);
    await ctx.pool.query('update tenants set tier=$1 where id=$2', ['vip', bob.tenant_id]);

    // tier caps quote duration
    await fund(ctx.repo, alice, 5_000_000);
    await fund(ctx.repo, bob, 5_000_000);
    const aliceQuote = await ctx.repo.quote({ ...alice, tenant_tier: 'tester' }, '+12125550148');
    const bobQuote = await ctx.repo.quote({ ...bob, tenant_tier: 'vip' }, '+12125550148');
    assert.equal(aliceQuote.max_seconds, 180);
    assert.equal(bobQuote.max_seconds, 600);

    // contacts isolated
    await ctx.repo.saveContact(alice, 'Alice Mom', '+12125550001');
    await ctx.repo.saveContact(bob, 'Bob Dad', '+12125550002');
    assert.equal((await ctx.repo.listContacts(alice)).length, 1);
    assert.equal((await ctx.repo.listContacts(bob))[0].name, 'Bob Dad');

    // calls isolated and admin only sees own list
    const aliceCall = await ctx.repo.reserveCall(alice, { callerId: '+15551110001', destination: '+12125550148', idempotencyKey: uuid() });
    const bobCall = await ctx.repo.reserveCall(bob, { callerId: '+15552220002', destination: '+12125550148', idempotencyKey: uuid() });
    const aliceCalls = await ctx.repo.listCalls(alice);
    const bobCalls = await ctx.repo.listCalls(bob);
    assert.deepEqual(aliceCalls.map(c => c.id), [aliceCall.id]);
    assert.deepEqual(bobCalls.map(c => c.id), [bobCall.id]);
    assert.equal((await ctx.repo.listCalls(owner)).length, 0);

    // wallet and ledger isolated
    const aliceWallet = await ctx.repo.wallet(alice);
    const bobWallet = await ctx.repo.wallet(bob);
    assert.equal(aliceWallet.balance_milli - aliceWallet.reserved_milli >= 0, true);
    assert.ok(aliceWallet.ledger.every(l => l.id));
    assert.notEqual(aliceWallet.ledger.length, 0);
    assert.equal(bobWallet.ledger.length, 1);

    // alice cannot send admin routes
    const forbidden = await client.request('/admin/users');
    assert.equal(forbidden.status, 403);

    // admin update tier via API (owner)
    const ownerClient = await httpClient(ctx.base);
    const ownerAuth = await ownerClient.request('/auth', { body: {} });
    ownerClient.setToken(ownerAuth.data.token);
    const tierUpdate = await ownerClient.request(`/admin/users/${bob.id}`, { body: { tier: 'vip' } });
    assert.equal(tierUpdate.status, 200);
    const bobRow = await ctx.pool.query(
      `select t.tier from memberships m join tenants t on t.id=m.tenant_id where m.user_id=$1 limit 1`, [bob.id]
    );
    assert.equal(bobRow.rows[0].tier, 'vip');

    // create user with tier
    const created = await ownerClient.request('/admin/users', { body: { telegramId: '333333333', name: 'Cara Customer', tier: 'tester' } });
    assert.equal(created.status, 201);
    assert.equal(created.data.user.tier, 'tester');
  } finally {
    await ctx.close();
  }
});

test('locked caller id is per-user and survives reload', async () => {
  const ctx = await setupTestApp({ configOverrides: { TELEGRAM_BOT_TOKEN: 'test-bot-token-123' } });
  try {
    const client = await httpClient(ctx.base);
    const auth = await client.request('/auth', { body: {} });
    client.setToken(auth.data.token);
    const locked = await client.request('/me/locked-caller-id', { body: { callerId: '17805550100' } });
    assert.equal(locked.status, 200);
    assert.equal(locked.data.locked_caller_id, '17805550100');
    const me = await client.request('/me');
    assert.equal(me.data.user.locked_caller_id, '17805550100');
    const unlocked = await client.request('/me/locked-caller-id', { body: { callerId: null } });
    assert.equal(unlocked.data.locked_caller_id, null);
  } finally { await ctx.close(); }
});

test('locked destination is per-user and validated', async () => {
  const ctx = await setupTestApp();
  try {
    const client = await httpClient(ctx.base);
    const auth = await client.request('/auth', { body: {} });
    client.setToken(auth.data.token);
    const bad = await client.request('/me/locked-destination', { body: { destination: 'abc' } });
    assert.equal(bad.status, 400);
    const set = await client.request('/me/locked-destination', { body: { destination: '5873358767' } });
    assert.equal(set.status, 400); // needs +1 international from client toE164; server normalizeNumber wants +
    const ok = await client.request('/me/locked-destination', { body: { destination: '+15873358767' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.locked_destination, '+15873358767');
    const me = await client.request('/me');
    assert.equal(me.data.user.locked_destination, '+15873358767');
    const clear = await client.request('/me/locked-destination', { body: { destination: null } });
    assert.equal(clear.data.locked_destination, null);
  } finally { await ctx.close(); }
});

test('recordings: keep last 3 unsaved, save/delete, tenant isolation', async () => {
  const ctx = await setupTestApp();
  try {
    const alice = await ctx.repo.bootstrapUser({ id: '111111111', name: 'Alice Rec' });
    const bob = await ctx.repo.bootstrapUser({ id: '222222222', name: 'Bob Rec' });
    const mkCall = async (user, idx) => {
      const key = `rec-${user.id}-${idx}-${Math.random()}`;
      const row = (await ctx.pool.query(
        `insert into calls(tenant_id,user_id,caller_id,destination,label,rate_milli_per_min,max_seconds,hold_milli,state,idempotency_key,request_fingerprint)
         values($1,$2,'+15550000001','+12125550148','North America',100000,600,100000,'ended',$3,$3) returning *`,
        [user.tenant_id, user.id, key]
      )).rows[0];
      return row;
    };
    for (let i = 0; i < 4; i++) {
      const call = await mkCall(alice, i);
      await ctx.repo.createRecording({ call, filename: `dysco-${call.id}.wav` });
      await new Promise(r => setTimeout(r, 5));
    }
    let list = await ctx.repo.listRecordings(alice);
    assert.equal(list.length, 4);
    const pruned = await ctx.repo.pruneUnsavedRecordings(alice, 3);
    assert.equal(pruned.length, 1);
    list = await ctx.repo.listRecordings(alice);
    assert.equal(list.length, 3);
    const saved = await ctx.repo.setRecordingSaved(alice, list[0].id, true);
    assert.equal(saved.saved, true);
    assert.deepEqual(await ctx.repo.listRecordings(bob), []);
    await assert.rejects(() => ctx.repo.getRecording(bob, list[0].id), /not found/);
    await ctx.repo.deleteRecording(alice, list[0].id);
    assert.equal((await ctx.repo.listRecordings(alice)).length, 2);
    const anon = await fetch(`${ctx.base}/api/recordings`);
    assert.equal(anon.status, 401);
  } finally { await ctx.close(); }
});
