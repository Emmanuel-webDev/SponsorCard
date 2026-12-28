'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  resolveMode, assertConfig, safeCheckoutUrl, safeSolanaUrl,
  validMoney, hashToken, tokenMatches,
} = require('../lib/security');
const { createStore } = require('../lib/store');
const { normalizePayment } = require('../lib/payments');
const { normalizeCardDetails } = require('../lib/plain');
const { createClient } = require('../lib/vibed');

const ROOT = path.join(__dirname, '..');
let portSeq = 3400 + Math.floor(Math.random() * 400);

async function startServer(env = {}) {
  const port = ++portSeq;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsorcard-test-'));
  const dataFile = path.join(dir, 'db.json');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), SPONSORCARD_DATA_FILE: dataFile, VIBED_API_KEY: '', VIBED_WEBHOOK_SECRET: '', SPONSORCARD_ADMIN_TOKEN: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return { child, base, dataFile, dir }; } catch { /* retry */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start: ${err}`);
}
async function call(base, method, p, { body, token, admin, idem, headers = {} } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-sponsorcard-token': token } : {}),
      ...(admin ? { 'x-sponsorcard-admin-token': admin } : {}),
      ...(idem ? { 'Idempotency-Key': idem } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
}
const key = () => crypto.randomUUID();
async function createStudent(base, over = {}, opts = {}) {
  const r = await call(base, 'POST', '/api/students', {
    idem: key(),
    body: { sponsorName: 'Aunty', studentName: 'Chiamaka', limitUsd: 100, initialTopupUsd: 50, ...over },
    ...opts,
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const sponsorToken = new URL(r.data.sponsorLink, base).searchParams.get('token');
  const studentToken = new URL(r.data.studentLink, base).searchParams.get('token');
  return { ...r.data, sponsorToken, studentToken, id: r.data.student.id };
}

test('mode resolution: unknown key fails, sandbox/live need both secrets', () => {
  assert.equal(resolveMode(''), 'demo');
  assert.equal(resolveMode('vbd_test_123456789'), 'sandbox');
  assert.equal(resolveMode('vbd_live_123456789'), 'live');
  assert.throws(() => resolveMode('sk_whatever'), /not recognised/);
  assert.throws(() => createClient('sk_whatever'), /not recognised/);
  assert.throws(() => assertConfig({ mode: 'live', webhookSecret: '', adminToken: 'x'.repeat(20) }), /WEBHOOK_SECRET/);
  assert.throws(() => assertConfig({ mode: 'sandbox', webhookSecret: 's', adminToken: '' }), /ADMIN_TOKEN/);
  assert.doesNotThrow(() => assertConfig({ mode: 'demo', webhookSecret: '', adminToken: '' }));
});

test('startup refuses live/sandbox without secrets and unknown keys', () => {
  const run = (env) => spawnSync(process.execPath, ['server.js'], {
    cwd: ROOT, timeout: 5000,
    env: { ...process.env, PORT: '0', SPONSORCARD_DATA_FILE: path.join(os.tmpdir(), `sc-${key()}.json`), ...env },
    encoding: 'utf8',
  });
  assert.match(run({ VIBED_API_KEY: 'vbd_live_123456789', VIBED_WEBHOOK_SECRET: '', SPONSORCARD_ADMIN_TOKEN: '' }).stderr, /WEBHOOK_SECRET/);
  assert.match(run({ VIBED_API_KEY: 'vbd_test_123456789', VIBED_WEBHOOK_SECRET: 's', SPONSORCARD_ADMIN_TOKEN: '' }).stderr, /ADMIN_TOKEN/);
  assert.match(run({ VIBED_API_KEY: 'bogus-key', VIBED_WEBHOOK_SECRET: 's', SPONSORCARD_ADMIN_TOKEN: 'x'.repeat(20) }).stderr, /not recognised/);
});

test('URL allowlist and strict money validation', () => {
  assert.equal(safeCheckoutUrl('https://vibed.cards/pay/1'), 'https://vibed.cards/pay/1');
  assert.equal(safeCheckoutUrl('https://evil.example/pay'), null);
  assert.equal(safeCheckoutUrl('javascript:alert(1)'), null);
  assert.equal(safeSolanaUrl('solana:Addr?amount=1'), 'solana:Addr?amount=1');
  assert.equal(safeSolanaUrl('https://evil.example'), null);
  const p = normalizePayment({ id: 'p', checkout_url: 'javascript:alert(1)', solana_pay_url: 'https://evil.example' });
  assert.equal(p.checkoutUrl, null);
  assert.equal(p.solanaPayUrl, null);
  assert.equal(normalizeCardDetails({ details_url: 'javascript:alert(1)' }, {}).available, false);
  assert.equal(validMoney(20), true);
  assert.equal(validMoney(20.005), false);
  assert.equal(validMoney('20'), false);
  assert.equal(validMoney(10001), false);
  assert.equal(tokenMatches('secret-token', hashToken('secret-token')), true);
  assert.equal(tokenMatches('wrong', hashToken('secret-token')), false);
});

test('store: atomic write, corrupt db backed up and refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-store-'));
  const file = path.join(dir, 'db.json');
  const store = createStore(file);
  store.putStudent({ id: 'stu_1' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).students.stu_1.id, 'stu_1');
  fs.writeFileSync(file, '{corrupt');
  assert.throws(() => createStore(file), /corrupt/);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')));
});

test('store: save retries transient Windows rename errors and throws on permanent failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-store-retry-'));
  const file = path.join(dir, 'db.json');
  let calls = 0;
  const transient = createStore(file, {
    maxRenameRetries: 4,
    retryDelayMs: 0,
    renameSync(src, dst) {
      calls += 1;
      if (calls <= 2) {
        const err = new Error('transient lock');
        err.code = calls === 1 ? 'EPERM' : 'EBUSY';
        throw err;
      }
      fs.renameSync(src, dst);
    },
  });
  transient.putStudent({ id: 'stu_ok', cardId: 'card_ok', limitUsd: 100 });
  assert.equal(calls, 3);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).students.stu_ok.id, 'stu_ok');

  let permCalls = 0;
  const permanent = createStore(file, {
    maxRenameRetries: 2,
    retryDelayMs: 0,
    renameSync() {
      permCalls += 1;
      const err = new Error('locked forever');
      err.code = 'EPERM';
      throw err;
    },
  });
  assert.throws(() => permanent.putStudent({ id: 'stu_fail', cardId: 'card_fail', limitUsd: 100 }), /locked forever/);
  assert.equal(permCalls, 3); // initial attempt + 2 retries
  // Previous good db remains intact (atomic write preserved).
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).students.stu_ok.id, 'stu_ok');
});

test('demo flow: tokens hashed at rest, role breaks blocked, headers set', async (t) => {
  const { child, base, dataFile } = await startServer();
  t.after(() => child.kill());
  const s = await createStudent(base);
  const dbText = fs.readFileSync(dataFile, 'utf8');
  assert.ok(!dbText.includes(s.sponsorToken), 'sponsor token must not be stored in plaintext');
  assert.ok(!dbText.includes(s.studentToken), 'student token must not be stored in plaintext');

  // Student cannot do sponsor actions; sponsor cannot see card number/codes.
  for (const [p, body] of [
    [`/api/students/${s.id}/topup`, { amountUsd: 10 }],
    [`/api/students/${s.id}/payments`, { amountUsd: 10 }],
    [`/api/students/${s.id}/limit`, { limitUsd: 200 }],
    [`/api/students/${s.id}/freeze`, { frozen: true }],
    [`/api/students/${s.id}/simulate-purchase`, { amountUsd: 5, merchant: 'Course' }],
    [`/api/students/${s.id}/rotate-tokens`, { role: 'student' }],
  ]) {
    const r = await call(base, 'POST', p, { body, token: s.studentToken, idem: key() });
    assert.equal(r.status, 403, p);
  }
  assert.equal((await call(base, 'GET', `/api/students/${s.id}/card-details`, { token: s.sponsorToken })).status, 403);
  assert.equal((await call(base, 'GET', `/api/students/${s.id}/codes`, { token: s.sponsorToken })).status, 403);
  assert.equal((await call(base, 'GET', `/api/students/${s.id}`, { token: 'wrong-token' })).status, 401);

  const home = await fetch(base + '/');
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(base + '/../server.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e%2fserver.js')).status, 404);
  assert.equal((await fetch(base + '/.env')).status, 404);

  // Oversized body and invalid inputs.
  const big = await fetch(base + '/api/students', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key() },
    body: JSON.stringify({ sponsorName: 'x'.repeat(70000), studentName: 'y', limitUsd: 100 }),
  });
  assert.equal(big.status, 413);
  assert.equal((await call(base, 'POST', '/api/students', { idem: key(), body: { sponsorName: 'A', studentName: 'B', limitUsd: 100.005 } })).status, 400);
  assert.equal((await call(base, 'POST', '/api/students', { idem: key(), body: { sponsorName: 'A', studentName: 'B', studentEmail: 'not-an-email', limitUsd: 100 } })).status, 400);
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/freeze`, { token: s.sponsorToken, body: { frozen: 'yes' } })).status, 400);
  // No idempotency key on money routes.
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/topup`, { token: s.sponsorToken, body: { amountUsd: 10 } })).status, 400);
});

test('parallel loads cannot race past the limit; retries never double-charge', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const s = await createStudent(base, { limitUsd: 100, initialTopupUsd: 0 });

  // 10 parallel $20 top-ups against a $100 limit: exactly 5 land.
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    call(base, 'POST', `/api/students/${s.id}/topup`, { token: s.sponsorToken, idem: key(), body: { amountUsd: 20 } })));
  assert.equal(results.filter((r) => r.status === 200).length, 5);
  assert.equal(results.filter((r) => r.status === 400).length, 5);
  let view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 100);
  assert.equal(view.data.balanceUsd, 100);

  // Limit cannot drop below loaded + reserved.
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/limit`, { token: s.sponsorToken, body: { limitUsd: 50 } })).status, 400);

  // Retry with same key + body returns original; different body conflicts.
  const s2 = await createStudent(base, { limitUsd: 100, initialTopupUsd: 0 });
  const k = key();
  const first = await call(base, 'POST', `/api/students/${s2.id}/payments`, { token: s2.sponsorToken, idem: k, body: { amountUsd: 30 } });
  const retry = await call(base, 'POST', `/api/students/${s2.id}/payments`, { token: s2.sponsorToken, idem: k, body: { amountUsd: 30 } });
  assert.equal(first.status, 201);
  assert.equal(retry.data.payment.id, first.data.payment.id);
  assert.equal((await call(base, 'POST', `/api/students/${s2.id}/payments`, { token: s2.sponsorToken, idem: k, body: { amountUsd: 40 } })).status, 409);
  view = await call(base, 'GET', `/api/students/${s2.id}`, { token: s2.sponsorToken });
  assert.equal(view.data.student.reservedUsd, 30); // one reservation, not two

  // Parallel payment links: 6 x $20 against $100 limit, exactly 5 created.
  const s3 = await createStudent(base, { limitUsd: 100, initialTopupUsd: 0 });
  const links = await Promise.all(Array.from({ length: 6 }, () =>
    call(base, 'POST', `/api/students/${s3.id}/payments`, { token: s3.sponsorToken, idem: key(), body: { amountUsd: 20 } })));
  assert.equal(links.filter((r) => r.status === 201).length, 5);

  // Create retry: same key, same body -> same student, fresh links, no 2nd card.
  const ck = key();
  const body = { sponsorName: 'A', studentName: 'B', limitUsd: 50, initialTopupUsd: 0 };
  const c1 = await call(base, 'POST', '/api/students', { idem: ck, body });
  const c2 = await call(base, 'POST', '/api/students', { idem: ck, body });
  assert.equal(c1.data.student.id, c2.data.student.id);
  assert.equal(c2.data.duplicate, true);
  assert.notEqual(c1.data.sponsorLink, c2.data.sponsorLink);
});

