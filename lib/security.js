'use strict';
const crypto = require('crypto');

// Tokens are stored only as SHA-256 hashes. A leaked db.json does not
// leak usable sponsor/student links.
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}
function tokenMatches(provided, storedHash) {
  if (!provided || !storedHash) return false;
  const a = Buffer.from(hashToken(provided), 'utf8');
  const b = Buffer.from(String(storedHash), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(hashToken(provided), 'utf8');
  const b = Buffer.from(hashToken(expected), 'utf8');
  return crypto.timingSafeEqual(a, b);
}

// Explicit mode from the key shape. An unknown key format is a startup
// error, never a silent fall-back to demo (which would mislabel money).
function resolveMode(apiKey) {
  if (!apiKey) return 'demo';
  if (apiKey.startsWith('vbd_test_') && apiKey.length > 12) return 'sandbox';
  if (apiKey.startsWith('vbd_live_') && apiKey.length > 12) return 'live';
  throw new Error('VIBED_API_KEY format not recognised. Use a vbd_test_ key for sandbox, a vbd_live_ key for live, or leave it empty for the local demo.');
}

// Sandbox/live spend real or test balance and accept webhooks, so both
// secrets are mandatory there. Refuse to start without them.
function assertConfig({ mode, webhookSecret, adminToken }) {
  if (mode === 'demo') return;
  if (!webhookSecret) throw new Error(`VIBED_WEBHOOK_SECRET is required in ${mode} mode. Save the webhook URL in the Vibed dashboard and set the secret it shows.`);
  if (!adminToken || adminToken.length < 16) throw new Error(`SPONSORCARD_ADMIN_TOKEN (at least 16 characters) is required in ${mode} mode. Card creation is invite-only so strangers cannot spend the Vibed balance.`);
}

// URL allowlist for anything rendered as a link. Checkout must be https
// on vibed.cards; wallet links must use the solana: scheme.
function safeCheckoutUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol === 'https:' && (u.hostname === 'vibed.cards' || u.hostname.endsWith('.vibed.cards'))) return u.href;
  } catch { /* fall through */ }
  return null;
}
function safeSolanaUrl(url) {
  const s = String(url || '');
  return /^solana:[A-Za-z0-9][^\s"'<>]*$/.test(s) ? s : null;
}
function safeHttpsUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol === 'https:') return u.href;
  } catch { /* fall through */ }
  return null;
}

// Strict money: a JSON number, exact to the cent, inside sane bounds.
function validMoney(value, { min = 5, max = 10000 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (value < min || value > max) return false;
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-9;
}
function validName(value, max = 80) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  return s.length >= 1 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
}
function validEmail(value) {
  if (value === undefined || value === null || value === '') return true;
  return typeof value === 'string' && value.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}
function validIdempotencyKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

// Fixed-window rate limiter. Keyed by IP (socket address only; forwarded
// headers are spoofable and ignored).
function createRateLimiter({ limit, windowMs }) {
  const hits = new Map();
  return {
    check(key, now = Date.now()) {
      const rec = hits.get(key);
      if (!rec || now - rec.start >= windowMs) {
        hits.set(key, { start: now, count: 1 });
        if (hits.size > 10000) { // bound memory
          for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
        }
        return true;
      }
      rec.count += 1;
      return rec.count <= limit;
    },
    reset() { hits.clear(); },
  };
}

module.exports = {
  hashToken, tokenMatches, secretMatches, resolveMode, assertConfig,
  safeCheckoutUrl, safeSolanaUrl, safeHttpsUrl,
  validMoney, validName, validEmail, validIdempotencyKey, createRateLimiter,
};
