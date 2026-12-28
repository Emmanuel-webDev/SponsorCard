'use strict';
const { safeCheckoutUrl, safeSolanaUrl } = require('./security');
// Vibed customer payments: the sponsor pays in USDC on Solana and Vibed
// loads the card automatically. No prepaid API balance, no bank transfer.
// Docs: POST /api/v1/payments, GET /api/v1/payments/{id}.
// Status flow: waiting -> paid -> processing -> completed, or a terminal
// failed / expired / underpaid.

const TERMINAL = new Set(['completed', 'failed', 'expired', 'underpaid']);
const PENDING = new Set(['waiting', 'paid', 'processing']);

function isTerminal(status) { return TERMINAL.has(status); }
function isPending(status) { return PENDING.has(status); }

function statusMessage(status) {
  switch (status) {
    case 'waiting': return 'Waiting — send the exact amount from your wallet. This page updates by itself.';
    case 'paid': return 'Paid — your money arrived. Loading the card now.';
    case 'processing': return 'Paid — loading the card. This usually takes about a minute.';
    case 'completed': return 'Loaded — the student virtual card has the money.';
    case 'failed': return 'This load did not finish. Your money is safe in the loading account, not lost. Try again or ask for help.';
    case 'expired': return 'This payment link expired after 24 hours and nothing was paid. Create a new link to try again.';
    case 'underpaid': return 'Not enough was sent, so the card was not loaded. The money went to the loading account. Create a new link and send the exact amount.';
    default: return 'Checking this payment. Wait a moment, then tap Check again.';
  }
}

// Keep only the fields the sponsor needs to pay and we need to track.
function normalizePayment(p) {
  if (!p || !p.id) return null;
  return {
    id: p.id,
    status: p.status || 'waiting',
    purpose: p.purpose || p.type || 'topup',
    cardId: p.card_id || p.cardId || null,
    clientRef: p.client_ref || p.clientRef || null,
    amountUsd: p.amount_usd ?? p.amountUsd ?? null,
    priceUsd: p.price_usd ?? p.priceUsd ?? null,
    feeUsd: p.fee_usd ?? p.feeUsd ?? null,
    payAmount: p.pay_amount ?? p.payAmount ?? null,
    payCurrency: p.pay_currency || p.payCurrency || 'USDC',
    payNetwork: p.pay_network || p.payNetwork || 'solana',
    payAddress: p.pay_address || p.payAddress || null,
    checkoutUrl: safeCheckoutUrl(p.checkout_url || p.checkoutUrl),
    solanaPayUrl: safeSolanaUrl(p.solana_pay_url || p.solanaPayUrl),
    expiresAt: p.expires_at || p.expiresAt || null,
    receivedUsdc: p.received_usdc ?? p.receivedUsdc ?? null,
    error: p.error || null,
    demo: Boolean(p.demo),
  };
}

// Money promised by payment links still in flight counts against the
// sponsor limit, so two open links can never load past it together.
function reservedUsd(payments) {
  return Math.round((payments || [])
    .filter((p) => isPending(p.status))
    .reduce((sum, p) => sum + (Number(p.amountUsd) || 0), 0) * 100) / 100;
}

function receiptForPayment(payment) {
  const p = normalizePayment(payment) || payment;
  const labels = {
    waiting: 'USDC payment link created for sponsor',
    paid: 'Sponsor USDC received on Solana',
    processing: 'Sponsor USDC payment processing',
    completed: 'Sponsor paid in USDC on Solana, card loaded',
    failed: 'USDC payment failed, money in API balance',
    expired: 'USDC payment link expired unpaid',
    underpaid: 'USDC payment underpaid, card not loaded',
  };
  return {
    id: `payment-${p.id}-${p.status}`,
    paymentId: p.id,
    at: new Date().toISOString(),
    kind: 'usdc_payment',
    label: labels[p.status] || `USDC payment ${p.status}`,
    amountUsd: p.status === 'completed' ? Math.abs(p.amountUsd || 0) : 0,
    status: p.status,
    payAmount: p.payAmount,
    payCurrency: p.payCurrency,
    demo: Boolean(p.demo),
  };
}

module.exports = { isTerminal, isPending, statusMessage, normalizePayment, reservedUsd, receiptForPayment };
