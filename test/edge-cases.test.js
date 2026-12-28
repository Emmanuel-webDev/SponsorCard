'use strict';
// The 4 Vibed edge cases: activation_pending gap, payment
// underpaid/expired rollback, exactly-once both sides, card.otp +
// freeze + card.transaction. Plus sandbox x-vibed-test handling.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pollActivation } = require('../lib/activation');
const { canTransitionCard, setCardState } = require('../lib/state');
const domain = require('../lib/domain');
const { receiptFromEvent } = require('../lib/webhook');
const { createStore } = require('../lib/store');
const { createClient } = require('../lib/vibed');

const ROOT = path.join(__dirname, '..');
let portSeq = 3900 + Math.floor(Math.random() * 400);
async function startServer(env = {}) {
  const port = ++portSeq;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-edge-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port),
      SPONSORCARD_DATA_FILE: path.join(dir, 'db.json'),
      VIBED_API_KEY: '', VIBED_WEBHOOK_SECRET: '', SPONSORCARD_ADMIN_TOKEN: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return { child, base }; } catch { /* retry */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start: ${err}`);
}
async function call(base, method, p, { body, token, idem, headers = {} } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-sponsorcard-token': token } : {}),
      ...(idem ? { 'Idempotency-Key': idem } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const key = () => crypto.randomUUID();
async function createStudent(base, over = {}) {
  const r = await call(base, 'POST', '/api/students', {
    idem: key(),
    body: { sponsorName: 'Aunty', studentName: 'Chiamaka', limitUsd: 100, initialTopupUsd: 50, ...over },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return {
    ...r.data, id: r.data.student.id,
    sponsorToken: new URL(r.data.sponsorLink, base).searchParams.get('token'),
    studentToken: new URL(r.data.studentLink, base).searchParams.get('token'),
  };
}
function webhookSender(base, secret) {
  return async (event, extraHeaders = {}) => {
    const raw = JSON.stringify(event);
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const res = await fetch(base + '/webhooks/vibed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibed-signature': sig, ...extraHeaders },
      body: raw,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 1. activation_pending gap (unit) ---
test('activation poller: clears, fails, times out, retries errors with backoff', async () => {
  const noSleep = async () => {};
  let n = 0;
  const clears = await pollActivation({
    getCard: async () => (++n < 3 ? { status: 'active', activation_pending: true } : { status: 'active', activation_pending: false }),
    sleep: noSleep,
  });
  assert.equal(clears.outcome, 'active');
  assert.equal(clears.polls, 3);

  const failed = await pollActivation({
    getCard: async () => ({ status: 'failed', activation_pending: true }), sleep: noSleep,
  });
  assert.equal(failed.outcome, 'failed');

  let clock = 0;
  const delays = [];
  const timeout = await pollActivation({
    getCard: async () => { throw new Error('busy'); },
    intervalMs: 30000, timeoutMs: 600000,
    sleep: async (ms) => { delays.push(ms); clock += ms; },
    now: () => clock,
  });
  assert.equal(timeout.outcome, 'timeout');
  assert.deepEqual(delays.slice(0, 3), [30000, 45000, 60000]); // 30-60s backoff
});

test('card state machine: switching_on only forward, failed terminal', () => {
  assert.equal(canTransitionCard('switching_on', 'active'), true);
  assert.equal(canTransitionCard('switching_on', 'failed'), true);
  assert.equal(canTransitionCard('active', 'switching_on'), false);
  assert.equal(canTransitionCard('failed', 'active'), false);
  const s = { cardStatus: 'switching_on', frozen: false };
  setCardState(s, 'active');
  assert.equal(s.frozen, false);
  assert.throws(() => setCardState(s, 'switching_on'), /cannot go/);
});

test('failCard releases reservations, open payments and unsettled loads', () => {
  const student = {
    id: 'stu_x', cardId: 'pp_test_1', cardStatus: 'switching_on', frozen: false,
    limitUsd: 100, totalLoadedUsd: 50, activationPending: true,
    reservations: [{ id: 'r1', kind: 'topup', amountUsd: 10, status: 'pending' }],
    payments: [{ id: 'p1', status: 'waiting', amountUsd: 40, cardId: 'pp_test_1', clientRef: 'stu_x' }],
    receipts: [{ id: 't1', kind: 'topup', amountUsd: 50, status: 'processing', countedLoaded: true }],
  };
  assert.equal(domain.committedUsd(student).committed, 100);
  const { releasedUsd } = domain.failCard(student);
  assert.equal(releasedUsd, 50); // 10 reservation + 40 open payment
  assert.equal(student.cardStatus, 'failed');
  assert.equal(student.payments[0].status, 'failed');
  assert.equal(domain.committedUsd(student).committed, 0); // cap fully unlocked
  assert.equal(domain.failCard(student).releasedUsd, 0); // idempotent replay
  assert.equal(domain.checkLoad(student, 10).ok, false); // failed card cannot load
});

// --- 3. exactly-once (unit) ---
test('store claimEvent: first claim wins, replay loses', () => {
  const store = createStore(null);
  assert.equal(store.claimEvent('evt_1'), true);
  assert.equal(store.claimEvent('evt_1'), false);
  assert.equal(store.seenEvent('evt_1'), true);
});

test('every outbound Vibed POST carries an Idempotency-Key', async () => {
  const seen = [];
  const fakeFetch = async (url, opts) => {
    seen.push({ url, method: opts.method, key: opts.headers['Idempotency-Key'] });
    return { ok: true, json: async () => ({ card: { id: 'pp_test_1' }, id: 'pay_1', status: 'waiting' }) };
  };
  const client = createClient('vbd_test_123456789', fakeFetch);
  await client.issueCard({ studentId: 's1', studentName: 'A', cardType: 'standard', phone: '+2348012345678' });
  await client.topup('pp_test_1', 10, 'k-topup');
  await client.freeze('pp_test_1');
  await client.unfreeze('pp_test_1');
  await client.createPayment({ cardId: 'pp_test_1', amountUsd: 10, studentId: 's1', idempotencyKey: 'k-pay' });
  await client.simulatePayment('pay_1');
  await client.simulatePurchase('pp_test_1', { amountUsd: 5, merchant: 'Course' });
  await client.simulateActivate('pp_test_1');
  await client.getCard('pp_test_1');
  const posts = seen.filter((x) => x.method === 'POST');
  assert.equal(posts.length, 8);
  for (const p of posts) assert.ok(p.key, `missing Idempotency-Key on ${p.url}`);
  assert.equal(seen.find((x) => x.url.endsWith('/topup')).key, 'k-topup');
});

// --- 2 + 4 shapes (unit) ---
test('webhook shapes: underpaid/expired/otp/card.failed', () => {
  const under = receiptFromEvent({
    id: 'e1', type: 'payment.underpaid', livemode: false,
    data: { payment: { id: 'p1', status: 'underpaid', amount_usd: 20 } },
  });
  assert.equal(under.status, 'underpaid');
  assert.equal(under.amountUsd, 0); // card not loaded
  const otp = receiptFromEvent({
    id: 'e2', type: 'card.otp', livemode: false,
    data: { card_id: 'pp_test_1', client_ref: 'stu_x', code: '482913', kind: 'payment_3ds' },
  });
  assert.equal(otp.kind, 'otp');
  assert.equal(otp.code, '482913');
  const student = { otpCodes: [] };
  domain.recordOtp(student, { code: '482913', kind: 'payment_3ds', at: new Date().toISOString() });
  assert.equal(domain.freshOtps(student).length, 1);
  assert.equal(domain.freshOtps(student, Date.now() + 31 * 60000).length, 0); // 30-min expiry
});

// --- integration ---
test('standard card: switching_on, poller activates, UI fields honest', async (t) => {
  const { child, base } = await startServer({
    SPONSORCARD_ACTIVATION_POLL_MS: '50', SPONSORCARD_MOCK_ACTIVATION_MS: '250',
    SPONSORCARD_ACTIVATION_TIMEOUT_MS: '5000',
  });
  t.after(() => child.kill());
  // Validation: phone + first load >= $10.
  assert.equal((await call(base, 'POST', '/api/students', {
    idem: key(), body: { sponsorName: 'A', studentName: 'B', limitUsd: 100, initialTopupUsd: 50, cardType: 'standard' },
  })).status, 400);
  assert.equal((await call(base, 'POST', '/api/students', {
    idem: key(),
    body: { sponsorName: 'A', studentName: 'B', limitUsd: 100, initialTopupUsd: 5, cardType: 'standard', studentPhone: '+2348012345678' },
  })).status, 400);

  const s = await createStudent(base, { cardType: 'standard', studentPhone: '+2348012345678', initialTopupUsd: 50 });
  assert.equal(s.student.cardStatus, 'switching_on');
  assert.equal(s.student.activationPending, true);
  assert.match(s.note, /switching on/);
  const details = await call(base, 'GET', `/api/students/${s.id}/card-details`, { token: s.studentToken });
  assert.equal(details.data.details.available, false);
  assert.match(details.data.details.note, /switching on/);
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/freeze`, {
    token: s.sponsorToken, body: { frozen: true },
  })).status, 409);

  // Poller (50ms) + mock switch-on (250ms): card becomes active.
  let view;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    if (view.data.student.cardStatus === 'active') break;
  }
  assert.equal(view.data.student.cardStatus, 'active');
  assert.equal(view.data.student.activationPending, false);
  assert.ok(view.data.student.receipts.some((r) => /switched on/.test(r.label)));
  assert.ok(view.data.student.trace.some((x) => /switching_on -> active/.test(x.label)));
});

