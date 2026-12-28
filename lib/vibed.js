'use strict';
const crypto = require('crypto');
const { resolveMode } = require('./security');
const { fallbackPricing } = require('./pricing');

// Vibed Cards API client. Server-only: the key never reaches the browser.
// Docs: https://vibed.cards/developers/docs
// Reference: https://vibed.cards/llms.txt  OpenAPI: https://vibed.cards/openapi.json
// Prices are never hardcoded here: GET /api/v1/pricing via lib/pricing.js.
// Online card: no phone, no switch-on wait. Standard: E.164 phone,
// Apple/Google Pay ready (Nigerian wallet use unconfirmed), first
// top-up >= $10, activation_pending gap. Online is our default.

const BASE = 'https://vibed.cards/api/v1';

class VibedError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Plain words, next step included. Never show a person an error code.
function friendly(status, code, message) {
  if (code === 'PHONE_REQUIRED') return 'The standard virtual card needs the student mobile number with country code, like +2348012345678. Add it, then try again.';
  if (code === 'BAD_PHONE') return 'That student mobile number does not look right. Use the full number with country code, like +2348012345678, then try again.';
  if (code === 'CARDHOLDER_REJECTED' || code === 'BAD_CARDHOLDER') return 'The card service could not accept that student phone number. Check it, or choose the online virtual card which needs no phone.';
  if (code === 'CARD_NOT_ACTIVE') return 'Activating card (~2 min). Wait a little, then try again.';
  if (code === 'WALLET_NOT_SUPPORTED') return 'This online virtual card cannot be added to Apple Pay or Google Pay. Pay online with the card number instead.';
  if (code === 'BAD_AMOUNT') return 'That amount is below the smallest load for this card, or not exact to the cent. Check the amount shown, then try again.';
  if (status === 402) return 'Not enough money in the loading account. Add funds in Vibed, then try again.';
  if (status === 401 || status === 403) return 'The card service did not accept this app. The app owner needs to check the key, then try again.';
  if (status === 404) return 'We could not find that card. Check the link, then try again.';
  if (status === 409) return 'The card is not ready yet. Wait a minute, then try again.';
  if (status === 400) return 'Something in that request was not right. Check the amount, then try again.';
  if (status === 429 || status === 502 || status === 503) return 'The card service is busy right now. Wait a minute, then try again.';
  return 'Something went wrong with the card service. Wait a minute, then try again.';
}

