'use strict';
// Core business rules, framework-agnostic and unit-testable. Route
// handlers authenticate + parse, then call these; they never re-derive
// money or state rules inline.
const { round2, checkTopup } = require('./limits');
const { normalizePayment, reservedUsd, receiptForPayment } = require('./payments');
const { canTransitionPayment, isTerminalPayment, setCardState } = require('./state');

// Single source of truth for money loaded: derived from the ledger
// (SETTLED counted top-ups + completed USDC payments), never trusted
// from a duplicated stored total. A top-up that answered 202
// 'processing' is NOT available money until topup.completed settles
// it — it counts as pending/reserved against the limit, not loaded.
// student.totalLoadedUsd is kept only as a repaired cache.
function isSettledTopup(r) {
  return r.kind === 'topup' && r.countedLoaded && r.status !== 'failed'
    && (r.settled === true || r.status === 'completed');
}
function pendingTopupUsd(student) {
  return round2((student.receipts || [])
    .filter((r) => r.kind === 'topup' && r.countedLoaded && r.status !== 'failed' && !isSettledTopup(r))
    .reduce((sum, r) => sum + Math.abs(Number(r.amountUsd) || 0), 0));
}
function derivedLoadedUsd(student) {
  const topups = (student.receipts || [])
    .filter(isSettledTopup)
    .reduce((sum, r) => sum + Math.abs(Number(r.amountUsd) || 0), 0);
  const payments = (student.payments || [])
    .filter((p) => p.status === 'completed')
    .reduce((sum, p) => sum + Math.abs(Number(p.amountUsd) || 0), 0);
  return round2(topups + payments);
}
function syncLoadedCache(student) {
  const derived = derivedLoadedUsd(student);
  const drift = round2((Number(student.totalLoadedUsd) || 0) - derived);
  student.totalLoadedUsd = derived;
  return { derived, drift };
}
function pendingReservationsUsd(student) {
  return round2((student.reservations || [])
    .filter((r) => r.status === 'pending')
    .reduce((sum, r) => sum + (Number(r.amountUsd) || 0), 0));
}
// committed = loaded (derived) + open payment links + in-flight loads.
function committedUsd(student) {
  const loaded = derivedLoadedUsd(student);
  const pendingTopups = pendingTopupUsd(student);
  const reserved = round2(reservedUsd(student.payments || []) + pendingReservationsUsd(student) + pendingTopups);
  return { loaded, reserved, pendingTopups, committed: round2(loaded + reserved) };
}
function checkLoad(student, amountUsd) {
  if (student.cardStatus === 'failed') {
    return { ok: false, roomUsd: 0, reason: 'This card failed and money was returned. Ask for help to make a new card before adding money.' };
  }
  const { committed } = committedUsd(student);
  return checkTopup({ limitUsd: student.limitUsd, totalLoadedUsd: committed, amountUsd });
}
function validateLimitChange(student, limitUsd) {
  const { committed } = committedUsd(student);
  if (limitUsd < committed) {
    return {
      ok: false, committed,
      reason: `The limit cannot go below the $${committed.toFixed(2)} already added or waiting to load. Enter $${committed.toFixed(2)} or more, then try again.`,
    };
  }
  return { ok: true, committed };
}

// Payment status trust rules, shared by polling and webhooks:
// only known payments, matching card/client/amount/livemode, and the
// state machine decides legality. Returns the record, or null to ignore.
function applyPaymentUpdate(student, rawPayment, mode) {
  const payment = normalizePayment(rawPayment);
  if (!payment) return null;
  const record = (student.payments || []).find((x) => x.id === payment.id);
  if (!record) return null;
  if (payment.cardId && payment.cardId !== student.cardId) return null;
  if (payment.clientRef && payment.clientRef !== student.id) return null;
  if (payment.amountUsd !== null && payment.amountUsd !== undefined
      && round2(Number(payment.amountUsd)) !== round2(record.amountUsd)) return null;
  if (rawPayment && 'livemode' in rawPayment
      && Boolean(rawPayment.livemode) !== (mode === 'live')) return null;
  if (!canTransitionPayment(record.status, payment.status)) return record;
  const changed = payment.status !== record.status;
  const keep = { amountUsd: record.amountUsd, countedLoaded: record.countedLoaded, createdAt: record.createdAt };
  Object.assign(record, payment, keep, { cardId: student.cardId, clientRef: student.id });
  if (record.status === 'completed') record.countedLoaded = true;
  if (changed && !student.receipts.some((r) => r.paymentId === record.id && r.status === record.status && r.kind === 'usdc_payment')) {
    student.receipts.unshift(receiptForPayment(record));
  }
  syncLoadedCache(student);
  return record;
}

