import { centsToDecimal, compareDecimal } from './core.mjs';

const paymentError = message => Object.assign(new Error(message), {status:409});

/** Validate provider responses before exposing a deposit address or crediting a wallet.
 * A changed crypto quote is deliberately rejected for review, not silently accepted.
 */
export function validatePaymentSnapshot(order, payment, {initial = false} = {}) {
  if (!payment || !payment.providerId ||
      (!initial && String(payment.providerId) !== String(order.provider_id))) throw paymentError('Payment ID mismatch');
  if (String(payment.orderId || '') !== String(order.id)) throw paymentError('Payment order mismatch');
  if (String(payment.payCurrency || '').toLowerCase() !== order.coin) throw paymentError('Payment asset mismatch');
  if (String(payment.priceCurrency || '').toLowerCase() !== 'usd') throw paymentError('Payment fiat currency mismatch');
  try {
    if (compareDecimal(payment.priceAmount, centsToDecimal(order.usd_cents)) !== 0) throw paymentError('Payment price mismatch');
    if (compareDecimal(payment.payAmount, '0') <= 0) throw paymentError('Invalid payment amount');
    if (!initial && compareDecimal(payment.payAmount, order.pay_amount) !== 0) throw paymentError('Payment quote changed; operator review required');
    if (initial && (typeof payment.address !== 'string' || !payment.address.trim())) throw paymentError('Payment address missing');
    if (!initial && payment.address && order.address && payment.address !== order.address) throw paymentError('Payment address changed; operator review required');
    if (payment.status === 'finished') {
      if (compareDecimal(payment.actuallyPaid, payment.payAmount) < 0) {
        return {...payment, status:'partially_paid'};
      }
    }
    return payment;
  } catch (error) {
    if (error.status) throw error;
    throw paymentError('Invalid provider payment amount');
  }
}
