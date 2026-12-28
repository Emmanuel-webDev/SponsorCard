'use strict';
// Concrete Vibed details: card types + E.164 phone, live pricing +
// minimums + partner fee, sandbox Demo Controls, 202-processing
// pending balance, 409 activating lock, split-view staging surface.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  normalizePricing, fallbackPricing, minLoadUsd, hasLoadedBefore, createPricingService,
} = require('../lib/pricing');
const domain = require('../lib/domain');
const { createClient, createMockClient, friendly } = require('../lib/vibed');

const ROOT = path.join(__dirname, '..');
let portSeq = 4600 + Math.floor(Math.random() * 300);
async function startServer(env = {}) {
  const port = ++portSeq;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-vd-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port),
      SPONSORCARD_DATA_FILE: path.join(dir, 'db.json'),
      VIBED_API_KEY: '', VIBED_WEBHOOK_SECRET: '', SPONSORCARD_ADMIN_TOKEN: '',
      // Pricing fetch must never hit the network in tests: dead URL
      // exercises the labelled fallback path deterministically.
      SPONSORCARD_PRICING_URL: 'http://127.0.0.1:9/pricing',
      SPONSORCARD_MOCK_ACTIVATION_MS: '60000',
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
async function call(base, method, p, { body, token, idem } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-sponsorcard-token': token } : {}),
      ...(idem ? { 'Idempotency-Key': idem } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const key = () => crypto.randomUUID();
const tokenOf = (link) => new URL(link, 'http://x').searchParams.get('token');
async function createStudent(base, over = {}) {
  const r = await call(base, 'POST', '/api/students', {
    idem: key(),
    body: { sponsorName: 'Aunty', studentName: 'Chiamaka', limitUsd: 100, initialTopupUsd: 50, ...over },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return {
    ...r.data,
    sponsorToken: tokenOf(r.data.sponsorLink),
    studentToken: tokenOf(r.data.studentLink),
  };
}

test('pricing: live shape normalized, fallback labelled, minimums per card type', async () => {
  const live = normalizePricing({
    card_issue_usd: 21, topup_fee_percent: 3, topup_fixed_fee_usd: 0, topup_min_usd: 9,
    online_card: { card_issue_usd: 11, topup_fee_percent: 4, topup_fixed_fee_usd: 0.2, topup_min_usd: 6 },
  }, 'live');
  assert.equal(live.source, 'live');
  assert.equal(live.standard.cardIssueUsd, 21);
  assert.equal(minLoadUsd(live, 'standard', { firstLoad: true }), 10);
  assert.equal(minLoadUsd(live, 'standard', { firstLoad: false }), 9);
  assert.equal(minLoadUsd(live, 'online', { firstLoad: true }), 6);
  assert.equal(minLoadUsd(live, 'online'), 6);
  assert.match(live.partnerFeeNote, /0–3%/);

  const svc = createPricingService({
    fetchImpl: async () => ({ ok: true, json: async () => ({ card_issue_usd: 22, online_card: { topup_min_usd: 7 } }) }),
  });
  const got = await svc.get();
  assert.equal(got.source, 'live');
  assert.equal(got.standard.cardIssueUsd, 22);
  assert.equal(got.online.topupMinUsd, 7);

  const dead = createPricingService({ fetchImpl: async () => { throw new Error('down'); } });
  const fb = await dead.get();
  assert.equal(fb.source, 'fallback');
  assert.equal(fb.fetchedAt, null);
  assert.equal(fallbackPricing().online.topupMinUsd, 5);
  assert.equal(hasLoadedBefore({ receipts: [], payments: [] }), false);
  assert.equal(hasLoadedBefore({ receipts: [{ kind: 'topup', countedLoaded: true, status: 'processing' }], payments: [] }), true);
});

test('phone + activation error codes map to plain words, no codes shown', () => {
  for (const [status, code] of [[400, 'PHONE_REQUIRED'], [400, 'BAD_PHONE'], [409, 'CARD_NOT_ACTIVE'], [409, 'WALLET_NOT_SUPPORTED'], [400, 'BAD_AMOUNT']]) {
    const msg = friendly(status, code);
    assert.doesNotMatch(msg, /PHONE_|BAD_|CARD_NOT|WALLET_|_REQUIRED/);
    assert.ok(msg.length > 20);
  }
  assert.match(friendly(409, 'CARD_NOT_ACTIVE'), /Activating card \(~2 min\)/);
});

test('202 processing top-up is pending, not available, until settled', () => {
  const student = {
    limitUsd: 100, totalLoadedUsd: 0, payments: [], reservations: [],
    receipts: [{ kind: 'topup', countedLoaded: true, status: 'processing', settled: false, amountUsd: 50 }],
  };
  assert.equal(domain.derivedLoadedUsd(student), 0);
  assert.equal(domain.pendingTopupUsd(student), 50);
  const c = domain.committedUsd(student);
  assert.equal(c.committed, 50); // still holds limit room
  assert.equal(domain.checkLoad(student, 60).ok, false);
  student.receipts[0].status = 'completed';
  student.receipts[0].settled = true;
  assert.equal(domain.derivedLoadedUsd(student), 50);
  assert.equal(domain.pendingTopupUsd(student), 0);
});

test('real client: wallet-code + sandbox reset endpoints, idempotency on POSTs', async () => {
  const calls = [];
  const client = createClient('vbd_test_123456789', async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ status: 'link', wallet_link: 'https://vibed.cards/w/x' }) };
  });
  await client.walletCode('pp_test_1');
  await client.sandboxReset();
  assert.match(calls[0].url, /\/cards\/pp_test_1\/wallet-code$/);
  assert.match(calls[1].url, /\/sandbox\/reset$/);
  for (const c of calls) assert.ok(c.opts.headers['Idempotency-Key']);
  const live = createClient('vbd_live_123456789', async () => ({ ok: true, json: async () => ({}) }));
  assert.throws(() => live.sandboxReset(), /test key/);
  const mock = createMockClient();
  const { card } = await mock.issueCard({ studentId: 's1', studentName: 'A', cardType: 'online' });
  await assert.rejects(() => mock.walletCode(card.id), /cannot be added/);
});

