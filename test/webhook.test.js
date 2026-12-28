'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { verifySignature, sign, receiptFromEvent } = require('../lib/webhook');

const SECRET = 'test-webhook-secret';
const body = JSON.stringify({ id: 'evt_1', type: 'card.transaction', data: { card_id: 'pp_test_1', amount_usd: -15, description: 'COURSERA' } });

test('valid HMAC-SHA256 signature verifies', () => {
  assert.equal(verifySignature(Buffer.from(body), sign(body, SECRET), SECRET), true);
});

test('tampered body fails verification', () => {
  const sig = sign(body, SECRET);
  assert.equal(verifySignature(Buffer.from(body.replace('15', '1500')), sig, SECRET), false);
});

test('wrong secret and missing signature fail', () => {
  assert.equal(verifySignature(Buffer.from(body), sign(body, 'other'), SECRET), false);
  assert.equal(verifySignature(Buffer.from(body), '', SECRET), false);
  assert.equal(verifySignature(Buffer.from(body), sign(body, SECRET), ''), false);
});

test('card.transaction becomes a purchase receipt', () => {
  const r = receiptFromEvent(JSON.parse(body));
  assert.equal(r.kind, 'purchase');
  assert.equal(r.label, 'COURSERA');
  assert.equal(r.amountUsd, -15);
  assert.equal(r.cardId, 'pp_test_1');
});

test('declined transaction keeps its reason', () => {
  const r = receiptFromEvent({ id: 'e2', type: 'card.transaction', data: { amount_usd: -20, description: 'EXAM FEE', status: 'declined', decline_reason: 'Insufficient balance' } });
  assert.equal(r.status, 'declined');
  assert.equal(r.declineReason, 'Insufficient balance');
});

test('topup.completed becomes a top-up receipt; test.ping is ignored', () => {
  const r = receiptFromEvent({ id: 'e3', type: 'topup.completed', data: { card_id: 'pp_1', client_ref: 'stu_1', amount_usd: 50 } });
  assert.equal(r.kind, 'topup');
  assert.equal(r.clientRef, 'stu_1');
  assert.equal(receiptFromEvent({ id: 'e4', type: 'test.ping', data: {} }), null);
});
