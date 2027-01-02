import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestApp, httpClient } from './helpers.mjs';
import { hmac, sorted, sessionToken, uuid } from '../src/core.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('single Telegram Mini App API completes crypto purchase, spoofed call, contacts, and admin flow', async () => {
  const ctx = await setupTestApp();
  try {
    const client = await httpClient(ctx.base);
    const config = await client.request('/config');
    assert.equal(config.status, 200);
    assert.equal(config.data.live, false);
    assert.equal(config.data.standardVoiceRateMilli, 50000);
    assert.equal(config.data.voiceBillingIncrementSeconds, 1);
    assert.equal(config.data.voiceMinimumBillableSeconds, 0);
    assert.deepEqual(Object.keys(config.data.coins).sort(), ['btc', 'eth', 'ltc', 'sol', 'trx', 'usdttrc20']);
    const auth = await client.request('/auth', { body: {} });
    assert.equal(auth.status, 200);
    client.setToken(auth.data.token);
    const me = await client.request('/me');
    assert.equal(me.data.admin, true);
    assert.equal(me.data.wallet.balance_milli, 1000000000000);
    assert.equal(me.data.wallet.unlimited, true);

    const quote = await client.request('/quote', { body: { destination: '+12125550148', callerId: '+99912345678' } });
    assert.equal(quote.status, 200);
    assert.equal(quote.data.rate_milli_per_min, 50000);
    assert.equal(quote.data.unlimited, true);
    const packages = await client.request('/packages');
    assert.equal(packages.data.length, 6);
    const order = await client.request('/orders', { body: { packageId: 'starter', coin: 'btc' } });
    assert.equal(order.status, 201);
    assert.equal(order.data.status, 'waiting');
    assert.match(order.data.address, /^bc1q/);
    assert.equal(Number(order.data.pay_amount), 0.00007692);
    const synced = await client.request(`/orders/${order.data.id}/sync`, { body: {} });
    assert.equal(synced.status, 200);
    assert.equal(synced.data.status, 'finished');
    assert.ok(synced.data.credited_at);
    const duplicateSync = await client.request(`/orders/${order.data.id}/sync`, { body: {} });
    assert.equal(duplicateSync.data.status, 'finished');
    assert.equal((await client.request('/wallet')).data.balance_milli, 1000000500000);

    const key = uuid();
    const created = await client.request('/calls', { body: { callerId: '+81 90 1234 5678', destination: '+12125550148', idempotencyKey: key } });
    assert.equal(created.status, 201);
    assert.equal(created.data.call.caller_id, '+819012345678');
    assert.equal(created.data.call.state, 'queued');
    const duplicate = await client.request('/calls', { body: { callerId: '+819012345678', destination: '+12125550148', idempotencyKey: key } });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.data.duplicate, true);
    assert.equal(duplicate.data.call.id, created.data.call.id);
    const blocked = await client.request('/calls', { body: { callerId: '+15551234567', destination: '+12125550148', idempotencyKey: uuid() } });
    assert.equal(blocked.status, 409);

    let call;
    for (let i = 0; i < 30; i++) {
      call = (await client.request(`/calls/${created.data.call.id}`)).data;
      if (call.state === 'connected') break;
      await sleep(100);
    }
    assert.equal(call.state, 'connected');
    assert.ok(call.started_at);
    const ended = await client.request(`/calls/${call.id}/end`, { body: {} });
    assert.equal(ended.status, 200);
    assert.equal(ended.data.state, 'ended');
    assert.equal(ended.data.reason, 'User ended');
    assert.equal((await client.request('/me')).data.wallet.reserved_milli, 0);

    const contact = await client.request('/contacts', { body: { name: 'Target', number: '+1 (212) 555-0148' } });
    assert.equal(contact.status, 201);
    assert.equal(contact.data.number, '+12125550148');
    assert.equal((await client.request('/contacts')).data[0].name, 'Target');
    const history = await client.request('/calls');
    assert.equal(history.data[0].caller_id, '+819012345678');
    const admin = await client.request('/admin');
    assert.equal(admin.status, 200);
    assert.equal(admin.data.devices.length, 4);
    assert.ok(admin.data.stats.calls >= 1);
    const rate = await client.request('/admin/rates', { body: { prefix: '+33', label: 'France', rate: 18000, providerCost: 14000, enabled: true } });
    assert.equal(rate.status, 200);
    assert.equal(rate.data.prefix, '+33');
    const tooCheap = await client.request('/admin/rates', { body: { prefix: '+34', label: 'Spain', rate: 1000, providerCost: 14000, enabled: true } });
    assert.equal(tooCheap.status, 400);
    assert.match(tooCheap.data.error, /at least 3x/);

    const other = await ctx.repo.bootstrapUser({ id: '999999', name: 'Other' });
    const otherToken = sessionToken(other, ctx.config.sessionSecret);
    const foreign = await client.request('/calls', { headers: { Authorization: `Bearer ${otherToken}` } });
    assert.equal(foreign.status, 200);
    assert.equal(foreign.data.length, 0);
    const forbiddenAdmin = await client.request('/admin', { headers: { Authorization: `Bearer ${otherToken}` } });
    assert.equal(forbiddenAdmin.status, 403);

    const response = await fetch(`${ctx.base}/`);
    const pageText = await response.text();
    assert.equal(response.status, 200);
    assert.match(pageText, /Dysco Dialer/);
    assert.match(response.headers.get('content-security-policy'), /telegram\.org/);
    assert.match(pageText, /telegram-web-app\.js/);
  } finally { await ctx.close(); }
});