test('activation timeout: card failed, reserved limit released, loads blocked', async (t) => {
  const { child, base } = await startServer({
    SPONSORCARD_ACTIVATION_POLL_MS: '50', SPONSORCARD_MOCK_ACTIVATION_MS: '60000',
    SPONSORCARD_ACTIVATION_TIMEOUT_MS: '300',
  });
  t.after(() => child.kill());
  const s = await createStudent(base, { cardType: 'standard', studentPhone: '+2348012345678', initialTopupUsd: 50 });
  assert.equal(s.student.cardStatus, 'switching_on');
  let view;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    if (view.data.student.cardStatus === 'failed') break;
  }
  assert.equal(view.data.student.cardStatus, 'failed');
  assert.equal(view.data.student.totalLoadedUsd, 0); // refunded load dropped
  assert.equal(view.data.student.roomUsd, 100); // cap fully unlocked
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/topup`, {
    token: s.sponsorToken, idem: key(), body: { amountUsd: 10 },
  })).status, 400);
});

test('underpaid + expired roll back reservation; cap unlocked for a new link', async (t) => {
  const secret = 'edge-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  t.after(() => child.kill());
  const send = webhookSender(base, secret);

  for (const status of ['underpaid', 'expired']) {
    const s = await createStudent(base, { initialTopupUsd: 0 });
    const pay = await call(base, 'POST', `/api/students/${s.id}/payments`, {
      token: s.sponsorToken, idem: key(), body: { amountUsd: 60 },
    });
    assert.equal(pay.status, 201);
    let view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(view.data.student.roomUsd, 40);
    // Sandbox-shaped event: livemode false + x-vibed-test header accepted.
    const evt = {
      id: `evt_${key()}`, type: `payment.${status}`, livemode: false,
      data: { payment: { id: pay.data.payment.id, status, card_id: s.student.cardId, client_ref: s.id, amount_usd: 60 } },
    };
    assert.equal((await send(evt, { 'x-vibed-test': '1' })).status, 200);
    view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(view.data.student.payments[0].status, status);
    assert.equal(view.data.student.reservedUsd, 0);
    assert.equal(view.data.student.roomUsd, 100); // reservation rolled back
    assert.equal(view.data.student.totalLoadedUsd, 0); // card never loaded
    // Cap unlocked: a full-limit link now fits.
    assert.equal((await call(base, 'POST', `/api/students/${s.id}/payments`, {
      token: s.sponsorToken, idem: key(), body: { amountUsd: 100 },
    })).status, 201);
  }
});

test('exactly-once: concurrent duplicate webhooks count once; card.failed releases', async (t) => {
  const secret = 'edge-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  t.after(() => child.kill());
  const send = webhookSender(base, secret);
  const s = await createStudent(base, { initialTopupUsd: 50 });
  const pay = await call(base, 'POST', `/api/students/${s.id}/payments`, {
    token: s.sponsorToken, idem: key(), body: { amountUsd: 50 },
  });
  const evt = {
    id: `evt_${key()}`, type: 'payment.completed', livemode: false,
    data: { payment: { id: pay.data.payment.id, status: 'completed', card_id: s.student.cardId, client_ref: s.id, amount_usd: 50 } },
  };
  const results = await Promise.all([send(evt), send(evt), send(evt), send(evt), send(evt)]);
  assert.ok(results.every((r) => r.status === 200));
  let view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 100); // counted once, not 5x

  // card.failed: open payment + unsettled load released, replay no-op.
  const s2 = await createStudent(base, { initialTopupUsd: 50 });
  await call(base, 'POST', `/api/students/${s2.id}/payments`, {
    token: s2.sponsorToken, idem: key(), body: { amountUsd: 50 },
  });
  const failedEvt = {
    id: `evt_${key()}`, type: 'card.failed', livemode: false,
    data: { card_id: s2.student.cardId, client_ref: s2.id, reason: 'activation_timeout', refunded_usd: 50 },
  };
  assert.equal((await send(failedEvt, { 'x-vibed-test': '1' })).status, 200);
  assert.equal((await send(failedEvt, { 'x-vibed-test': '1' })).status, 200); // replay
  view = await call(base, 'GET', `/api/students/${s2.id}`, { token: s2.sponsorToken });
  assert.equal(view.data.student.cardStatus, 'failed');
  assert.equal(view.data.student.payments[0].status, 'failed');
  assert.equal(view.data.student.reservedUsd, 0);
  assert.equal(view.data.student.totalLoadedUsd, 0);
  assert.equal(view.data.student.roomUsd, 100);
  assert.equal(view.data.student.receipts.filter((r) => r.kind === 'card_failed').length, 1);
});

test('card.otp reaches student only; transaction receipt; freeze kill-switch', async (t) => {
  const secret = 'edge-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  t.after(() => child.kill());
  const send = webhookSender(base, secret);
  const s = await createStudent(base, { initialTopupUsd: 50 });

  const otpEvt = {
    id: `evt_${key()}`, type: 'card.otp', livemode: false,
    data: { card_id: s.student.cardId, client_ref: s.id, code: '482913', kind: 'payment_3ds' },
  };
  assert.equal((await send(otpEvt, { 'x-vibed-test': '1' })).status, 200);
  const codes = await call(base, 'GET', `/api/students/${s.id}/codes`, { token: s.studentToken });
  assert.ok(codes.data.codes.some((c) => c.code === '482913'));
  assert.equal((await call(base, 'GET', `/api/students/${s.id}/codes`, { token: s.sponsorToken })).status, 403);
  let view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.ok(!JSON.stringify(view.data).includes('482913'), 'code must never reach sponsor view/trace');

  const txnEvt = {
    id: `evt_${key()}`, type: 'card.transaction', livemode: false,
    data: { card_id: s.student.cardId, client_ref: s.id, description: 'Coursera course', amount_usd: -15, status: 'success' },
  };
  assert.equal((await send(txnEvt, { 'x-vibed-test': '1' })).status, 200);
  view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.ok(view.data.student.receipts.some((r) => r.kind === 'purchase' && r.amountUsd === -15));

  // Sponsor kill-switch both ways; student cannot.
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/freeze`, {
    token: s.studentToken, body: { frozen: true },
  })).status, 403);
  const frozen = await call(base, 'POST', `/api/students/${s.id}/freeze`, {
    token: s.sponsorToken, body: { frozen: true },
  });
  assert.equal(frozen.data.student.cardStatus, 'frozen');
  const unfrozen = await call(base, 'POST', `/api/students/${s.id}/freeze`, {
    token: s.sponsorToken, body: { frozen: false },
  });
  assert.equal(unfrozen.data.student.cardStatus, 'active');
});

