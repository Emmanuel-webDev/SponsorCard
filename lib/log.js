'use strict';
// Structured JSON logs + in-memory metrics. Never log tokens, API keys,
// card numbers, codes, or request bodies — ids and shapes only.
const metrics = {
  startedAt: Date.now(),
  requests: 0,
  errors: 0, // 5xx
  clientErrors: 0, // 4xx
  totalMs: 0,
  maxMs: 0,
  buckets: { 'lt10ms': 0, 'lt50ms': 0, 'lt200ms': 0, 'lt1000ms': 0, 'gte1000ms': 0 },
  lastErrorAt: null,
  lastError: null,
};
let errorHook = null;
// Error-tracking hook: set SPONSORCARD_ERROR_WEBHOOK to POST a small
// JSON alert (no secrets/PII) or inject a function in tests/hosting.
function setErrorHook(fn) { errorHook = fn; }

function log(level, msg, fields = {}) {
  const line = { at: new Date().toISOString(), level, msg, ...fields };
  const out = JSON.stringify(line);
  if (level === 'error') console.error(out); else console.log(out);
  return line;
}
function reportError(err, fields = {}) {
  metrics.lastErrorAt = new Date().toISOString();
  metrics.lastError = err && err.message ? String(err.message).slice(0, 200) : 'unknown';
  log('error', 'error', { ...fields, error: metrics.lastError, code: err && err.code });
  const hook = errorHook;
  const url = process.env.SPONSORCARD_ERROR_WEBHOOK;
  try {
    if (hook) hook(err, fields);
    else if (url) {
      fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service: 'sponsorcard', at: metrics.lastErrorAt, error: metrics.lastError, ...fields }),
        signal: AbortSignal.timeout(3000),
      }).catch((e) => log('error', 'error_hook_failed', { error: String(e.message).slice(0, 200) }));
    }
  } catch (e) {
    log('error', 'error_hook_failed', { error: String(e.message).slice(0, 200) });
  }
}
function recordRequest({ status, ms }) {
  metrics.requests += 1;
  metrics.totalMs += ms;
  metrics.maxMs = Math.max(metrics.maxMs, ms);
  if (status >= 500) metrics.errors += 1;
  else if (status >= 400) metrics.clientErrors += 1;
  const b = ms < 10 ? 'lt10ms' : ms < 50 ? 'lt50ms' : ms < 200 ? 'lt200ms' : ms < 1000 ? 'lt1000ms' : 'gte1000ms';
  metrics.buckets[b] += 1;
}
function metricsSnapshot() {
  return {
    uptimeSec: Math.round((Date.now() - metrics.startedAt) / 1000),
    requests: metrics.requests,
    errors: metrics.errors,
    clientErrors: metrics.clientErrors,
    errorRate: metrics.requests ? Math.round((metrics.errors / metrics.requests) * 10000) / 10000 : 0,
    avgMs: metrics.requests ? Math.round((metrics.totalMs / metrics.requests) * 10) / 10 : 0,
    maxMs: Math.round(metrics.maxMs),
    latencyBuckets: { ...metrics.buckets },
    lastErrorAt: metrics.lastErrorAt,
  };
}
module.exports = { log, reportError, recordRequest, metricsSnapshot, setErrorHook };
