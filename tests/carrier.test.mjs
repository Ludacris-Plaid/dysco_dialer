import test from 'node:test';
import assert from 'node:assert/strict';
import { SipupClient } from '../src/carriers/sipup-client.mjs';
import { NowPaymentsClient, MockPaymentsClient } from '../src/carriers/nowpayments.mjs';
import { buildOriginateCommand, FreeSwitchProvider } from '../src/voice/freeswitch.mjs';
import { parseEslFrame } from '../src/voice/freeswitch-esl.mjs';

test('SIPUP client authenticates and reads documented resources', async () => {
  const seen = [];
  const client = new SipupClient({
    apiKey: 'test-secret',
    fetchImpl: async (url, options) => {
      seen.push({ url, options });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });
  assert.deepEqual(await client.listDevices(), { ok: true });
  assert.equal(seen[0].url, 'https://sipup.org/api/v1/external/devices');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer test-secret');
});

test('SIPUP device operations use documented number/name and SRTP payloads', async () => {
  const seen = [];
  const client = new SipupClient({
    apiKey: 'key',
    fetchImpl: async (url, options) => {
      seen.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });
  await client.updateDeviceCallerId(123, '33787300133', 'Support');
  await client.updateDeviceSrtp(123, true);
  assert.deepEqual(seen[0].body, { number: '33787300133', name: 'Support' });
  assert.equal(seen[1].body.enabled, true);
  assert.match(seen[1].url, /\/devices\/123\/srtp-encryption$/);
});

test('SIPUP retries honor Retry-After exactly instead of capping at five seconds', async () => {
  const sleeps = [];
  let calls = 0;
  const client = new SipupClient({
    apiKey: 'key',
    sleep: async ms => sleeps.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: 'rate limit' }), { status: 429, headers: { 'retry-after': '60' } });
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });
  assert.deepEqual(await client.listDevices(), { data: [] });
  assert.deepEqual(sleeps, [60000]);
});

test('NOWPayments client creates and reads a normalized payment', async () => {
  const seen = [];
  const client = new NowPaymentsClient({
    apiKey: 'now-key',
    fetchImpl: async (url, options) => {
      seen.push({ url, options });
      return new Response(JSON.stringify({
        payment_id: '555', payment_status: 'waiting', pay_address: 'bc1qtest', pay_amount: '0.00123456',
        actually_paid: 0, price_amount: '5.00', price_currency: 'usd', pay_currency: 'btc', order_id: 'order-1'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });
  const created = await client.createPayment({ amountUsd: 5, coin: 'btc', orderId: 'order-1', ipnUrl: 'https://x/hooks/nowpayments', description: 'Credits' });
  assert.equal(created.providerId, '555');
  assert.equal(created.address, 'bc1qtest');
  assert.equal(seen[0].options.headers['x-api-key'], 'now-key');
  assert.equal(JSON.parse(seen[0].options.body).pay_currency, 'btc');
  const fetched = await client.getPayment('555');
  assert.equal(fetched.orderId, 'order-1');
  assert.equal(fetched.priceAmount, '5.00');
});

test('mock payment provider retains exact order amount and can settle', async () => {
  const provider = new MockPaymentsClient();
  const payment = await provider.createPayment({ amountUsd: 12.5, coin: 'usdttrc20', orderId: 'o1' });
  assert.equal(payment.status, 'waiting');
  assert.equal(payment.payCurrency, 'usdttrc20');
  const done = await provider.getPayment(payment.providerId);
  assert.equal(done.status, 'finished');
  assert.equal(done.priceAmount, '12.50');
});

test('ESL parser handles FreeSWITCH LF headers and reply-text frames', () => {
  const authRequest = parseEslFrame('Content-Type: auth/request\n\n');
  assert.equal(authRequest.headers['content-type'], 'auth/request');
  const authReply = parseEslFrame('Content-Type: command/reply\nReply-Text: +OK accepted\n\n');
  assert.equal(authReply.headers['reply-text'], '+OK accepted');
  const event = parseEslFrame('Content-Type: text/event-plain\nContent-Length: 29\n\nEvent-Name: CHANNEL_ANSWER\nX');
  assert.equal(event.headers['content-type'], 'text/event-plain');
  assert.match(event.body, /Event-Name: CHANNEL_ANSWER/);
});

test('FreeSWITCH originate sets requested caller ID on outbound SIP headers', () => {
  const command = buildOriginateCommand({
    gateway: 'sipup_01', destination: '+12125550148', callerId: '+442071838750', callerName: 'Support',
    aUuid: '11111111-1111-4111-8111-111111111111', callId: '22222222-2222-4222-8222-222222222222',
    extension: 'u1234567890abcdef1234', domain: 'dysco.local', maxSeconds: 300
  });
  assert.match(command, /^bgapi originate /);
  assert.match(command, /origination_caller_id_number=\+442071838750/);
  assert.match(command, /effective_caller_id_number=\+442071838750/);
  assert.doesNotMatch(command, /sip_from_user=/);
  assert.match(command, /sip_h_P-Asserted-Identity=<sip:\+442071838750@/);
  assert.match(command, /sip_h_Remote-Party-ID=<sip:\+442071838750@/);
  assert.match(command, /export_vars='dysco_call_id,origination_caller_id_number,/);
  assert.match(command, /call_timeout=65/);
  assert.match(command, /originate_timeout=65/);
  assert.match(command, /user\/u1234567890abcdef1234@dysco\.local &bridge\(sofia\/gateway\/sipup_01\/12125550148\)$/);
});

test('FreeSWITCH hangup treats an already-gone leg as terminated and reports real command failures', async () => {
  const gone = new FreeSwitchProvider({ esl: { async command() { throw new Error('NO_SUCH_CHANNEL'); } }, domain: 'dysco.local' });
  assert.equal(await gone.hangup({ a_leg_uuid: '11111111-1111-4111-8111-111111111111', b_leg_uuid: null }), true);
  const failed = new FreeSwitchProvider({ esl: { async command() { throw new Error('ESL timeout'); } }, domain: 'dysco.local' });
  await assert.rejects(failed.hangup({ a_leg_uuid: '11111111-1111-4111-8111-111111111111', b_leg_uuid: null }), /No carrier leg acknowledged hangup/);
});

test('FreeSWITCH originate rejects channel-variable and SIP header injection', () => {
  assert.throws(() => buildOriginateCommand({
    gateway: 'sipup_01', destination: '+12125550148', callerId: '+1,2',
    aUuid: '11111111-1111-4111-8111-111111111111', callId: '22222222-2222-4222-8222-222222222222',
    extension: 'u1234567890abcdef1234', domain: 'dysco.local', maxSeconds: 300
  }), /Invalid caller ID/);
});
