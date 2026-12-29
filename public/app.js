'use strict';
const $ = (id) => document.getElementById(id);
const money = (n) => (n === null || n === undefined ? '$0.00' : `$${Number(n).toFixed(2)}`);
const params = new URLSearchParams(location.search);
let studentId = params.get('student');
let token = params.get('token');
let mode = 'demo';
let serverMode = 'demo';
let demoEnabled = true;

// Server state (single source of truth, replaced wholesale on revalidate)
// vs UI state (timers, open payment, in-flight flags, wizard step) kept apart.
const serverState = { student: null, balanceUsd: null, balanceStale: false, transactions: [], updatedAt: null };
const uiState = {
  currentPaymentId: null,
  paymentTimer: null,
  activationTimer: null,
  refreshing: false,
  links: null,
  pricing: null,
  createStep: 1,
  pendingSponsorData: null,
};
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
  phone(v) {
    return /^\+[1-9]\d{7,14}$/.test(String(v || '').trim());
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

// Hash routing between #home, #create, and private ?student=&token= screens.
function syncRoute() {
  const home = $('homeView');
  const create = $('createView');
  const card = $('cardPanel');
  const navCta = $('navCreateBtn');
  if (studentId && token) {
    home.hidden = true;
    create.hidden = true;
    card.hidden = false;
    if (navCta) navCta.hidden = true;
    return;
  }
  card.hidden = true;
  if (navCta) navCta.hidden = false;
  updateModeBadge(serverMode);
  const route = location.hash === '#create' ? 'create' : 'home';
  home.hidden = route !== 'home';
  create.hidden = route !== 'create';
  if (route === 'create') {
    setCreateStep(uiState.createStep);
    updateMoneySummary();
  }
}
window.addEventListener('hashchange', syncRoute);

function renderReceipts(el, items, emptyText) {
  el.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'fieldHelp';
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
    when.textContent = [whenText(r.at || r.date), r.plainStatus || ''].filter(Boolean).join(', ');
    left.appendChild(when);
    const amt = document.createElement('div');
    const v = r.amountUsd ?? r.amount_usd ?? 0;
    amt.className = 'amt' + (r.status === 'declined' ? ' declined' : v > 0 ? ' credit' : '');
    amt.textContent = v ? `${v > 0 ? '+' : '−'}${money(Math.abs(v))}` : '';
    li.append(left, amt);
    el.appendChild(li);
  }
}

