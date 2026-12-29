'use strict';
// Vertical slice: one-click pre-populated demo for judges (demo only).
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let portSeq = 3900 + Math.floor(Math.random() * 300);

async function startServer(env = {}) {
  const port = ++portSeq;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsorcard-seed-'));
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
async function call(base, method, p, { body, token } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-sponsorcard-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('demo seed: landing -> aha, pre-populated sponsor + student screens', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const started = Date.now();
  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 201, JSON.stringify(seed.data));
  assert.equal(seed.data.demo, true);
  assert.match(seed.data.note, /no real money/i);
  const sponsorToken = new URL(seed.data.sponsorLink, base).searchParams.get('token');
  const studentToken = new URL(seed.data.studentLink, base).searchParams.get('token');
  const id = seed.data.student.id;

  const sponsor = await call(base, 'GET', `/api/students/${id}`, { token: sponsorToken });
  assert.equal(sponsor.status, 200);
  assert.equal(sponsor.data.balanceUsd, 55); // 50 + 20 USDC - 15 course
  assert.equal(sponsor.data.student.limitUsd, 100);
  assert.equal(sponsor.data.student.totalLoadedUsd, 70);
  assert.equal(sponsor.data.student.roomUsd, 30);
  assert.equal(sponsor.data.student.payments.length, 1);
  assert.equal(sponsor.data.student.payments[0].status, 'completed');
  const labels = sponsor.data.student.receipts.map((r) => r.label).join(' | ');
  assert.match(labels, /USDC on Solana/);
  assert.match(labels, /Coursera course \(demo\)/);
  assert.ok(Date.now() - started < 5000, 'seed + first screen must be seconds, not minutes');

  const student = await call(base, 'GET', `/api/students/${id}`, { token: studentToken });
  assert.equal(student.status, 200);
  assert.equal(student.data.balanceUsd, 55);
  assert.deepEqual(student.data.student.payments, []); // payment links sponsor-only

  // Each click is a fresh demo; seeded cards do not collide.
  const again = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(again.status, 201);
  assert.notEqual(again.data.student.id, id);
});

test('demo seed route does not exist in live mode', async (t) => {
  const { child, base } = await startServer({
    VIBED_API_KEY: 'vbd_live_1234567890',
    VIBED_WEBHOOK_SECRET: 'test-webhook-secret',
    SPONSORCARD_ADMIN_TOKEN: 'x'.repeat(20),
  });
  t.after(() => child.kill());
  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 404);
  const health = await call(base, 'GET', '/api/health');
  assert.equal(health.data.mode, 'live');
  assert.equal(health.data.demoEnabled, false);
  assert.equal(health.data.students, 0); // nothing created, no Vibed call made
});