test('sandbox test webhooks rejected in live, accepted in sandbox config', async (t) => {
  const secret = 'edge-webhook-secret';
  const live = await startServer({
    VIBED_API_KEY: 'vbd_live_123456789', VIBED_WEBHOOK_SECRET: secret,
    SPONSORCARD_ADMIN_TOKEN: 'admin-token-for-tests-123',
  });
  t.after(() => live.child.kill());
  const sendLive = webhookSender(live.base, secret);
  const evt = { id: `evt_${key()}`, type: 'test.ping', livemode: true, data: {} };
  assert.equal((await sendLive(evt, { 'x-vibed-test': '1' })).status, 400); // test in live
  assert.equal((await sendLive({ ...evt, id: `evt_${key()}`, livemode: false })).status, 400); // sandbox livemode in live
  assert.equal((await sendLive({ ...evt, id: `evt_${key()}` })).status, 200); // genuine live ping ignored

  const sandbox = await startServer({
    VIBED_API_KEY: 'vbd_test_123456789', VIBED_WEBHOOK_SECRET: secret,
    SPONSORCARD_ADMIN_TOKEN: 'admin-token-for-tests-123',
  });
  t.after(() => sandbox.child.kill());
  const sendSandbox = webhookSender(sandbox.base, secret);
  assert.equal((await sendSandbox(
    { id: `evt_${key()}`, type: 'test.ping', livemode: false, data: {} },
    { 'x-vibed-test': '1' },
  )).status, 200);
});

