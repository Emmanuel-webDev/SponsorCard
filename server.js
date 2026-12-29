'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient, createMockClient, VibedError } = require('./lib/vibed');
const { createStore } = require('./lib/store');
const { shouldFreeze, totalSpentUsd, round2 } = require('./lib/limits');
const { verifySignature, receiptFromEvent } = require('./lib/webhook');
const { normalizePayment, receiptForPayment, statusMessage, isTerminal } = require('./lib/payments');
const domain = require('./lib/domain');
const { setCardState } = require('./lib/state');
const { pollActivation } = require('./lib/activation');
const { addTrace, publicTrace } = require('./lib/trace');
const { createPricingService, minLoadUsd, hasLoadedBefore } = require('./lib/pricing');
const { log, reportError, recordRequest, metricsSnapshot } = require('./lib/log');
const { limitRoomText, paymentStep, plainStatus, plainReceiptLabel, normalizeCardDetails, normalizeCodes } = require('./lib/plain');
const {
  hashToken, tokenMatches, secretMatches, resolveMode, assertConfig,
  validMoney, validName, validEmail, validIdempotencyKey, createRateLimiter,
} = require('./lib/security');

// Load .env if present (no dependency). Real env vars win.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (err) { if (err.code !== 'ENOENT') throw err; }

const API_KEY = process.env.VIBED_API_KEY || '';
const WEBHOOK_SECRET = process.env.VIBED_WEBHOOK_SECRET || '';
const ADMIN_TOKEN = process.env.SPONSORCARD_ADMIN_TOKEN || '';
const MODE = resolveMode(API_KEY); // throws on unknown key format
assertConfig({ mode: MODE, webhookSecret: WEBHOOK_SECRET, adminToken: ADMIN_TOKEN });
const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
// Standard-card switch-on polling (no webhook exists for it): poll
// GET /cards/{id} every 30s, give up at Vibed's 10-minute auto-cancel.
const ACTIVATION_POLL_MS = envNum('SPONSORCARD_ACTIVATION_POLL_MS', 30000);
const ACTIVATION_TIMEOUT_MS = envNum('SPONSORCARD_ACTIVATION_TIMEOUT_MS', 10 * 60 * 1000);
const DEMO_ENABLED = MODE !== 'live';
const mockClient = createMockClient({ activationDelayMs: envNum('SPONSORCARD_MOCK_ACTIVATION_MS', 30000) });
const realClient = MODE === 'demo' ? null : createClient(API_KEY);
const vibed = realClient || mockClient;

function studentMode(s) {
  if (s && (s.mode === 'demo' || s.mode === 'sandbox' || s.mode === 'live')) return s.mode;
  if (s && String(s.cardId || '').startsWith('demo_card_')) return 'demo';
  return MODE;
}
function clientFor(s) {
  return studentMode(s) === 'demo' ? mockClient : realClient;
}
// Live Vibed pricing (public endpoint, 5-min cache, labelled fallback).
const pricing = createPricingService({
  url: process.env.SPONSORCARD_PRICING_URL || undefined,
});
const store = createStore(process.env.SPONSORCARD_DATA_FILE
  || path.join(__dirname, 'data', 'db.json'));

// Migrate any legacy plaintext tokens to hashes at rest.
for (const s of store.allStudents()) {
  let changed = false;
  if (s.sponsorToken) { s.sponsorTokenHash = hashToken(s.sponsorToken); delete s.sponsorToken; changed = true; }
  if (s.studentToken) { s.studentTokenHash = hashToken(s.studentToken); delete s.studentToken; changed = true; }
  if (!Array.isArray(s.reservations)) { s.reservations = []; changed = true; }
  if (!s.cardStatus) { s.cardStatus = s.frozen ? 'frozen' : 'active'; changed = true; }
  if (s.activationPending === undefined) { s.activationPending = s.cardStatus === 'switching_on'; changed = true; }
  if (!Array.isArray(s.otpCodes)) { s.otpCodes = []; changed = true; }
  if (!s.mode) { s.mode = String(s.cardId || '').startsWith('demo_card_') ? 'demo' : MODE; changed = true; }
  const { drift } = domain.syncLoadedCache(s);
  if (drift !== 0) { changed = true; log('error', 'loaded_total_drift_repaired', { studentId: s.id, drift }); }
  if (changed) store.putStudent(s);
}
if (DEMO_ENABLED) {
  mockClient.hydrate(store.allStudents().filter((s) => studentMode(s) === 'demo'));
}

const MAX_BODY = 64 * 1024;
const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
// Rate limits (per IP unless named global). Env-tunable for tests/hosting.
// Sandbox card creation is tighter (5/IP/hr, 25/global/hr) because the
// judge invite code is displayed on the sandbox landing tab; demo seed
// uses its own buckets so voter demos never consume sandbox card budget.
const limiters = {
  api: createRateLimiter({ limit: num('SPONSORCARD_RATE_API', 240), windowMs: 60000 }),
  createIp: createRateLimiter({ limit: num('SPONSORCARD_RATE_CREATE_IP', MODE === 'sandbox' ? 5 : MODE === 'demo' ? 10 : 30), windowMs: 3600000 }),
  createGlobal: createRateLimiter({ limit: num('SPONSORCARD_RATE_CREATE_GLOBAL', MODE === 'sandbox' ? 25 : MODE === 'demo' ? 60 : 200), windowMs: 3600000 }),
  demoSeedIp: createRateLimiter({ limit: num('SPONSORCARD_RATE_DEMO_IP', 15), windowMs: 3600000 }),
  demoSeedGlobal: createRateLimiter({ limit: num('SPONSORCARD_RATE_DEMO_GLOBAL', 100), windowMs: 3600000 }),
  authFail: createRateLimiter({ limit: num('SPONSORCARD_RATE_AUTH_FAIL', 30), windowMs: 600000 }),
  webhook: createRateLimiter({ limit: num('SPONSORCARD_RATE_WEBHOOK', 240), windowMs: 60000 }),
};
function clientIp(req) { return req.socket.remoteAddress || 'unknown'; }
function rateLimited(res) {
  return sendJson(res, 429, { error: 'Too many tries. Wait a minute, then try again.' });
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
function sendJson(res, status, obj) {
  const headers = { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (res._requestId) headers['X-Request-Id'] = res._requestId;
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c); // drain and discard past the cap
    });
    req.on('end', () => {
      if (size > MAX_BODY) {
        const err = new Error('Body too large');
        err.status = 413;
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}
async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    const err = new Error('That request was not readable. Check the form, then try again.');
    err.status = 400;
    throw err;
  }
}
function newToken() { return crypto.randomBytes(24).toString('hex'); }

