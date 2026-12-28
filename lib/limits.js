'use strict';
// Sponsor limit = the most the sponsor allows loaded onto the card in total.
// Enforced before every top-up, and the card is frozen when recorded
// spending reaches the limit, so a receipt can never quietly run past it.

function round2(n) { return Math.round(n * 100) / 100; }

function checkTopup({ limitUsd, totalLoadedUsd, amountUsd }) {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return { ok: false, reason: 'Enter an amount above $0, then try again.' };
  }
  if (amountUsd < 5) {
    return { ok: false, reason: 'The smallest load is $5. Enter $5 or more, then try again.' };
  }
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
    return { ok: false, reason: 'Set your sponsor limit first, then try again.' };
  }
  const next = round2(totalLoadedUsd + amountUsd);
  if (next > limitUsd) {
    return {
      ok: false,
      reason: `That is over your $${limitUsd.toFixed(2)} limit. You have $${Math.max(0, round2(limitUsd - totalLoadedUsd)).toFixed(2)} left — enter that or less, or raise the limit first.`,
      roomUsd: Math.max(0, round2(limitUsd - totalLoadedUsd)),
    };
  }
  return { ok: true, nextTotalUsd: next, roomUsd: round2(limitUsd - next) };
}

// receipts: [{ amountUsd }] where purchases are negative (Vibed shape)
// or positive spend amounts from webhooks; we normalise by caller.
function totalSpentUsd(receipts) {
  return round2(receipts
    .filter((r) => r.kind === 'purchase' && r.status !== 'declined')
    .reduce((sum, r) => sum + Math.abs(r.amountUsd || 0), 0));
}

function shouldFreeze({ limitUsd, receipts }) {
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) return false;
  return totalSpentUsd(receipts) >= limitUsd;
}

module.exports = { checkTopup, totalSpentUsd, shouldFreeze, round2 };