test('dual mode in sandbox: demo seed uses mock card, spends zero sandbox balance, invite still gates create', async (t) => {
  const { child, base } = await startServer({
    VIBED_API_KEY: 'vbd_test_dualmode_not_real',
    VIBED_WEBHOOK_SECRET: 'dual-mode-webhook-secret',
    SPONSORCARD_ADMIN_TOKEN: 'judge-invite-token-2027',
  });
  t.after(() => child.kill());

  const health = await call(base, 'GET', '/api/health');
  assert.equal(health.data.mode, 'sandbox');
  assert.equal(health.data.demoEnabled, true);

  // Real sandbox card creation still requires invite code (401 without it).
  const unauthCreate = await fetch(`${base}/api/students`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dual-unauth-create-1' },
    body: JSON.stringify({ sponsorName: 'Aunty', studentName: 'Chiamaka', limitUsd: 100, initialTopupUsd: 0 }),
  });
  assert.equal(unauthCreate.status, 401);

  // Demo seed works without invite code, creates a mock card (demo_card_*),
  // never touches real Vibed API (key above is bogus so any real call would fail).
  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 201, JSON.stringify(seed.data));
  assert.equal(seed.data.demo, true);
  assert.equal(seed.data.student.mode, 'demo');
  assert.equal(seed.data.student.serverMode, 'sandbox');
  assert.match(seed.data.student.cardId, /^demo_card_/);

  const sponsorToken = new URL(seed.data.sponsorLink, base).searchParams.get('token');
  const studentToken = new URL(seed.data.studentLink, base).searchParams.get('token');
  const id = seed.data.student.id;

  const sp = await call(base, 'GET', `/api/students/${id}`, { token: sponsorToken });
  assert.equal(sp.status, 200);
  assert.equal(sp.data.student.mode, 'demo');
  assert.equal(sp.data.balanceUsd, 55);

  const st = await call(base, 'GET', `/api/students/${id}`, { token: studentToken });
  assert.equal(st.status, 200);
  assert.equal(st.data.student.mode, 'demo');
  assert.equal(st.data.balanceUsd, 55);

  // Demo student can perform demo-only mock actions without touching real Vibed.
  const pay = await fetch(`${base}/api/students/${id}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sponsorcard-token': sponsorToken, 'Idempotency-Key': 'dual-demo-pay-1' },
    body: JSON.stringify({ amountUsd: 10 }),
  });
  assert.equal(pay.status, 201);
  const payData = await pay.json();
  assert.match(payData.payment.id, /^demo_payment_/);
});

test('dual mode isolation: webhooks ignore demo students and demo students cannot call sandbox-reset', async (t) => {
  const crypto = require('crypto');
  const secret = 'dual-mode-webhook-secret';
  const { child, base } = await startServer({
    VIBED_API_KEY: 'vbd_test_dualmode_not_real',
    VIBED_WEBHOOK_SECRET: secret,
    SPONSORCARD_ADMIN_TOKEN: 'judge-invite-token-2027',
  });
  t.after(() => child.kill());

  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 201);
  const sponsorToken = new URL(seed.data.sponsorLink, base).searchParams.get('token');
  const id = seed.data.student.id;
  const cardId = seed.data.student.cardId;
  const beforeReceipts = seed.data.student.receipts.length;

  // Demo student calling sandbox-reset in a sandbox deployment must be 403.
  const reset = await call(base, 'POST', `/api/students/${id}/sandbox-reset`, { token: sponsorToken, body: {} });
  assert.equal(reset.status, 403);

  // Signed webhook targeting the demo student's cardId must be ignored (no mutation).
  const sendSigned = async (evt) => {
    const raw = JSON.stringify(evt);
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const res = await fetch(`${base}/webhooks/vibed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibed-signature': sig, 'x-vibed-test': '1' },
      body: raw,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  const txnWh = await sendSigned({
    id: `evt_demo_iso_${crypto.randomUUID()}`,
    type: 'card.transaction',
    livemode: false,
    data: { card_id: cardId, client_ref: id, description: 'Injected webhook', amount_usd: -5, status: 'success' },
  });
  assert.equal(txnWh.status, 200);
  assert.equal(txnWh.data.ignored, 'mode mismatch');

  const payWh = await sendSigned({
    id: `evt_demo_pay_${crypto.randomUUID()}`,
    type: 'payment.completed',
    livemode: false,
    data: { payment: { id: seed.data.student.payments[0].id, status: 'completed', card_id: cardId, client_ref: id, amount_usd: 20 } },
  });
  assert.equal(payWh.status, 200);
  assert.equal(payWh.data.ignored, 'mode mismatch');

  const after = await call(base, 'GET', `/api/students/${id}`, { token: sponsorToken });
  assert.equal(after.data.student.receipts.length, beforeReceipts);
});

test('demo restart: persisted demo students rehydrate mock cards without ID collision', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsorcard-restart-'));
  const dataFile = path.join(dir, 'db.json');

  const first = await startServer({ SPONSORCARD_DATA_FILE: dataFile });
  const seed = await call(first.base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 201);
  const sponsorToken = new URL(seed.data.sponsorLink, first.base).searchParams.get('token');
  const firstId = seed.data.student.id;
  const firstCardId = seed.data.student.cardId;
  first.child.kill();
  await new Promise((r) => setTimeout(r, 200));

  const second = await startServer({ SPONSORCARD_DATA_FILE: dataFile });
  t.after(() => second.child.kill());
  const view = await call(second.base, 'GET', `/api/students/${firstId}`, { token: sponsorToken });
  assert.equal(view.status, 200);
  assert.equal(view.data.balanceStale, false);
  assert.equal(view.data.balanceUsd, 55);

  // Creating another demo card after restart must not collide with existing cardId.
  const next = await call(second.base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(next.status, 201);
  assert.notEqual(next.data.student.cardId, firstCardId);
});
