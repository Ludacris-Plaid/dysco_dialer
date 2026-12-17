import { COIN_META, uuid } from '../core.mjs';

export class PaymentProviderError extends Error {
  constructor(message, status = 502, details = null) {
    super(message);
    this.name = 'PaymentProviderError';
    this.status = status;
    this.details = details;
  }
}

function normalize(raw) {
  return {
    providerId: raw.payment_id == null ? null : String(raw.payment_id),
    status: String(raw.payment_status || 'waiting').toLowerCase(),
    address: raw.pay_address || null,
    payAmount: raw.pay_amount == null ? null : String(raw.pay_amount),
    actuallyPaid: raw.actually_paid == null ? null : String(raw.actually_paid),
    priceAmount: raw.price_amount == null ? null : String(raw.price_amount),
    priceCurrency: raw.price_currency ? String(raw.price_currency).toLowerCase() : null,
    payCurrency: raw.pay_currency ? String(raw.pay_currency).toLowerCase() : null,
    orderId: raw.order_id == null ? null : String(raw.order_id),
    paymentUri: raw.payment_uri || null,
    network: raw.network || null,
    expiresAt: raw.expiration_estimate_date || raw.valid_until || null,
    raw
  };
}

export class NowPaymentsClient {
  constructor({ apiKey, baseUrl = 'https://api.nowpayments.io/v1', fetchImpl = fetch, timeoutMs = 15000 } = {}) {
    if (!apiKey) throw new Error('NOWPAYMENTS_API_KEY is required');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { 'x-api-key': this.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw new PaymentProviderError(`NOWPayments unavailable: ${error.message}`);
    }
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 500) }; }
    if (!response.ok) throw new PaymentProviderError(`NOWPayments API ${response.status}`, 502, data);
    return data;
  }

  async createPayment({ amountUsd, coin, orderId, ipnUrl, description }) {
    const raw = await this.request('/payment', {
      method: 'POST',
      body: {
        price_amount: Number(amountUsd),
        price_currency: 'usd',
        pay_currency: coin,
        order_id: orderId,
        order_description: description,
        ipn_callback_url: ipnUrl
      }
    });
    return normalize(raw);
  }

  async getPayment(providerId) {
    return normalize(await this.request(`/payment/${encodeURIComponent(providerId)}`));
  }
}

export class MockPaymentsClient {
  constructor() { this.orders = new Map(); }

  async createPayment({ amountUsd, coin, orderId }) {
    const providerId = `mock:${coin}:${orderId}`;
    const address = coin === 'btc'
      ? 'bc1qmvp7dysco7demo9k4m2u8v6x3n5c0a1w2e3r4t5'
      : coin === 'ltc'
        ? 'ltc1qmvp7dysco7demo9k4m2u8v6x3n5c0a1w2e3r4'
        : 'TMvp7DyscoDemo9K4M2U8V6X3N5C0A1W2E3';
    const payment = normalize({
      payment_id: providerId,
      payment_status: 'waiting',
      pay_address: address,
      pay_amount: coin === 'btc' ? (amountUsd / 65000).toFixed(8) : coin === 'ltc' ? (amountUsd / 90).toFixed(8) : amountUsd.toFixed(6),
      actually_paid: 0,
      price_amount: amountUsd.toFixed(2),
      price_currency: 'usd',
      pay_currency: coin,
      order_id: orderId,
      network: COIN_META[coin].network,
      expiration_estimate_date: new Date(Date.now() + 30 * 60 * 1000).toISOString()
    });
    this.orders.set(providerId, payment);
    return payment;
  }

  async getPayment(providerId) {
    const payment = this.orders.get(String(providerId));
    if (!payment) throw new PaymentProviderError('Unknown mock payment', 404);
    return normalize({
      ...payment.raw,
      payment_status: 'finished',
      actually_paid: payment.payAmount
    });
  }
}

export function createPaymentProvider(config, fetchImpl) {
  return config.paymentsProvider === 'nowpayments'
    ? new NowPaymentsClient({ apiKey: config.nowpayments.apiKey, baseUrl: config.nowpayments.baseUrl, fetchImpl })
    : new MockPaymentsClient();
}
