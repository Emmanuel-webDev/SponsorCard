'use strict';
const $ = (id) => document.getElementById(id);
const money = (n) => (n === null || n === undefined ? '—' : `$${Number(n).toFixed(2)}`);
const params = new URLSearchParams(location.search);
let studentId = params.get('student');
let token = params.get('token');
let mode = 'demo';
// Server state (single source of truth, replaced wholesale on revalidate)
// vs UI state (timers, open payment, in-flight flags) kept apart.
const serverState = { student: null, balanceUsd: null, balanceStale: false, transactions: [], updatedAt: null };
const uiState = { currentPaymentId: null, paymentTimer: null, refreshing: false, links: null, pricing: null };
let role = null;
let frozen = false;
let studentName = '';
const TERMINAL = ['completed', 'failed', 'expired', 'underpaid'];

const pendingKeys = new Map();
function idempotencyKey(scope, payload) {
  const mapKey = `${scope}:${payload}`;
  if (!pendingKeys.has(mapKey)) {
    const id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9_-]/g, '');
    pendingKeys.set(mapKey, id);
  }
  return { key: pendingKeys.get(mapKey), clear: () => pendingKeys.delete(mapKey) };
}
function safeHref(url, kinds) {
  if (!url) return null;
  if (kinds.includes('solana') && /^solana:[A-Za-z0-9]/.test(url)) return url;
  try {
    const u = new URL(url, location.origin);
    if (kinds.includes('vibed') && u.protocol === 'https:' && (u.hostname === 'vibed.cards' || u.hostname.endsWith('.vibed.cards'))) return u.href;
    if (kinds.includes('https') && u.protocol === 'https:') return u.href;
    if (kinds.includes('self') && u.origin === location.origin) return u.pathname + u.search;
  } catch { /* not a link we trust */ }
  return null;
}

// Client validation mirrors the server exactly (instant feedback);
// the server re-enforces every rule because the client can be bypassed.
const Rules = {
  money(v, { min = 5, max = 10000 } = {}) {
    return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
      && Math.abs(v * 100 - Math.round(v * 100)) < 1e-9;
  },
  name(v, max = 80) {
    return typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= max
      && !/[\u0000-\u001f\u007f]/.test(v.trim());
  },
  email(v) {
    return !v || (typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()));
  },
};
function fieldError(form, field, message) {
  const input = form && form.elements[field];
  if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
  return message;
}
function clearInvalid(form) {
  if (form) for (const el of form.elements) el.removeAttribute && el.removeAttribute('aria-invalid');
}

async function apiWithToken(path, tok) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json', 'x-sponsorcard-token': tok } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}
async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-sponsorcard-token': token } : {}), ...(options.headers || {}) },
    });
  } catch {
    throw new Error('No connection. Check your internet, then tap Try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Wait a moment, then try again.');
  return data;
}

// Loading state: disable the button and say what is happening.
function setBusy(btn, busyText) {
  if (!btn) return () => {};
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  return () => { btn.disabled = false; btn.textContent = original; };
}

async function copyText(text, noteEl) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (noteEl) noteEl.textContent = 'Copied.';
}

function whenText(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function renderReceipts(el, items, emptyText) {
  el.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = emptyText;
    el.appendChild(li);
    return;
  }
  for (const r of items) {
    const li = document.createElement('li');
    const left = document.createElement('div');
    left.textContent = r.plainLabel || r.label || r.description || 'Card activity';
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = [whenText(r.at || r.date), r.plainStatus || ''].filter(Boolean).join(' · ');
    left.appendChild(when);
    const amt = document.createElement('div');
    const v = r.amountUsd ?? r.amount_usd ?? 0;
    amt.className = 'amt' + (r.status === 'declined' ? ' declined' : '');
    amt.textContent = v ? `${v > 0 ? '+' : '−'}${money(Math.abs(v))}` : '';
    li.append(left, amt);
    el.appendChild(li);
  }
}

