'use strict';
// Explicit state machines. Invalid states/transitions are rejected here,
// in one place, instead of loose booleans scattered through handlers.

// Payment: waiting -> paid -> processing -> completed, with terminal
// failed / expired / underpaid. Forward skips are allowed because a poll
// can first observe a later state (sandbox jumps waiting -> completed);
// backward moves and leaving a terminal state never are.
const PAYMENT_TRANSITIONS = {
  waiting: ['paid', 'processing', 'completed', 'failed', 'expired', 'underpaid'],
  paid: ['processing', 'completed', 'failed', 'underpaid'],
  processing: ['completed', 'failed'],
  completed: [],
  failed: [],
  expired: [],
  underpaid: [],
};
const PAYMENT_STATES = Object.keys(PAYMENT_TRANSITIONS);
const TERMINAL_PAYMENTS = new Set(['completed', 'failed', 'expired', 'underpaid']);

function isPaymentState(s) { return PAYMENT_STATES.includes(s); }
function isTerminalPayment(s) { return TERMINAL_PAYMENTS.has(s); }
function canTransitionPayment(from, to) {
  if (!isPaymentState(from) || !isPaymentState(to)) return false;
  if (from === to) return true; // re-observing the same state is a no-op
  return PAYMENT_TRANSITIONS[from].includes(to);
}

// Card: switching_on -> active (standard cards only: issued, first
// top-up >= $10, then Vibed flips activation_pending off with NO
// webhook — we poll GET /cards/{id}), active <-> frozen, any -> failed
// (terminal; Vibed auto-cancels + refunds if switch-on takes >10 min
// and sends card.failed). A failed card can never be unfrozen or
// topped up back to life.
const CARD_TRANSITIONS = {
  switching_on: ['active', 'frozen', 'failed'],
  active: ['frozen', 'failed'],
  frozen: ['active', 'failed'],
  failed: [],
};
const CARD_STATES = Object.keys(CARD_TRANSITIONS);
function isCardState(s) { return CARD_STATES.includes(s); }
function canTransitionCard(from, to) {
  if (!isCardState(from) || !isCardState(to)) return false;
  if (from === to) return true;
  return CARD_TRANSITIONS[from].includes(to);
}
// Single writer for card state: keeps the explicit status and the
// legacy `frozen` boolean (API compatibility) impossible to contradict.
function setCardState(student, to) {
  const from = student.cardStatus || (student.frozen ? 'frozen' : 'active');
  if (!canTransitionCard(from, to)) {
    const err = new Error(`Card cannot go from ${from} to ${to}.`);
    err.code = 'INVALID_CARD_TRANSITION';
    throw err;
  }
  student.cardStatus = to;
  student.frozen = to === 'frozen';
  return student;
}

module.exports = {
  PAYMENT_TRANSITIONS, PAYMENT_STATES, CARD_TRANSITIONS, CARD_STATES,
  isPaymentState, isTerminalPayment, canTransitionPayment,
  isCardState, canTransitionCard, setCardState,
};
