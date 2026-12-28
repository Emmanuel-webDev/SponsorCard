# SponsorCard — submission note (draft, paste-ready)

## Short note for the Vibed submission form

Sponsor abroad loads dollars. Nigerian student spends them. Sponsor sees
every receipt.

SponsorCard gives a Nigerian student a virtual card for online dollar
payments — courses, exams, school tools — funded by a sponsor abroad.
The sponsor sets a total limit and sees every load, purchase and decline
as a receipt. The student never touches crypto.

The Vibed-only edge: the sponsor loads the virtual card by sending USDC
on Solana to a one-time Vibed payment link (`POST /payments`). No bank
transfer, no prepaid balance to fund first. When the USDC lands, Vibed
loads the card automatically and the receipt lands with the sponsor.
Other card issuers make the builder pre-fund by bank wire; this flow
only works because Vibed is crypto-native.

Built on the Vibed white-label Cards API: online virtual card issuing,
USDC customer payments, top-ups, freeze at the sponsor limit, signed
webhooks into a receipt feed, student-only card reveal and payment
codes. Sponsor limit is enforced before every load, including money
promised by still-open payment links, so parallel loads cannot pass it.

Honest state: the live link currently runs in demo mode (mock virtual
card, clearly labelled, no real money) so anyone can try the full flow
in 30 seconds with no signup. The same code switches to the real Vibed
sandbox with a test key, and to live with a live key. Nigerian
cardholder use is not yet confirmed with Vibed, so we promise online
dollar payments only, nothing local.

No token mint: the rules make the mint optional at submit, and a token
adds nothing to a sponsor paying school fees in USDC. We would rather
win on real users and product.

## Proof

Real runs only; filled in as they happen, nothing invented.

| Run | What happened | Result |
|---|---|---|
| Demo flow end to end | Create virtual card, load, USDC payment link, simulated pay, student pays, receipts | Works locally & on demo deploy, demo-labelled |
| Sponsor loads via USDC payment link (Vibed sandbox, 28 Dec 2026) | 5× core flow in real Vibed sandbox (`livemode: false`, cards `8464`/`7677`/`8516`/`2053`/`3000`, e.g. `pay_test_hi0vt64lw2ct`, `20.86 USDC` for `$20` load): `waiting → completed`, `$0 → $20` → `$5` Coursera approved (`$15`) → freeze → `$5` Netflix declined → unfreeze | **5/5 PASS** (real Vibed sandbox API; balance `$908.87`) |
| Over-limit, top-up 202, and edge cases (Vibed sandbox, 28 Dec 2026) | Over-limit `$85` vs `$80` room blocked (`400`); `$10` top-up `processing` → settled; `underpaid`/`expired` rollbacks; duplicate webhook once; `card.otp` student-only; standard card activate; 11/11 role breaks `403` | **8/8 PASS** + `70/70` (`npm test`) |
| Webhook signature + trust checks | Forged/unsigned/mismatched events rejected; HMAC-SHA256 verified in local signed E2E + `npm test`; live Vibed `test.ping` delivery pending Render deploy | **PASS** (local signed) / _live delivery pending deploy_ |
| Real sponsor/student testers | 2–3 pairs, one-line quote each | _planned before Jan 7_ |

## Judging rubric — evidence per criterion

Headings match the Vibed judging criteria exactly.

### Real users and usage

- Live link, no signup: one click opens a populated demo (sponsor
  screen $100 limit / $70 loaded / $55 balance, student link beside
  it). Demo data labelled; seed route absent in sandbox/live.
- Sponsor and student flows are separate private links, one primary
  action each; student screen has no crypto terms.
- Real tester pairs planned before 7 Jan 2027, not yet run; no user
  count claimed. Proof table above marks pending rows.

### Product quality

- 70/70 tests pass (`npm test`, 10 test files). Money paths: limit
  race, idempotent retry, webhook forgery, underpaid rollback,
  activation timeout, freeze decline.
- Loading, empty, error-with-retry and populated states on every
  view; money loads never optimistic; `GET /api/health` returns 200
  with error rate and latency buckets.
- Code Map with exact files/functions is at the top of README.md.

### Depth of Vibed use

- Payments, cards, topup, reveal, transactions, codes, freeze,
  unfreeze, wallet-code, live pricing, signed webhooks and sandbox
  simulation endpoints are all called from `lib/vibed.js`.
- Webhook event id claimed before mutation; every outbound POST
  carries an Idempotency-Key; terminal payment states never regress.
- Remove Vibed: no card, no load, no receipts. Local code adds only
  sponsor limit, receipt shaping and plain-words screens.

### Use of Solana

- Sponsor pays USDC on Solana to a one-time Vibed payment link
  (checkout + Solana Pay URL, exact amount, 24-hour expiry); card
  auto-loads on `payment.completed`. No bank, no prepaid balance.
- Underpaid/expired links roll back the atomic limit reservation so
  the sponsor cap never stays locked.
