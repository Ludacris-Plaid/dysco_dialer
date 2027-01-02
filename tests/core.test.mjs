import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  telegramIdentity, verifyIpn, hmac, sorted, bill, maxSeconds, normalizeNumber, minRetailMilliPerMin,
  normalizeCallerId, compareDecimal, centsToDecimal, sessionToken, verifySessionToken, STANDARD_VOICE_RATE_MILLI
} from '../src/core.mjs';

test('Telegram Mini App signature, freshness, and user extraction', () => {
  const p = new URLSearchParams({ auth_date: '1000', user: JSON.stringify({ id: 123, first_name: 'Ada' }) });
  const secret = createHmac('sha256', 'WebAppData').update('bot').digest();
  p.set('hash', hmac('sha256', secret, [...p].sort().map(([k, v]) => `${k}=${v}`).join('\n')));
  const id = telegramIdentity(p.toString(), 'bot', 1001);
  assert.equal(id.id, '123');
  assert.equal(id.name, 'Ada');
  assert.equal(id.hash.length, 64);
  assert.throws(() => telegramIdentity(p.toString(), 'bot', 1400), /Invalid Telegram/);
  assert.throws(() => telegramIdentity(p.toString(), 'wrong', 1001), /Invalid Telegram/);
});

test('NOWPayments canonical IPN verification', () => {
  const body = { z: { b: 1, a: 2 }, a: 'finished' };
  const signature = hmac('sha512', 'secret', JSON.stringify(sorted(body)));
  assert.equal(verifyIpn(body, signature, 'secret'), true);
  assert.equal(verifyIpn({ ...body, a: 'waiting' }, signature, 'secret'), false);
});

test('integer billing and destination validation', () => {
  assert.equal(bill(100000, 0), 0);
  assert.equal(bill(100000, 1), 1667);
  assert.equal(bill(100000, 60), 100000);
  assert.equal(bill(100000, 61), 101667);
  assert.equal(maxSeconds(100000, 99999, 600), 59);
  assert.equal(maxSeconds(100000, 100000, 600), 60);
  assert.equal(maxSeconds(100000, 500000, 600), 300);
  assert.equal(minRetailMilliPerMin(8000, 3), 2400);
  assert.equal(minRetailMilliPerMin(8001, 3), 2401);
  assert.equal(normalizeNumber('+1 (212) 555-0148'), '+12125550148');
  assert.throws(() => normalizeNumber('911'));
});

test('caller ID is arbitrary and safe for carrier channel variables', () => {
  assert.equal(normalizeCallerId('+44 20 7183 8750'), '+442071838750');
  assert.equal(normalizeCallerId('1-780-555-0100'), '17805550100');
  assert.equal(normalizeCallerId('911'), '911');
  assert.throws(() => normalizeCallerId('+1\r\nuuid_kill 123'), /3 to 32/);
  assert.throws(() => normalizeCallerId('ab'), /3 to 32/);
  assert.throws(() => normalizeCallerId('1'.repeat(33)), /3 to 32/);
});

test('exact decimal comparisons prevent float payment errors', () => {
  assert.equal(compareDecimal('0.1', '0.10000000'), 0);
  assert.equal(compareDecimal('10.00000001', '10'), 1);
  assert.equal(compareDecimal('0.00000009', '0.0000001'), -1);
  assert.equal(centsToDecimal(1250), '12.50');
  assert.throws(() => compareDecimal('1e3', '1000'));
});

test('signed session round trip and tamper rejection', () => {
  const user = { id: '0b5c2b60-79ef-4a0e-8c37-c31ca0d68452', session_version: 2 };
  const token = sessionToken(user, 'secret');
  assert.equal(verifySessionToken(token, 'secret').uid, user.id);
  assert.equal(verifySessionToken(token, 'secret').sv, 2);
  assert.throws(() => verifySessionToken(`${token}x`, 'secret'));
  assert.throws(() => verifySessionToken(token, 'other'));
});

test('standard half-dollar voice rate bills every connected second without a minute minimum', () => {
  const r = STANDARD_VOICE_RATE_MILLI;
  assert.equal(r, 50000);
  assert.equal(bill(r, 0), 0);
  assert.equal(bill(r, 1), 834);
  assert.equal(bill(r, 2), 1667);
  assert.equal(bill(r, 10), 8334);
  assert.equal(bill(r, 30), 25000);
  assert.equal(bill(r, 60), 50000);
  assert.equal(bill(r, 61), 50834);
  assert.equal(bill(r, 90), 75000);
  assert.equal(bill(r, 600), 500000);
  assert.equal(maxSeconds(r, 833), 0);
  assert.equal(maxSeconds(r, 834), 1);
  assert.equal(maxSeconds(r, 1666), 1);
  assert.equal(maxSeconds(r, 1667), 2);
  assert.equal(maxSeconds(r, 49999), 59);
  assert.equal(maxSeconds(r, 100000), 120);
  assert.equal(maxSeconds(r, 500000), 600);
  // Existing 3x admin margin floor: all initial seed routes are below the threshold.
  for (const cost of [8000, 12000, 16000, 32000, 64000]) {
    assert.ok(minRetailMilliPerMin(cost, 3) <= r);
  }
});

test('per-second authorization is the largest affordable whole-second cap', () => {
  for (const rate of [1, 59, 60, 61, 50000, 100000, 999999]) {
    for (const balance of [0, 1, 59, 833, 834, 1666, 1667, 49999, 50000, 500000]) {
      const cap = maxSeconds(rate, balance, 600);
      assert.ok(bill(rate, cap) <= balance);
      if (cap < 600) assert.ok(bill(rate, cap + 1) > balance);
    }
  }
  assert.equal(maxSeconds(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), 60);
  assert.equal(bill(Number.MAX_SAFE_INTEGER, 60), Number.MAX_SAFE_INTEGER);
  assert.throws(() => bill(Number.MAX_SAFE_INTEGER, 61), /safe integer/);
  assert.throws(() => bill(50000, -1), /Invalid/);
  assert.throws(() => bill(50000, 1.5), /Invalid/);
});
