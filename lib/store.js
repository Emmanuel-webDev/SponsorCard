'use strict';
const fs = require('fs');
const path = require('path');
const { isPaymentState, isCardState } = require('./state');

// Tiny JSON store. Enough for the hackathon; swap for Postgres before
// real money. Writes are atomic (temp file + rename) so a crash cannot
// leave a half-written db. A corrupt db is backed up and startup fails
// loudly instead of silently resetting everyone's cards and limits.

// Referential integrity on load: duplicate card/payment ids, orphan
// payments, bad token hashes or unknown states refuse startup.
function validateDb(db) {
  const problems = [];
  const cardIds = new Map(); const paymentIds = new Map();
  for (const [key, s] of Object.entries(db.students || {})) {
    if (!s || typeof s !== 'object') { problems.push(`student ${key}: not an object`); continue; }
    if (s.id !== key) problems.push(`student ${key}: id mismatch (${s.id})`);
    if (!s.cardId) problems.push(`student ${key}: missing cardId`);
    else if (cardIds.has(s.cardId)) problems.push(`card ${s.cardId}: shared by ${cardIds.get(s.cardId)} and ${key}`);
    else cardIds.set(s.cardId, key);
    for (const f of ['sponsorTokenHash', 'studentTokenHash']) {
      if (s[f] && !/^[0-9a-f]{64}$/.test(s[f])) problems.push(`student ${key}: ${f} is not a sha256 hash`);
    }
    if (!Number.isFinite(s.limitUsd) || s.limitUsd <= 0) problems.push(`student ${key}: bad limitUsd`);
    if (s.cardStatus && !isCardState(s.cardStatus)) problems.push(`student ${key}: unknown cardStatus ${s.cardStatus}`);
    if (s.cardStatus && Boolean(s.frozen) !== (s.cardStatus === 'frozen')) problems.push(`student ${key}: frozen flag contradicts cardStatus ${s.cardStatus}`);
    for (const f of ['receipts', 'payments', 'reservations']) {
      if (s[f] !== undefined && !Array.isArray(s[f])) problems.push(`student ${key}: ${f} is not a list`);
    }
    for (const pay of s.payments || []) {
      if (!pay.id) { problems.push(`student ${key}: payment without id`); continue; }
      if (paymentIds.has(pay.id)) problems.push(`payment ${pay.id}: shared by ${paymentIds.get(pay.id)} and ${key}`);
      paymentIds.set(pay.id, key);
      if (pay.cardId && pay.cardId !== s.cardId) problems.push(`payment ${pay.id}: cardId does not match student ${key}`);
      if (pay.clientRef && pay.clientRef !== key) problems.push(`payment ${pay.id}: clientRef does not match student ${key}`);
      if (!isPaymentState(pay.status)) problems.push(`payment ${pay.id}: unknown status ${pay.status}`);
      if (!Number.isFinite(Number(pay.amountUsd))) problems.push(`payment ${pay.id}: bad amountUsd`);
    }
    const receiptIds = new Set();
    for (const r of s.receipts || []) {
      if (r.id && receiptIds.has(r.id)) problems.push(`student ${key}: duplicate receipt ${r.id}`);
      if (r.id) receiptIds.add(r.id);
    }
  }
  return problems;
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function createStore(file, { renameSync = fs.renameSync, maxRenameRetries = 8, retryDelayMs = 20 } = {}) {
  let db = { students: {}, seenEvents: [], idempotency: {} };
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || typeof parsed.students !== 'object' || !parsed.students) {
        throw new Error('unexpected shape');
      }
      db = { seenEvents: [], idempotency: {}, ...parsed };
      const problems = validateDb(db);
      if (problems.length) throw new Error(`integrity check failed: ${problems.join('; ')}`);
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, backup);
      throw new Error(`SponsorCard data file was corrupt (${err.message}). Backed up to ${backup}. Fix or restore it, then restart. Refusing to start with an empty database.`);
    }
  }
  // Indexes: cardId/paymentId -> studentId, rebuilt on write.
  const byCard = new Map(); const byPayment = new Map();
  function indexStudent(s) {
    if (s.cardId) byCard.set(s.cardId, s.id);
    for (const pay of s.payments || []) if (pay.id) byPayment.set(pay.id, s.id);
  }
  for (const s of Object.values(db.students)) indexStudent(s);
  function save() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, file);
        return;
      } catch (err) {
        if (!TRANSIENT_RENAME_CODES.has(err && err.code) || attempt >= maxRenameRetries) {
          try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup of temp file */ }
          throw err;
        }
        sleepSync(retryDelayMs * (attempt + 1));
      }
    }
  }
  return {
    save,
    validate: () => validateDb(db),
    putStudent(s) { db.students[s.id] = s; indexStudent(s); save(); return s; },
    getStudent(id) { return db.students[id] || null; },
    allStudents() { return Object.values(db.students); },
    findByCardId(cardId) { const id = byCard.get(cardId); return (id && db.students[id]) || null; },
    findByPaymentId(paymentId) { const id = byPayment.get(paymentId); return (id && db.students[id]) || null; },
    seenEvent(id) { return id ? db.seenEvents.includes(id) : false; },
    // Exactly-once: claim the event id (unique, persisted) BEFORE any
    // state mutation. Synchronous check+insert, so two concurrent
    // deliveries of the same event cannot both pass. Returns false
    // when the event was already claimed.
    claimEvent(id) {
      if (!id || db.seenEvents.includes(id)) return false;
      db.seenEvents.push(id);
      if (db.seenEvents.length > 5000) db.seenEvents = db.seenEvents.slice(-5000);
      save();
      return true;
    },
    markEvent(id) {
      if (!id || db.seenEvents.includes(id)) return;
      db.seenEvents.push(id);
      if (db.seenEvents.length > 5000) db.seenEvents = db.seenEvents.slice(-5000);
      save();
    },
    getIdempotency(scope) { return db.idempotency[scope] || null; },
    putIdempotency(scope, record) {
      db.idempotency[scope] = record;
      const keys = Object.keys(db.idempotency);
      if (keys.length > 5000) {
        keys.sort((a, b) => String(db.idempotency[a].at).localeCompare(String(db.idempotency[b].at)));
        for (const k of keys.slice(0, keys.length - 5000)) delete db.idempotency[k];
      }
      save();
    },
  };
}

module.exports = { createStore, validateDb };
