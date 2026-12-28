'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { addTrace, publicTrace, MAX_TRACE } = require('../lib/trace');

test('trace is sponsor-only and secret-scrubbed', () => {
  const s = { trace: [] };
  addTrace(s, 'limit', 'Limit check passed', '$20 fits');
  addTrace(s, 'x', 'token abc', 'api_key xyz');
  assert.equal(publicTrace(s, 'student').length, 0);
  const pub = publicTrace(s, 'sponsor');
  assert.equal(pub[0].label, 'Limit check passed');
  assert.equal(pub[1].label, '[hidden]');
  assert.equal(pub[1].detail, '[hidden]');
});
test('trace capped', () => {
  const s = { trace: [] };
  for (let i = 0; i < MAX_TRACE + 10; i++) addTrace(s, 's', `step ${i}`, '');
  assert.equal(s.trace.length, MAX_TRACE);
});