function renderTrace(items) {
  const el = $('trace'); el.textContent = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.textContent = 'No trace yet. Load money or open the ready-made demo and each under-hood step will appear here.';
    el.appendChild(li); return;
  }
  for (const t of items) {
    const li = document.createElement('li');
    const head = document.createElement('strong'); head.textContent = t.label;
    const detail = document.createElement('span'); detail.textContent = t.detail || '';
    li.append(head, detail); el.appendChild(li);
  }
}
function renderCard(data) {
  serverState.student = data.student;
  serverState.balanceUsd = data.balanceUsd;
  serverState.balanceStale = Boolean(data.balanceStale);
  serverState.transactions = data.transactions || [];
  serverState.updatedAt = new Date();
  const s = data.student;
  mode = s.mode;
  role = s.role;
  frozen = Boolean(s.frozen);
  studentName = s.studentName;
  $('skeleton').hidden = true;
  $('loadingLine').hidden = true;
  $('loadError').hidden = true;
  $('cardBody').hidden = false;
  $('greeting').textContent = role === 'sponsor'
    ? `Hi ${s.sponsorName}, this is ${s.studentName}'s card`
    : `Hi ${s.studentName}, your virtual card is ready`;
  $('greeting').className = $('greeting').textContent.length > 60 ? 'greetingLong' : '';
  $('roleLine').textContent = role === 'sponsor'
    ? 'Add money, set your limit, and see every receipt here. No sign-up needed.'
    : `Your sponsor ${s.sponsorName} put money on this virtual card for online payments. Tap Show virtual card when you are ready to pay.`;
  $('balance').textContent = money(data.balanceUsd);
  const switchingOn = s.cardStatus === 'switching_on' || s.activationPending;
  $('frozenLine').hidden = !frozen && !switchingOn && s.cardStatus !== 'failed';
  $('frozenLine').textContent = s.cardStatus === 'failed' ? 'Virtual card failed'
    : switchingOn ? 'Switching on… usually a few minutes'
      : 'Virtual card paused';
  if (switchingOn) {
    $('roleLine').textContent = role === 'sponsor'
      ? 'The virtual card is switching on. It usually takes a few minutes and this page updates by itself.'
      : 'Your virtual card is switching on. It usually takes a few minutes. This page updates by itself.';
  }
  $('last4').textContent = s.last4 || '····';
  $('cardStudent').textContent = s.studentName;
  $('cardSponsor').textContent = role === 'sponsor' ? `Limit ${money(s.limitUsd)}` : `From ${s.sponsorName}`;
  $('sponsorTools').hidden = role !== 'sponsor';
  $('studentTools').hidden = role !== 'student';
  if (role === 'sponsor') {
    $('limitLine').textContent = s.limitRoomText || '';
    const pct = s.limitUsd > 0 ? Math.min(100, Math.round(((s.totalLoadedUsd + (s.reservedUsd || 0)) / s.limitUsd) * 100)) : 0;
    $('limitBar').style.width = `${pct}%`;
    $('freezeBtn').textContent = frozen ? 'Turn virtual card back on' : 'Pause virtual card';
    const latest = (s.payments || [])[0];
    if (latest && !uiState.currentPaymentId) renderPayment(latest);
    else if (latest && latest.id === uiState.currentPaymentId) renderPayment(latest);
  }
  const pending = Number(s.pendingTopupUsd || 0);
  $('pendingLine').hidden = pending <= 0;
  if (pending > 0) $('pendingLine').textContent = role === 'student'
    ? `${money(pending)} is on its way and not spendable yet. This page updates by itself.`
    : `${money(pending)} load is processing — not spendable until Vibed confirms it landed (top-up webhook).`;
  if (role === 'sponsor' && s.minLoadUsd) {
    $('usdcHint').textContent = `Smallest load for this card: ${money(s.minLoadUsd)}. You pay from your wallet; the card loads by itself when the money lands.`;
    for (const f of ['usdcForm', 'topupForm']) {
      const input = $(f).elements.amountUsd;
      if (input) input.min = String(s.minLoadUsd);
    }
  }
  // Wallet button: standard cards only, locked while activating.
  const walletBtn = $('walletBtn');
  walletBtn.hidden = role !== 'student' || s.cardType !== 'standard';
  walletBtn.disabled = switchingOn;
  walletBtn.textContent = switchingOn ? 'Activating card (~2 min)…' : 'Add to phone wallet';
  $('showCardBtn').disabled = switchingOn;
  $('showCardBtn').textContent = switchingOn ? 'Activating card (~2 min)…' : 'Show virtual card';
  $('simulateBox').hidden = mode === 'live' || role !== 'sponsor';
  renderSplit().catch(() => {});
  $('txBox').hidden = role !== 'sponsor';
  $('traceBox').hidden = role !== 'sponsor';
  if (role === 'sponsor') renderTrace(s.trace || []);
  renderReceipts($('receipts'), s.receipts || [],
    role === 'sponsor' ? 'No receipts yet. Add money and the first receipt will show here.'
      : 'Nothing yet. When money is added or you pay, it will show here.');
  renderReceipts($('transactions'), data.transactions || [], 'No card activity yet. Add money or make a payment and it will show here.');
  $('updatedLine').textContent = serverState.balanceStale
    ? 'Balance may be out of date — the card service did not answer. This page keeps checking by itself.'
    : `Updated ${serverState.updatedAt.toLocaleTimeString()}. This page refreshes by itself.`;
  // Switch-on has no push signal: check again soon until it clears.
  clearTimeout(uiState.activationTimer);
  if (switchingOn) {
    uiState.activationTimer = setTimeout(() => loadCard({ background: true }), 10000);
  }
}

