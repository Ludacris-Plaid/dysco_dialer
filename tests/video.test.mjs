import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, httpClient } from './helpers.mjs';
import { uuid } from '../src/core.mjs';

test('cloud video sessions: tenant isolation, capacity, face models, lifecycle, tier limits', async () => {
  const ctx = await setupTestApp({ configOverrides: { VIDEO_ENABLED: 'true', VIDEO_AGENT_TOKEN: 'agent-secret-123', VIDEO_PRICE_MILLI_PER_MIN: '0' } });
  try {
    const owner = await httpClient(ctx.base);
    const ownerAuth = await owner.request('/auth', { body: {} });
    owner.setToken(ownerAuth.data.token);
    const config = await owner.request('/config');
    assert.equal(config.data.videoEnabled, true);

    const models = await owner.request('/admin/video/models', { body: { label: 'Default Female', sourceKind: 'image', ref: 'local://default-female' } });
    assert.equal(models.status, 201);
    const publicModels = await owner.request('/video/models');
    assert.equal(publicModels.status, 200);
    assert.equal(publicModels.data.length, 1);

    const alice = await ctx.repo.bootstrapUser({ id: '111111111', name: 'Alice Tester' });
    const bob = await ctx.repo.bootstrapUser({ id: '222222222', name: 'Bob VIP' });
    await ctx.pool.query('update tenants set tier=$1 where id=$2', ['tester', alice.tenant_id]);
    await ctx.pool.query('update tenants set tier=$1 where id=$2', ['vip', bob.tenant_id]);
    alice.tenant_tier = 'tester'; bob.tenant_tier = 'vip';
    // two testers allowed, capacity default 4
    const s1 = await ctx.repo.allocateVideoSession(alice, { app: 'telegram', faceModelId: models.data.id });
    assert.equal(s1.state, 'allocating');
    assert.equal(s1.max_seconds, 900);
    await assert.rejects(() => ctx.repo.allocateVideoSession(alice, { app: 'telegram' }), /active video session/);
    const s2 = await ctx.repo.allocateVideoSession(bob, { app: 'whatsapp', faceModelId: models.data.id });
    assert.equal(s2.max_seconds, 10800);

    // isolation: bob cannot fetch alice's session
    await assert.rejects(() => ctx.repo.getVideoSession(bob, s1.id), /not found/);

    // agent claim + heartbeat + ready
    const claim = await fetch(`${ctx.base}/api/video/agent/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-secret-123' },
      body: JSON.stringify({ slot: 'slot-1', host: 'gpu-test' })
    }).then(r => r.json());
    assert.ok(claim.session);
    const hb = await fetch(`${ctx.base}/api/video/agent/heartbeat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-secret-123' },
      body: JSON.stringify({ sessionId: claim.session.id, state: 'ready', pairedAccount: '@alice_tg' })
    }).then(r => r.json());
    assert.equal(hb.session.state, 'ready');
    assert.equal(hb.session.paired_account, '@alice_tg');
    const badAgent = await fetch(`${ctx.base}/api/video/agent/claim`, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(badAgent.status, 403);

    // end wipes and unlocks
    assert.equal(claim.session.id, s1.id);
    const ended = await ctx.repo.endVideoSession(alice, s1.id, 'user ended');
    assert.equal(ended.state, 'ended');
    assert.ok(ended.ended_at);
    // admin sees sessions
    const adminList = await owner.request('/admin/video/sessions');
    assert.equal(adminList.status, 200);
    assert.ok(adminList.data.length >= 2);
    // non-admin blocked from admin video routes
    const aliceClient = await httpClient(ctx.base);
    // alice isn't owner; create a real session token via repo sessionToken
    const { sessionToken } = await import('../src/core.mjs');
    aliceClient.setToken(sessionToken({ id: alice.id, sv: alice.session_version }, ctx.config.sessionSecret));
    assert.equal((await aliceClient.request('/admin/video/sessions')).status, 403);
  } finally { await ctx.close(); }
});

test('video session billing settles once and caps duration by balance', async () => {
  const ctx = await setupTestApp({ configOverrides: { VIDEO_ENABLED: 'true', VIDEO_AGENT_TOKEN: 'agent-secret-123', VIDEO_PRICE_MILLI_PER_MIN: '200000' } });
  try {
    const owner = await ctx.repo.bootstrapUser({ id: '900000001', name: 'Owner' });
    const alice = await ctx.repo.bootstrapUser({ id: '111222333', name: 'Alice Video' });
    await ctx.pool.query('update tenants set tier=$1 where id=$2', ['vip', alice.tenant_id]);
    alice.tenant_tier = 'vip';
    await ctx.pool.query('update wallets set balance_milli=$2 where tenant_id=$1', [alice.tenant_id, 500000]);
    const session = await ctx.repo.allocateVideoSession(alice, { app: 'telegram' });
    assert.equal(session.rate_milli_per_min, 200000);
    assert.equal(session.max_seconds, 120); // 2.5 DTK * 2 DTK/min
    await ctx.pool.query("update video_sessions set state='ready', started_at=now()-interval '125 seconds' where id=$1", [session.id]);
    const ended = await ctx.repo.updateVideoSession(alice, session.id, { state: 'ended', endReason: 'user ended' });
    assert.equal(ended.state, 'ended');
    assert.equal(Number(ended.charge_milli), 400000);
  } finally { await ctx.close(); }
});

test('voice models: tenant scoping, session selection, admin create', async () => {
  const ctx = await setupTestApp({ configOverrides: { VIDEO_ENABLED: 'true', VIDEO_AGENT_TOKEN: 'agent-secret-123', VIDEO_PRICE_MILLI_PER_MIN: '0' } });
  try {
    const owner = await httpClient(ctx.base);
    const auth = await owner.request('/auth', { body: {} });
    owner.setToken(auth.data.token);
    const created = await owner.request('/admin/video/voices', { body: { label: 'Warm Male EN', engine: 'rvc', ref: 'models/warm-male-en' } });
    assert.equal(created.status, 201);
    const voices = await owner.request('/video/voices');
    assert.equal(voices.status, 200);
    assert.ok(voices.data.some(v => v.label === 'Warm Male EN'));
    const alice = await ctx.repo.bootstrapUser({ id: '111111112', name: 'Alice Voice' });
    alice.tenant_tier = 'vip';
    const session = await ctx.repo.allocateVideoSession(alice, { app: 'telegram', voiceModelId: created.data.id });
    assert.equal(session.voice_model_id, created.data.id);
    assert.equal(session.voice_model_label, 'Warm Male EN');
    const claim = await fetch(`${ctx.base}/api/video/agent/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-secret-123' }, body: JSON.stringify({ slot: 'slot-1', host: 'gpu-test' }) }).then(r => r.json());
    assert.equal(claim.session.voice_ref, 'models/warm-male-en');
    assert.equal(claim.session.voice_engine, 'rvc');
  } finally { await ctx.close(); }
});
