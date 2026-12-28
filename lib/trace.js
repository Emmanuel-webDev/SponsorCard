'use strict';
// Judge-visible under-hood trace: plain labels proving technical depth
// in real time. Never carries secrets, tokens, keys, card numbers,
// payment addresses or checkout links — amounts and state names only.
const MAX_TRACE = 60;
const SECRETISH = /(token|secret|api[_-]?key|bearer|vbd_|cvv|pay_?address|checkout)/i;

function clean(text, max = 140) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return SECRETISH.test(s) ? '[hidden]' : s;
}
function addTrace(student, step, label, detail, at) {
  if (!student || typeof student !== 'object') return null;
  if (!Array.isArray(student.trace)) student.trace = [];
  const entry = {
    id: `tr_${student.trace.length + 1}_${Date.now().toString(36)}`,
    at: at || new Date().toISOString(),
    step: clean(step, 40),
    label: clean(label),
    detail: clean(detail || ''),
  };
  student.trace.push(entry);
  if (student.trace.length > MAX_TRACE) student.trace = student.trace.slice(-MAX_TRACE);
  return entry;
}
function publicTrace(student, role) {
  if (role !== 'sponsor') return [];
  return (student.trace || []).slice(-20).map((t) => ({
    at: t.at, step: clean(t.step, 40), label: clean(t.label), detail: clean(t.detail || ''),
  }));
}
module.exports = { addTrace, publicTrace, clean, MAX_TRACE };