- Partner fee 0-3% set in the Vibed dashboard, shown as `fee_usd`
  before the sponsor pays.

### Originality

- Diaspora sponsor to Nigerian student with spend control and
  verified receipts; applied-field check 26 Dec 2026 found agent
  guards, freelancer cards and Telegram bots, no sponsor-to-student
  entry.
- Atomic limit reservation including open links, exactly-once
  webhook+poll counting, derived loaded total, freeze at limit.
- No token by decision: mint optional at submit, token adds nothing
  to paying school fees in USDC.

## Edge Cases Handled & Known Limitations

Handled: parallel-load limit race (20 loads vs $100 stop at $100),
duplicate webhook counted once, underpaid/expired rollback,
activation polling with 10-minute failure release, 202 top-up
pending until settled, forged/test webhooks rejected in live,
student/sponsor role separation.

Limitations: Nigerian cardholder use unconfirmed with Vibed (online
dollar payments only promised); single JSON store, one instance;
shared invite code instead of sponsor accounts; sandbox proof run
and real testers pending; in-flight merchant purchase cannot be
pre-blocked.

## Judge framing

Judge panel and past Vibed winners: **not published** as of Dec 27, 2026.
No names invented here. Framing below covers the three judge types any
panel mixes, in the language each rewards.

### Market and monetization

Diaspora-to-student remittance with spend control is a real, high-trust
problem. Money already flows from sponsors abroad to Nigerian students
for courses, exams and school tools; today it moves by bank wire or
informal channels, lands as cash or naira, and the sponsor gets no limit,
no receipt and no kill switch — while the student's local card often
cannot pay the dollar invoice at all. SponsorCard turns that flow into a
capped virtual card with a live receipt feed. Every sponsor and student
is a new Solana user arriving for a real payment, not speculation.
Revenue is built into the rails: the partner fee (0–3%, set in the Vibed
dashboard) rides on every sponsor USDC payment and routes to builder
earnings, with zero prepaid capital. The prize is upside; the product
keeps earning on every load after the hackathon, and the live build is a
portfolio case study either way.

### Depth of Vibed use (DevRel)

Vibed is the engine, not a wrapper. Remove it and there is no card, no
load, no receipt. Endpoints in real use:

- `POST /api/v1/payments` + `GET /api/v1/payments/{id}` — sponsor funds
  in USDC on Solana, card auto-loads, no prepaid balance (the edge)
- `POST /api/v1/cards` — online (default) and standard issuing,
  `client_ref` per student
- `POST /api/v1/cards/{id}/topup` — prepaid-balance path, 202-pending
  until `topup.completed`
- `GET /api/v1/cards/{id}` (+ `?reveal=true`), `/transactions`, `/codes`
- `POST /api/v1/cards/{id}/freeze` / `/unfreeze` — sponsor kill switch,
  auto-freeze at limit
- `POST /api/v1/cards/{id}/wallet-code` — Apple/Google Pay, link never
  stored or logged
- `GET /api/v1/pricing` — live prices and minimums, never hardcoded
- Webhooks: `payment.*`, `card.issued/failed/transaction/otp`,
  `topup.completed/failed`, `test.ping` — HMAC verified on raw body
- Sandbox: `POST /sandbox/payments/{id}/pay`,
  `/sandbox/cards/{id}/activate`, `/sandbox/cards/{id}/transactions`,
  `/sandbox/reset` — wired to a sponsor-only Demo Controls drawer

### Edge cases (senior engineer)

- **Activation gap:** standard cards poll `GET /cards/{id}` through
  `activation_pending` (no switch-on webhook), 30→60s backoff, 10-minute
  deadline; `card.failed`/timeout releases reserved limit room. Reveal
  and wallet buttons lock behind "Activating card" on 409.
- **Underpaid/expired:** 24-hour payment links roll back their atomic
  reservation on both events, so the sponsor cap never stays locked;
  underpaid lands in API balance, card not loaded, stated plainly.
- **Exactly-once, both sides:** webhook event id claimed in the store
  before any mutation; signature, livemode and known-target checks;
  terminal states final. Every outbound POST carries an
  `Idempotency-Key`; client retries return the original result.
- **Limit race:** per-student lock + synchronous reservation before any
  Vibed call, counted on every load path. 20 parallel loads against a
  $100 limit stop at exactly $100. Loaded total is derived from the
  ledger, never a stored duplicate.
- **Trust boundaries:** student token cannot load/freeze/see payment
  links; sponsor token cannot reveal card details or OTP codes; tokens
  hashed at rest; test webhooks rejected in live mode.

## Try it (30 seconds)

1. Open the live link. No signup.
2. Create a student virtual card: limit $100, load $50.
3. Load with USDC ($20), then "Test: pretend I paid". Watch
   Waiting → Paid → Loaded and the balance rise.
4. Open the student link: balance, Show virtual card, receipts.
5. Try loading past $100. Blocked, with the room left shown.