function renderTrace(items) {
  const el = $('trace');
  el.textContent = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.textContent = 'No trace yet. Load money or open the demo and each under-the-hood step appears here.';
    el.appendChild(li);
    return;
  }
  for (const t of items) {
    const li = document.createElement('li');
    const head = document.createElement('strong');
    head.textContent = t.label;
    const detail = document.createElement('span');
    detail.textContent = t.detail || '';
    li.append(head, detail);
    el.appendChild(li);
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
  if (s.serverMode) serverMode = s.serverMode;
  updateModeBadge(mode);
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
  $('roleLine').textContent = role === 'sponsor'
    ? 'Add money, set your limit, and see every receipt here. No sign-up needed.'
    : `Your sponsor ${s.sponsorName} put money on this virtual card for online payments. Tap Show virtual card when you are ready to pay.`;
  $('balance').textContent = data.balanceUsd === null || data.balanceUsd === undefined ? 'Unavailable' : money(data.balanceUsd);
  const switchingOn = s.cardStatus === 'switching_on' || s.activationPending;
  $('frozenLine').hidden = !frozen && !switchingOn && s.cardStatus !== 'failed';
  $('frozenLine').textContent = s.cardStatus === 'failed' ? 'Virtual card failed'
    : switchingOn ? 'Switching on'
      : 'Virtual card paused';
  if (switchingOn) {
    $('roleLine').textContent = role === 'sponsor'
      ? 'The virtual card is switching on. It usually takes a few minutes and this page updates by itself.'
      : 'Your virtual card is switching on. It usually takes a few minutes. This page updates by itself.';
  }
  $('last4').textContent = s.last4 || '····';
  if ($('activeMetalCard')) $('activeMetalCard').classList.toggle('isPaused', Boolean(frozen || s.cardStatus === 'failed'));
  $('cardStudent').textContent = s.studentName;
  $('cardSponsor').textContent = role === 'sponsor' ? `Limit ${money(s.limitUsd)}` : `From ${s.sponsorName}`;
  $('sponsorTools').hidden = role !== 'sponsor';
  $('studentTools').hidden = role !== 'student';
  if (role === 'sponsor') {
    $('limitLine').textContent = s.limitRoomText || '';
    const ratio = s.limitUsd > 0 ? Math.min(1, Math.max(0, (s.totalLoadedUsd + (s.reservedUsd || 0)) / s.limitUsd)) : 0;
    $('limitBar').style.transform = `scaleX(${ratio.toFixed(4)})`;
    $('freezeBtn').textContent = frozen ? 'Turn virtual card back on' : 'Pause virtual card';
    const latest = (s.payments || [])[0];
    if (latest && !uiState.currentPaymentId) renderPayment(latest);
    else if (latest && latest.id === uiState.currentPaymentId) renderPayment(latest);
  }
  const pending = Number(s.pendingTopupUsd || 0);
  $('pendingLine').hidden = pending <= 0;
  if (pending > 0) {
    $('pendingLine').textContent = role === 'student'
      ? `${money(pending)} is on its way and not spendable yet. This page updates by itself.`
      : `${money(pending)} load is processing and not spendable until Vibed confirms it landed.`;
  }
  if (role === 'sponsor' && s.minLoadUsd) {
    $('usdcHint').textContent = `Smallest load for this card: ${money(s.minLoadUsd)}. You pay from your wallet; the card loads by itself when the money lands.`;
    for (const f of ['usdcForm', 'topupForm']) {
      const input = $(f).elements.amountUsd;
      if (input) input.min = String(s.minLoadUsd);
    }
  }
  const walletBtn = $('walletBtn');
  walletBtn.hidden = role !== 'student' || s.cardType !== 'standard';
  walletBtn.disabled = switchingOn;
  walletBtn.textContent = switchingOn ? 'Activating card (~2 min)…' : 'Add to phone wallet';
  $('walletNote').hidden = walletBtn.hidden;
  $('showCardBtn').disabled = switchingOn;
  $('showCardBtn').textContent = switchingOn ? 'Activating card (~2 min)…' : 'Show virtual card';
  $('simulateBox').hidden = mode === 'live' || role !== 'sponsor';
  const blockDemoReset = mode === 'demo' && serverMode !== 'demo';
  if ($('sandboxResetBtn')) $('sandboxResetBtn').hidden = blockDemoReset;
  if ($('sandboxResetWarn')) $('sandboxResetWarn').hidden = blockDemoReset;
  renderSplit().catch(() => {});
  $('txBox').hidden = role !== 'sponsor';
  $('traceBox').hidden = role !== 'sponsor';
  if (role === 'sponsor') renderTrace(s.trace || []);
  renderReceipts($('receipts'), s.receipts || [],
    role === 'sponsor' ? 'No receipts yet. Add money and the first receipt will show here.'
      : 'Nothing yet. When money is added or you pay, it will show here.');
  renderReceipts($('transactions'), data.transactions || [], 'No card activity yet. Add money or make a payment and it will show here.');
  $('updatedLine').textContent = serverState.balanceStale
    ? 'Balance may be out of date because the card service did not answer. This page keeps checking by itself.'
    : `Updated ${serverState.updatedAt.toLocaleTimeString()}. This page refreshes by itself.`;
  clearTimeout(uiState.activationTimer);
  if (switchingOn) {
    uiState.activationTimer = setTimeout(() => loadCard({ background: true }), 10000);
  }
}

async function loadCard({ background = false } = {}) {
  if (!studentId || !token || uiState.refreshing) return;
  uiState.refreshing = true;
  syncRoute();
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
      $('updatedLine').textContent = 'No connection right now, showing the last update. This page keeps checking by itself.';
      $('retryBtn').hidden = false;
    } else {
      $('skeleton').hidden = true;
      $('loadingLine').hidden = true;
      $('cardBody').hidden = true;
      $('loadError').hidden = false;
      $('loadErrorText').textContent = err.message;
    }
  } finally { uiState.refreshing = false; }
}