function fakePayment(orderId, overrides = {}) {
  return {
    providerId: `pay-${orderId}`, status: 'waiting', address: null,
    payAmount: '5.000000', actuallyPaid: '0', priceAmount: '5.00', priceCurrency: 'usd',
    payCurrency: 'usdttrc20', orderId, paymentUri: null, network: 'tron', expiresAt: null,
    ...overrides
  };
}

test('FreeSWITCH XML-CURL accepts form-encoded directory requests and checks password', async () => {
  const ctx = await setupTestApp({ configOverrides: { FREESWITCH_XML_PASSWORD: 'xml-pass' } });
  try {
    const user = await ctx.repo.bootstrapUser({ id: '9001', name: 'SIP User' });
    await ctx.pool.query(
      `insert into sip_credentials(username,password,user_id,expires_at) values('u_xml_test','sip-password',$1,now()+interval '1 hour')`, [user.id]
    );
    const auth = `Basic ${Buffer.from('dysco-xml:xml-pass').toString('base64')}`;
    const okResponse = await fetch(`${ctx.base}/freeswitch/xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: auth },
      body: new URLSearchParams({ section: 'directory', user: 'u_xml_test', pass: 'sip-password', domain: 'dysco.local', action: 'sip_auth' })
    });
    assert.equal(okResponse.status, 200);
    const xml = await okResponse.text();
    assert.match(xml, /<user id="u_xml_test">/);
    assert.match(xml, /value="sip-password"/);
    const wrong = await fetch(`${ctx.base}/freeswitch/xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: auth },
      body: new URLSearchParams({ section: 'directory', user: 'u_xml_test', pass: 'wrong', action: 'sip_auth' })
    });
    assert.match(await wrong.text(), /not found/);
  } finally { await ctx.close(); }
});

test('payment sync rejects wrong asset and underpayment, credits once, and verifies IPN signatures', async () => {
  let current = null;
  const paymentProvider = {
    async createPayment({ amountUsd, coin, orderId }) {
      const payAmount = coin === 'usdttrc20' ? amountUsd.toFixed(6) : coin === 'btc' ? (amountUsd / 65000).toFixed(8) : (amountUsd / 90).toFixed(8);
      current = { orderId, coin, payAmount, priceAmount: amountUsd.toFixed(2) };
      return fakePayment(orderId, { payCurrency: coin, payAmount, priceAmount: current.priceAmount, address: coin === 'btc' ? 'bc1qtest' : coin === 'ltc' ? 'ltc1qtest' : 'TTest' });
    },
    async getPayment(providerId) {
      return fakePayment(current.orderId, {
        providerId, payCurrency: current.coin, payAmount: current.payAmount, priceAmount: current.priceAmount,
        status: 'finished', actuallyPaid: current.payAmount
      });
    }
  };
  const ctx = await setupTestApp({
    configOverrides: {
      PAYMENTS_PROVIDER: 'nowpayments', NOWPAYMENTS_API_KEY: 'np-key', NOWPAYMENTS_IPN_SECRET: 'ipn-secret'
    },
    paymentProvider
  });
  try {
    const client = await httpClient(ctx.base);
    client.setToken((await client.request('/auth', { body: {} })).data.token);
    let order = (await client.request('/orders', { body: { packageId: 'starter', coin: 'btc' } })).data;
    const original = paymentProvider.getPayment.bind(paymentProvider);

    paymentProvider.getPayment = async id => fakePayment(current.orderId, {
      providerId: id, payCurrency: 'ltc', payAmount: current.payAmount, priceAmount: current.priceAmount,
      status: 'finished', actuallyPaid: current.payAmount
    });
    assert.equal((await client.request(`/orders/${order.id}/sync`, { body: {} })).status, 409);
    assert.equal((await client.request('/wallet')).data.balance_milli, 1000000000000);

    paymentProvider.getPayment = async id => fakePayment(current.orderId, {
      providerId: id, payCurrency: 'btc', payAmount: current.payAmount, priceAmount: current.priceAmount,
      status: 'finished', actuallyPaid: '0.00001'
    });
    const under = await client.request(`/orders/${order.id}/sync`, { body: {} });
    assert.equal(under.status, 200);
    assert.equal(under.data.status, 'partially_paid');
    assert.equal((await client.request('/wallet')).data.balance_milli, 1000000000000);

    paymentProvider.getPayment = async id => fakePayment(current.orderId, {
      providerId: id, payCurrency: current.coin, payAmount: current.payAmount, priceAmount: current.priceAmount,
      status: 'finished', actuallyPaid: current.payAmount
    });
    const paid = await client.request(`/orders/${order.id}/sync`, { body: {} });
    assert.equal(paid.data.status, 'finished');
    assert.ok(paid.data.credited_at);
    const paidAgain = await client.request(`/orders/${order.id}/sync`, { body: {} });
    assert.ok(paidAgain.data.credited_at);
    assert.equal((await client.request('/wallet')).data.balance_milli, 1000000500000);

    order = (await client.request('/orders', { body: { packageId: 'pro', coin: 'usdttrc20' } })).data;
    const body = { payment_id: order.provider_id, payment_status: 'finished', order_id: order.id };
    const forged = await fetch(`${ctx.base}/hooks/nowpayments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': 'bad' }, body: JSON.stringify(body)
    });
    assert.equal(forged.status, 403);
    const signature = hmac('sha512', 'ipn-secret', JSON.stringify(sorted(body)));
    const hook = await fetch(`${ctx.base}/hooks/nowpayments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': signature }, body: JSON.stringify(body)
    });
    assert.equal(hook.status, 200);
    const hookJson = await hook.json();
    assert.equal(hookJson.status, 'finished');
    assert.equal((await client.request('/wallet')).data.balance_milli, 1000003250000);
  } finally { await ctx.close(); }
});
