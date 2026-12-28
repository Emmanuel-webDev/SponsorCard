'use strict';
const { safeHttpsUrl } = require('./security');
// Plain words for the two people using SponsorCard. No error codes, no
// jargon, and no crypto words on the student screen. Every message says
// what happened and what to do next.

function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? `$${v.toFixed(2)}` : '$0.00';
}

// "$30.00 left of $100.00" — the one limit line the sponsor needs.
function limitRoomText({ limitUsd, totalLoadedUsd, reservedUsd = 0 }) {
  const room = Math.max(0, Math.round((Number(limitUsd) - Number(totalLoadedUsd) - Number(reservedUsd)) * 100) / 100);
  const base = `${money(room)} left of ${money(limitUsd)}`;
  return reservedUsd > 0 ? `${base} (${money(reservedUsd)} waiting to load)` : base;
}

// Waiting -> Paid -> Loaded. Returns the step index for the sponsor UI.
function paymentStep(status) {
  if (status === 'waiting') return 0;
  if (status === 'paid' || status === 'processing') return 1;
  if (status === 'completed') return 2;
  return -1; // failed / expired / underpaid: show the plain message only
}

function plainStatus(status) {
  switch (status) {
    case 'success':
    case 'completed': return 'Done';
    case 'declined': return 'Declined';
    case 'waiting': return 'Waiting';
    case 'paid': return 'Paid';
    case 'processing': return 'Loading';
    case 'failed': return 'Did not finish';
    case 'expired': return 'Expired';
    case 'underpaid': return 'Not enough sent';
    case 'frozen': return 'Paused';
    case 'switching_on': return 'Switching on';
    case 'active': return 'On';
    case 'set': return 'Updated';
    default: return status ? String(status) : '';
  }
}

function plainDecline(reason) {
  if (!reason) return '';
  const r = String(reason).toLowerCase();
  if (r.includes('insufficient') || r.includes('balance')) return 'not enough money on the card';
  if (r.includes('frozen')) return 'the card is paused';
  return String(reason);
}

// One receipt line a person can read. Students never see crypto words.
function plainReceiptLabel(receipt, role) {
  const r = receipt || {};
  const student = role === 'student';
  switch (r.kind) {
    case 'purchase': {
      const name = r.label || 'Online payment';
      if (r.status === 'declined') {
        const why = plainDecline(r.declineReason || r.decline_reason);
        return `${name} — declined${why ? `: ${why}` : ''}`;
      }
      return `${name} — paid`;
    }
    case 'topup':
      if (r.status === 'failed') return student ? 'A money load did not finish' : 'Load failed, money returned';
      return student ? 'Your sponsor added money' : (r.label || 'Money added to the card');
    case 'usdc_payment':
      if (student) {
        if (r.status === 'completed') return 'Your sponsor added money';
        if (r.status === 'waiting' || r.status === 'paid' || r.status === 'processing') return 'Your sponsor is adding money';
        return 'A money load did not finish';
      }
      return r.label || 'Sponsor payment';
    case 'card_issued':
      return student ? 'Your virtual card is ready' : (r.label || 'Card ready');
    case 'card_failed':
      return 'The card could not be made. Any money was returned.';
    case 'otp':
      return student ? 'A payment check code was sent to you' : 'Verification code sent to student';
    case 'limit':
      if (student) {
        if (r.status === 'frozen') return 'Your virtual card was paused by your sponsor';
        if (r.status === 'active') return 'Your virtual card is back on';
        return 'Your sponsor updated the card limit';
      }
      return r.label || 'Limit updated';
    default:
      return r.label || r.description || 'Card activity';
  }
}

// Shape a Vibed reveal response for the student screen only. Some cards
// give a single-use secure page instead of the number itself.
function normalizeCardDetails(card, { fallbackLast4 = null, mode = 'demo' } = {}) {
  const c = card || {};
  const last4 = c.last4 || fallbackLast4 || null;
  const demo = Boolean(c.demo) || mode === 'demo';
  if (c.number) {
    return {
      available: true, kind: 'details', demo, last4,
      number: String(c.number).replace(/\D/g, ''),
      expiry: c.expiry ? String(c.expiry) : null,
      cvv: c.cvv ? String(c.cvv) : null,
      billingAddress: c.billing_address || c.billingAddress || null,
      name: c.name || null,
      note: demo
        ? 'Demo virtual card details. These numbers cannot pay anywhere.'
        : 'Keep these private. Only type them on the payment page you trust.',
    };
  }
  const detailsUrl = safeHttpsUrl(c.details_url || c.detailsUrl);
  if (detailsUrl) {
    return {
      available: true, kind: 'link', demo, last4,
      detailsUrl,
      note: 'Open the secure page now to see your virtual card number. The link works once.',
    };
  }
  return {
    available: false, kind: 'none', demo, last4,
    note: 'Your full virtual card number is not ready to show yet. Wait a minute, then tap Show virtual card again. If it still does not show, ask your sponsor for help.',
  };
}

function normalizeCodes(data) {
  const list = (data && (data.codes || data.data)) || [];
  return list
    .filter((c) => c && c.code)
    .map((c) => ({
      code: String(c.code),
      label: c.kind === 'payment_3ds' ? 'Payment check code' : 'Verification code',
      receivedAt: c.received_at || c.receivedAt || null,
    }));
}

module.exports = {
  money, limitRoomText, paymentStep, plainStatus, plainDecline,
  plainReceiptLabel, normalizeCardDetails, normalizeCodes,
};
