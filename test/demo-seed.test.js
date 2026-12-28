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

test('demo seed route does not exist in sandbox mode', async (t) => {
  const { child, base } = await startServer({
    VIBED_API_KEY: 'vbd_test_1234567890',
    VIBED_WEBHOOK_SECRET: 'test-webhook-secret',
    SPONSORCARD_ADMIN_TOKEN: 'x'.repeat(20),
  });
  t.after(() => child.kill());
  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 404);
  const health = await call(base, 'GET', '/api/health');
  assert.equal(health.data.mode, 'sandbox');
  assert.equal(health.data.students, 0); // nothing created, no Vibed call made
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
