'use strict';
// activation_pending gap: a standard Vibed card needs a first top-up
// of at least $10, then switches on a few minutes later. There is NO
// webhook for switch-on, so the backend polls GET /cards/{id} every
// 30-60s until activation_pending clears. If it has not switched on
// within 10 minutes Vibed auto-cancels, refunds, and sends
// card.failed — the poller also gives up at the deadline so local
// state can fail the card and release the sponsor's reserved limit
// even if that webhook is lost. Online cards skip all of this.

const DEFAULT_INTERVAL_MS = 30000; // poll every 30s (docs: 30-60s)
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // Vibed 10-minute cancel

// Pure, injectable poller. getCard() -> Vibed card object.
// Resolves { outcome: 'active'|'failed'|'timeout', card, polls }.
// Never rejects for a card-service error: a failed poll is retried
// with backoff until the deadline, then reported as timeout.
async function pollActivation({
  getCard,
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }),
  now = Date.now,
  onPoll = null,
} = {}) {
  if (typeof getCard !== 'function') throw new Error('pollActivation needs getCard()');
  const started = now();
  let polls = 0;
  let delay = intervalMs;
  for (;;) {
    let card = null;
    try {
      card = await getCard();
    } catch {
      card = null; // busy/unreachable: back off and poll again
    }
    polls += 1;
    if (onPoll) onPoll({ polls, card });
    if (card && card.status === 'failed') return { outcome: 'failed', card, polls };
    if (card && !card.activation_pending) return { outcome: 'active', card, polls };
    const elapsed = now() - started;
    if (elapsed >= timeoutMs) return { outcome: 'timeout', card, polls };
    await sleep(Math.min(delay, Math.max(0, timeoutMs - elapsed)));
    delay = Math.min(delay * 1.5, 60000); // 30s -> 45s -> 60s cap
  }
}

module.exports = { pollActivation, DEFAULT_INTERVAL_MS, DEFAULT_TIMEOUT_MS };