async function loadCard({ background = false } = {}) {
  if (!studentId || !token || uiState.refreshing) return;
  uiState.refreshing = true;
  $('landing').hidden = true;
  $('cardPanel').hidden = false;
  if (!background && !serverState.student) {
    $('loadingLine').hidden = false;
    $('skeleton').hidden = false;
    $('cardBody').hidden = true;
    $('loadError').hidden = true;
  }
  $('retryBtn').hidden = true;
  try {
    const data = await api(`/api/students/${studentId}`);
    renderCard(data);
    if (role === 'student' && !background) {
      loadCodes().catch((err) => { $('codesNote').textContent = err.message; });
    }
  } catch (err) {
    if (serverState.student) {
      // Background revalidation failed: keep last good state, say so.
      $('updatedLine').textContent = 'No connection right now — showing the last update. This page keeps checking by itself.';
    } else {
      $('skeleton').hidden = true;
      $('loadingLine').hidden = true;
      $('cardBody').hidden = true;
      $('loadError').hidden = false;
      $('loadErrorText').textContent = err.message;
    }
  } finally { uiState.refreshing = false; }
}

// Background sync: balances/receipts revalidate every 30s while visible,
// on return to the tab, and when the network comes back.
setInterval(() => { if (!document.hidden) loadCard({ background: true }); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCard({ background: true }); });
window.addEventListener('online', () => loadCard({ background: true }));
window.addEventListener('offline', () => {
  if (serverState.student) $('updatedLine').textContent = 'You are offline — showing the last update. This page will refresh when you are back online.';
});

function renderPayment(payment) {
  if (!payment) return;
  uiState.currentPaymentId = payment.id;
  $('paymentBox').hidden = false;
  const step = payment.step ?? (payment.status === 'completed' ? 2
    : payment.status === 'waiting' ? 0
      : ['paid', 'processing'].includes(payment.status) ? 1 : -1);
  for (const li of $('paymentSteps').children) {
    const n = Number(li.dataset.step);
    li.className = step >= 0 && n < step ? 'done' : n === step ? 'now' : '';
  }
  $('paymentSteps').hidden = step < 0;
  $('paymentStatus').textContent = payment.message || '';
  const feeText = payment.feeUsd !== null && payment.feeUsd !== undefined
    ? ` Includes builder fee ${money(payment.feeUsd)} (0–3%, set in the Vibed dashboard).` : '';
  $('paymentAmounts').textContent = payment.demo
    ? `Demo only: the card would get ${money(payment.amountUsd)}.${feeText} Do not send money to this address.`
    : `The card gets ${money(payment.amountUsd)}. Send exactly ${payment.payAmount} ${payment.payCurrency || 'USDC'} — no more, no less.${feeText}`;
  const links = $('paymentLinks');
  links.innerHTML = '';
  if (payment.checkoutUrl && !TERMINAL.includes(payment.status)) {
    const a = document.createElement('a');
    a.href = safeHref(payment.checkoutUrl, ['vibed']) || '#'; a.target = '_blank'; a.rel = 'noopener';
    a.className = 'primary linkBtn';
    a.textContent = 'Pay now';
    links.appendChild(a);
  }
  if (payment.solanaPayUrl && !payment.demo && !TERMINAL.includes(payment.status)) {
    const a = document.createElement('a');
    a.href = safeHref(payment.solanaPayUrl, ['solana']) || '#';
    a.className = 'secondary linkBtn';
    a.textContent = 'Open my wallet app';
    links.appendChild(a);
  }
  if (payment.demo && !TERMINAL.includes(payment.status)) {
    links.textContent = 'Demo mode: there is no real payment page. Use the test button below.';
  }
  $('paymentAddress').textContent = payment.payAddress || '—';
  $('paymentExpiry').textContent = payment.expiresAt && !TERMINAL.includes(payment.status)
    ? `This link stops working on ${whenText(payment.expiresAt)}.`
    : '';
  $('paymentSimBtn').hidden = mode === 'live' || TERMINAL.includes(payment.status);
  clearInterval(uiState.paymentTimer);
  if (!TERMINAL.includes(payment.status)) {
    uiState.paymentTimer = setInterval(() => pollPayment().catch(() => { $('updatedLine').textContent = 'Checking your payment hit a connection problem. It keeps checking by itself.'; }), 5000);
  }
}

