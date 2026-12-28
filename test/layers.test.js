'use strict';
// 4-layer tightening: state machines, derived totals, integrity,
// observability, and integration tests on the money paths
// (auth, payments, transitions, network-drop retry, webhook+poll race).
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { canTransitionPayment, canTransitionCard, setCardState } = require('../lib/state');
const domain = require('../lib/domain');
const { validateDb, createStore } = require('../lib/store');
const { metricsSnapshot, recordRequest } = require('../lib/log');
const { sign } = require('../lib/webhook');

const ROOT = path.join(__dirname, '..');
let portSeq = 3900 + Math.floor(Math.random() * 400);
async function startServer(env = {}, dataFile) {
  const port = ++portSeq;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsorcard-layers-'));
  const file = dataFile || path.join(dir, 'db.json');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), SPONSORCARD_DATA_FILE: file, VIBED_API_KEY: '', VIBED_WEBHOOK_SECRET: '', SPONSORCARD_ADMIN_TOKEN: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return { child, base, dataFile: file, logs: () => out }; } catch { /* retry */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start: ${out}`);
}
async function call(base, method, p, { body, token, idem, headers = {} } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-sponsorcard-token': token } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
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

test('state machines: invalid transitions rejected, terminal is final', () => {
  assert.equal(canTransitionPayment('waiting', 'paid'), true);
  assert.equal(canTransitionPayment('waiting', 'completed'), true); // poll skip
  assert.equal(canTransitionPayment('processing', 'waiting'), false);
  assert.equal(canTransitionPayment('completed', 'expired'), false);
  assert.equal(canTransitionPayment('expired', 'completed'), false);
  assert.equal(canTransitionPayment('bogus', 'paid'), false);
  assert.equal(canTransitionCard('active', 'frozen'), true);
  assert.equal(canTransitionCard('frozen', 'active'), true);
  assert.equal(canTransitionCard('failed', 'active'), false);
  const s = { cardStatus: 'active', frozen: false };
  setCardState(s, 'frozen');
  assert.deepEqual([s.cardStatus, s.frozen], ['frozen', true]);
  setCardState(s, 'failed');
  assert.throws(() => setCardState(s, 'active'), /cannot go from failed/);
});

test('derived total is the source of truth; stored cache drift repaired', () => {
  const student = {
    limitUsd: 100, totalLoadedUsd: 999, // tampered/duplicated state
    receipts: [
      { kind: 'topup', countedLoaded: true, status: 'completed', amountUsd: 50 },
      { kind: 'topup', countedLoaded: true, status: 'failed', amountUsd: 20 },
      { kind: 'purchase', status: 'success', amountUsd: -15 },
    ],
    payments: [
      { id: 'p1', status: 'completed', amountUsd: 20 },
      { id: 'p2', status: 'waiting', amountUsd: 10 },
    ],
    reservations: [{ status: 'pending', amountUsd: 5 }],
  };
  assert.equal(domain.derivedLoadedUsd(student), 70);
  assert.deepEqual(domain.committedUsd(student), { loaded: 70, reserved: 15, pendingTopups: 0, committed: 85 });
  const { drift } = domain.syncLoadedCache(student);
  assert.equal(drift, 929);
  assert.equal(student.totalLoadedUsd, 70);
  assert.equal(domain.checkLoad(student, 20).ok, false); // 85+20 > 100
  assert.equal(domain.validateLimitChange(student, 80).ok, false);
});

test('domain payment update: backward/terminal-regressing updates ignored', () => {
  const student = {
    id: 'stu_1', cardId: 'card1', limitUsd: 100, totalLoadedUsd: 0,
    receipts: [], reservations: [],
    payments: [{ id: 'p1', status: 'processing', amountUsd: 20, cardId: 'card1', clientRef: 'stu_1' }],
  };
  const back = domain.applyPaymentUpdate(student, { id: 'p1', status: 'waiting', amount_usd: 20 }, 'demo');
  assert.equal(back.status, 'processing');
  domain.applyPaymentUpdate(student, { id: 'p1', status: 'completed', amount_usd: 20 }, 'demo');
  assert.equal(domain.derivedLoadedUsd(student), 20);
  const regress = domain.applyPaymentUpdate(student, { id: 'p1', status: 'expired', amount_usd: 20 }, 'demo');
  assert.equal(regress.status, 'completed');
  assert.equal(domain.derivedLoadedUsd(student), 20); // counted once
});

test('integrity: duplicate card/payment, orphan refs, bad states flagged', () => {
  const base = {
    id: 'stu_1', cardId: 'c1', limitUsd: 100, cardStatus: 'active', frozen: false,
    sponsorTokenHash: 'a'.repeat(64), studentTokenHash: 'b'.repeat(64),
    receipts: [], payments: [{ id: 'p1', status: 'waiting', amountUsd: 10, cardId: 'c1', clientRef: 'stu_1' }],
    reservations: [],
  };
  assert.deepEqual(validateDb({ students: { stu_1: base } }), []);
  const dup = { students: { stu_1: base, stu_2: { ...base, id: 'stu_2' } } };
  assert.ok(validateDb(dup).some((p) => /shared/.test(p)));
  const orphan = { students: { stu_1: { ...base, payments: [{ id: 'p9', status: 'waiting', amountUsd: 1, cardId: 'nope', clientRef: 'stu_1' }] } } };
  assert.ok(validateDb(orphan).some((p) => /does not match/.test(p)));
  const badState = { students: { stu_1: { ...base, cardStatus: 'zombie', frozen: true } } };
  assert.ok(validateDb(badState).length >= 1);
  // Corrupt-on-disk refuses startup (backed up, not silently reset).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsorcard-integrity-'));
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, JSON.stringify(dup));
  assert.throws(() => createStore(file), /integrity check failed/);
});

test('metrics snapshot counts requests, errors, latency', () => {
  const before = metricsSnapshot();
  recordRequest({ status: 200, ms: 5 });
  recordRequest({ status: 500, ms: 1500 });
  const after = metricsSnapshot();
  assert.equal(after.requests, before.requests + 2);
  assert.equal(after.errors, before.errors + 1);
  assert.ok(after.latencyBuckets.gte1000ms >= 1);
});

test('integration: health metrics, request ids, structured logs without tokens', async () => {
  const { child, base, logs } = await startServer();
  try {
    const s = await createStudent(base);
    const view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(view.status, 200);
    assert.ok(view.headers.get('x-request-id'), 'request id header');
    assert.equal(view.data.student.cardStatus, 'active');
    assert.equal(view.data.balanceStale, false);
    const health = await call(base, 'GET', '/api/health');
    assert.equal(health.data.ok, true);
    assert.ok(health.data.requests >= 2);
    assert.equal(health.data.integrityProblems, 0);
    assert.ok('avgMs' in health.data && 'errorRate' in health.data);
    await new Promise((r) => setTimeout(r, 150));
    const out = logs();
    assert.ok(out.includes('"msg":"request"'), 'structured request log');
    assert.ok(!out.includes(s.sponsorToken), 'token never logged');
    assert.ok(!out.includes(s.studentToken), 'student token never logged');
  } finally { child.kill(); }
});

test('integration: network-drop retry with same idempotency key charges once', async () => {
  const { child, base } = await startServer();
  try {
    const s = await createStudent(base); // $50 loaded of $100
    const idem = key();
    // First attempt "drops" client-side after the server processed it:
    // abort the fetch, then retry the identical request + key.
    const ctrl = new AbortController();
    const dropped = fetch(`${base}/api/students/${s.id}/topup`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-sponsorcard-token': s.sponsorToken, 'Idempotency-Key': idem },
      body: JSON.stringify({ amountUsd: 20 }),
    }).catch(() => null);
    setTimeout(() => ctrl.abort(), 30);
    await dropped;
    await new Promise((r) => setTimeout(r, 200));
    const retry = await call(base, 'POST', `/api/students/${s.id}/topup`, {
      token: s.sponsorToken, idem, body: { amountUsd: 20 },
    });
    assert.equal(retry.status, 200);
    const view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(view.data.student.totalLoadedUsd, 70, 'charged exactly once');
  } finally { child.kill(); }
});

test('integration: webhook + poll race counts a completed payment once', async () => {
  const secret = 'test-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  try {
    const s = await createStudent(base); // $50 of $100
    const created = await call(base, 'POST', `/api/students/${s.id}/payments`, {
      token: s.sponsorToken, idem: key(), body: { amountUsd: 20 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const payment = created.data.payment;
    const event = {
      id: `evt_${crypto.randomUUID()}`, type: 'payment.completed', livemode: false,
      data: { payment: { id: payment.id, status: 'completed', card_id: s.student.cardId, client_ref: s.id, amount_usd: 20 } },
    };
    const raw = JSON.stringify(event);
    const hook = () => fetch(`${base}/webhooks/vibed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibed-signature': sign(raw, secret) },
      body: raw,
    });
    // Race: signed webhook, duplicate webhook, and status polls together.
    const results = await Promise.all([
      hook(), hook(),
      call(base, 'GET', `/api/students/${s.id}/payments/${payment.id}`, { token: s.sponsorToken }),
      call(base, 'GET', `/api/students/${s.id}/payments/${payment.id}`, { token: s.sponsorToken }),
    ]);
    assert.ok(results.every((r) => (r.status || 200) === 200));
    const view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(view.data.student.totalLoadedUsd, 70, 'completed once: 50 + 20');
    const completedReceipts = view.data.student.receipts
      .filter((r) => r.kind === 'usdc_payment' && r.status === 'completed');
    assert.equal(completedReceipts.length, 1);
    // Terminal regression attempt via a fresh signed event is ignored.
    const regress = { ...event, id: `evt_${crypto.randomUUID()}`, type: 'payment.expired', data: { payment: { ...event.data.payment, status: 'expired' } } };
    const raw2 = JSON.stringify(regress);
    await fetch(`${base}/webhooks/vibed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibed-signature': sign(raw2, secret) },
      body: raw2,
    });
    const after = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
    assert.equal(after.data.student.totalLoadedUsd, 70);
    assert.equal(after.data.student.payments[0].status, 'completed');
  } finally { child.kill(); }
});

test('integration: authz on every money endpoint; freeze state machine over HTTP', async () => {
  const { child, base } = await startServer();
  try {
    const s = await createStudent(base);
    for (const [method, p, body] of [
      ['POST', `/api/students/${s.id}/topup`, { amountUsd: 10 }],
      ['POST', `/api/students/${s.id}/payments`, { amountUsd: 10 }],
      ['POST', `/api/students/${s.id}/limit`, { limitUsd: 200 }],
      ['POST', `/api/students/${s.id}/freeze`, { frozen: true }],
      ['GET', `/api/students/${s.id}/payments/whatever`, undefined],
    ]) {
      const asStudent = await call(base, method, p, { token: s.studentToken, idem: key(), body });
      assert.equal(asStudent.status, 403, `${method} ${p} as student`);
      const anon = await call(base, method, p, { idem: key(), body });
      assert.equal(anon.status, 401, `${method} ${p} anonymous`);
    }
    const freeze = await call(base, 'POST', `/api/students/${s.id}/freeze`, { token: s.sponsorToken, body: { frozen: true } });
    assert.equal(freeze.data.student.cardStatus, 'frozen');
    assert.equal(freeze.data.student.frozen, true);
    const unfreeze = await call(base, 'POST', `/api/students/${s.id}/freeze`, { token: s.sponsorToken, body: { frozen: false } });
    assert.equal(unfreeze.data.student.cardStatus, 'active');
  } finally { child.kill(); }
});