// Card failed (card.failed webhook, activation poll saw status
// failed, or 10-minute switch-on timeout): terminal state + release
// EVERYTHING holding sponsor limit room, because Vibed refunds the
// card price and top-ups to the API balance. Pending reservations are
// released, open payment links are failed (they can no longer load),
// and unsettled counted top-ups are marked failed so the derived
// loaded total drops. Idempotent: safe on webhook replay.
function failCard(student) {
  if (student.cardStatus !== 'failed') setCardState(student, 'failed');
  let releasedUsd = 0;
  for (const r of student.reservations || []) {
    if (r.status === 'pending') { r.status = 'released'; releasedUsd += Number(r.amountUsd) || 0; }
  }
  for (const p of student.payments || []) {
    if (!isTerminalPayment(p.status)) {
      releasedUsd += Number(p.amountUsd) || 0;
      p.status = 'failed';
      p.countedLoaded = false;
      if (!student.receipts.some((x) => x.paymentId === p.id && x.status === 'failed' && x.kind === 'usdc_payment')) {
        student.receipts.unshift(receiptForPayment(p));
      }
    }
  }
  for (const r of student.receipts || []) {
    // Vibed refunds the card price and top-ups on card failure, so
    // every counted load reverses — settled (202 completed) or not.
    if (r.kind === 'topup' && r.countedLoaded && r.status !== 'failed') {
      r.status = 'failed';
      r.settled = true;
      r.label = 'Load failed, money returned';
    }
  }
  student.activationPending = false;
  syncLoadedCache(student);
  return { releasedUsd: round2(releasedUsd) };
}

// card.otp (3DS code) routed to the student view only. Codes are kept
// at most 30 minutes (Vibed's own window), capped, deduped, and never
// put in sponsor receipts or the trace.
function recordOtp(student, { code, kind, at } = {}) {
  if (!code) return null;
  if (!Array.isArray(student.otpCodes)) student.otpCodes = [];
  const entry = {
    code: String(code), kind: kind || 'payment_3ds',
    receivedAt: at || new Date().toISOString(),
  };
  if (!student.otpCodes.some((c) => c.code === entry.code && c.receivedAt === entry.receivedAt)) {
    student.otpCodes.unshift(entry);
  }
  student.otpCodes = freshOtps(student);
  return entry;
}
function freshOtps(student, nowMs = Date.now()) {
  return (student.otpCodes || [])
    .filter((c) => nowMs - Date.parse(c.receivedAt || 0) < 30 * 60 * 1000)
    .slice(0, 5);
}

// Freeze decision + transition; caller performs the Vibed call between
// decide and apply so a failed API call never flips local state.
function freezeTarget(student, frozen) {
  return frozen ? 'frozen' : 'active';
}
function applyCardFrozen(student, frozen) {
  setCardState(student, freezeTarget(student, frozen));
  if (!frozen) student.frozenByLimit = false;
  return student;
}

module.exports = {
  derivedLoadedUsd, syncLoadedCache, pendingReservationsUsd, pendingTopupUsd, isSettledTopup, committedUsd,
  checkLoad, validateLimitChange, applyPaymentUpdate, applyCardFrozen,
  failCard, recordOtp, freshOtps, isTerminalPayment,
};