async function pollPayment() {
  if (!uiState.currentPaymentId) return;
  const data = await api(`/api/students/${studentId}/payments/${uiState.currentPaymentId}`);
  renderPayment(data.payment);
  if (TERMINAL.includes(data.payment.status)) await loadCard();
}

// Student card details: fetched on tap, shown only here, never stored.
function detailRow(label, value, displayValue) {
  const row = document.createElement('div');
  row.className = 'detailRow';
  const text = document.createElement('div');
  const small = document.createElement('span');
  small.className = 'detailLabel';
  small.textContent = label;
  const big = document.createElement('strong');
  big.textContent = displayValue || value;
  text.append(small, big);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'secondary small';
  btn.textContent = `Copy ${label.toLowerCase()}`;
  btn.addEventListener('click', async () => {
    await copyText(value);
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = `Copy ${label.toLowerCase()}`; }, 2000);
  });
  row.append(text, btn);
  return row;
}

async function showCard() {
  const done = setBusy($('showCardBtn'), 'Opening your virtual card…');
  $('actionError').textContent = '';
  try {
    const { details } = await api(`/api/students/${studentId}/card-details`);
    const box = $('detailsFields');
    box.innerHTML = '';
    if (details.available && details.kind === 'details') {
      const grouped = details.number.replace(/(\d{4})(?=\d)/g, '$1 ');
      box.appendChild(detailRow('Card number', details.number, grouped));
      if (details.expiry) box.appendChild(detailRow('Expiry date', details.expiry));
      if (details.cvv) box.appendChild(detailRow('Security code', details.cvv));
      if (details.billingAddress) box.appendChild(detailRow('Billing address', details.billingAddress));
      if (details.name) box.appendChild(detailRow('Name on card', details.name));
    } else if (details.available && details.kind === 'link') {
      const a = document.createElement('a');
      a.href = safeHref(details.detailsUrl, ['https']) || '#'; a.target = '_blank'; a.rel = 'noopener';
      a.className = 'primary linkBtn';
      a.textContent = 'Open secure card page';
      box.appendChild(a);
    } else if (details.last4) {
      const p = document.createElement('p');
      p.textContent = `Your virtual card ends in ${details.last4}.`;
      box.appendChild(p);
    }
    $('detailsNote').textContent = details.note || '';
    $('cardDetails').hidden = false;
    $('showCardBtn').hidden = true;
  } catch (err) {
    $('actionError').textContent = err.message;
  } finally { done(); }
}

async function loadCodes() {
  const data = await api(`/api/students/${studentId}/codes`);
  const list = $('codes');
  list.innerHTML = '';
  for (const c of data.codes || []) {
    const li = document.createElement('li');
    const text = document.createElement('div');
    const small = document.createElement('span');
    small.className = 'detailLabel';
    small.textContent = c.label + (data.demo ? ' (demo)' : '');
    const big = document.createElement('strong');
    big.className = 'codeBig';
    big.textContent = c.code;
    text.append(small, big);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary small';
    btn.textContent = 'Copy code';
    btn.addEventListener('click', async () => {
      await copyText(c.code);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy code'; }, 2000);
    });
    li.append(text, btn);
    list.appendChild(li);
  }
  if (!(data.codes || []).length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = 'No code right now.';
    list.appendChild(li);
  }
  $('codesNote').textContent = data.note || '';
}