setInterval(() => { if (!document.hidden) loadCard({ background: true }); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCard({ background: true }); });
window.addEventListener('online', () => loadCard({ background: true }));
window.addEventListener('offline', () => {
  if (serverState.student) $('updatedLine').textContent = 'You are offline, showing the last update. This page will refresh when you are back online.';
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
    ? ` Includes builder fee ${money(payment.feeUsd)} (0 to 3%, set in the Vibed dashboard).` : '';
  $('paymentAmounts').textContent = payment.demo
    ? `Demo only: the card would get ${money(payment.amountUsd)}.${feeText} Do not send money to this address.`
    : `The card gets ${money(payment.amountUsd)}. Send exactly ${payment.payAmount} ${payment.payCurrency || 'USDC'}.${feeText}`;
  const links = $('paymentLinks');
  links.innerHTML = '';
  if (payment.checkoutUrl && !TERMINAL.includes(payment.status)) {
    const a = document.createElement('a');
    a.href = safeHref(payment.checkoutUrl, ['vibed']) || '#'; a.target = '_blank'; a.rel = 'noopener';
    a.className = 'linkBtn primary';
    a.textContent = 'Pay now';
    links.appendChild(a);
  }
  if (payment.solanaPayUrl && !payment.demo && !TERMINAL.includes(payment.status)) {
    const a = document.createElement('a');
    a.href = safeHref(payment.solanaPayUrl, ['solana']) || '#';
    a.className = 'linkBtn secondary';
    a.textContent = 'Open my wallet app';
    links.appendChild(a);
  }
  if (payment.demo && !TERMINAL.includes(payment.status)) {
    links.textContent = 'Demo mode: there is no real payment page. Use the test button below.';
  }
  $('paymentAddress').textContent = payment.payAddress || '';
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
  btn.className = 'btnSecondary btnSmall';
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
      a.className = 'linkBtn primary';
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
    btn.className = 'btnSecondary btnSmall';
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
    li.className = 'fieldHelp';
    li.textContent = 'No code right now.';
    list.appendChild(li);
  }
  $('codesNote').textContent = data.note || '';
}

async function loadPricing() {
  const { pricing } = await api('/api/pricing');
  uiState.pricing = pricing;
  const o = pricing.online; const st = pricing.standard;
  const src = pricing.source === 'live' ? 'Live Vibed prices' : 'Last-known Vibed prices (live check failed, verify before paying)';
  $('pricingLine').textContent = `${src}: online card ${money(o.cardIssueUsd)} once, load fee ${o.topupFeePercent}% + ${money(o.topupFixedFeeUsd)}, smallest load ${money(o.topupMinUsd)}. `
    + `Standard card ${money(st.cardIssueUsd)} once, load fee ${st.topupFeePercent}% + ${money(st.topupFixedFeeUsd)}, first load at least ${money(st.firstTopupMinUsd)}, later loads at least ${money(st.topupMinUsd)}. No monthly fee.`;
}

function updateModeBadge(m) {
  $('modeBadge').textContent = m === 'sandbox' ? 'Sandbox mode'
    : m === 'live' ? 'Live mode' : 'Demo mode';
}

function setLandingPath(which) {
  const isDemo = which === 'demo' && demoEnabled;
  if ($('tabDemo')) $('tabDemo').setAttribute('aria-selected', String(isDemo));
  if ($('tabSandbox')) $('tabSandbox').setAttribute('aria-selected', String(!isDemo));
  if ($('panelDemo')) $('panelDemo').hidden = !isDemo;
  if ($('panelSandbox')) $('panelSandbox').hidden = isDemo;
}

if ($('tabDemo')) $('tabDemo').addEventListener('click', () => setLandingPath('demo'));
if ($('tabSandbox')) $('tabSandbox').addEventListener('click', () => setLandingPath('sandbox'));
if ($('copyJudgeCodeBtn')) {
  $('copyJudgeCodeBtn').addEventListener('click', async () => {
    const code = $('judgeInviteCode') ? $('judgeInviteCode').textContent.trim() : '';
    if (!code) return;
    await copyText(code, $('copyJudgeCodeNote'));
    const btn = $('copyJudgeCodeBtn');
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy code'; }, 2000);
  });
}