function createClient(apiKey, fetchImpl = fetch) {
  const mode = resolveMode(apiKey); // throws on unknown key format
  if (mode === 'demo') throw new Error('createClient needs a vbd_test_ or vbd_live_ key.');
  const isTest = mode === 'sandbox';
  const isLive = mode === 'live';

  async function call(method, path, body, idempotencyKey) {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };
    if (method === 'POST') {
      headers['Idempotency-Key'] = idempotencyKey || crypto.randomUUID();
    }
    let res;
    try {
      res = await fetchImpl(BASE + path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new VibedError(503, 'TIMEOUT', 'The card service took too long to answer. Wait a minute, then try again. A retry with the same request will not charge twice.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = data.error || {};
      throw new VibedError(res.status, err.code, friendly(res.status, err.code, err.message));
    }
    return data;
  }

  return {
    mode,
    isTest,
    isLive,
    // Issue an online shopping card for a student. client_ref = our student id.
    issueOnlineCard({ studentId, studentName, studentEmail }) {
      return this.issueCard({ studentId, studentName, studentEmail, cardType: 'online' });
    },
    // Standard card (Apple/Google Pay ready): phone required, first
    // top-up >= first_topup_min_usd ($10), then activation_pending
    // until it switches on (poll GET /cards/{id}; no webhook). Online
    // card: no phone, no switch-on wait. Same endpoint either way.
    issueCard({ studentId, studentName, studentEmail, cardType = 'online', phone }) {
      return call('POST', '/cards', {
        type: cardType,
        client_ref: studentId,
        name: (studentName || 'Student').slice(0, 50),
        email: studentEmail || undefined,
        phone: cardType === 'standard' ? phone : undefined,
      }, `sponsorcard-card-${studentId}`);
    },
    topup(cardId, amountUsd, idempotencyKey) {
      return call('POST', `/cards/${encodeURIComponent(cardId)}/topup`,
        { amount: amountUsd }, idempotencyKey || `sponsorcard-topup-${crypto.randomUUID()}`);
    },
    getCard(cardId) {
      return call('GET', `/cards/${encodeURIComponent(cardId)}`);
    },
    getTransactions(cardId) {
      return call('GET', `/cards/${encodeURIComponent(cardId)}/transactions`);
    },
    // Full card details for the student only. Server checks the student
    // token before calling this; details are never logged or stored.
    revealCard(cardId) {
      return call('GET', `/cards/${encodeURIComponent(cardId)}?reveal=true`);
    },
    // One-time payment check codes (last 30 minutes), student only.
    getCodes(cardId) {
      return call('GET', `/cards/${encodeURIComponent(cardId)}/codes`);
    },
    // Every outbound POST carries an Idempotency-Key (call() adds one;
    // callers may pass a stable key so a retry of the same intended
    // freeze/unfreeze cannot double-apply).
    freeze(cardId, idempotencyKey) {
      return call('POST', `/cards/${encodeURIComponent(cardId)}/freeze`, {}, idempotencyKey);
    },
    unfreeze(cardId, idempotencyKey) {
      return call('POST', `/cards/${encodeURIComponent(cardId)}/unfreeze`, {}, idempotencyKey);
    },
    // Sandbox only: switch a test standard card on right after its
    // first top-up instead of waiting out activation_pending.
    simulateActivate(cardId) {
      if (!isTest) throw new VibedError(400, 'NOT_SANDBOX', 'Simulated activation only works with a test key.');
      return call('POST', `/sandbox/cards/${encodeURIComponent(cardId)}/activate`, {});
    },
    // The Vibed-only edge: sponsor pays in USDC on Solana, Vibed loads
    // the card automatically. No prepaid API balance needed. The amount
    // the sponsor sends = API price + builder fee (0-3%, set in the
    // Vibed dashboard, paid to builder earnings).
    createPayment({ cardId, amountUsd, studentId, idempotencyKey }) {
      return call('POST', '/payments', {
        type: 'topup', card_id: cardId, amount_usd: amountUsd, client_ref: studentId,
      }, idempotencyKey || `sponsorcard-payment-${crypto.randomUUID()}`);
    },
    getPayment(paymentId) {
      return call('GET', `/payments/${encodeURIComponent(paymentId)}`);
    },
    // Sandbox only: pretend the sponsor paid the payment link.
    simulatePayment(paymentId) {
      if (!isTest) throw new VibedError(400, 'NOT_SANDBOX', 'Simulated payments only work with a test key.');
      return call('POST', `/sandbox/payments/${encodeURIComponent(paymentId)}/pay`, {});
    },
    // Sandbox only: simulate a student purchase so the sponsor receipt
    // feed and limit freeze can be demoed end to end.
    simulatePurchase(cardId, { amountUsd, merchant, outcome = 'approved' }) {
      if (!isTest) throw new VibedError(400, 'NOT_SANDBOX', 'Simulated purchases only work with a test key.');
      return call('POST', `/sandbox/cards/${encodeURIComponent(cardId)}/transactions`,
        { amount_usd: amountUsd, merchant, outcome });
    },
    // Sandbox only: fresh fake $1,000 balance. Existing test cards may
    // stop working after a reset — demo controls warn about this.
    sandboxReset() {
      if (!isTest) throw new VibedError(400, 'NOT_SANDBOX', 'Sandbox reset only works with a test key.');
      return call('POST', '/sandbox/reset', {});
    },
    // Apple/Google Pay wallet link (standard cards). Short-lived and
    // personal: student screen only, never stored or logged. Online
    // cards answer 409 WALLET_NOT_SUPPORTED; activation_pending
    // answers 409 CARD_NOT_ACTIVE.
    walletCode(cardId) {
      return call('POST', `/cards/${encodeURIComponent(cardId)}/wallet-code`, {});
    },
  };
}

// Local mock used when no key is set, so anyone can try the flow in
// 30 seconds. Clearly labelled DEMO in the UI; no real card exists.
function createMockClient({ activationDelayMs = 30000 } = {}) {
  const cards = new Map();
  const payments = new Map();
  const byIdempotencyKey = new Map();
  let seq = 0;
  // Standard mock cards mirror Vibed: activation_pending until the
  // first top-up (>= $10) plus a switch-on delay; then it clears on
  // the next GET, exactly the gap the server poller exists for.
  function refreshActivation(c) {
    if (c && c.activation_pending && c.firstTopupAt
        && Date.now() - c.firstTopupAt >= activationDelayMs) {
      c.activation_pending = false;
    }
    return c;
  }
  return {
    mode: 'demo',
    isTest: false,
    isLive: false,
    // Rehydrate in-memory mock cards/payments from persisted demo
    // students on restart so demo links stay consistent and new IDs
    // never collide with existing demo_card_N / demo_payment_N records.
    hydrate(students = []) {
      const bump = (id) => {
        const m = String(id || '').match(/_(\d+)$/);
        if (m) seq = Math.max(seq, Number(m[1]));
      };
      for (const s of students) {
        if (!s || !String(s.cardId || '').startsWith('demo_card_')) continue;
        bump(s.cardId);
        const receipts = s.receipts || [];
        const paymentsList = s.payments || [];
        const loadedTopups = receipts
          .filter((r) => r.kind === 'topup' && r.countedLoaded && r.status !== 'failed' && (r.settled === true || r.status === 'completed'))
          .reduce((sum, r) => sum + Math.abs(Number(r.amountUsd) || 0), 0);
        const loadedPayments = paymentsList
          .filter((p) => p.status === 'completed')
          .reduce((sum, p) => sum + Math.abs(Number(p.amountUsd) || 0), 0);
        const spent = receipts
          .filter((r) => r.kind === 'purchase' && r.status !== 'declined')
          .reduce((sum, r) => sum + Math.abs(Number(r.amountUsd) || 0), 0);
        const balance = Math.max(0, Math.round((loadedTopups + loadedPayments - spent) * 100) / 100);
        const standard = s.cardType === 'standard';
        cards.set(s.cardId, {
          id: s.cardId,
          status: s.cardStatus === 'failed' ? 'failed' : 'active',
          type: s.cardType || 'online',
          last4: s.last4 || '4242',
          balance_usd: balance,
          frozen: Boolean(s.frozen),
          client_ref: s.id,
          name: s.studentName || 'Student',
          txns: [],
          codes: [],
          activation_pending: Boolean(s.activationPending || s.cardStatus === 'switching_on'),
          first_topup_min_usd: standard ? 10 : undefined,
          wallet_method: standard ? 'link' : 'none',
          firstTopupAt: null,
        });
        for (const p of paymentsList) {
          if (!p || !String(p.id || '').startsWith('demo_payment_')) continue;
          bump(p.id);
          payments.set(p.id, {
            id: p.id, object: 'payment', status: p.status || 'waiting',
            purpose: p.purpose || 'topup', card_id: s.cardId, client_ref: s.id,
            amount_usd: p.amountUsd, price_usd: p.priceUsd, fee_usd: p.feeUsd ?? 0,
            pay_amount: p.payAmount, pay_currency: p.payCurrency || 'USDC',
            pay_network: p.payNetwork || 'solana', pay_address: p.payAddress,
            checkout_url: p.checkoutUrl || null, solana_pay_url: p.solanaPayUrl || null,
            expires_at: p.expiresAt || null, demo: true, livemode: false,
          });
        }
      }
    },
    async issueOnlineCard(args) { return this.issueCard({ ...args, cardType: 'online' }); },
    async issueCard({ studentId, studentName, cardType = 'online' }) {
      const existing = [...cards.values()].find((c) => c.client_ref === studentId);
      if (existing) return { card: refreshActivation(existing), charged_usd: 0, livemode: false, demo: true };
      const id = `demo_card_${++seq}`;
      const standard = cardType === 'standard';
      cards.set(id, {
        id, status: 'active', type: cardType, last4: '4242', balance_usd: 0,
        frozen: false, client_ref: studentId, name: studentName, txns: [], codes: [],
        activation_pending: standard, first_topup_min_usd: standard ? 10 : undefined,
        wallet_method: standard ? 'link' : 'none', firstTopupAt: null,
      });
      return { card: cards.get(id), charged_usd: 0, livemode: false, demo: true };
    },
    async topup(cardId, amountUsd, idempotencyKey) {
      if (idempotencyKey && byIdempotencyKey.has(idempotencyKey)) return byIdempotencyKey.get(idempotencyKey);
      const c = cards.get(cardId);
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      if (!c.firstTopupAt) c.firstTopupAt = Date.now();
      c.balance_usd = Math.round((c.balance_usd + amountUsd) * 100) / 100;
      c.txns.unshift({ id: `demo_txn_${Date.now()}`, description: 'Sponsor top-up', amount_usd: amountUsd, status: 'success', date: new Date().toISOString() });
      const out = { card_id: cardId, amount_usd: amountUsd, status: 'completed', demo: true };
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, out);
      return out;
    },
    async getCard(cardId) {
      const c = refreshActivation(cards.get(cardId));
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      return { ...c, txns: undefined, codes: undefined, firstTopupAt: undefined };
    },
    async simulateActivate(cardId) {
      const c = cards.get(cardId);
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      c.activation_pending = false;
      return { id: cardId, status: 'active', demo: true };
    },
    async getTransactions(cardId) {
      const c = cards.get(cardId);
      return { data: c ? c.txns : [] };
    },
    // Demo dummy details, clearly labelled. Cannot pay anywhere.
    async revealCard(cardId) {
      const c = refreshActivation(cards.get(cardId));
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      if (c.activation_pending) throw new VibedError(409, 'CARD_NOT_ACTIVE', 'The card is still switching on. Wait a minute, then try again.');
      return {
        id: cardId, status: c.status, last4: c.last4, demo: true,
        number: '4242424242424242', expiry: '12/29', cvv: '123',
        billing_address: 'Demo address — not real', name: c.name,
      };
    },
    async getCodes(cardId) {
      const c = cards.get(cardId);
      return { codes: c ? c.codes : [], demo: true };
    },
    async freeze(cardId) { const c = cards.get(cardId); if (c) c.frozen = true; return { id: cardId, status: 'frozen' }; },
    async unfreeze(cardId) { const c = cards.get(cardId); if (c) c.frozen = false; return { id: cardId, status: 'active' }; },
    // Local demo mock of POST /payments. Clearly fake: no real checkout,
    // no real Solana address, no money moves. Price uses the labelled
    // fallback pricing shape; builder fee shown as $0.
    async createPayment({ cardId, amountUsd, studentId, idempotencyKey }) {
      if (idempotencyKey && byIdempotencyKey.has(idempotencyKey)) return { ...byIdempotencyKey.get(idempotencyKey) };
      if (!cards.get(cardId)) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      const id = `demo_payment_${++seq}`;
      const fp = fallbackPricing().online;
      const price = Math.round((amountUsd * (1 + fp.topupFeePercent / 100) + fp.topupFixedFeeUsd) * 100) / 100;
      const payment = {
        id, object: 'payment', status: 'waiting', purpose: 'topup', card_id: cardId,
        client_ref: studentId, amount_usd: amountUsd, price_usd: price, fee_usd: 0,
        pay_amount: price, pay_currency: 'USDC', pay_network: 'solana',
        pay_address: 'DEMOaddressNotRealDoNotSendFunds1111111111',
        checkout_url: null,
        solana_pay_url: `solana:DEMOaddressNotRealDoNotSendFunds1111111111?amount=${price}`,
        expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        demo: true, livemode: false,
      };
      payments.set(id, payment);
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, payment);
      return { ...payment };
    },
    async getPayment(paymentId) {
      const payment = payments.get(paymentId);
      if (!payment) throw new VibedError(404, 'PAYMENT_NOT_FOUND', 'No such demo payment.');
      return { ...payment };
    },
    async simulatePayment(paymentId) {
      const payment = payments.get(paymentId);
      if (!payment) throw new VibedError(404, 'PAYMENT_NOT_FOUND', 'No such demo payment.');
      if (payment.status === 'waiting') {
        payment.status = 'completed';
        payment.received_usdc = payment.pay_amount;
        const c = cards.get(payment.card_id);
        if (c) {
          c.balance_usd = Math.round((c.balance_usd + payment.amount_usd) * 100) / 100;
          c.txns.unshift({ id: `demo_txn_${Date.now()}`, description: 'Sponsor USDC payment (demo)', amount_usd: payment.amount_usd, status: 'success', date: new Date().toISOString() });
        }
      }
      return { ...payment };
    },
    async simulatePurchase(cardId, { amountUsd, merchant, outcome = 'approved' }) {
      const c = cards.get(cardId);
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      const declined = outcome === 'declined' || c.frozen || amountUsd > c.balance_usd;
      if (!declined) c.balance_usd = Math.round((c.balance_usd - amountUsd) * 100) / 100;
      const txn = { id: `demo_txn_${Date.now()}`, description: merchant, amount_usd: -amountUsd, status: declined ? 'declined' : 'success', decline_reason: declined ? (c.frozen ? 'Card frozen' : 'Insufficient balance') : null, date: new Date().toISOString() };
      c.txns.unshift(txn);
      c.codes = [{ code: '123456', kind: 'payment_3ds', received_at: new Date().toISOString() }];
      return { transaction: txn, demo: true };
    },
    async sandboxReset() {
      cards.clear(); payments.clear(); byIdempotencyKey.clear();
      return { ok: true, demo: true, balance_usd: 1000, livemode: false };
    },
    async walletCode(cardId) {
      const c = refreshActivation(cards.get(cardId));
      if (!c) throw new VibedError(404, 'CARD_NOT_FOUND', 'No such demo card.');
      if (c.type !== 'standard') throw new VibedError(409, 'WALLET_NOT_SUPPORTED', 'This online virtual card cannot be added to Apple Pay or Google Pay. Pay online with the card number instead.');
      if (c.activation_pending) throw new VibedError(409, 'CARD_NOT_ACTIVE', 'Activating card (~2 min). Wait a little, then try again.');
      return { id: cardId, status: 'link', wallet_link: null, demo: true };
    },
  };
}

module.exports = { createClient, createMockClient, VibedError, friendly };