async function loadPricing() {
  const { pricing } = await api('/api/pricing');
  uiState.pricing = pricing;
  const o = pricing.online; const st = pricing.standard;
  const src = pricing.source === 'live' ? 'Live Vibed prices' : 'Last-known Vibed prices (live check failed — verify before paying)';
  $('pricingLine').textContent = `${src}: online card ${money(o.cardIssueUsd)} once, load fee ${o.topupFeePercent}% + ${money(o.topupFixedFeeUsd)}, smallest load ${money(o.topupMinUsd)}. `
    + `Standard card ${money(st.cardIssueUsd)} once, load fee ${st.topupFeePercent}% + ${money(st.topupFixedFeeUsd)}, first load at least ${money(st.firstTopupMinUsd)}, later loads at least ${money(st.topupMinUsd)}. No monthly fee.`;
}
async function refreshBadge() {
  try {
    const h = await api('/api/health');
    mode = h.mode;
    $('modeBadge').textContent = mode === 'sandbox' ? 'Test mode · no real money'
      : mode === 'live' ? 'Live' : 'Demo · no real money';
    // The one-click seeded demo exists in demo mode only.
    if ($('demoPanel')) $('demoPanel').hidden = mode !== 'demo';
    loadPricing().catch(() => {});
  } catch { $('modeBadge').textContent = 'No connection'; }
}

// Shared by create + one-click demo: show both private links, then land
// on the populated sponsor screen (the aha) without another click.
async function showLinksAndOpenSponsor(data) {
  $('links').hidden = false;
  for (const [id, link] of [['sponsorLink', data.sponsorLink], ['studentLink', data.studentLink]]) {
    const a = $(id);
    a.href = safeHref(link, ['self']) || '#';
    a.textContent = location.origin + link;
  }
  $('copySponsorLink').onclick = () => copyText(location.origin + data.sponsorLink, $('copyNote'));
  $('copyStudentLink').onclick = () => copyText(location.origin + data.studentLink, $('copyNote'));
  // Landing hides once the sponsor screen opens, so keep the student
  // link reachable there too (this session only; never stored).
  const inline = $('studentLinkInline');
  inline.href = safeHref(data.studentLink, ['self']) || '#';
  inline.textContent = location.origin + data.studentLink;
  $('studentLinkBox').hidden = false;
  $('copyStudentLinkInline').onclick = () => copyText(location.origin + data.studentLink, $('copyStudentNote'));
  studentId = data.student.id;
  uiState.links = {
    sponsorToken: new URL(data.sponsorLink, location.origin).searchParams.get('token'),
    studentToken: new URL(data.studentLink, location.origin).searchParams.get('token'),
  };
  token = uiState.links.sponsorToken;
  history.replaceState(null, '', data.sponsorLink);
  await loadCard();
  $('cardPanel').scrollIntoView({ behavior: 'smooth' });
}

// Vertical slice for judges: pre-populated demo, landing -> aha in one
// click. Demo mode only; the server refuses this route otherwise.
$('demoSeedBtn').addEventListener('click', async () => {
  $('demoSeedError').textContent = '';
  const done = setBusy($('demoSeedBtn'), 'Opening the demo…');
  try {
    const data = await api('/api/demo/seed', { method: 'POST', body: '{}' });
    $('demoSeedNote').textContent = data.note || '';
    await showLinksAndOpenSponsor(data);
  } catch (err) { $('demoSeedError').textContent = err.message; } finally { done(); }
});

