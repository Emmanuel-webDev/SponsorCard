'use strict';
// Vibed pricing: NEVER hardcode as truth. GET /api/v1/pricing is public
// (no key needed) and returns exactly what a key is charged. We fetch
// live, cache 5 minutes, and only fall back to last-known numbers —
// always labelled source:'fallback' so UI/docs never present them as
// live. Docs: https://vibed.cards/developers/docs (Prices),
// https://vibed.cards/llms.txt, https://vibed.cards/openapi.json
const PRICING_URL = 'https://vibed.cards/api/v1/pricing';
const CACHE_MS = 5 * 60 * 1000;
// Last-known shape (27 Dec 2026) — fallback only, labelled as such.
const FALLBACK_RAW = {
  currency: 'USD', card_issue_usd: 20.1, topup_fee_percent: 3,
  topup_fixed_fee_usd: 0, topup_min_usd: 9, close_fee_usd: 0,
  online_card: {
    card_issue_usd: 10.05, topup_fee_percent: 3.8,
    topup_fixed_fee_usd: 0.1, topup_min_usd: 5,
  },
};
// Standard-card first top-up minimum (first_topup_min_usd in docs);
// not a pricing-endpoint field, so it lives here as a named rule.
const STANDARD_FIRST_TOPUP_MIN_USD = 10;

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function normalizePricing(raw, source = 'live', fetchedAt = new Date().toISOString()) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const o = r.online_card && typeof r.online_card === 'object' ? r.online_card : {};
  const f = FALLBACK_RAW;
  return {
    source, // 'live' | 'fallback'
    fetchedAt,
    currency: r.currency || 'USD',
    standard: {
      cardIssueUsd: num(r.card_issue_usd, f.card_issue_usd),
      topupFeePercent: num(r.topup_fee_percent, f.topup_fee_percent),
      topupFixedFeeUsd: num(r.topup_fixed_fee_usd, f.topup_fixed_fee_usd),
      topupMinUsd: num(r.topup_min_usd, f.topup_min_usd),
      firstTopupMinUsd: STANDARD_FIRST_TOPUP_MIN_USD,
    },
    online: {
      cardIssueUsd: num(o.card_issue_usd, f.online_card.card_issue_usd),
      topupFeePercent: num(o.topup_fee_percent, f.online_card.topup_fee_percent),
      topupFixedFeeUsd: num(o.topup_fixed_fee_usd, f.online_card.topup_fixed_fee_usd),
      topupMinUsd: num(o.topup_min_usd, f.online_card.topup_min_usd),
      firstTopupMinUsd: num(o.topup_min_usd, f.online_card.topup_min_usd),
    },
    closeFeeUsd: num(r.close_fee_usd, 0),
    // Partner/builder fee is set 0-3% in the Vibed dashboard and added
    // by Vibed on POST /payments (fee_usd in the response). Not ours
    // to set in code; surfaced here so UI can explain it.
    partnerFeeNote: 'Builder fee 0–3% is set in the Vibed dashboard; Vibed adds it on sponsor USDC payments and routes it to builder earnings.',
  };
}
function fallbackPricing() {
  return normalizePricing(FALLBACK_RAW, 'fallback', null);
}
// Minimum load for a card: standard first >= $10, later >= pricing
// topup_min ($9); online >= online topup_min ($5) every time.
function minLoadUsd(pricing, cardType, { firstLoad = false } = {}) {
  const p = pricing || fallbackPricing();
  if (cardType === 'standard') {
    return firstLoad ? p.standard.firstTopupMinUsd : p.standard.topupMinUsd;
  }
  return p.online.topupMinUsd;
}
function hasLoadedBefore(student) {
  const receipts = (student && student.receipts) || [];
  const payments = (student && student.payments) || [];
  return receipts.some((r) => r.kind === 'topup' && r.countedLoaded && r.status !== 'failed')
    || payments.some((p) => ['waiting', 'paid', 'processing', 'completed'].includes(p.status));
}

function createPricingService({ fetchImpl = fetch, url = PRICING_URL, cacheMs = CACHE_MS, timeoutMs = 3000 } = {}) {
  let cache = null; // { pricing, at }
  let inflight = null;
  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`pricing ${res.status}`);
        const raw = await res.json();
        cache = { pricing: normalizePricing(raw, 'live'), at: Date.now() };
      } catch {
        // Keep stale live cache if we have one (labelled by fetchedAt);
        // otherwise fallback, labelled. Never throw into a money path.
        if (!cache) cache = { pricing: fallbackPricing(), at: 0 };
      } finally { inflight = null; }
      return cache.pricing;
    })();
    return inflight;
  }
  return {
    // Awaitable: fresh live pricing, short cache, labelled fallback.
    async get() {
      if (cache && Date.now() - cache.at < cacheMs) return cache.pricing;
      return refresh();
    },
    // Synchronous last-known for validation inside money paths; kicks
    // a background refresh so the next request sees live numbers.
    peek() {
      if (!cache || Date.now() - cache.at >= cacheMs) refresh().catch(() => {});
      return cache ? cache.pricing : fallbackPricing();
    },
  };
}

module.exports = {
  PRICING_URL, FALLBACK_RAW, STANDARD_FIRST_TOPUP_MIN_USD,
  normalizePricing, fallbackPricing, minLoadUsd, hasLoadedBefore,
  createPricingService,
};
