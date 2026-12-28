# SponsorCard — 2-minute demo script

Vibed does **not** require a demo video (live link is the only
required field). This script is for the X thread, the submission
note, and a backup recording if the live link or API fails during
judging. Scripted before polish so we only build what appears on
screen. No intro fluff — start with the hook. Plan: `PLAN.md`.

Hook, said and shown identically everywhere:
**Sponsor abroad loads dollars. Nigerian student spends them.
Sponsor sees every receipt.**

## Script (2:00 total)

| Time | Beat | On screen | Say |
|---|---|---|---|
| 0:00–0:20 | Painful hook | Landing page, hero + hook line | "A Nigerian student gets into an online course. The payment page wants a dollar card. Her local card is declined. Her aunty in Houston wants to pay, but a wire takes days, costs fees, and she never sees what it bought." |
| 0:20–0:35 | Solution | Tap **Open the ready-made demo**, sponsor screen lands populated | "Sponsor abroad loads dollars. Nigerian student spends them. Sponsor sees every receipt. No sign-up — watch. Aunty set a $100 limit, $70 loaded, $55 balance, $30 left." |
| 0:35–1:35 | Live walkthrough | Receipts → Load with USDC $20 → Waiting→Paid→Loaded → blocked $50 load → split view + student view | "This load is the edge: she pays USDC on Solana to a one-time Vibed payment link. No bank transfer, no prepaid balance — when the USDC lands, Vibed loads the card itself. Try to break the limit: blocked before the payment is even created, room shown. Judge split view: sponsor and student on one screen. Student side: balance big, Show virtual card, one-tap copy, payment codes. No crypto, no wallet. Demo Controls simulate the buy, then pause and simulate again — declined. Every load, purchase and decline lands in the sponsor receipts; spend to the limit and the card pauses itself." |
| 1:35–1:50 | Under the hood | README architecture / 3-box: Sponsor USDC → Vibed Cards API → student virtual card + receipts | "Hardest part was the limit under race conditions: parallel payment links and webhook-plus-poll retries must never overshoot or double-count. Reservations are recorded before any Vibed call, under a per-student lock, with idempotency keys and forward-only payment states." |
| 1:50–2:00 | Punchline | Live URL + vote ask on screen | "SponsorCard turns a days-long wire into a wallet payment and a card that pays online. Live at the link below — try it, and vote." |

Amounts must match the seeded demo: $100 limit / $70 loaded /
$55 balance / $30 room / $15 course paid. Say "demo / sandbox,
no real money" out loud when it is. In sandbox the load step uses
simulate-pay; live wallet only if pre-funded and rehearsed.

## Transcript narration — say the tech out loud

Recordings are transcribed and sampled, so narrate actions and name
endpoints and edge cases explicitly. Do not say "as you can see, it
works." Use these lines over the walkthrough, in order:

1. "I click Open the ready-made demo. No signup. This is demo mode,
   a labelled mock card, no real money. The sponsor limit is 100
   dollars, 70 loaded, 55 balance, 30 dollars of room left."
2. "The sponsor loads 20 dollars. SponsorCard calls Vibed
   POST /api/v1/payments with type topup and the card id. Before
   that call, our server reserves 20 dollars against the sponsor
   limit under a per-student lock, so parallel payment links cannot
   race past the cap."
3. "Vibed returns a checkout URL, a Solana Pay URL, an exact USDC
   amount and a one-time address. The sponsor pays USDC on Solana.
   No bank transfer. No prepaid builder balance."
4. "Payment state moves waiting, paid, processing, completed. The
   webhook handler verifies the X-Vibed-Signature HMAC-SHA256 of
   the raw body, claims the event id before mutating state, and
   counts the load exactly once even if polling reports it too."
5. "Now I try to load 50 dollars past the limit. Blocked before any
   Vibed call, with the 30 dollars of room shown. That is the
   atomic limit reservation guardrail."
6. "Student view: balance, Show virtual card, payment codes. The
   card.otp webhook routes 3-D Secure codes to the student only.
   The sponsor token cannot reveal the card number or the codes."
7. "Demo Controls simulate a student purchase. The
   card.transaction webhook becomes a sponsor receipt. Then the
   sponsor freezes the card with POST /cards/{id}/freeze, and the
   next simulated purchase declines."