$('createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('createError').textContent = '';
  clearInvalid(e.target);
  const fd = new FormData(e.target);
  const invalid = !Rules.name(String(fd.get('sponsorName') || '')) ? fieldError(e.target, 'sponsorName', 'Add your name (up to 80 characters), then tap Create again.')
    : !Rules.name(String(fd.get('studentName') || '')) ? fieldError(e.target, 'studentName', 'Add the student name (up to 80 characters), then tap Create again.')
    : !Rules.email(String(fd.get('studentEmail') || '')) ? fieldError(e.target, 'studentEmail', 'That student email does not look right. Fix it or leave it empty, then tap Create again.')
    : !Rules.money(Number(fd.get('limitUsd'))) ? fieldError(e.target, 'limitUsd', 'Set a limit between $5 and $10,000, exact to the cent, then tap Create again.')
    : !(Number(fd.get('initialTopupUsd') || 0) === 0 || Rules.money(Number(fd.get('initialTopupUsd')))) ? fieldError(e.target, 'initialTopupUsd', 'The first load must be $0 or between $5 and $10,000, exact to the cent.')
    : Number(fd.get('initialTopupUsd') || 0) > Number(fd.get('limitUsd')) ? fieldError(e.target, 'initialTopupUsd', 'The first load is over your limit. Lower it or raise the limit, then tap Create again.')
    : String(fd.get('cardType') || 'online') === 'standard' && !/^\+[1-9]\d{7,14}$/.test(String(fd.get('studentPhone') || '').trim()) ? fieldError(e.target, 'studentPhone', 'The standard virtual card needs the student mobile number with country code, like +2348012345678.')
    : String(fd.get('cardType') || 'online') === 'standard' && Number(fd.get('initialTopupUsd') || 0) < 10 ? fieldError(e.target, 'initialTopupUsd', 'The standard virtual card needs a first load of at least $10 to switch on.')
    : null;
  if (invalid) { $('createError').textContent = invalid; return; }
  const done = setBusy($('createBtn'), 'Creating the card…');
  const payload = JSON.stringify({
    sponsorName: fd.get('sponsorName'), studentName: fd.get('studentName'),
    studentEmail: fd.get('studentEmail'), limitUsd: Number(fd.get('limitUsd')),
    initialTopupUsd: Number(fd.get('initialTopupUsd') || 0),
    cardType: String(fd.get('cardType') || 'online'),
    studentPhone: String(fd.get('studentPhone') || '').trim(),
  });
  const idem = idempotencyKey('create', payload);
  try {
    const invite = String(fd.get('inviteCode') || '').trim();
    const data = await api('/api/students', {
      method: 'POST',
      headers: { 'Idempotency-Key': idem.key, ...(invite ? { 'x-sponsorcard-admin-token': invite } : {}) },
      body: payload,
    });
    idem.clear();
    await showLinksAndOpenSponsor(data);
  } catch (err) { $('createError').textContent = err.message; } finally { done(); }
});

// validate(fd, form) -> error string|null (mirrors server rules).
// optimistic() -> rollback fn|null: predictable actions only (limit
// save); money loads are NEVER optimistic.
function action(formId, busyText, fn, { validate = null, optimistic = null } = {}) {
  $(formId).addEventListener('submit', async (e) => {
    e.preventDefault();
    $('actionError').textContent = '';
    $('actionNote').textContent = '';
    clearInvalid(e.target);
    const fd = new FormData(e.target);
    if (validate) {
      const invalid = validate(fd, e.target);
      if (invalid) { $('actionError').textContent = invalid; return; }
    }
    const done = setBusy(e.target.querySelector('button[type="submit"]'), busyText);
    const rollback = optimistic ? optimistic(fd) : null;
    try {
      const note = await fn(fd);
      if (note) $('actionNote').textContent = note;
      await loadCard();
    } catch (err) {
      if (rollback) rollback();
      $('actionError').textContent = err.message;
    } finally { done(); }
  });
}
const moneyField = (field, opts = {}) => (fd, form) => (Rules.money(Number(fd.get(field)), opts)
  ? null : fieldError(form, field, `Enter an amount of at least $${(opts.min || 5).toFixed(2)}, exact to the cent, then try again.`));