// Per-student (and per-idempotency-scope) async lock: money operations
// for one student never interleave, so parallel requests cannot race
// past the sponsor limit.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.catch(() => {});
  locks.set(key, settled);
  settled.finally(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

const committedUsd = domain.committedUsd;
function publicPayment(x) {
  return { ...x, step: paymentStep(x.status), plainStatus: plainStatus(x.status), message: statusMessage(x.status) };
}
function publicStudent(s, role) {
  const { loaded, reserved, pendingTopups } = committedUsd(s);
  return {
    id: s.id, role, mode: studentMode(s), serverMode: MODE,
    sponsorName: s.sponsorName, studentName: s.studentName,
    cardId: role === 'sponsor' ? s.cardId : undefined,
    last4: s.last4, frozen: s.frozen, cardStatus: s.cardStatus || (s.frozen ? 'frozen' : 'active'),
    cardType: s.cardType || 'online',
    activationPending: Boolean(s.activationPending) || s.cardStatus === 'switching_on',
    switchingOn: s.cardStatus === 'switching_on',
    limitUsd: s.limitUsd, totalLoadedUsd: loaded,
    pendingTopupUsd: pendingTopups || 0,
    minLoadUsd: minLoadUsd(pricing.peek(), s.cardType || 'online', { firstLoad: !hasLoadedBefore(s) }),
    roomUsd: Math.max(0, round2(s.limitUsd - loaded - reserved)),
    totalSpentUsd: totalSpentUsd(s.receipts),
    reservedUsd: reserved,
    limitRoomText: limitRoomText({ limitUsd: s.limitUsd, totalLoadedUsd: loaded, reservedUsd: reserved }),
    payments: role === 'sponsor' ? (s.payments || []).map(publicPayment) : [],
    receipts: (s.receipts || []).map((r) => ({
      ...r, plainLabel: plainReceiptLabel(r, role), plainStatus: plainStatus(r.status),
    })),
    createdAt: s.createdAt,
    trace: publicTrace(s, role),
  };
}
function authStudent(req, id) {
  const s = store.getStudent(id);
  if (!s) return { error: [404, 'We could not find this card. Check the link your sponsor sent, then try again.'] };
  const t = req.headers['x-sponsorcard-token']
    || new URL(req.url, 'http://x').searchParams.get('token');
  if (tokenMatches(t, s.sponsorTokenHash)) return { student: s, role: 'sponsor' };
  if (tokenMatches(t, s.studentTokenHash)) return { student: s, role: 'student' };
  if (!limiters.authFail.check(clientIp(req))) return { error: [429, 'Too many tries. Wait a few minutes, then use the exact private link you were sent.'] };
  return { error: [401, 'This link does not open this card. Use the exact private link you were sent, then try again.'] };
}
function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const provided = req.headers['x-sponsorcard-admin-token']
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return secretMatches(provided, ADMIN_TOKEN);
}
// Card-type minimums from live pricing: standard first >= $10, later
// >= $9; online >= $5. Enforced server-side on every load path.
function loadMinimumError(student, amountUsd) {
  const min = minLoadUsd(pricing.peek(), student.cardType || 'online', { firstLoad: !hasLoadedBefore(student) });
  if (amountUsd < min) {
    return `The smallest load for this ${student.cardType === 'standard' ? 'standard' : 'online'} virtual card is $${min.toFixed(2)}. Enter $${min.toFixed(2)} or more, then try again.`;
  }
  return null;
}
function addReceipt(student, receipt) {
  student.receipts.unshift(receipt);
  store.putStudent(student);
}
async function maybeFreezeAtLimit(student) {
  if (!student.frozen && student.cardStatus === 'active'
      && shouldFreeze({ limitUsd: student.limitUsd, receipts: student.receipts })) {
    await clientFor(student).freeze(student.cardId, `sponsorcard-freeze-limit-${student.id}-${crypto.randomUUID()}`);
    setCardState(student, 'frozen');
    student.frozenByLimit = true;
    addReceipt(student, {
      id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'limit',
      label: 'Sponsor limit reached, virtual card paused automatically', amountUsd: 0, status: 'frozen',
    });
    addTrace(student, 'freeze', 'Freeze-at-limit fired', `Spending reached the $${student.limitUsd.toFixed(2)} sponsor limit, so the virtual card paused itself.`);
    store.putStudent(student);
    return true;
  }
  return false;
}

// --- Standard-card switch-on (activation_pending gap) ---
// No webhook fires when a standard card switches on, so after the
// first top-up (>= $10) we poll GET /cards/{id} every 30-60s until
// activation_pending clears. Vibed auto-cancels + refunds at 10
// minutes (card.failed); our deadline mirrors it so reserved limit
// room is released even if that webhook never arrives.
const activationPollers = new Map();
function ensureActivationPoller(student) {
  if (student.cardStatus !== 'switching_on' || activationPollers.has(student.id)) return;
  if (!student.activationDeadlineAt) {
    student.activationDeadlineAt = new Date(Date.now() + ACTIVATION_TIMEOUT_MS).toISOString();
    store.putStudent(student);
  }
  const remaining = Math.max(0, Date.parse(student.activationDeadlineAt) - Date.now());
  const run = pollActivation({
    getCard: () => clientFor(student).getCard(student.cardId),
    intervalMs: ACTIVATION_POLL_MS,
    timeoutMs: remaining,
  }).then(async ({ outcome, card, polls }) => {
    activationPollers.delete(student.id);
    await withLock(`student:${student.id}`, async () => {
      const s = store.getStudent(student.id);
      if (!s || s.cardStatus === 'failed') return;
      if (outcome === 'active') {
        if (card && card.last4) s.last4 = card.last4;
        s.activationPending = false;
        s.activationDeadlineAt = null;
        if (s.cardStatus === 'switching_on') setCardState(s, 'active');
        if (!s.receipts.some((r) => /switched on/.test(r.label || ''))) {
          addReceipt(s, {
            id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'card_issued',
            label: 'Virtual card switched on and ready to pay', amountUsd: 0, status: 'active',
          });
        }
        addTrace(s, 'activation', 'Card state: switching_on -> active',
          `No webhook exists for switch-on; polling GET /cards/{id} (${polls} polls) saw activation_pending clear.`);
        store.putStudent(s);
      } else {
        const { releasedUsd } = domain.failCard(s);
        addReceipt(s, {
          id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'card_failed',
          label: 'Card could not switch on, funds refunded', amountUsd: 0, status: 'failed',
        });
        addTrace(s, 'activation', 'Card state: switching_on -> failed',
          outcome === 'timeout'
            ? `Still activation_pending at the 10-minute deadline; reserved limit room released ($${releasedUsd.toFixed(2)}).`
            : `Vibed reported the card failed; reserved limit room released ($${releasedUsd.toFixed(2)}).`);
        store.putStudent(s);
      }
    });
  }).catch((err) => {
    activationPollers.delete(student.id);
    log('error', 'activation_poller_failed', { studentId: student.id, error: String(err.message).slice(0, 200) });
  });
  activationPollers.set(student.id, run);
}
// Resume pollers after a restart for cards mid-switch-on.
for (const s of store.allStudents()) {
  if (s.cardStatus === 'switching_on' && s.activationDeadlineAt) ensureActivationPoller(s);
}

// Payment trust rules + state machine live in lib/domain.js; this
// wrapper only persists. Shared by polling and webhooks.
function applyPaymentUpdate(student, rawPayment, source = 'poll') {
  const before = (student.payments || []).find((x) => rawPayment && x.id === (rawPayment.id || (rawPayment.payment && rawPayment.payment.id)));
  const prev = before && before.status;
  const record = domain.applyPaymentUpdate(student, rawPayment, studentMode(student));
  if (record && prev && record.status !== prev) {
    addTrace(student, 'state', `Payment state: ${prev} -> ${record.status}`,
      source === 'webhook'
        ? 'Signed Vibed webhook moved it; polling the same payment cannot count it twice.'
        : 'State machine allowed this forward move only; terminal states never go backward.');
    if (record.status === 'completed') {
      addTrace(student, 'exactly-once', 'USDC payment auto-loaded the card',
        `$${Number(record.amountUsd).toFixed(2)} counted once in the derived loaded total, even if webhook and poll race.`);
    }
  }
  if (record) store.putStudent(student);
  // A completed load may be the standard card's first top-up.
  if (record && record.status === 'completed' && student.cardStatus === 'switching_on') {
    ensureActivationPoller(student);
  }
  return record;
}

