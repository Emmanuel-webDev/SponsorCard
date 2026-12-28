'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  limitRoomText, paymentStep, plainStatus, plainReceiptLabel,
  normalizeCardDetails, normalizeCodes,
} = require('../lib/plain');
const { statusMessage } = require('../lib/payments');
const { createMockClient, friendly } = require('../lib/vibed');

test('sponsor limit line reads as room left of total', () => {
  assert.equal(limitRoomText({ limitUsd: 100, totalLoadedUsd: 70 }), '$30.00 left of $100.00');
  assert.equal(limitRoomText({ limitUsd: 100, totalLoadedUsd: 50, reservedUsd: 20 }),
    '$30.00 left of $100.00 ($20.00 waiting to load)');
  assert.equal(limitRoomText({ limitUsd: 100, totalLoadedUsd: 120 }), '$0.00 left of $100.00');
});

test('payment steps go Waiting, Paid, Loaded', () => {
  assert.equal(paymentStep('waiting'), 0);
  assert.equal(paymentStep('paid'), 1);
  assert.equal(paymentStep('processing'), 1);
  assert.equal(paymentStep('completed'), 2);
  assert.equal(paymentStep('expired'), -1);
  assert.match(statusMessage('waiting'), /^Waiting/);
  assert.match(statusMessage('paid'), /^Paid/);
  assert.match(statusMessage('completed'), /^Loaded/);
  for (const s of ['failed', 'expired', 'underpaid']) {
    assert.match(statusMessage(s), /try again|Create a new/i, s);
  }
});

test('student receipts use plain words and no crypto terms', () => {
  const receipts = [
    { kind: 'usdc_payment', status: 'completed', label: 'Sponsor paid in USDC on Solana, card loaded' },
    { kind: 'usdc_payment', status: 'waiting', label: 'USDC payment link created for sponsor' },
    { kind: 'topup', status: 'completed', label: 'Sponsor added $50.00' },
    { kind: 'purchase', status: 'success', label: 'Coursera course' },
    { kind: 'purchase', status: 'declined', label: 'Exam fee', declineReason: 'Insufficient balance' },
    { kind: 'limit', status: 'frozen', label: 'Sponsor paused the card' },
    { kind: 'card_issued', status: 'active', label: 'Card ready for Chiamaka' },
  ];
  const lines = receipts.map((r) => plainReceiptLabel(r, 'student'));
  assert.equal(lines[0], 'Your sponsor added money');
  assert.equal(lines[3], 'Coursera course — paid');
  assert.equal(lines[4], 'Exam fee — declined: not enough money on the card');
  for (const line of lines) assert.doesNotMatch(line, /USDC|Solana|crypto|wallet|top-?up/i, line);
  // Sponsor still sees the USDC edge named.
  assert.match(plainReceiptLabel(receipts[0], 'sponsor'), /USDC on Solana/);
  assert.equal(plainStatus('processing'), 'Loading');
  assert.equal(plainStatus('frozen'), 'Paused');
});

test('card details: full number, secure link, and honest not-ready note', () => {
  const full = normalizeCardDetails(
    { number: '4242 4242 4242 4242', expiry: '12/29', cvv: '123', billing_address: '1 Demo St', last4: '4242' },
    { mode: 'sandbox' },
  );
  assert.equal(full.available, true);
  assert.equal(full.number, '4242424242424242');
  assert.equal(full.cvv, '123');

  const link = normalizeCardDetails({ details_url: 'https://example.test/once', last4: '4242' }, { mode: 'live' });
  assert.equal(link.kind, 'link');
  assert.match(link.note, /works once/);

  const none = normalizeCardDetails({}, { fallbackLast4: '4242', mode: 'live' });
  assert.equal(none.available, false);
  assert.equal(none.last4, '4242');
  assert.match(none.note, /tap Show virtual card again/);
});

test('verification codes get a plain label; empty stays empty', () => {
  const codes = normalizeCodes({ codes: [{ code: '482913', kind: 'payment_3ds', received_at: '2026-12-27T00:00:00Z' }] });
  assert.equal(codes[0].code, '482913');
  assert.equal(codes[0].label, 'Payment check code');
  assert.deepEqual(normalizeCodes({ codes: [] }), []);
  assert.deepEqual(normalizeCodes(null), []);
});

test('errors say the next step and never show a code', () => {
  for (const status of [400, 401, 402, 404, 409, 429, 500, 503]) {
    const msg = friendly(status, 'SOME_CODE', 'raw provider text');
    assert.doesNotMatch(msg, /SOME_CODE|raw provider/, msg);
    assert.match(msg, /try again|check/i, msg);
  }
});

test('demo mock reveals labelled dummy details and a demo code', async () => {
  const vibed = createMockClient();
  const { card } = await vibed.issueOnlineCard({ studentId: 'stu_hci', studentName: 'Demo' });
  await vibed.topup(card.id, 50);
  const details = normalizeCardDetails(await vibed.revealCard(card.id), { mode: 'demo' });
  assert.equal(details.demo, true);
  assert.match(details.note, /cannot pay/);
  assert.deepEqual((await vibed.getCodes(card.id)).codes, []);
  await vibed.simulatePurchase(card.id, { amountUsd: 15, merchant: 'Coursera course' });
  const codes = normalizeCodes(await vibed.getCodes(card.id));
  assert.equal(codes.length, 1);
  assert.equal(codes[0].label, 'Payment check code');
});