test('webhooks: forged, unsigned, unknown and mismatched events change nothing', async (t) => {
  const secret = 'test-webhook-secret';
  const { child, base } = await startServer({ VIBED_WEBHOOK_SECRET: secret });
  t.after(() => child.kill());
  const s = await createStudent(base, { limitUsd: 100, initialTopupUsd: 50 });
  const pay = await call(base, 'POST', `/api/students/${s.id}/payments`, { token: s.sponsorToken, idem: key(), body: { amountUsd: 20 } });
  const paymentId = pay.data.payment.id;
  const sign = (raw) => crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const send = async (event, signature) => {
    const raw = JSON.stringify(event);
    const res = await fetch(base + '/webhooks/vibed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(signature ? { 'x-vibed-signature': signature(raw) } : {}) },
      body: raw,
    });
    return res.status;
  };
  const completed = (over = {}) => ({
    id: `evt_${key()}`, type: 'payment.completed', livemode: false,
    data: { payment: { id: paymentId, status: 'completed', card_id: s.student.cardId, client_ref: s.id, amount_usd: 20, ...over } },
  });
  assert.equal(await send(completed(), null), 401); // unsigned
  assert.equal(await send(completed(), () => 'deadbeef'), 401); // forged
  assert.equal(await send({ type: 'payment.completed', data: {} }, sign), 400); // no event id
  assert.equal(await send({ ...completed(), livemode: true }, sign), 400); // wrong livemode
  assert.equal(await send(completed({ amount_usd: 999 }), sign), 200); // amount mismatch ignored
  assert.equal(await send(completed({ card_id: 'pp_other' }), sign), 200); // card mismatch ignored
  assert.equal(await send(completed({ id: 'pay_unknown' }), sign), 200); // unknown payment ignored
  let view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 50); // nothing moved

  // Genuine event lands once; replay and terminal regression change nothing.
  const evt = completed();
  assert.equal(await send(evt, sign), 200);
  assert.equal(await send(evt, sign), 200); // duplicate event id
  assert.equal(await send({ ...completed(), type: 'payment.expired', data: { payment: { id: paymentId, status: 'expired', card_id: s.student.cardId, client_ref: s.id, amount_usd: 20 } } }, sign), 200);
  view = await call(base, 'GET', `/api/students/${s.id}`, { token: s.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 70);
  assert.equal(view.data.student.payments[0].status, 'completed');

  // topup.failed reverses a pending top-up exactly once.
  const s2 = await createStudent(base, { limitUsd: 100, initialTopupUsd: 0 });
  await call(base, 'POST', `/api/students/${s2.id}/topup`, { token: s2.sponsorToken, idem: key(), body: { amountUsd: 40 } });
  const failed = { id: `evt_${key()}`, type: 'topup.failed', livemode: false, data: { card_id: s2.student.cardId, client_ref: s2.id, amount_usd: 40 } };
  assert.equal(await send(failed, sign), 200);
  assert.equal(await send({ ...failed, id: `evt_${key()}` }, sign), 200);
  view = await call(base, 'GET', `/api/students/${s2.id}`, { token: s2.sponsorToken });
  assert.equal(view.data.student.totalLoadedUsd, 0);
});