async function refreshBadge() {
  try {
    const h = await api('/api/health');
    serverMode = h.mode;
    demoEnabled = h.demoEnabled !== undefined ? Boolean(h.demoEnabled) : h.mode !== 'live';
    if (!studentId || !token) updateModeBadge(serverMode);
    if ($('landingModeToggle')) $('landingModeToggle').hidden = !demoEnabled;
    if ($('tabSandbox')) {
      $('tabSandbox').textContent = serverMode === 'sandbox' ? 'Judge sandbox' : 'Create a card';
    }
    const codeText = $('judgeInviteCode') ? $('judgeInviteCode').textContent.trim() : '';
    if ($('judgeCodeBox')) {
      $('judgeCodeBox').hidden = !(serverMode === 'sandbox' && codeText && codeText !== '__SANDBOX_JUDGE_CODE__');
    }
    if ($('heroCreateBtn')) {
      $('heroCreateBtn').textContent = serverMode === 'sandbox' ? 'Create a sandbox card' : 'Create a student card';
      $('heroCreateBtn').className = serverMode === 'live' ? 'btnPrimary' : 'btnSecondary';
    }
    if ($('sandboxExplain')) {
      $('sandboxExplain').textContent = serverMode === 'sandbox'
        ? 'For judges: real Vibed test cards with fake money. Requires the judge invite code below.'
        : serverMode === 'live'
          ? 'Create a live student virtual card. Requires an invite code.'
          : 'Create your own custom demo card with a limit and initial load.';
    }
    setLandingPath(demoEnabled ? 'demo' : 'sandbox');
    loadPricing().catch(() => {});
  } catch { $('modeBadge').textContent = 'Offline'; }
}

