'use strict';
const crypto = require('crypto');

// Vibed signs each webhook: X-Vibed-Signature = hex HMAC-SHA256(raw body, secret)
function verifySignature(rawBody, signature, secret) {
  if (!secret || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sign(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

// Normalise a Vibed event into a sponsor-readable receipt. Returns null
// for events that are not receipts (test.ping, balance.low, ...).
function receiptFromEvent(event) {
  if (!event || !event.type) return null;
  const d = event.data || {};
  const base = {
    id: event.id || null,
    at: event.created_at || new Date().toISOString(),
    cardId: d.card_id || (d.payment && d.payment.card_id) || null,
    clientRef: d.client_ref || (d.payment && d.payment.client_ref) || null,
    livemode: event.livemode !== false,
  };
  switch (event.type) {
    case 'card.issued':
      return { ...base, kind: 'card_issued', label: 'Card issued', amountUsd: 0, status: d.status || 'active' };
    case 'topup.completed':
      return { ...base, kind: 'topup', label: 'Top-up landed', amountUsd: Math.abs(d.amount_usd ?? d.amount ?? 0), status: 'completed' };
    case 'topup.failed':
      return { ...base, kind: 'topup', label: 'Top-up failed, refunded to API balance', amountUsd: Math.abs(d.amount_usd ?? d.amount ?? 0), status: 'failed' };
    case 'card.transaction': {
      const amount = d.amount_usd ?? d.amount ?? 0;
      const declined = d.status === 'declined' || Boolean(d.decline_reason);
      return {
        ...base,
        kind: amount > 0 ? 'topup' : 'purchase',
        label: d.description || d.merchant || 'Card transaction',
        amountUsd: amount,
        status: declined ? 'declined' : (d.status || 'success'),
        declineReason: d.decline_reason || null,
      };
    }
    case 'payment.completed':
    case 'payment.failed':
    case 'payment.expired':
    case 'payment.underpaid': {
      const pay = d.payment || {};
      const status = pay.status || event.type.split('.')[1];
      const labels = {
        completed: 'Sponsor paid in USDC on Solana, card loaded',
        failed: 'USDC payment failed, money in API balance',
        expired: 'USDC payment link expired unpaid',
        underpaid: 'USDC payment underpaid, card not loaded',
      };
      return {
        ...base, kind: 'usdc_payment', paymentId: pay.id || null,
        cardId: base.cardId || pay.card_id || null,
        clientRef: base.clientRef || pay.client_ref || null,
        label: labels[status] || `USDC payment ${status}`,
        amountUsd: status === 'completed' ? Math.abs(pay.amount_usd || 0) : 0,
        status, payAmount: pay.pay_amount ?? null, payment: pay,
      };
    }
    case 'card.otp':
      // 3DS verification code: student view only. The server intercepts
      // this kind and stores the code outside sponsor receipts/trace.
      return {
        ...base, kind: 'otp', label: 'Verification code sent to student',
        amountUsd: 0, status: 'sent', code: d.code || null, otpKind: d.kind || 'payment_3ds',
      };
    case 'card.failed':
      return { ...base, kind: 'card_failed', label: 'Card failed, funds refunded', amountUsd: d.refunded_usd || 0, status: 'failed' };
    default:
      return null;
  }
}

module.exports = { verifySignature, sign, receiptFromEvent };