test('sandbox config: unauthenticated create blocked, admin invite works to the gate', async (t) => {
  const admin = 'admin-token-for-tests-123';
  const { child, base } = await startServer({
    VIBED_API_KEY: 'vbd_test_123456789', VIBED_WEBHOOK_SECRET: 'whsec-test', SPONSORCARD_ADMIN_TOKEN: admin,
  });
  t.after(() => child.kill());
  const body = { sponsorName: 'A', studentName: 'B', limitUsd: 100, initialTopupUsd: 0 };
  assert.equal((await call(base, 'POST', '/api/students', { idem: key(), body })).status, 401);
  assert.equal((await call(base, 'POST', '/api/students', { idem: key(), body, admin: 'wrong-token-wrong-token' })).status, 401);
  // Forged webhook in sandbox config.
  const res = await fetch(base + '/webhooks/vibed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"e1","type":"payment.completed","data":{}}' });
  assert.equal(res.status, 401);
});

test('demo create is rate-limited; token rotation kills old links', async (t) => {
  const { child, base } = await startServer({ SPONSORCARD_RATE_CREATE_IP: '3' });
  t.after(() => child.kill());
  const s = await createStudent(base);
  await createStudent(base);
  await createStudent(base);
  const fourth = await call(base, 'POST', '/api/students', {
    idem: key(), body: { sponsorName: 'A', studentName: 'B', limitUsd: 50, initialTopupUsd: 0 },
  });
  assert.equal(fourth.status, 429);

  const rotated = await call(base, 'POST', `/api/students/${s.id}/rotate-tokens`, { token: s.sponsorToken, body: { role: 'student' } });
  assert.equal(rotated.status, 200);
  const newStudentToken = new URL(rotated.data.studentLink, base).searchParams.get('token');
  assert.equal((await call(base, 'GET', `/api/students/${s.id}`, { token: s.studentToken })).status, 401);
  assert.equal((await call(base, 'GET', `/api/students/${s.id}`, { token: newStudentToken })).status, 200);
});

test('unfreeze blocked at the sponsor limit', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const s = await createStudent(base, { limitUsd: 50, initialTopupUsd: 50 });
  const buy = await call(base, 'POST', `/api/students/${s.id}/simulate-purchase`, {
    token: s.sponsorToken, body: { amountUsd: 50, merchant: 'Exam fee' },
  });
  assert.equal(buy.data.student.frozen, true);
  const unfreeze = await call(base, 'POST', `/api/students/${s.id}/freeze`, { token: s.sponsorToken, body: { frozen: false } });
  assert.equal(unfreeze.status, 400);
  await call(base, 'POST', `/api/students/${s.id}/limit`, { token: s.sponsorToken, body: { limitUsd: 100 } });
  assert.equal((await call(base, 'POST', `/api/students/${s.id}/freeze`, { token: s.sponsorToken, body: { frozen: false } })).status, 200);
});