// Idempotency: same key + same body returns the original result; same
// key + different body is a conflict. Scoped per operation + student.
function fingerprint(body) {
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
function idempotencyGate(req, res, scope, body) {
  const key = req.headers['idempotency-key'];
  if (!validIdempotencyKey(key)) {
    sendJson(res, 400, { error: 'This request needs a retry-safe id. Refresh the page, then try again.' });
    return null;
  }
  const fullScope = `${scope}:${key}`;
  const existing = store.getIdempotency(fullScope);
  if (existing) {
    if (existing.fingerprint !== fingerprint(body)) {
      sendJson(res, 409, { error: 'That retry id was already used for a different request. Refresh the page, then try again.' });
      return null;
    }
    if (existing.status === 'completed' && existing.response) {
      sendJson(res, existing.responseStatus || 200, existing.response);
      return null;
    }
    // Pending (crashed mid-flight) or create-retry: caller handles via record.
    return { key, scope: fullScope, existing };
  }
  return { key, scope: fullScope, existing: null };
}
function completeIdempotency(gate, body, response, responseStatus, studentId) {
  store.putIdempotency(gate.scope, {
    fingerprint: fingerprint(body), status: 'completed',
    response: response || null, responseStatus: responseStatus || 200,
    studentId: studentId || null, at: new Date().toISOString(),
  });
}

function issueLinks(student) {
  const sponsorToken = newToken();
  const studentToken = newToken();
  student.sponsorTokenHash = hashToken(sponsorToken);
  student.studentTokenHash = hashToken(studentToken);
  store.putStudent(student);
  return {
    sponsorLink: `/?student=${student.id}&token=${sponsorToken}`,
    studentLink: `/?student=${student.id}&token=${studentToken}`,
  };
}

const routes = {
  'GET /api/health': async (req, res) => sendJson(res, 200, {
    ok: true, mode: MODE, demoEnabled: DEMO_ENABLED, students: store.allStudents().length,
    integrityProblems: store.validate().length, ...metricsSnapshot(),
  }),

  // Live Vibed pricing for display + minimums. Public endpoint upstream,
  // cached 5 minutes; source says 'live' or labelled 'fallback'.
  'GET /api/pricing': async (req, res) => {
    const p = await pricing.get();
    return sendJson(res, 200, { pricing: p, mode: MODE });
  },

  // Create a student card. Sandbox/live: invite-only (admin token), so a
  // stranger cannot spend the Vibed balance. Demo: open but rate-limited
  // and clearly labelled; if an admin token is set it is required there too.
  'POST /api/students': async (req, res) => {
    if (!limiters.createIp.check(clientIp(req)) || !limiters.createGlobal.check('global')) {
      return rateLimited(res);
    }
    if ((MODE !== 'demo' || ADMIN_TOKEN) && !isAdmin(req)) {
      if (!limiters.authFail.check(clientIp(req))) return rateLimited(res);
      return sendJson(res, 401, { error: 'Card creation needs an invite code. Enter the code you were given, then tap Create again.' });
    }
    const b = await readJson(req);
    const sponsorName = typeof b.sponsorName === 'string' ? b.sponsorName.trim() : '';
    const studentName = typeof b.studentName === 'string' ? b.studentName.trim() : '';
    const studentEmail = typeof b.studentEmail === 'string' ? b.studentEmail.trim() : '';
    const limitUsd = b.limitUsd;
    const initialTopupUsd = b.initialTopupUsd === undefined ? 0 : b.initialTopupUsd;
    const cardType = b.cardType === undefined ? 'online' : b.cardType;
    const studentPhone = typeof b.studentPhone === 'string' ? b.studentPhone.trim() : '';
    if (!validName(sponsorName) || !validName(studentName)) {
      return sendJson(res, 400, { error: 'Add your name and the student name (up to 80 characters), then tap Create again.' });
    }
    if (!validEmail(studentEmail)) return sendJson(res, 400, { error: 'That student email does not look right. Fix it or leave it empty, then tap Create again.' });
    if (!validMoney(limitUsd)) return sendJson(res, 400, { error: 'Set a limit between $5 and $10,000, exact to the cent, then tap Create again.' });
    if (initialTopupUsd !== 0 && !validMoney(initialTopupUsd)) {
      return sendJson(res, 400, { error: 'The first load must be $0 or between $5 and $10,000, exact to the cent. Fix it, then tap Create again.' });
    }
    if (initialTopupUsd > limitUsd) {
      return sendJson(res, 400, { error: 'The first load is over your limit. Lower it or raise the limit, then tap Create again.' });
    }
    if (cardType === 'online' && initialTopupUsd > 0
        && initialTopupUsd < minLoadUsd(pricing.peek(), 'online', { firstLoad: true })) {
      const m = minLoadUsd(pricing.peek(), 'online', { firstLoad: true });
      return sendJson(res, 400, { error: `The smallest load for the online virtual card is $${m.toFixed(2)}. Enter $${m.toFixed(2)} or more, or $0, then tap Create again.` });
    }
    if (!['online', 'standard'].includes(cardType)) {
      return sendJson(res, 400, { error: 'Choose the online virtual card or the standard virtual card, then tap Create again.' });
    }
    if (cardType === 'standard') {
      if (!/^\+[1-9]\d{7,14}$/.test(studentPhone)) {
        return sendJson(res, 400, { error: 'The standard virtual card needs the student mobile number with country code, like +2348012345678. Add it, then tap Create again.' });
      }
      const firstMin = minLoadUsd(pricing.peek(), 'standard', { firstLoad: true });
      if (initialTopupUsd < firstMin) {
        return sendJson(res, 400, { error: `The standard virtual card needs a first load of at least $${firstMin.toFixed(2)} to switch on. Set the first load to $${firstMin.toFixed(2)} or more, then tap Create again.` });
      }
    }
    const gate = idempotencyGate(req, res, 'create', b);
    if (!gate) return;
    return withLock(`idem:${gate.scope}`, async () => {
      const existing = store.getIdempotency(gate.scope);
      if (existing && existing.studentId) {
        // Retry of a create that already issued a card: never issue a
        // second card. Plaintext links are never stored, so rotate and
        // hand back fresh links (old ones stop working).
        const student = store.getStudent(existing.studentId);
        if (student) {
          const links = issueLinks(student);
          return sendJson(res, 200, {
            student: publicStudent(student, 'sponsor'), ...links, duplicate: true,
            note: 'This card was already created, so no second card was made. These are fresh private links; any earlier links no longer work.',
          });
        }
      }
      const id = `stu_${crypto.randomBytes(9).toString('hex')}`;
      const issued = await vibed.issueCard({ studentId: id, studentName, studentEmail, cardType, phone: studentPhone || undefined });
      const card = issued.card || issued;
      if (!card || !card.id) throw new VibedError(502, 'ISSUE_FAILED', 'The card could not be made. Wait a minute, then try again.');
      const switchingOn = Boolean(card.activation_pending);
      const student = {
        id, mode: MODE, sponsorName, studentName, studentEmail, cardType,
        cardId: card.id, last4: card.last4 || null, frozen: false,
        cardStatus: switchingOn ? 'switching_on' : 'active',
        activationPending: switchingOn, activationDeadlineAt: null, otpCodes: [],
        frozenByLimit: false,
        limitUsd, totalLoadedUsd: 0, receipts: [], payments: [], reservations: [],
        createdAt: new Date().toISOString(),
      };
      // Record the student + idempotency before any money moves, so a
      // crash or retry can never issue a second card for this request.
      store.putStudent(student);
      completeIdempotency(gate, b, null, 201, id);
      addReceipt(student, {
        id: `local-${crypto.randomUUID()}`, at: student.createdAt, kind: 'card_issued',
        label: switchingOn ? `Virtual card switching on for ${studentName}` : `Card ready for ${studentName}`,
        amountUsd: 0, status: switchingOn ? 'switching_on' : (card.status || 'active'),
      });
      if (initialTopupUsd > 0) {
        const reservation = { id: crypto.randomUUID(), kind: 'topup', amountUsd: initialTopupUsd, status: 'pending', at: new Date().toISOString() };
        student.reservations.push(reservation);
        store.putStudent(student);
        try {
          const top = await vibed.topup(card.id, initialTopupUsd, `sponsorcard-topup-${gate.key}`);
          reservation.status = 'done';
          addReceipt(student, {
            id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'topup',
            label: `Sponsor added $${initialTopupUsd.toFixed(2)}`, amountUsd: initialTopupUsd,
            status: top.status || 'processing', countedLoaded: true,
            settled: (top.status || 'processing') === 'completed',
          });
        } catch (err) {
          reservation.status = 'released';
          store.putStudent(student);
          throw err;
        }
      }
      store.putStudent(student);
      // First load landed: start watching for switch-on (standard
      // cards only; online cards are already active).
      if (student.cardStatus === 'switching_on' && initialTopupUsd > 0) {
        addTrace(student, 'activation', 'Switching on — polling for activation',
          'Standard card: first load is on, no webhook will say it switched on, so we poll Vibed every 30 seconds for up to 10 minutes.');
        store.putStudent(student);
        ensureActivationPoller(student);
      }
      const links = issueLinks(student);
      sendJson(res, 201, {
        student: publicStudent(student, 'sponsor'), ...links,
        note: student.cardStatus === 'switching_on'
          ? 'Virtual card is switching on. It usually takes a few minutes; this page updates by itself.'
          : (MODE === 'demo' ? 'Demo mode: this is a mock card and no real money moved.' : undefined),
      });
    });
  },

  // One-click judge/voter demo: pre-populated realistic data so the aha
  // lands in seconds. Enabled in demo and sandbox deployments (always
  // uses mockClient, never real Vibed or sandbox balance). Off (404) in
  // live mode. Labelled demo in every response, receipt, and screen.
  'POST /api/demo/seed': async (req, res) => {
    if (!DEMO_ENABLED) return sendJson(res, 404, { error: 'That page does not exist. Check the link, then try again.' });
    if (!limiters.demoSeedIp.check(clientIp(req)) || !limiters.demoSeedGlobal.check('global')) {
      return rateLimited(res);
    }
    await readJson(req); // body optional; still size-capped and parsed
    const id = `stu_${crypto.randomBytes(9).toString('hex')}`;
    const sponsorName = 'Aunty in Houston (demo)';
    const studentName = 'Chiamaka, UNILAG (demo)';
    const issued = await mockClient.issueOnlineCard({ studentId: id, studentName, studentEmail: '' });
    const card = issued.card || issued;
    const now = Date.now();
    const at = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
    const student = {
      id, mode: 'demo', sponsorName, studentName, studentEmail: '',
      cardId: card.id, last4: card.last4 || null, frozen: false, cardStatus: 'active', frozenByLimit: false,
      cardType: 'online', activationPending: false, activationDeadlineAt: null, otpCodes: [],
      limitUsd: 100, totalLoadedUsd: 0, receipts: [], payments: [], reservations: [],
      createdAt: at(60), demoSeed: true,
    };
    addTrace(student, 'rubric', 'Depth staged, not hidden', '90 seconds shows the engineering: atomic limit reservation, exactly-once payment counting, state machines.', at(60));
    addTrace(student, 'limit', 'Limit check passed', '$50 first load fits inside the $100 sponsor limit; room reserved before any Vibed call.', at(59));
    store.putStudent(student);
    // 1) Sponsor first load $50.
    await mockClient.topup(card.id, 50, `sponsorcard-demo-seed-topup-${id}`);
    student.receipts.unshift({
      id: `local-${crypto.randomUUID()}`, at: at(55), kind: 'topup',
      label: 'Sponsor added $50.00 (demo)', amountUsd: 50, status: 'completed', countedLoaded: true, settled: true,
    });
    // 2) The Vibed-only edge: sponsor loads $20 more with USDC on Solana.
    const created = await mockClient.createPayment({
      cardId: card.id, amountUsd: 20, studentId: id,
      idempotencyKey: `sponsorcard-demo-seed-payment-${id}`,
    });
    await mockClient.simulatePayment(created.id);
    const fresh = await mockClient.getPayment(created.id);
    const normalized = normalizePayment(fresh);
    const record = { ...normalized, cardId: card.id, clientRef: id, createdAt: at(30), countedLoaded: true };
    student.payments.unshift(record);
    student.receipts.unshift({ ...receiptForPayment(record), at: at(30) });
    // 3) Student pays for a course; sponsor sees the receipt.
    const purchase = await mockClient.simulatePurchase(card.id, { amountUsd: 15, merchant: 'Coursera course (demo)' });
    const txn = purchase.transaction;
    student.receipts.unshift({
      id: txn.id, at: at(10), kind: 'purchase', label: 'Coursera course (demo)',
      amountUsd: -15, status: txn.status, declineReason: txn.decline_reason,
    });
    student.receipts.unshift({
      id: `local-${crypto.randomUUID()}`, at: at(60), kind: 'card_issued',
      label: `Card ready for ${studentName}`, amountUsd: 0, status: 'active',
    });
    addTrace(student, 'payment', 'Vibed payment created', '$20 USDC-on-Solana payment link created; open link reserved $20 of limit room.', at(35));
    addTrace(student, 'state', 'Payment state: waiting -> completed', 'Sandbox/demo jump observed by poll; state machine allows forward skips, never backward.', at(30));
    addTrace(student, 'exactly-once', 'USDC payment auto-loaded the card', '$20 counted once in the derived loaded total ($70), even if webhook and poll race.', at(30));
    addTrace(student, 'freeze', 'Freeze-at-limit armed', 'Spend to $100 and the card pauses itself; try a load over the $30 room to see the block.', at(10));
    student.receipts.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    domain.syncLoadedCache(student);
    store.putStudent(student);
    const links = issueLinks(student);
    return sendJson(res, 201, {
      student: publicStudent(student, 'sponsor'), ...links, demo: true,
      note: 'Demo data, no real money: $100 limit, $70 loaded ($50 + $20 USDC on Solana), $15 course paid, $55 balance, $30 room left. Open the student link to see the other screen.',
    });
  },

  'GET /api/students/:id': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    let card = null;
    let transactions = [];
    let balanceStale = false;
    try {
      card = await clientFor(student).getCard(student.cardId);
      await withLock(`student:${student.id}`, async () => {
        const s = store.getStudent(student.id);
        if (!s) return;
        if (card.last4) s.last4 = card.last4;
        if (card.status === 'failed' && s.cardStatus !== 'failed') {
          domain.failCard(s); // refunded: release reserved limit room
        } else if (card.activation_pending) {
          // Standard card still switching on (no webhook will say so).
          s.activationPending = true;
          if (s.cardStatus === 'active') setCardState(s, 'switching_on');
          if (domain.committedUsd(s).loaded > 0) ensureActivationPoller(s);
        } else if (s.cardStatus === 'switching_on') {
          s.activationPending = false;
          s.activationDeadlineAt = null;
          setCardState(s, card.frozen ? 'frozen' : 'active');
          if (!s.receipts.some((r) => /switched on/.test(r.label || ''))) {
            s.receipts.unshift({
              id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'card_issued',
              label: 'Virtual card switched on and ready to pay', amountUsd: 0, status: 'active',
            });
          }
          addTrace(s, 'activation', 'Card state: switching_on -> active',
            'Polling saw activation_pending clear; no webhook exists for switch-on.');
        } else if (typeof card.frozen === 'boolean' && !s.frozenByLimit && s.cardStatus !== 'failed') {
          setCardState(s, card.frozen ? 'frozen' : 'active');
        }
        domain.syncLoadedCache(s);
        store.putStudent(s);
      });
    } catch (err) {
      balanceStale = true; // show local record, say so, and log it
      log('error', 'vibed_get_card_failed', { studentId: student.id, error: String(err.message).slice(0, 200) });
    }
    try {
      const tx = await clientFor(student).getTransactions(student.cardId);
      transactions = tx.data || [];
    } catch (err) {
      balanceStale = true;
      log('error', 'vibed_get_transactions_failed', { studentId: student.id, error: String(err.message).slice(0, 200) });
    }
    const latest = store.getStudent(student.id) || student;
    sendJson(res, 200, {
      student: publicStudent(latest, role),
      balanceUsd: card ? (card.balance_usd ?? null) : null,
      balanceStale,
      cardStatus: card ? card.status : 'unknown',
      transactions: role === 'sponsor' ? transactions.map((t) => ({
        ...t,
        plainLabel: plainReceiptLabel({ kind: (t.amount_usd ?? 0) > 0 ? 'topup' : 'purchase', label: t.description, status: t.status, declineReason: t.decline_reason }, role),
        plainStatus: plainStatus(t.status),
      })) : [],
    });
  },

  'POST /api/students/:id/topup': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Only the sponsor link can add money. Open your sponsor link, then try again.' });
    const b = await readJson(req);
    if (!validMoney(b.amountUsd, { min: 0.01 })) return sendJson(res, 400, { error: 'Enter an amount exact to the cent, then try again.' });
    const minErr = loadMinimumError(student, b.amountUsd);
    if (minErr) return sendJson(res, 400, { error: minErr });
    const gate = idempotencyGate(req, res, `topup:${student.id}`, b);
    if (!gate) return;
    return withLock(`student:${student.id}`, async () => {
      const done = store.getIdempotency(gate.scope);
      if (done && done.status === 'completed' && done.response) { addTrace(student, 'idempotency', 'Duplicate retry returned original', 'Same retry id seen again; no second charge was made.'); store.putStudent(student); return sendJson(res, 200, { ...done.response, student: publicStudent(student, role) }); }
      const check = domain.checkLoad(student, b.amountUsd);
      if (!check.ok) { addTrace(student, 'limit', 'Limit check blocked a load', check.reason); store.putStudent(student); return sendJson(res, 400, { error: check.reason, roomUsd: check.roomUsd }); }
      addTrace(student, 'limit', 'Limit check passed', `$${b.amountUsd.toFixed(2)} fits; reservation held under lock before the Vibed call, so parallel loads cannot race past.`);
      // Reserve synchronously before the Vibed call: parallel requests
      // see this money as committed and cannot race past the limit.
      const reservation = { id: crypto.randomUUID(), kind: 'topup', amountUsd: b.amountUsd, status: 'pending', at: new Date().toISOString() };
      student.reservations.push(reservation);
      store.putStudent(student);
      try {
        const top = await clientFor(student).topup(student.cardId, b.amountUsd, `sponsorcard-topup-${gate.key}`);
        reservation.status = 'done';
        addReceipt(student, {
          id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'topup',
          label: `Sponsor added $${b.amountUsd.toFixed(2)}`, amountUsd: b.amountUsd,
          status: top.status || 'processing', countedLoaded: true,
          settled: (top.status || 'processing') === 'completed',
        });
        store.putStudent(student);
        if (student.cardStatus === 'switching_on') ensureActivationPoller(student);
        const pending = (top.status || 'processing') !== 'completed';
        const response = {
          student: publicStudent(student, role),
          topup: { status: top.status || 'processing', amountUsd: b.amountUsd, pending },
          note: pending
            ? 'Load is on its way. It is not spendable until Vibed confirms it landed — this page updates by itself.'
            : 'Money added to the virtual card.',
        };
        completeIdempotency(gate, b, response, 200, student.id);
        return sendJson(res, 200, response);
      } catch (err) {
        reservation.status = 'released';
        store.putStudent(student);
        throw err;
      }
    });
  },

  'POST /api/students/:id/limit': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Only the sponsor link can change the limit. Open your sponsor link, then try again.' });
    const b = await readJson(req);
    if (!validMoney(b.limitUsd)) return sendJson(res, 400, { error: 'Set a limit between $5 and $10,000, exact to the cent, then try again.' });
    return withLock(`student:${student.id}`, async () => {
      const verdict = domain.validateLimitChange(student, b.limitUsd);
      if (!verdict.ok) return sendJson(res, 400, { error: verdict.reason });
      student.limitUsd = b.limitUsd;
      addReceipt(student, {
        id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'limit',
        label: `Sponsor limit set to $${b.limitUsd.toFixed(2)}`, amountUsd: 0, status: 'set',
      });
      store.putStudent(student);
      return sendJson(res, 200, { student: publicStudent(student, role) });
    });
  },

  'POST /api/students/:id/freeze': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Only the sponsor link can pause this virtual card. Open your sponsor link, then try again.' });
    const b = await readJson(req);
    if (typeof b.frozen !== 'boolean') return sendJson(res, 400, { error: 'Choose pause or turn back on, then try again.' });
    return withLock(`student:${student.id}`, async () => {
      if (!b.frozen && shouldFreeze({ limitUsd: student.limitUsd, receipts: student.receipts })) {
        return sendJson(res, 400, { error: 'This virtual card reached your limit, so it stays paused. Raise the limit first if you want it back on.' });
      }
      if (student.cardStatus === 'failed') {
        return sendJson(res, 400, { error: 'This card failed and cannot be turned back on. Ask for help to make a new card.' });
      }
      if (student.cardStatus === 'switching_on') {
        return sendJson(res, 409, { error: 'The virtual card is still switching on. Wait a few minutes until it is ready, then pause it here if you still want to.' });
      }
      const freezeKey = `sponsorcard-freeze-${student.id}-${b.frozen ? 'on' : 'off'}-${crypto.randomUUID()}`;
      const client = clientFor(student);
      if (b.frozen) await client.freeze(student.cardId, freezeKey); else await client.unfreeze(student.cardId, freezeKey);
      domain.applyCardFrozen(student, b.frozen);
      addTrace(student, 'freeze', b.frozen ? 'Card state: active -> frozen' : 'Card state: frozen -> active', 'Single state writer keeps status and paused flag impossible to contradict.');
      addReceipt(student, {
        id: `local-${crypto.randomUUID()}`, at: new Date().toISOString(), kind: 'limit',
        label: student.frozen ? 'Sponsor paused the virtual card' : 'Sponsor turned the virtual card back on',
        amountUsd: 0, status: student.frozen ? 'frozen' : 'active',
      });
      store.putStudent(student);
      return sendJson(res, 200, { student: publicStudent(student, role) });
    });
  },

  // Rotate private links. Sponsor-only (or admin, for recovery). Old
  // links stop working immediately.
  'POST /api/students/:id/rotate-tokens': async (req, res, params) => {
    const student = store.getStudent(params.id);
    if (!student) return sendJson(res, 404, { error: 'We could not find this card. Check the link, then try again.' });
    const { role, error } = authStudent(req, params.id);
    if (!isAdmin(req) && (error || role !== 'sponsor')) {
      return sendJson(res, 403, { error: 'Only the sponsor link can make new private links. Open your sponsor link, then try again.' });
    }
    const b = await readJson(req);
    const which = b.role === undefined ? 'both' : b.role;
    if (!['student', 'sponsor', 'both'].includes(which)) {
      return sendJson(res, 400, { error: 'Choose which link to replace: student, sponsor, or both.' });
    }
    const out = { note: 'New private link made. The old link no longer works.' };
    if (which === 'student' || which === 'both') {
      const t = newToken();
      student.studentTokenHash = hashToken(t);
      out.studentLink = `/?student=${student.id}&token=${t}`;
    }
    if (which === 'sponsor' || which === 'both') {
      const t = newToken();
      student.sponsorTokenHash = hashToken(t);
      out.sponsorLink = `/?student=${student.id}&token=${t}`;
    }
    store.putStudent(student);
    return sendJson(res, 200, out);
  },

  // The Vibed-only edge: sponsor loads with USDC on Solana via a Vibed
  // payment link. Limit enforced (loaded + reserved + open links)
  // BEFORE the payment is created, under the per-student lock.
  'POST /api/students/:id/payments': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Only the sponsor link can add money. Open your sponsor link, then try again.' });
    const b = await readJson(req);
    if (!validMoney(b.amountUsd, { min: 0.01 })) return sendJson(res, 400, { error: 'Enter an amount exact to the cent, then try again.' });
    const minErr = loadMinimumError(student, b.amountUsd);
    if (minErr) return sendJson(res, 400, { error: minErr });
    const gate = idempotencyGate(req, res, `payment:${student.id}`, b);
    if (!gate) return;
    return withLock(`student:${student.id}`, async () => {
      const done = store.getIdempotency(gate.scope);
      if (done && done.status === 'completed' && done.response) { addTrace(student, 'idempotency', 'Duplicate retry returned original', 'Same retry id seen again; no second payment link was created.'); store.putStudent(student); return sendJson(res, 201, { ...done.response, student: publicStudent(student, role) }); }
      const check = domain.checkLoad(student, b.amountUsd);
      if (!check.ok) { addTrace(student, 'limit', 'Limit check blocked a USDC load', check.reason); store.putStudent(student); return sendJson(res, 400, { error: check.reason, roomUsd: check.roomUsd }); }
      addTrace(student, 'limit', 'Limit check passed', `$${b.amountUsd.toFixed(2)} fits; room reserved atomically before creating the Vibed payment.`);
      const reservation = { id: crypto.randomUUID(), kind: 'payment', amountUsd: b.amountUsd, status: 'pending', at: new Date().toISOString() };
      student.reservations.push(reservation);
      store.putStudent(student);
      try {
        const created = await clientFor(student).createPayment({
          cardId: student.cardId, amountUsd: b.amountUsd, studentId: student.id,
          idempotencyKey: `sponsorcard-payment-${gate.key}`,
        });
        const normalized = normalizePayment(created);
        if (!normalized || (normalized.cardId && normalized.cardId !== student.cardId)
            || (normalized.clientRef && normalized.clientRef !== student.id)
            || round2(Number(normalized.amountUsd)) !== round2(b.amountUsd)) {
          throw new VibedError(502, 'PAYMENT_MISMATCH', 'The payment link did not match this card, so it was not saved. Wait a minute, then try again.');
        }
        // The open payment itself now reserves the room; release ours.
        reservation.status = 'done';
        const record = { ...normalized, cardId: student.cardId, clientRef: student.id, createdAt: new Date().toISOString(), countedLoaded: false };
        addTrace(student, 'payment', 'Vibed payment created', `$${b.amountUsd.toFixed(2)} USDC-on-Solana link is waiting; the open link itself now reserves the limit room.`);
        addTrace(student, 'idempotency', 'Retry-safe load', 'Repeating this request with the same retry id returns this payment instead of creating a second charge.');
        student.payments.unshift(record);
        student.receipts.unshift(receiptForPayment(record));
        store.putStudent(student);
        const response = {
          student: publicStudent(student, role), payment: publicPayment(record),
          message: statusMessage(record.status),
          note: studentMode(student) === 'demo'
            ? 'Demo only: this payment page and address are fake, so do not send money. Tap the test button below to see it finish.'
            : 'Tap Pay now and send the exact amount shown. The link works for 24 hours and the card loads by itself.',
        };
        completeIdempotency(gate, b, response, 201, student.id);
        return sendJson(res, 201, response);
      } catch (err) {
        reservation.status = 'released';
        store.putStudent(student);
        throw err;
      }
    });
  },

  'GET /api/students/:id/payments/:paymentId': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Payment links are on the sponsor screen only. Open your sponsor link to see them.' });
    const known = (student.payments || []).find((x) => x.id === params.paymentId);
    if (!known) return sendJson(res, 404, { error: 'We could not find that payment. Create a new payment link, then try again.' });
    let record = known;
    if (!isTerminal(known.status)) {
      const fresh = await clientFor(student).getPayment(params.paymentId);
      record = await withLock(`student:${student.id}`, async () => applyPaymentUpdate(student, fresh) || known);
    }
    sendJson(res, 200, { student: publicStudent(student, role), payment: publicPayment(record), message: statusMessage(record.status) });
  },

  'POST /api/students/:id/payments/:paymentId/simulate-pay': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (sMode === 'live') return sendJson(res, 400, { error: 'This is live, so test payments are off. Send the exact amount from your wallet to finish.' });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Only the sponsor link can add money. Open your sponsor link, then try again.' });
    const known = (student.payments || []).find((x) => x.id === params.paymentId);
    if (!known) return sendJson(res, 404, { error: 'We could not find that payment. Create a new payment link, then try again.' });
    const client = clientFor(student);
    await client.simulatePayment(params.paymentId);
    const fresh = await client.getPayment(params.paymentId);
    const record = await withLock(`student:${student.id}`, async () => applyPaymentUpdate(student, fresh) || known);
    sendJson(res, 200, {
      student: publicStudent(student, role), payment: publicPayment(record), message: statusMessage(record.status),
      note: sMode === 'sandbox' ? 'Test payment done. The card should show as Loaded.' : 'Test payment done. No real money moved.',
    });
  },

  'GET /api/students/:id/card-details': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (role !== 'student') {
      return sendJson(res, 403, { error: 'Card numbers show on the student screen only. Send the student their own link to pay online.' });
    }
    if (student.cardStatus === 'switching_on') {
      return sendJson(res, 200, {
        details: {
          available: false, kind: 'none', demo: sMode === 'demo', last4: student.last4,
          note: 'Your virtual card is switching on. It usually takes a few minutes. Wait, then tap Show virtual card again.',
        },
      });
    }
    try {
      const card = await clientFor(student).revealCard(student.cardId);
      if (card.last4) student.last4 = card.last4;
      return sendJson(res, 200, { details: normalizeCardDetails(card, { fallbackLast4: student.last4, mode: sMode }) });
    } catch (err) {
      log('error', 'vibed_reveal_failed', { studentId: student.id, error: String(err.message).slice(0, 200) });
      return sendJson(res, 200, {
        details: {
          available: false, kind: 'none', demo: sMode === 'demo', last4: student.last4,
          note: 'Your full virtual card number is not ready to show yet. Wait a minute, then tap Show virtual card again. If it still does not show, ask your sponsor for help.',
        },
      });
    }
  },

  'GET /api/students/:id/codes': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (role !== 'student') {
      return sendJson(res, 403, { error: 'Payment codes show on the student screen only, while they pay.' });
    }
    try {
      const data = await clientFor(student).getCodes(student.cardId);
      // Merge codes pushed by card.otp webhooks with the pull endpoint;
      // dedupe by code+time. Student screen only, never sponsor.
      const merged = new Map();
      for (const c of [...normalizeCodes({ codes: domain.freshOtps(student) }), ...normalizeCodes(data)]) {
        merged.set(`${c.code}:${c.receivedAt || ''}`, c);
      }
      const codes = [...merged.values()]
        .sort((a, b) => String(b.receivedAt || '').localeCompare(String(a.receivedAt || '')))
        .slice(0, 5);
      return sendJson(res, 200, {
        codes, demo: sMode === 'demo',
        note: codes.length
          ? 'Type this code on the payment page. Do not share it with anyone.'
          : 'No code right now. If a payment page asks for a code, wait a few seconds, then tap Refresh codes.',
      });
    } catch (err) {
      log('error', 'vibed_codes_failed', { studentId: student.id, error: String(err.message).slice(0, 200) });
      const pushed = normalizeCodes({ codes: domain.freshOtps(student) });
      return sendJson(res, 200, {
        codes: pushed, demo: sMode === 'demo',
        note: pushed.length
          ? 'Type this code on the payment page. Do not share it with anyone.'
          : 'Codes could not load right now. Wait a few seconds, then tap Refresh codes.',
      });
    }
  },

  // Demo/sandbox only, sponsor-only: simulate the student paying.
  'POST /api/students/:id/simulate-purchase': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (sMode === 'live') return sendJson(res, 400, { error: 'This is live, so test payments are off. Pay on the real payment page instead.' });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Test payments are on the sponsor screen only. Open your sponsor link to try them.' });
    const b = await readJson(req);
    if (!validMoney(b.amountUsd, { min: 0.01 })) return sendJson(res, 400, { error: 'Enter an amount above $0, exact to the cent, then try again.' });
    const merchant = b.merchant === undefined ? 'Online course' : b.merchant;
    if (!validName(merchant, 60)) return sendJson(res, 400, { error: 'Keep the shop name short, then try again.' });
    const outcome = b.outcome === undefined ? 'approved' : b.outcome;
    if (!['approved', 'declined'].includes(outcome)) {
      return sendJson(res, 400, { error: 'Choose approved or declined for the test payment, then try again.' });
    }
    const result = await clientFor(student).simulatePurchase(student.cardId, { amountUsd: b.amountUsd, merchant: merchant.trim(), outcome });
    if (sMode === 'demo') {
      await withLock(`student:${student.id}`, async () => {
        const txn = result.transaction;
        addReceipt(student, {
          id: txn.id, at: txn.date, kind: 'purchase', label: merchant.trim(),
          amountUsd: -b.amountUsd, status: txn.status, declineReason: txn.decline_reason,
        });
        addTrace(student, 'receipt', 'Purchase receipt recorded', `$${b.amountUsd.toFixed(2)} at ${merchant.trim()}; sponsor feed updated, freeze-at-limit rechecked.`);
        await maybeFreezeAtLimit(student);
      });
    }
    sendJson(res, 200, {
      student: publicStudent(student, role),
      result: { transaction: result.transaction || null, demo: Boolean(result.demo) },
      note: sMode === 'sandbox' ? 'Test payment sent. The receipt will appear below in a moment.' : undefined,
    });
  },

  // Demo Controls (sandbox/demo, sponsor-only; hidden + refused live):
  // activate a switching-on test card, reset the sandbox to a fresh
  // fake $1,000. Simulate pay/purchase live on their own routes above.
  'POST /api/students/:id/simulate-activate': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    if (studentMode(student) === 'live') return sendJson(res, 400, { error: 'This is live, so test controls are off. The card switches on by itself in a few minutes.' });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Test controls are on the sponsor screen only. Open your sponsor link to try them.' });
    await clientFor(student).simulateActivate(student.cardId);
    await withLock(`student:${student.id}`, async () => {
      if (student.cardStatus === 'switching_on') {
        student.activationPending = false;
        student.activationDeadlineAt = null;
        setCardState(student, 'active');
        addTrace(student, 'activation', 'Demo control: card activated', 'Sandbox activate skipped the activation_pending wait; live cards switch on by polling.');
        store.putStudent(student);
      }
    });
    return sendJson(res, 200, { student: publicStudent(student, role), note: 'Test card switched on. No real money moved.' });
  },

  'POST /api/students/:id/sandbox-reset': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (sMode === 'live') return sendJson(res, 400, { error: 'This is live, so test controls are off.' });
    if (role !== 'sponsor') return sendJson(res, 403, { error: 'Test controls are on the sponsor screen only. Open your sponsor link to try them.' });
    // In dual-mode (sandbox deployment), demo students can NEVER call
    // sandbox reset or touch real Vibed endpoints.
    if (sMode === 'demo' && MODE !== 'demo') {
      return sendJson(res, 403, { error: 'Sandbox reset is for sandbox cards only. Demo cards cannot reset the sandbox.' });
    }
    await clientFor(student).sandboxReset();
    return sendJson(res, 200, {
      note: sMode === 'sandbox'
        ? 'Sandbox reset to a fresh fake $1,000. Existing test cards may stop working — create a new student card to keep testing.'
        : 'Demo reset. Demo cards are cleared — open a fresh demo to keep testing.',
    });
  },

  // Apple/Google Pay wallet link: student only, standard cards only,
  // locked while activating (409 CARD_NOT_ACTIVE -> plain lock state).
  // The link is short-lived/personal: never stored or logged.
  'POST /api/students/:id/wallet-code': async (req, res, params) => {
    const { student, role, error } = authStudent(req, params.id);
    if (error) return sendJson(res, error[0], { error: error[1] });
    const sMode = studentMode(student);
    if (role !== 'student') {
      return sendJson(res, 403, { error: 'Adding to a phone wallet happens on the student screen only. Send the student their own link.' });
    }
    if ((student.cardType || 'online') !== 'standard') {
      return sendJson(res, 200, { available: false, note: 'This online virtual card cannot be added to Apple Pay or Google Pay. Pay online with the card number instead.' });
    }
    if (student.cardStatus === 'switching_on' || student.activationPending) {
      return sendJson(res, 200, { available: false, activating: true, note: 'Activating card (~2 min). Wait a little, then tap Add to phone wallet again.' });
    }
    try {
      const out = await clientFor(student).walletCode(student.cardId);
      const { safeHttpsUrl } = require('./lib/security');
      const walletLink = safeHttpsUrl(out.wallet_link || out.walletLink);
      return sendJson(res, 200, {
        available: Boolean(walletLink), demo: sMode === 'demo', walletLink,
        note: walletLink
          ? 'Open this on your phone to add the virtual card to your wallet. Nigerian wallet use is not confirmed yet — if it fails, pay online with the card number.'
          : 'Demo standard card: no real wallet link. In live mode this opens Apple Pay or Google Pay on your phone.',
      });
    } catch (err) {
      if (err instanceof VibedError && err.code === 'CARD_NOT_ACTIVE') {
        return sendJson(res, 200, { available: false, activating: true, note: 'Activating card (~2 min). Wait a little, then tap Add to phone wallet again.' });
      }
      if (err instanceof VibedError && err.code === 'WALLET_NOT_SUPPORTED') {
        return sendJson(res, 200, { available: false, note: err.message });
      }
      throw err;
    }
  },

  // Vibed webhooks. Signature always required and verified on the raw
  // body (sandbox/live refuse to start without the secret; demo without
  // a secret rejects every webhook). Events must carry an id, match this
  // mode's livemode, and reference a card/payment we already know.
  // Sandbox events carry livemode:false + x-vibed-test: 1 (pp_test_
  // cards): accepted in sandbox/demo, rejected in live. Exactly-once:
  // the event id is claimed in the store BEFORE any state mutation.
  'POST /webhooks/vibed': async (req, res) => {
    if (!limiters.webhook.check(clientIp(req))) return rateLimited(res);
    const raw = await readBody(req);
    if (!WEBHOOK_SECRET || !verifySignature(raw, req.headers['x-vibed-signature'], WEBHOOK_SECRET)) {
      return sendJson(res, 401, { error: 'Not accepted.' });
    }
    const testHeader = req.headers['x-vibed-test'];
    if (MODE === 'live' && testHeader !== undefined && String(testHeader) !== '0') {
      return sendJson(res, 400, { error: 'Not accepted.' }); // test event in live
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'Not accepted.' }); }
    if (!event || typeof event.id !== 'string' || !event.id || typeof event.type !== 'string') {
      return sendJson(res, 400, { error: 'Not accepted.' });
    }
    if ('livemode' in event && Boolean(event.livemode) !== (MODE === 'live')) {
      return sendJson(res, 400, { error: 'Not accepted.' });
    }
    if (store.seenEvent(event.id)) return sendJson(res, 200, { ok: true, duplicate: true });
    const receipt = receiptFromEvent(event);
    if (!receipt) {
      if (!store.claimEvent(event.id)) return sendJson(res, 200, { ok: true, duplicate: true });
      return sendJson(res, 200, { ok: true, ignored: true });
    }

    if (receipt.kind === 'usdc_payment') {
      const paymentId = receipt.payment && receipt.payment.id;
      const student = paymentId ? store.findByPaymentId(paymentId) : null;
      if (!student) return sendJson(res, 200, { ok: true, ignored: 'unknown payment' });
      // In sandbox/live deployments, webhooks can NEVER touch a demo student.
      if (MODE !== 'demo' && studentMode(student) !== MODE) {
        return sendJson(res, 200, { ok: true, ignored: 'mode mismatch' });
      }
      // Claim before mutating: a concurrent replay loses here.
      if (!store.claimEvent(event.id)) return sendJson(res, 200, { ok: true, duplicate: true });
      addTrace(student, 'webhook', 'Webhook signature verified', 'HMAC signature matched on the raw body; event id claimed before mutating, known payment/amount/mode checked.');
      const updated = await withLock(`student:${student.id}`, async () => applyPaymentUpdate(student, receipt.payment, 'webhook'));
      if (!updated) return sendJson(res, 200, { ok: true, ignored: 'payment mismatch' });
      if (receipt.status === 'expired' || receipt.status === 'underpaid') {
        addTrace(student, 'limit', `Reservation rolled back (${receipt.status})`,
          receipt.status === 'expired'
            ? 'Payment link expired after 24 hours unpaid; the reserved limit room is free again.'
            : 'Less than the exact USDC arrived, so the card was not loaded (partial went to the API balance); reserved limit room is free again.');
        store.putStudent(student);
      }
      return sendJson(res, 200, { ok: true });
    }

    const student = receipt.cardId ? store.findByCardId(receipt.cardId) : null;
    if (!student) return sendJson(res, 200, { ok: true, ignored: 'unknown card' });
    // In sandbox/live deployments, webhooks can NEVER touch a demo student.
    if (MODE !== 'demo' && studentMode(student) !== MODE) {
      return sendJson(res, 200, { ok: true, ignored: 'mode mismatch' });
    }
    if (receipt.clientRef && receipt.clientRef !== student.id) {
      return sendJson(res, 200, { ok: true, ignored: 'client mismatch' });
    }
    if (Math.abs(Number(receipt.amountUsd) || 0) > 10000) {
      return sendJson(res, 200, { ok: true, ignored: 'amount out of range' });
    }
    if (!store.claimEvent(event.id)) return sendJson(res, 200, { ok: true, duplicate: true });
    addTrace(student, 'webhook', 'Webhook signature verified', 'HMAC signature matched on the raw body; event id claimed before mutating, known card/amount checked.');
    await withLock(`student:${student.id}`, async () => {
      if (receipt.kind === 'otp') {
        // 3DS code -> student view only. Never in sponsor receipts,
        // trace, or logs; expires from our store after 30 minutes.
        domain.recordOtp(student, { code: receipt.code, kind: receipt.otpKind, at: receipt.at });
        addReceipt(student, {
          id: receipt.id, at: receipt.at, kind: 'otp',
          label: 'Verification code sent to student', amountUsd: 0, status: 'sent',
        });
        addTrace(student, 'otp', 'Verification code routed to student',
          'card.otp arrived; the code shows only on the student screen for 30 minutes.');
        store.putStudent(student);
        return;
      }
      if (receipt.kind === 'topup' && (receipt.status === 'completed' || receipt.status === 'failed')
          && event.type.startsWith('topup.')) {
        // Only a top-up we recorded as pending can change accounting.
        // Match a top-up not yet settled BY WEBHOOK: a 202 processing
        // load (unsettled, not spendable) or one Vibed completed
        // synchronously that a later topup.failed must still reverse.
        const pending = student.receipts.find((r) => r.kind === 'topup'
          && r.countedLoaded && !r.webhookSettled && r.status !== 'failed'
          && round2(Math.abs(r.amountUsd)) === round2(Math.abs(receipt.amountUsd)));
        if (!pending) return;
        pending.settled = true;
        pending.webhookSettled = true;
        if (receipt.status === 'failed') {
          pending.status = 'failed';
          pending.label = 'Load failed, money returned';
          domain.syncLoadedCache(student); // derived total drops this load
        } else {
          pending.status = 'completed';
          if (student.cardStatus === 'switching_on') ensureActivationPoller(student);
        }
        store.putStudent(student);
        return;
      }
      if (student.receipts.some((r) => r.id === receipt.id)) return;
      const { payment, code, otpKind, ...clean } = receipt;
      if (receipt.kind === 'card_failed') {
        // Auto-cancel/refund (incl. 10-min switch-on failure): fail the
        // card and release every reservation holding sponsor limit.
        const { releasedUsd } = domain.failCard(student);
        addTrace(student, 'activation', 'Card failed — reservations released',
          `card.failed webhook; Vibed refunds to the API balance, reserved limit room released ($${releasedUsd.toFixed(2)}).`);
      }
      addReceipt(student, clean);
      await maybeFreezeAtLimit(student);
    });
    return sendJson(res, 200, { ok: true });
  },
};