test('two identical-amount top-ups: one completed + one failed settles accurately once each', async (t) => {
  const secret = 'edge-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  t.after(() => child.kill());
  const send = webhookSender(base, secret);
  const s = await createStudent(base, { limitUsd: 100, initialTopupUsd: 0 });

  assert.equal((await call(base, 'POST', `/api/students/${s.id}/topup`, {
    token: s.sponsorToken, idem: key(), body: { amountUsd: 20 },
  })).status, 200);
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/topup`, {
    token: s.sponsorToken, idem: key(), body: { amountUsd: 20 },
  })).status, 200);

  // Vibed topup.* webhooks carry card_id + amount_usd (no upstream topup id).
  // One succeeds, one fails -> net loaded must be $20, room $80.
  assert.equal((await send({
    id: `evt_${key()}`, type: 'topup.completed', livemode: false,
    data: { card_id: s.student.cardId, client_ref: s.id, amount_usd: 20 },
  })).status, 200);
  assert.equal((await send({
    id: `evt_${key()}`, type: 'topup.failed', livemode: false,
    data: { card_id: s.student.cardId, client_ref: s.id, amount_usd: 20 },
  })).status, 200);
  // Extra topup.failed for same amount must be ignored once both are settled.
  assert.equal((await send({
    id: `evt_${key()}`, type: 'topup.failed', livemode: false,
    data: { card_id: s.student.cardId, client_ref: s.id, amount_usd: 20 },
  })).status, 200);

  const view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 20);
  assert.equal(view.data.student.roomUsd, 80);
  const topups = view.data.student.receipts.filter((r) => r.kind === 'topup');
  assert.equal(topups.filter((r) => r.status === 'completed').length, 1);
  assert.equal(topups.filter((r) => r.status === 'failed').length, 1);
});
