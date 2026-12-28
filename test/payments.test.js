'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isTerminal, isPending, statusMessage, normalizePayment, reservedUsd, receiptForPayment } = require('../lib/payments');
const { checkTopup } = require('../lib/limits');
const { receiptFromEvent } = require('../lib/webhook');
const { createMockClient } = require('../lib/vibed');

test('payment statuses: terminal vs pending', () => {
  for (const s of ['completed', 'failed', 'expired', 'underpaid']) assert.equal(isTerminal(s), true, s);
  for (const s of ['waiting', 'paid', 'processing']) {
    assert.equal(isTerminal(s), false, s);
    assert.equal(isPending(s), true, s);
  }
  assert.match(statusMessage('underpaid'), /card was not loaded/);
  assert.match(statusMessage('expired'), /24 hours/);
  assert.match(statusMessage('completed'), /Loaded/);
});

test('normalizePayment keeps checkout, Solana Pay, exact amount and expiry', () => {
  const p = normalizePayment({
    id: 'pay_1', status: 'waiting', purpose: 'topup', card_id: 'pp_1', client_ref: 'stu_1',
    amount_usd: 20, price_usd: 20.86, fee_usd: 0.4, pay_amount: 21.26,
    pay_currency: 'USDC', pay_network: 'solana', pay_address: 'Addr111',
    checkout_url: 'https://vibed.cards/pay/pay_1', solana_pay_url: 'solana:Addr111?amount=21.26',
    expires_at: '2026-12-28T00:00:00Z',
  });
  assert.equal(p.checkoutUrl, 'https://vibed.cards/pay/pay_1');
  assert.equal(p.solanaPayUrl, 'solana:Addr111?amount=21.26');
  assert.equal(p.payAmount, 21.26);
  assert.equal(p.payAddress, 'Addr111');
  assert.equal(p.feeUsd, 0.4);
  assert.equal(normalizePayment(null), null);
});

test('open payment links reserve room against the sponsor limit', () => {
  const payments = [
    { status: 'waiting', amountUsd: 30 },
    { status: 'processing', amountUsd: 10 },
    { status: 'completed', amountUsd: 50 },
    { status: 'expired', amountUsd: 99 },
  ];
  assert.equal(reservedUsd(payments), 40);
  // $50 already loaded + $40 reserved = $90 committed of a $100 limit.
  assert.equal(checkTopup({ limitUsd: 100, totalLoadedUsd: 90, amountUsd: 10 }).ok, true);
  const over = checkTopup({ limitUsd: 100, totalLoadedUsd: 90, amountUsd: 20 });
  assert.equal(over.ok, false);
  assert.equal(over.roomUsd, 10);
});

test('receipts name the USDC-on-Solana edge; only completed carries money', () => {
  const done = receiptForPayment({ id: 'p1', status: 'completed', amount_usd: 20, pay_amount: 21.26 });
  assert.equal(done.kind, 'usdc_payment');
  assert.match(done.label, /USDC on Solana, card loaded/);
  assert.equal(done.amountUsd, 20);
  const under = receiptForPayment({ id: 'p2', status: 'underpaid', amount_usd: 20 });
  assert.equal(under.amountUsd, 0);
  assert.match(under.label, /underpaid/);
});

test('payment.* webhooks become sponsor receipts with the payment attached', () => {
  for (const status of ['completed', 'failed', 'expired', 'underpaid']) {
    const r = receiptFromEvent({
      id: `evt_${status}`, type: `payment.${status}`,
      data: { payment: { id: 'pay_9', status, card_id: 'pp_1', client_ref: 'stu_1', amount_usd: 20, pay_amount: 21.26 } },
    });
    assert.equal(r.kind, 'usdc_payment', status);
    assert.equal(r.status, status);
    assert.equal(r.paymentId, 'pay_9');
    assert.equal(r.clientRef, 'stu_1');
    assert.equal(r.amountUsd, status === 'completed' ? 20 : 0);
  }
});

test('local demo mock: create payment, simulate sponsor paying, card loads', async () => {
  const vibed = createMockClient();
  const { card } = await vibed.issueOnlineCard({ studentId: 'stu_demo', studentName: 'Demo' });
  const payment = await vibed.createPayment({ cardId: card.id, amountUsd: 20, studentId: 'stu_demo' });
  assert.equal(payment.status, 'waiting');
  assert.equal(payment.demo, true);
  assert.equal(payment.checkout_url, null); // fake checkout, clearly demo
  assert.match(payment.pay_address, /DEMO/);
  assert.ok(payment.pay_amount > 20); // top-up price on top
  const paid = await vibed.simulatePayment(payment.id);
  assert.equal(paid.status, 'completed');
  assert.equal(paid.received_usdc, payment.pay_amount);
  assert.equal((await vibed.getCard(card.id)).balance_usd, 20);
  // Simulating again does not double-load.
  await vibed.simulatePayment(payment.id);
  assert.equal((await vibed.getCard(card.id)).balance_usd, 20);
});