test('server: pricing endpoint labelled fallback, minimums enforced per card type', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const pricing = await call(base, 'GET', '/api/pricing');
  assert.equal(pricing.status, 200);
  assert.equal(pricing.data.pricing.source, 'fallback');
  assert.equal(pricing.data.pricing.online.topupMinUsd, 5);
  assert.equal(pricing.data.pricing.standard.firstTopupMinUsd, 10);

  const online = await createStudent(base);
  assert.equal(online.student.minLoadUsd, 5);
  const tooSmall = await call(base, 'POST', `/api/students/${online.student.id}/payments`, {
    token: online.sponsorToken, idem: key(), body: { amountUsd: 4 },
  });
  assert.equal(tooSmall.status, 400);
  assert.match(tooSmall.data.error, /smallest load.*\$5\.00/i);

  const standard = await createStudent(base, {
    cardType: 'standard', studentPhone: '+2348012345678', initialTopupUsd: 50,
  });
  assert.equal(standard.student.minLoadUsd, 9); // later loads
  const under9 = await call(base, 'POST', `/api/students/${standard.student.id}/topup`, {
    token: standard.sponsorToken, idem: key(), body: { amountUsd: 8 },
  });
  assert.equal(under9.status, 400);
  assert.match(under9.data.error, /\$9\.00/);

  const badPhone = await call(base, 'POST', '/api/students', {
    idem: key(),
    body: { sponsorName: 'A', studentName: 'B', limitUsd: 100, initialTopupUsd: 50, cardType: 'standard', studentPhone: '08012345678' },
  });
  assert.equal(badPhone.status, 400);
  assert.match(badPhone.data.error, /country code/);
});

test('server: demo controls sponsor-only, outcome decline, activate, reset, wallet lock', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const s = await createStudent(base, {
    cardType: 'standard', studentPhone: '+2348012345678', initialTopupUsd: 50,
  });
  assert.equal(s.student.cardStatus, 'switching_on');

  // Wallet locked while activating; sponsor cannot use student route.
  const locked = await call(base, 'POST', `/api/students/${s.student.id}/wallet-code`, { token: s.studentToken, body: {} });
  assert.equal(locked.data.available, false);
  assert.equal(locked.data.activating, true);
  assert.match(locked.data.note, /Activating card \(~2 min\)/);
  const sponsorWallet = await call(base, 'POST', `/api/students/${s.student.id}/wallet-code`, { token: s.sponsorToken, body: {} });
  assert.equal(sponsorWallet.status, 403);

  // Student cannot run demo controls.
  for (const p of ['simulate-activate', 'sandbox-reset']) {
    const r = await call(base, 'POST', `/api/students/${s.student.id}/${p}`, { token: s.studentToken, body: {} });
    assert.equal(r.status, 403, p);
  }
  const declined = await call(base, 'POST', `/api/students/${s.student.id}/simulate-purchase`, {
    token: s.sponsorToken, body: { merchant: 'Exam fee', amountUsd: 15, outcome: 'declined' },
  });
  assert.equal(declined.status, 200);
  assert.equal(declined.data.result.transaction.status, 'declined');
  const badOutcome = await call(base, 'POST', `/api/students/${s.student.id}/simulate-purchase`, {
    token: s.sponsorToken, body: { merchant: 'Exam fee', amountUsd: 15, outcome: 'maybe' },
  });
  assert.equal(badOutcome.status, 400);

  const activated = await call(base, 'POST', `/api/students/${s.student.id}/simulate-activate`, {
    token: s.sponsorToken, body: {},
  });
  assert.equal(activated.status, 200);
  assert.equal(activated.data.student.cardStatus, 'active');
  const wallet = await call(base, 'POST', `/api/students/${s.student.id}/wallet-code`, { token: s.studentToken, body: {} });
  assert.equal(wallet.data.demo, true);
  assert.match(wallet.data.note, /no real wallet link/i);

  const reset = await call(base, 'POST', `/api/students/${s.student.id}/sandbox-reset`, {
    token: s.sponsorToken, body: {},
  });
  assert.equal(reset.status, 200);
  assert.match(reset.data.note, /Demo reset/);
});

test('server: split-view surface + demo controls + pricing in served UI', async (t) => {
  const { child, base } = await startServer();
  t.after(() => child.kill());
  const html = await (await fetch(`${base}/`)).text();
  for (const needle of ['Demo Controls', 'Judge split view', 'Sponsor view', 'Student view',
    'Reset sandbox', 'Simulate card switch-on', 'Nigerian wallet use is not confirmed',
    'pricingLine', 'Add to phone wallet']) {
    assert.ok(html.includes(needle), needle);
  }
  const seed = await call(base, 'POST', '/api/demo/seed', { body: {} });
  assert.equal(seed.status, 201);
  // Both role views readable with their own tokens (split view data).
  const sp = await call(base, 'GET', `/api/students/${seed.data.student.id}`, { token: tokenOf(seed.data.sponsorLink) });
  const st = await call(base, 'GET', `/api/students/${seed.data.student.id}`, { token: tokenOf(seed.data.studentLink) });
  assert.equal(sp.data.student.role, 'sponsor');
  assert.equal(st.data.student.role, 'student');
  assert.equal(st.data.balanceUsd, 55);
  assert.equal(sp.data.student.pendingTopupUsd, 0);
});