action('usdcForm', 'Making your payment link…', async (fd) => {
  const payload = JSON.stringify({ amountUsd: Number(fd.get('amountUsd')) });
  const idem = idempotencyKey('payment', payload);
  const data = await api(`/api/students/${studentId}/payments`, {
    method: 'POST', headers: { 'Idempotency-Key': idem.key }, body: payload,
  });
  idem.clear();
  renderPayment(data.payment);
  $('paymentBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  return data.note;
}, { validate: (fd, form) => moneyField('amountUsd', { min: (serverState.student && serverState.student.minLoadUsd) || 5 })(fd, form) });
action('topupForm', 'Adding money…', async (fd) => {
  const payload = JSON.stringify({ amountUsd: Number(fd.get('amountUsd')) });
  const idem = idempotencyKey('topup', payload);
  const data = await api(`/api/students/${studentId}/topup`, { method: 'POST', headers: { 'Idempotency-Key': idem.key }, body: payload });
  idem.clear();
  return data.note || 'Money sent. It can take a minute to show.';
}, { validate: (fd, form) => moneyField('amountUsd', { min: (serverState.student && serverState.student.minLoadUsd) || 5 })(fd, form) });
action('limitForm', 'Saving your limit…', async (fd) => {
  await api(`/api/students/${studentId}/limit`, { method: 'POST', body: JSON.stringify({ limitUsd: Number(fd.get('limitUsd')) }) });
  return 'Limit saved.';
}, {
  validate: moneyField('limitUsd'),
  optimistic: (fd) => {
    const prev = $('limitLine').textContent;
    const s = serverState.student;
    if (s) {
      const room = Math.max(0, Number(fd.get('limitUsd')) - s.totalLoadedUsd - (s.reservedUsd || 0));
      $('limitLine').textContent = `$${room.toFixed(2)} left of $${Number(fd.get('limitUsd')).toFixed(2)} (saving…)`;
    }
    return () => { $('limitLine').textContent = prev; };
  },
});
action('simulateForm', 'Testing payment…', async (fd) => {
  const data = await api(`/api/students/${studentId}/simulate-purchase`, {
    method: 'POST',
    body: JSON.stringify({ merchant: fd.get('merchant'), amountUsd: Number(fd.get('amountUsd')), outcome: String(fd.get('outcome') || 'approved') }),
  });
  return data.note || 'Test payment done. The receipt is below.';
}, {
  validate: (fd, form) => (!Rules.name(String(fd.get('merchant') || ''), 60)
    ? fieldError(form, 'merchant', 'Keep the shop name short, then try again.')
    : moneyField('amountUsd', { min: 0.01 })(fd, form)),
});

$('paymentPollBtn').addEventListener('click', async () => {
  $('actionError').textContent = '';
  const done = setBusy($('paymentPollBtn'), 'Checking…');
  try { await pollPayment(); } catch (err) { $('actionError').textContent = err.message; } finally { done(); }
});
$('paymentSimBtn').addEventListener('click', async () => {
  $('actionError').textContent = '';
  const done = setBusy($('paymentSimBtn'), 'Testing…');
  try {
    const data = await api(`/api/students/${studentId}/payments/${uiState.currentPaymentId}/simulate-pay`, { method: 'POST', body: '{}' });
    renderPayment(data.payment);
    $('actionNote').textContent = data.note || '';
    await loadCard();
  } catch (err) { $('actionError').textContent = err.message; } finally { done(); }
});
$('copyAddressBtn').addEventListener('click', () => copyText($('paymentAddress').textContent, $('actionNote')));

// Pause / turn back on: one tap, then confirm in plain words.
$('freezeBtn').addEventListener('click', () => {
  $('freezeConfirmText').textContent = frozen
    ? `Turn ${studentName}'s card back on? They will be able to pay again.`
    : `Pause ${studentName}'s virtual card? They will not be able to pay until you turn it back on.`;
  $('freezeYesBtn').textContent = frozen ? 'Yes, turn it on' : 'Yes, pause it';
  $('freezeConfirm').hidden = false;
  $('freezeYesBtn').focus();
});
$('freezeNoBtn').addEventListener('click', () => { $('freezeConfirm').hidden = true; });
$('freezeYesBtn').addEventListener('click', async () => {
  $('actionError').textContent = '';
  const target = !frozen;
  const done = setBusy($('freezeYesBtn'), frozen ? 'Turning on…' : 'Pausing…');
  // Optimistic: predictable toggle, rolled back cleanly on failure.
  const prevFrozen = frozen;
  frozen = target;
  $('frozenLine').hidden = !target;
  $('freezeBtn').textContent = target ? 'Turn virtual card back on' : 'Pause virtual card';
  try {
    await api(`/api/students/${studentId}/freeze`, {
      method: 'POST', body: JSON.stringify({ frozen: target }),
    });
    $('freezeConfirm').hidden = true;
    $('actionNote').textContent = target ? 'Virtual card paused. You can turn it back on any time.' : 'Virtual card is back on.';
    await loadCard();
  } catch (err) {
    frozen = prevFrozen;
    $('frozenLine').hidden = !prevFrozen;
    $('freezeBtn').textContent = prevFrozen ? 'Turn virtual card back on' : 'Pause virtual card';
    $('actionError').textContent = err.message;
  } finally { done(); }
});

$('rotateStudentBtn').addEventListener('click', async () => {
  const done = setBusy($('rotateStudentBtn'), 'Making a new link…');
  try {
    const data = await api(`/api/students/${studentId}/rotate-tokens`, {
      method: 'POST', body: JSON.stringify({ role: 'student' }),
    });
    $('rotateNote').textContent = `New student link: ${location.origin}${data.studentLink} — send this one. The old link no longer works.`;
  } catch (err) { $('actionError').textContent = err.message; } finally { done(); }
});
$('showCardBtn').addEventListener('click', showCard);
$('hideCardBtn').addEventListener('click', () => {
  $('detailsFields').innerHTML = '';
  $('cardDetails').hidden = true;
  $('showCardBtn').hidden = false;
});
$('refreshCodesBtn').addEventListener('click', async () => {
  const done = setBusy($('refreshCodesBtn'), 'Checking for a code…');
  try { await loadCodes(); } catch (err) { $('codesNote').textContent = err.message; } finally { done(); }
});
$('retryBtn').addEventListener('click', () => loadCard());
$('loadRetryBtn').addEventListener('click', () => loadCard());

async function renderSplit() {
  if (!uiState.links || !studentId) { $('splitBox').hidden = true; return; }
  $('splitBox').hidden = false;
  const [sp, st] = await Promise.all([
    apiWithToken(`/api/students/${studentId}`, uiState.links.sponsorToken),
    apiWithToken(`/api/students/${studentId}`, uiState.links.studentToken),
  ]);
  const last = (d) => { const r = (d.student.receipts || [])[0]; return r ? r.plainLabel : 'No receipts yet'; };
  $('splitSponsor').textContent = `Limit ${money(sp.student.limitUsd)} · loaded ${money(sp.student.totalLoadedUsd)} · room ${money(sp.student.roomUsd)}\nBalance ${money(sp.balanceUsd)}${sp.student.frozen ? ' · PAUSED' : ''}\nLatest: ${last(sp)}`;
  $('splitStudent').textContent = `Balance ${money(st.balanceUsd)} · card •••• ${st.student.last4 || '····'}${st.student.frozen ? ' · PAUSED' : ''}\nLatest: ${last(st)}`;
}
$('viewSponsorBtn').addEventListener('click', async () => {
  if (!uiState.links) return;
  token = uiState.links.sponsorToken;
  history.replaceState(null, '', `/?student=${studentId}&token=${token}`);
  await loadCard();
});
$('viewStudentBtn').addEventListener('click', async () => {
  if (!uiState.links) return;
  token = uiState.links.studentToken;
  history.replaceState(null, '', `/?student=${studentId}&token=${token}`);
  await loadCard();
});
$('walletBtn').addEventListener('click', async () => {
  const done = setBusy($('walletBtn'), 'Opening wallet…');
  try {
    const data = await api(`/api/students/${studentId}/wallet-code`, { method: 'POST', body: '{}' });
    $('walletNote').textContent = data.note || '';
    if (data.available && data.walletLink) {
      const href = safeHref(data.walletLink, ['https']);
      if (href) window.open(href, '_blank', 'noopener');
    }
  } catch (err) { $('walletNote').textContent = err.message; } finally { done(); }
});
$('simActivateBtn').addEventListener('click', async () => {
  const done = setBusy($('simActivateBtn'), 'Switching on…');
  try {
    const data = await api(`/api/students/${studentId}/simulate-activate`, { method: 'POST', body: '{}' });
    $('actionNote').textContent = data.note || '';
    await loadCard();
  } catch (err) { $('actionError').textContent = err.message; } finally { done(); }
});
$('sandboxResetBtn').addEventListener('click', async () => {
  if (!window.confirm('Reset the sandbox to a fresh fake $1,000? Existing test cards may stop working.')) return;
  const done = setBusy($('sandboxResetBtn'), 'Resetting…');
  try {
    const data = await api(`/api/students/${studentId}/sandbox-reset`, { method: 'POST', body: '{}' });
    $('actionNote').textContent = data.note || '';
  } catch (err) { $('actionError').textContent = err.message; } finally { done(); }
});

refreshBadge().then(() => loadCard()).catch((err) => { $('modeBadge').textContent = 'No connection'; $('actionError').textContent = err.message; });
