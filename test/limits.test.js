'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { checkTopup, totalSpentUsd, shouldFreeze } = require('../lib/limits');

test('top-up inside the sponsor limit passes', () => {
  const r = checkTopup({ limitUsd: 100, totalLoadedUsd: 50, amountUsd: 20 });
  assert.equal(r.ok, true);
  assert.equal(r.nextTotalUsd, 70);
  assert.equal(r.roomUsd, 30);
});

test('top-up over the sponsor limit is blocked with room left', () => {
  const r = checkTopup({ limitUsd: 100, totalLoadedUsd: 90, amountUsd: 20 });
  assert.equal(r.ok, false);
  assert.equal(r.roomUsd, 10);
  assert.match(r.reason, /over your \$100\.00 limit/);
});

test('top-up exactly at the limit passes', () => {
  assert.equal(checkTopup({ limitUsd: 100, totalLoadedUsd: 80, amountUsd: 20 }).ok, true);
});

test('small and invalid top-ups are rejected', () => {
  assert.equal(checkTopup({ limitUsd: 100, totalLoadedUsd: 0, amountUsd: 3 }).ok, false);
  assert.equal(checkTopup({ limitUsd: 100, totalLoadedUsd: 0, amountUsd: -5 }).ok, false);
  assert.equal(checkTopup({ limitUsd: 0, totalLoadedUsd: 0, amountUsd: 20 }).ok, false);
});

test('spending total counts purchases, not top-ups or declines', () => {
  const receipts = [
    { kind: 'purchase', amountUsd: -15, status: 'success' },
    { kind: 'purchase', amountUsd: -10, status: 'declined' },
    { kind: 'topup', amountUsd: 50, status: 'completed' },
    { kind: 'purchase', amountUsd: -5.5, status: 'success' },
  ];
  assert.equal(totalSpentUsd(receipts), 20.5);
});

test('card freezes when spending reaches the sponsor limit', () => {
  const receipts = [{ kind: 'purchase', amountUsd: -100, status: 'success' }];
  assert.equal(shouldFreeze({ limitUsd: 100, receipts }), true);
  assert.equal(shouldFreeze({ limitUsd: 150, receipts }), false);
});