// 3-step registration wizard (#create)
function selectedCardType() {
  const checked = $('createForm').querySelector('input[name="cardType"]:checked');
  return checked ? checked.value : 'online';
}
function setFieldMessage(fieldName, message) {
  const el = $('createForm').querySelector(`[data-error-for="${fieldName}"]`);
  const input = $('createForm').elements[fieldName];
  if (el) el.textContent = message || '';
  if (input && input.setAttribute) {
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}
function validateField(name) {
  const form = $('createForm');
  const val = form.elements[name] ? form.elements[name].value : '';
  const type = selectedCardType();
  if (name === 'sponsorName') {
    const msg = Rules.name(val) ? '' : 'Add your name (up to 80 characters).';
    setFieldMessage(name, msg); return !msg;
  }
  if (name === 'studentName') {
    const msg = Rules.name(val) ? '' : 'Add the student name (up to 80 characters).';
    setFieldMessage(name, msg); return !msg;
  }
  if (name === 'studentEmail') {
    const msg = Rules.email(val) ? '' : 'That email does not look right. Fix it or leave it blank.';
    setFieldMessage(name, msg); return !msg;
  }
  if (name === 'studentPhone') {
    if (type !== 'standard') { setFieldMessage(name, ''); return true; }
    const msg = Rules.phone(val) ? '' : 'Use the full mobile number with country code, like +2348012345678.';
    setFieldMessage(name, msg); return !msg;
  }
  if (name === 'limitUsd') {
    const n = Number(val);
    const msg = Rules.money(n) ? '' : 'Set a limit between $5 and $10,000, exact to the cent.';
    setFieldMessage(name, msg); return !msg;
  }
  if (name === 'initialTopupUsd') {
    const n = Number(val || 0);
    const lim = Number(form.elements.limitUsd.value || 0);
    let msg = '';
    if (type === 'standard') {
      if (!Rules.money(n, { min: 10 })) msg = 'Standard virtual cards need a first load of at least $10.00.';
    } else if (n !== 0 && !Rules.money(n)) {
      msg = 'Enter $0, or an amount between $5 and $10,000, exact to the cent.';
    }
    if (!msg && lim > 0 && n > lim) msg = 'First load cannot be higher than your sponsor limit.';
    setFieldMessage(name, msg); return !msg;
  }
  return true;
}

function updateMoneySummary() {
  const form = $('createForm');
  if (!form) return;
  const lim = Number(form.elements.limitUsd.value || 0);
  const init = Number(form.elements.initialTopupUsd.value || 0);
  const room = Math.max(0, Math.round((lim - init) * 100) / 100);
  $('moneySummary').textContent = `Limit ${money(lim)}, loading ${money(init)} now, ${money(room)} room left`;
  const type = selectedCardType();
  $('initialLoadHelp').textContent = type === 'standard'
    ? 'Standard virtual cards require a first load of at least $10.00 to switch on.'
    : 'Enter $0 to load later with USDC, or $5 or more now.';
}

function setCreateStep(step) {
  uiState.createStep = Math.max(1, Math.min(3, step));
  for (const el of $('createForm').querySelectorAll('[data-form-step]')) {
    el.hidden = Number(el.dataset.formStep) !== uiState.createStep;
  }
  for (const li of $('createStepper').querySelectorAll('li[data-step]')) {
    const n = Number(li.dataset.step);
    li.classList.toggle('done', n < uiState.createStep);
    if (n === uiState.createStep) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  }
  const phoneWrap = $('phoneFieldWrap');
  if (phoneWrap) phoneWrap.hidden = selectedCardType() !== 'standard';
  updateMoneySummary();
}

function validateStep(step) {
  if (step === 1) {
    const a = validateField('sponsorName');
    const b = validateField('studentName');
    const c = validateField('studentEmail');
    return a && b && c;
  }
  if (step === 2) return validateField('studentPhone');
  if (step === 3) {
    const a = validateField('limitUsd');
    const b = validateField('initialTopupUsd');
    return a && b;
  }
  return true;
}

for (const name of ['sponsorName', 'studentName', 'studentEmail', 'studentPhone', 'limitUsd', 'initialTopupUsd']) {
  const input = $('createForm').elements[name];
  if (input) {
    input.addEventListener('input', () => {
      validateField(name);
      if (name === 'limitUsd' || name === 'initialTopupUsd') updateMoneySummary();
    });
    input.addEventListener('blur', () => validateField(name));
  }
}
for (const radio of $('createForm').querySelectorAll('input[name="cardType"]')) {
  radio.addEventListener('change', () => {
    const isStd = selectedCardType() === 'standard';
    $('phoneFieldWrap').hidden = !isStd;
    if (isStd && Number($('initialTopupUsdInput').value || 0) < 10) {
      $('initialTopupUsdInput').value = '10';
    }
    validateField('studentPhone');
    updateMoneySummary();
  });
}
$('step1NextBtn').addEventListener('click', () => { if (validateStep(1)) setCreateStep(2); });
$('step2BackBtn').addEventListener('click', () => setCreateStep(1));
$('step2NextBtn').addEventListener('click', () => { if (validateStep(2)) setCreateStep(3); });
$('step3BackBtn').addEventListener('click', () => setCreateStep(2));
for (const btn of $('createStepper').querySelectorAll('[data-goto-step]')) {
  btn.addEventListener('click', () => {
    const target = Number(btn.dataset.gotoStep);
    if (target < uiState.createStep || validateStep(uiState.createStep)) setCreateStep(target);
  });
}

function storeSessionLinks(data) {
  const inline = $('studentLinkInline');
  const fullStudentUrl = location.origin + data.studentLink;
  inline.textContent = `${location.origin}/?student=${data.student.id}&token=••••••`;
  $('studentLinkBox').hidden = false;
  $('copyStudentLinkInline').onclick = () => copyText(fullStudentUrl, $('copyStudentNote'));
  uiState.links = {
    sponsorToken: new URL(data.sponsorLink, location.origin).searchParams.get('token'),
    studentToken: new URL(data.studentLink, location.origin).searchParams.get('token'),
  };
}

async function openSponsorScreen(data) {
  storeSessionLinks(data);
  studentId = data.student.id;
  token = uiState.links.sponsorToken;
  history.replaceState(null, '', data.sponsorLink);
  await loadCard();
  window.scrollTo({ top: 0 });
}

$('demoSeedBtn').addEventListener('click', async () => {
  $('demoSeedError').textContent = '';
  const done = setBusy($('demoSeedBtn'), 'Opening the demo…');
  try {
    const data = await api('/api/demo/seed', { method: 'POST', body: '{}' });
    $('demoSeedNote').textContent = data.note || '';
    await openSponsorScreen(data);
  } catch (err) { $('demoSeedError').textContent = err.message; } finally { done(); }
});

$('createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('createError').textContent = '';
  if (!validateStep(1)) { setCreateStep(1); return; }
  if (!validateStep(2)) { setCreateStep(2); return; }
  if (!validateStep(3)) { setCreateStep(3); return; }

  const done = setBusy($('createBtn'), 'Creating the card…');
  const fd = new FormData(e.target);
  const payload = JSON.stringify({
    sponsorName: fd.get('sponsorName'),
    studentName: fd.get('studentName'),
    studentEmail: fd.get('studentEmail'),
    limitUsd: Number(fd.get('limitUsd')),
    initialTopupUsd: Number(fd.get('initialTopupUsd') || 0),
    cardType: selectedCardType(),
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
    uiState.pendingSponsorData = data;
    storeSessionLinks(data);
    for (const [id, link] of [['sponsorLink', data.sponsorLink], ['studentLink', data.studentLink]]) {
      const a = $(id);
      a.href = safeHref(link, ['self']) || '#';
      a.textContent = location.origin + link;
    }
    $('copySponsorLink').onclick = () => copyText(location.origin + data.sponsorLink, $('copyNote'));
    $('copyStudentLink').onclick = () => copyText(location.origin + data.studentLink, $('copyNote'));
    $('createForm').hidden = true;
    $('createStepper').hidden = true;
    $('links').hidden = false;
  } catch (err) {
    $('createError').textContent = err.message;
  } finally { done(); }
});

$('openSponsorNowBtn').addEventListener('click', async () => {
  if (!uiState.pendingSponsorData) return;
  await openSponsorScreen(uiState.pendingSponsorData);
});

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
    $('rotateNote').textContent = `New student link: ${location.origin}${data.studentLink}. The old link no longer works.`;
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
  $('splitSponsor').textContent = `Limit ${money(sp.student.limitUsd)}, loaded ${money(sp.student.totalLoadedUsd)}, room ${money(sp.student.roomUsd)}\nBalance ${money(sp.balanceUsd)}${sp.student.frozen ? ' (paused)' : ''}\nLatest: ${last(sp)}`;
  $('splitStudent').textContent = `Balance ${money(st.balanceUsd)}, card ending ${st.student.last4 || '····'}${st.student.frozen ? ' (paused)' : ''}\nLatest: ${last(st)}`;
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

// Brushed-metal card tilt + specular light sheen (respects reduced motion)
// and card finish picker (obsidian default, titanium, emerald, champagne).
function initMetalCards() {
  const FINISHES = ['obsidian', 'titanium', 'emerald', 'champagne'];
  let saved = 'obsidian';
  try {
    const v = localStorage.getItem('sponsorcard_finish');
    if (FINISHES.includes(v)) saved = v;
  } catch { /* storage blocked */ }

  function applyFinish(name) {
    if (!FINISHES.includes(name)) return;
    for (const card of document.querySelectorAll('.metalCard')) card.dataset.finish = name;
    for (const btn of document.querySelectorAll('[data-finish-choice]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.finishChoice === name));
    }
    try { localStorage.setItem('sponsorcard_finish', name); } catch { /* ignore */ }
  }
  applyFinish(saved);

  for (const btn of document.querySelectorAll('[data-finish-choice]')) {
    btn.addEventListener('click', () => applyFinish(btn.dataset.finishChoice));
  }

  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) return;
  for (const card of document.querySelectorAll('[data-tilt]')) {
    const move = (clientX, clientY) => {
      const rect = card.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      card.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
      card.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
      card.style.setProperty('--rx', `${((0.5 - y) * 9).toFixed(2)}deg`);
      card.style.setProperty('--ry', `${((x - 0.5) * 11).toFixed(2)}deg`);
    };
    const reset = () => {
      card.style.setProperty('--mx', '28%');
      card.style.setProperty('--my', '22%');
      card.style.setProperty('--rx', '0deg');
      card.style.setProperty('--ry', '0deg');
    };
    card.addEventListener('pointermove', (e) => move(e.clientX, e.clientY));
    card.addEventListener('pointerleave', reset);
    card.addEventListener('pointercancel', reset);
  }
}
initMetalCards();
syncRoute();

refreshBadge().then(() => loadCard()).catch((err) => { $('modeBadge').textContent = 'Offline'; $('actionError').textContent = err.message; });