8. "Edge cases handled in code and tests: payment underpaid and
   expired roll back the reservation; standard cards poll through
   activation_pending because there is no switch-on webhook;
   top-up 202 processing stays pending until topup.completed;
   forged webhooks are rejected. 70 of 70 tests pass."
9. "Known limitation, stated plainly: Nigerian cardholder use is
   unconfirmed with Vibed, so we promise online dollar payments
   only. Storage is a JSON file for the hackathon; Postgres and
   sponsor accounts are the real-money step."

## Recording rules

- **Never live-code or debug on camera.** If an API takes 10
  seconds, cut the dead air or use the seeded demo state — the
  demo seed exists so the walkthrough never waits on a network.
- **Zoom browser to 125–150%**, mobile-width window. Judges watch
  on split screens and phones; tiny text looks cluttered.
- Fresh browser profile, notifications off, no private
  links/tokens/keys visible except demo links.
- Health badge checked first (`/api/health` ok, correct mode);
  warm the Render link before recording/posting (free tier spins
  down, first load is slow).
- One clean take saved locally + uploaded unlisted as backup.
  Record Jan 5–6, before freeze ends, while everything works.
- X thread: hook post, problem post, walkthrough clip, live link
  + vote ask, honest-limits post. Pin the live link.

## Novelty question — prep answers

Judges will ask how the core 20% works. Answer without slides:

- **"Isn't this just a card API wrapper?"** No: the load path is
  Vibed customer payments — sponsor pays USDC on Solana to a
  one-time checkout/Solana Pay link and Vibed auto-loads the card.
  Generic issuers need bank wires or prepaid balances. Our layer
  is what Vibed doesn't do: sponsor limit + plain-words receipts.
- **"How does the limit hold?"** Committed = loaded + open
  payments + pending reservations, checked under a per-student
  lock before any Vibed call; reservations recorded synchronously,
  so parallel links can't sneak past together. Attack-tested:
  20 parallel loads vs $100 stopped at exactly $100.
- **"What if the webhook and polling both fire?"** Exactly-once:
  dedupe by event/payment id, forward-only state machine
  (waiting→paid→processing→completed/failed/expired/underpaid,
  terminal final), totals derived from the ledger, not stored.
- **"Can a Nigerian student actually spend?"** Honest: online
  dollar payments are the promise; Nigerian cardholder rules are
  unconfirmed with Vibed, no local/Apple/Google Pay claim. Said
  first in README and submission note.
- **"Why no token?"** Mint is optional at submit; a token adds
  nothing to a sponsor paying school fees and brings launch cost
  plus reputation risk. We compete on Cards + Bring users to
  Solana: every sponsor is a new Solana payer, every student a
  new card user who never touches crypto.
- **"What breaks at scale?"** JSON store is single-instance;
  Postgres with transactions + sponsor accounts is the real-money
  step. Invite code gates card creation in sandbox/live today.

## Freeze + backup plan

- **Feature freeze: Jan 6** (Hour-40 equivalent, day before
  Jan 7 end-of-day-UTC close). After freeze: copy fixes and
  proof-table updates only. No rewrites after Jan 1 (halfway).
- Rehearse 3× with a timer on Jan 7; final submission check
  ≥60 minutes before close.
- If live link is down during judging: backup recording + repo
  README 30-second flow + `npm start` local demo (zero
  dependencies, no key).
- If Vibed API/sandbox fails: demo mode is the fallback — same
  screens, mock card, labelled. Never present demo as sandbox.

## Numbers to capture for proof (real runs only)

Sandbox run: card last4, payment id, pay amount, status timeline,
balance before/after, 5× core-flow reliability. Testers: 2–3
sponsor/student pairs, one-line quote each, with permission.
Votes: count + date at each X post.

## Staging the depth in 90 seconds

90s filters scope/clarity, not depth. During walkthrough, point at
**Under the hood — live trace** on the sponsor screen: limit check
passed/blocked, reservation held, Vibed payment created, state
waiting->paid->processing->completed, webhook signature verified,
exactly-once auto-load, freeze-at-limit armed. Novelty answer:
"Parallel loads reserve atomically under a per-student lock;
webhook and poll share one state-machine update, so money counts
exactly once; terminal states never regress."