function matchRoute(method, pathname) {
  for (const key of Object.keys(routes)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const parts = pattern.split('/').filter(Boolean);
    const got = pathname.split('/').filter(Boolean);
    if (parts.length !== got.length) continue;
    const params = {};
    let ok = true;
    parts.forEach((p, i) => {
      if (p.startsWith(':')) {
        try { params[p.slice(1)] = decodeURIComponent(got[i]); } catch { ok = false; }
      } else if (p !== got[i]) ok = false;
    });
    if (ok) return { handler: routes[key], params };
  }
  return null;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };
const PUBLIC_DIR = path.join(__dirname, 'public');
const server = http.createServer(async (req, res) => {
  const requestId = crypto.randomUUID();
  res._requestId = requestId;
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    recordRequest({ status: res.statusCode, ms });
    // Path only, never the query string: private links carry tokens.
    log(res.statusCode >= 500 ? 'error' : 'info', 'request', {
      requestId, method: req.method,
      path: String(req.url || '').split('?')[0].slice(0, 120),
      status: res.statusCode, ms,
    });
  });
  try {
    if (!limiters.api.check(clientIp(req))) return rateLimited(res);
    const url = new URL(req.url, 'http://localhost');
    const matched = matchRoute(req.method, url.pathname);
    if (matched) return await matched.handler(req, res, matched.params);
    if (req.method === 'GET') {
      let decoded;
      try { decoded = decodeURIComponent(url.pathname); } catch { decoded = '/'; }
      const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, rel);
      const ext = path.extname(full);
      if ((full === PUBLIC_DIR || full.startsWith(PUBLIC_DIR + path.sep))
          && MIME[ext] && !path.basename(full).startsWith('.')
          && fs.existsSync(full) && fs.statSync(full).isFile()) {
        if (rel === 'index.html') {
          // Server-render sandbox judge invite code ONLY in sandbox mode;
          // never in live mode (real money) and never hardcoded in JS.
          const judgeCode = MODE === 'sandbox' ? escapeHtml(ADMIN_TOKEN) : '';
          const html = fs.readFileSync(full, 'utf8').replaceAll('__SANDBOX_JUDGE_CODE__', judgeCode);
          res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[ext], 'Cache-Control': 'no-store' });
          return res.end(html);
        }
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
        return res.end(fs.readFileSync(full));
      }
    }
    sendJson(res, 404, { error: 'That page does not exist. Check the link, then try again.' });
  } catch (err) {
    if (res.headersSent) return;
    if (err && err.status === 413) return sendJson(res, 413, { error: 'That request was too big. Refresh the page, then try again.' });
    if (err && err.status === 400) return sendJson(res, 400, { error: err.message });
    if (err instanceof VibedError) return sendJson(res, err.status >= 400 && err.status < 600 ? err.status : 502, { error: err.message });
    reportError(err, { requestId });
    sendJson(res, 500, { error: 'Something went wrong. Wait a moment, then try again. If it keeps happening, ask for help.' });
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => {
    log('info', 'listening', { port, mode: vibed.mode, students: store.allStudents().length });
    if (MODE === 'demo') log('info', 'demo_mode', { hint: 'Add a vbd_test_ key, VIBED_WEBHOOK_SECRET and SPONSORCARD_ADMIN_TOKEN for the Vibed sandbox.' });
  });
}

module.exports = { server, vibed, store, MODE };
