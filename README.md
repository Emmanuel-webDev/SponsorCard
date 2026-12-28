# SponsorCard

**Sponsor abroad loads dollars. Nigerian student spends them. Sponsor sees every receipt.**

- **Live product:** _placeholder — Render URL goes here on deploy_
- **2-minute demo:** _placeholder — video link goes here on record (script: [DEMO.md](DEMO.md))_
- **Try it in 30 seconds:** open the live link, tap **Open the ready-made
  demo**. No signup. Populated sponsor screen, student link beside it.

```mermaid
flowchart LR
    Sponsor["Sponsor abroad"] -->|"USDC on Solana"| Pay["Vibed POST /payments<br/>one-time checkout + Solana Pay link"]
    Pay -->|"auto-loads on payment.completed"| Card["Vibed virtual card<br/>POST /cards"]
    Card --> Student["Nigerian student<br/>pays online in dollars"]
    Card -->|"card.transaction / card.otp webhooks"| Hooks["Signed webhooks<br/>HMAC verified, deduped"]
    Hooks --> Receipts["Sponsor receipt feed<br/>every load, purchase, decline"]
    Guard["Guardrails: atomic limit reservation<br/>exactly-once, state machines, freeze at limit"] -.-> Pay
    Guard -.-> Card
```

```
Sponsor abroad --USDC on Solana--> Vibed POST /payments --auto-load--> Virtual card --> Student pays online
                                        |                                   |
                          payment.* webhooks                  card.transaction / card.otp
                                        v                                   v
                              Sponsor receipt feed  <--  signed, deduped webhooks
        Guardrails across both: atomic limit reservation, exactly-once,
        payment/card state machines, freeze at sponsor limit
```

A sponsor abroad loads USDC. A Nigerian student gets a virtual card for online
dollar payments: courses, exams, school tools. The sponsor sets a limit and
sees every top-up, purchase and decline as a receipt. The student never
touches crypto.

Built on the Vibed Cards API (white-label) for the Vibed $25,000 hackathon.
Building and community voting run until 7 January 2027. One unknown only:
the stack is boring on purpose (Node, zero dependencies, vanilla JS) so
every debugging hour goes to Vibed's API and the money logic.

Scope, owned plainly: this MVP is one core flow — sponsor funds, student
spends, sponsor sees receipts and can freeze. Sponsor accounts, email
alerts and a production database are deliberate post-hackathon scope. Demo
mode (mock virtual card, labelled everywhere) is a deliberate choice so
any judge can run the full flow in 30 seconds with no signup and no key;
the same code runs the real Vibed sandbox with a test key and live with a
live key.

Hackathon docs: [RUBRIC.md](RUBRIC.md) (tracks/criteria → evidence →
gaps), [SPEC.md](SPEC.md) (1-page spec, schema, API contracts),
[DEMO.md](DEMO.md) (2-minute demo script, freeze + backup plan),
[SUBMISSION.md](SUBMISSION.md) (paste-ready note + judge framing),
[PLAN.md](PLAN.md) (execution + distribution to Jan 7),
[MENTOR.md](MENTOR.md) (sharp questions for Vibed support).

## Code Map — Where to Look

Exact files and functions for each claimed behavior. No claim below
requires searching the repo.

- **Vibed USDC payment creation:** `lib/vibed.js` → `createClient().createPayment()`
  calls `POST /api/v1/payments` (`type:"topup"`, `card_id`, `amount_usd`,
  `client_ref`); route + limit reservation in `server.js`
  (`POST /api/students/:id/payments`); status normalization and
  reservation math in `lib/payments.js` → `normalizePayment()`, `reservedUsd()`.
- **Webhook HMAC + idempotency guardrail:** `lib/webhook.js` →
  `verifySignature()` (hex HMAC-SHA256 of the raw body, constant-time
  compare); `server.js` webhook handler (`POST /webhooks/vibed`) checks
  signature, livemode and known target, then `lib/store.js` →
  `claimEvent()` claims the event id before any state mutation.
  Outbound: `lib/vibed.js` → `call()` sets `Idempotency-Key` on every
  POST; inbound retries: `server.js` → `idempotencyGate()`.
- **Atomic limit:** `server.js` → `withLock()` (per-student lock) +
  `lib/domain.js` → `checkLoad()`, `committedUsd()`,
  `pendingReservationsUsd()` (reservation recorded before any Vibed
  call); base rule in `lib/limits.js` → `checkTopup()`, `shouldFreeze()`.
- **State machines:** `lib/state.js` → `PAYMENT_TRANSITIONS`,
  `canTransitionPayment()`, `CARD_TRANSITIONS`, `setCardState()`
  (terminal payment states final; card status single-writer).
  Payment updates applied in `lib/domain.js` → `applyPaymentUpdate()`.
- **Activation poller:** `lib/activation.js` → `pollActivation()`
  (30s → 45s → 60s backoff, 10-minute deadline); wiring and restart
  resume in `server.js` → `ensureActivationPoller()`; failure cleanup
  in `lib/domain.js` → `failCard()` (releases reserved limit room).
- **Live pricing:** `lib/pricing.js` → `createPricingService()`,
  `normalizePricing()`, `minLoadUsd()` (`GET /api/v1/pricing`, 5-minute
  cache, labelled fallback); served at `GET /api/pricing` in `server.js`.
- **Judge-visible trace:** `lib/trace.js` → `addTrace()`,
  `publicTrace()` (sponsor-only, secret-scrubbed, capped); trace steps
  emitted from `server.js` money paths; rendered by `public/app.js`.
- **Derived totals:** `lib/domain.js` → `derivedLoadedUsd()`,
  `pendingTopupUsd()` (202 top-ups pending until `topup.completed`).
- **Auth / ownership:** `lib/security.js` → `hashToken()`,
  `tokenMatches()`, `resolveMode()`, `assertConfig()`; role checks in
  `server.js` route handlers (student token cannot load or freeze;
  sponsor token cannot reveal card details or OTP codes).

Test evidence, run 28 Dec 2026 (`npm test`, Node built-in runner):

```
tests 70, pass 70, fail 0
test/demo-seed.test.js     3 tests   test/limits.test.js      6 tests
test/edge-cases.test.js   13 tests   test/payments.test.js    6 tests
test/hci.test.js           7 tests   test/security.test.js   11 tests
test/layers.test.js        9 tests   test/trace.test.js       2 tests
test/vibed-details.test.js 7 tests   test/webhook.test.js     6 tests
```

Named cases include: 20 parallel loads against a $100 limit stop at
exactly $100; duplicate webhook counted once; underpaid/expired
reservation rollback; frozen-card decline; forged/unsigned webhook
rejected; activation timeout releases reserved room.

## Judging rubric — evidence per criterion

Headings match the Vibed hackathon judging criteria exactly. Each
bullet is checkable in this repo or on the live link.

### Real users and usage

- One-click demo on the landing page (`POST /api/demo/seed`, demo mode
  only): populated sponsor screen, $100 limit, $70 loaded, $55 balance,
  $30 room, 4 receipts, student link on the same screen. No signup.
- Sponsor and student each get a private link with one primary action;
  student screen contains no crypto terms (asserted in
  `test/hci.test.js`).
- Real sponsor/student tester pairs: planned before 7 Jan 2027, not yet
  run. Proof table below marks this pending; no user count is claimed.

### Product quality

- 70/70 automated tests pass (`npm test`); money paths covered:
  limit race, idempotent retry, webhook forgery, underpaid rollback,
  activation timeout, freeze decline. See Code Map for test files.
- Every view has loading, empty, error-with-retry and populated states;
  money loads are never optimistic; submit buttons disable in flight.
- `GET /api/health` returns 200 with mode, error rate and latency
  buckets; structured logs carry request ids and never tokens or card
  details (`lib/log.js`).

### Depth of Vibed use

- Endpoints in real use: `POST /payments`, `GET /payments/{id}`,
  `POST /cards`, `POST /cards/{id}/topup`, `GET /cards/{id}`
  (+ `?reveal=true`), `/transactions`, `/codes`, `/freeze`,
  `/unfreeze`, `/wallet-code`, `GET /pricing`, plus sandbox
  simulate-pay / activate / transactions / reset. Client:
  `lib/vibed.js` → `createClient()`.
- Webhooks handled: `payment.completed/failed/expired/underpaid`,
  `card.issued/failed/transaction/otp`, `topup.completed/failed`,
  `test.ping` — HMAC-verified, deduped before mutation.
- Remove Vibed and the product has no card, no load and no receipts;
  the only local logic is the sponsor limit, receipt shaping and
  plain-words screens.

### Use of Solana

- Sponsor funds by USDC on Solana through Vibed customer payments:
  one-time `checkout_url` + `solana_pay_url`, exact `pay_amount` and
  `pay_address`, 24-hour expiry; card auto-loads on
  `payment.completed`. No bank transfer, no prepaid builder balance.
- Payment state machine `waiting -> paid -> processing -> completed`
  (terminal: `failed`, `expired`, `underpaid`) in `lib/state.js`;
  underpaid/expired roll back the atomic limit reservation.
- Every sponsor is a Solana payer and every student a card user who
  never handles crypto; partner fee 0-3% is set in the Vibed
  dashboard and shown to the sponsor as `fee_usd` before paying.

### Originality

- Specific user and pain: sponsor abroad, Nigerian student, dollar
  invoice a local card cannot pay, wire with no limit and no receipt.
  Product answer: capped virtual card, live receipt feed, freeze
  kill switch. Field check 26 Dec 2026: applied projects clustered on
  agent spend guards, freelancer cards and Telegram card bots; no
  sponsor-to-student entry found.
- Guardrail combination not in the Vibed API itself: atomic limit
  reservation including open payment links, exactly-once counting
  across webhook + poll, derived loaded total, freeze at limit.
- No token: mint is optional at submit and a token adds nothing to a
  sponsor paying school fees in USDC. Stated in `SUBMISSION.md`.

## The Vibed-only edge

**The sponsor funds the card in USDC on Solana. No bank, no prepaid balance.**

Other card issuers make the builder pre-fund an account by bank transfer,
then load cards from that balance. Vibed's customer payments
(`POST /api/v1/payments`) flip it: SponsorCard creates a one-time payment
for the student's card, and the sponsor gets a Vibed `checkout_url`, a
`solana_pay_url` for their wallet, and an exact `pay_amount` + one-time
`pay_address`. When the USDC lands on Solana (usually seconds), Vibed
loads the card automatically and fires `payment.completed`. The builder
never holds the money and never pre-funds anything; the sponsor's payment
also carries a builder fee of 0–3%, set in the Vibed dashboard and paid
to builder earnings. That is crypto-native sponsor funding, and it is the
reason this product is built on Vibed and not a generic card issuer.

## For judges: 30 seconds

1. Open the live link (or run locally, below). No signup. In demo mode,
   tap **Open the ready-made demo**: one click lands on a populated
   sponsor screen ($100 limit, $70 loaded including a $20 USDC-on-Solana
   load, $15 course paid, $55 balance, receipts waiting), with the
   student link on the same screen. Demo data only, clearly labelled;
   the seed route does not exist in sandbox/live.
2. Or create a student virtual card: sponsor name, student name, limit $100, load $50.
3. Click **Load with USDC on Solana** ($20). You get the checkout link,
   Solana Pay link, exact USDC amount, one-time address and 24-hour expiry.
   In sandbox/demo, click "Simulate sponsor paying" and watch the status go
   waiting → completed and the card balance rise. No prepaid balance moved.
4. Judge split view shows sponsor + student on one screen with a role
   switcher. **Demo Controls** (sandbox/demo, sponsor only, hidden in
   live) simulate student payment approved/declined, card switch-on,
   and sandbox reset. The receipt appears in the sponsor feed; pause
   the card, simulate again, and watch it decline.
5. Try loading past the $100 limit. It is blocked, with the room left shown.
   Open payment links reserve room too, so two links cannot pass the limit
   together. Spend up to the limit and the card freezes itself.

Without an API key the app runs a clearly labelled local demo with a mock
card. With a Vibed test key (`vbd_test_…`) the same flow runs against the
real Vibed sandbox: real API calls, fake $1,000 balance, no real money.

## How it works

- Sponsor creates a Vibed virtual card (`POST /cards`,
  `client_ref` = student id). **Online is the default**: no phone, no
  switch-on wait, pays online in dollars. **Standard** is selectable:
  Apple/Google Pay ready, student E.164 phone validated before any
  payment link, first load ≥ $10, then activation polling. Nigerian
  wallet use is unconfirmed, so tap-to-pay in Nigeria is never promised.
- Prices are fetched live from `GET /api/v1/pricing` (5-minute cache,
  labelled fallback only if the fetch fails) and shown in the UI.
  Minimums enforced on every load: standard first $10 / later $9,
  online $5. Partner fee 0–3% is set in the Vibed dashboard; the
  `fee_usd` Vibed returns is shown to the sponsor before paying.
- Sponsor loads with USDC on Solana (`POST /payments`, `type: "topup"`,
  `card_id`, `amount_usd`, `client_ref` = student id). The app enforces the
  sponsor limit, including money promised by still-open payment links,
  before creating the payment. Status is polled
  (`GET /payments/{id}`: waiting → paid → processing → completed, or
  failed / expired / underpaid) and `payment.*` webhooks report the same
  transitions into the receipt feed. Completed counts toward total loaded
  exactly once, whichever path reports it first.
- Sponsor can also top up from a prepaid API balance
  (`POST /cards/{id}/topup`), same limit + minimum check. A `202
  processing` top-up is **pending, not spendable** until the
  `topup.completed` webhook settles it; both screens show it pending. The USDC payment
  link is the headline path because it needs no prepaid balance at all.
- Student opens their own link: balance, last 4, receipts. No crypto, no wallet.
- Vibed webhooks (`card.transaction`, `topup.completed`, `card.issued`, …)
  land at `POST /webhooks/vibed`, are verified by HMAC-SHA256 signature
  (`X-Vibed-Signature`), deduped by event id, and turned into the sponsor
  receipt feed. When recorded spending reaches the sponsor limit, the app
  freezes the card through the API (`POST /cards/{id}/freeze`).
- Sponsor can change the limit, freeze or unfreeze at any time.
- In sandbox, `POST /sandbox/payments/{id}/pay` simulates the sponsor
  sending the USDC, and `POST /sandbox/cards/{id}/transactions` simulates a
  student purchase, so the whole loop can be demoed without real money.
  Local demo (no key) mocks the payment with a clearly fake checkout and
  DEMO address; it is labelled everywhere and moves nothing.

The API key lives only on the server (`VIBED_API_KEY`). Every POST sends an
`Idempotency-Key`, so a retry never charges twice.

## Two screens, one main action each (HCI)

- **Sponsor** opens a private link, no sign-up: student name, big balance,
  "$30.00 left of $100.00" limit line with a progress bar, receipts, and one
  primary **Load with USDC** button. Payment status reads
  **Waiting → Paid → Loaded** in plain words, with Pay now / wallet buttons
  and a copyable address. Extra controls (add from loading account, set
  limit, pause virtual card) sit under "More sponsor controls"; pausing asks for
  confirmation in plain words first.
- **Student** opens their own private link, no sign-up and no crypto words:
  balance big, one primary **Show virtual card** button that reveals the number,
  expiry, security code and billing address with one-tap copy per field
  (student token only, never logged or stored; a secure single-use page or
  an honest "not ready yet" note when Vibed gives no number), a payment
  codes panel with refresh and copy, and receipts in plain words
  ("Coursera course — paid", "Your sponsor added money").
- Mobile-first, 52px touch targets, 16px inputs, no web fonts or images so
  it loads on slow networks. Buttons show loading text, lists have empty
  states, and every error says the next step instead of showing a code.

## Built to hold up (4 layers)

- **UI:** every view has loading (skeleton), empty (next action named),
  error (retry, last good state kept on background failure) and populated
  states, long names included. Freeze and limit save are optimistic with
  rollback; money loads never are. Submit buttons disable in flight.
  Client validation mirrors the server rules; the server re-enforces them.
- **State/data:** loaded total is derived from the ledger (counted top-up
  receipts + completed payments), never trusted from a stored duplicate;
  drift is repaired and logged at startup. Balances/receipts revalidate
  every 30s, on tab return and on reconnect, with a stale indicator.
  The JSON store checks referential integrity on load (unique card/payment
  ids, matching refs, known states) and refuses to start on violations;
  card/payment lookups are indexed.
- **Core logic:** business rules live in `lib/domain.js`, payment and card
  state machines in `lib/state.js` (terminal states final, invalid
  transitions rejected, `frozen` flag cannot contradict `cardStatus`).
  Idempotency keys on every money mutation; errors fail fast and loud.
- **Reliability/security:** authn+authz and ownership on every endpoint,
  structured JSON logs with request ids (paths only — tokens, keys and
  card details are never logged), `GET /api/health` with request/error
  counts, error rate and latency buckets, optional
  `SPONSORCARD_ERROR_WEBHOOK` alert hook. Integration tests cover auth,
  payments, transitions, network-drop retry and webhook+poll races.

## Proof

Real runs only. Filled in as they happen; nothing here is invented.

| Run | What happened | Result |
|---|---|---|
| Sponsor creates card + loads (Vibed sandbox, 28 Dec 2026) | 5× online cards (`last4`: `8464`, `7677`, `8516`, `2053`, `3000`) + 1× standard card (`+2348012345678`, `$10` load + `simulate-activate`); live `GET /pricing` (`$10.05` online / `$20.10` standard); `livemode: false`, sandbox balance `$908.87` | **5/5 PASS** (real Vibed sandbox API) |
| Sponsor loads via USDC payment link (Vibed sandbox, 28 Dec 2026) | 5× `$20` USDC payment links (`pay_test_hi0vt64lw2ct`, `pay_test_bn5gx06eod68`, `pay_test_v9spblqq1brm`, `pay_test_drw4sgl5gr54`, `pay_test_soshnabei80q`): `20.86 USDC`, fee `$0.00`, `simulate-pay` → `waiting → completed`, balance `$0 → $20`, counted once | **5/5 PASS** |
| Student pays online + freeze kill-switch (Vibed sandbox, 28 Dec 2026) | 5× `$5` Coursera approved (`$20 → $15`, 2 Vibed txns), then `POST /freeze` → `$5` Netflix `declined` → unfreeze `active` | **5/5 PASS** |
| Top-up over sponsor limit + edge cases (Vibed sandbox, 28 Dec 2026) | Over-limit `$85` vs `$80` room blocked (`400`); `topup` `$10` returned `202 processing` pending then settled via `topup.completed`; `underpaid`/`expired` rollbacks, duplicate webhook counted once, `card.otp` student-only, 11/11 role-breaks `403` | **8/8 PASS** + `70/70` (`npm test`) |
| Webhook signature check | HMAC-SHA256 verified on raw body (`x-vibed-test: 1`, `livemode: false`) in local signed-webhook E2E + `npm test`; live Vibed delivery (`test.ping`) pending public Render URL | **PASS** (local signed) / _live delivery pending deploy_ |
| Real sponsor/student testers | _2–3 pairs planned before submission_ | _pending_ |

## Honest limits

- Prices come from live `GET /api/v1/pricing` at runtime (labelled
  fallback if unreachable), never hardcoded as truth. Last-known shape:
  online card $10.05 once, top-up +3.8% + $0.10, minimum $5; standard
  card $20.10, top-up +3%, first load $10, later minimum $9.
- Whether a cardholder in Nigeria can use the card for every promised
  payment is **unconfirmed** with Vibed. Supported cardholder countries are
  not published yet. We do not promise local spending, Apple Pay/Google Pay
  in Nigeria, or fees below Vibed's published fees.
- The sponsor limit caps total loaded, and the card auto-freezes when
  recorded spending reaches it. A single purchase already in flight at a
  merchant cannot be pre-blocked by this app; Vibed declines what the
  balance cannot cover.
- Storage is a JSON file for the hackathon. Real money needs a real
  database, sponsor accounts, and email/WhatsApp receipt alerts.
- USDC payment links are exact-amount and valid 24 hours. Send less than
  `pay_amount` and the payment is `underpaid`: the money lands in the API
  balance without the builder fee and the card is not loaded. If the card
  step fails, the money is in the API balance, not lost. Nothing paid in
  24 hours expires. The 0–3% builder fee is set in the Vibed dashboard,
  not in this app, and is shown to the sponsor before they pay.
- Sponsor and student links carry a private token. Treat them like passwords.
  Payment links and pay addresses are shown to the sponsor only. Tokens are
  stored only as hashes; the sponsor can rotate the student link (More
  sponsor controls) and the old link stops working at once.
- Vibed edge cases (see `test/edge-cases.test.js`, SPEC.md): standard
  cards poll through the `activation_pending` gap (no switch-on webhook;
  10-minute deadline fails the card and releases reserved limit),
  underpaid/expired payment links roll back their reservation,
  webhook event ids are claimed before any mutation and every outbound
  POST carries an Idempotency-Key, `card.otp` codes route to the student
  screen only, and sandbox test webhooks (`x-vibed-test`) are rejected
  in live mode.
- Security hardening (see `test/security.test.js`): invite-only card
  creation in sandbox/live, mandatory webhook secret + signature check,
  webhooks only update known payments/cards with matching amount and
  livemode and forward-only status, per-student locking with synchronous
  limit reservations on every load path, client idempotency keys stored
  scoped (retries return the original, never double-charge), unknown API
  key formats refuse to start, 64KB body cap, per-IP/global rate limits,
  strict cent-exact validation, https/solana URL allowlists, security
  headers, and atomic JSON writes with corrupt-file backup + loud failure.
  Still hackathon-grade: one JSON file, no sponsor accounts, tokens in
  links. Real money needs a database and accounts (above).

## Edge Cases Handled & Known Limitations

Handled, each with a named test:

- Parallel loads racing the sponsor limit: per-student lock +
  synchronous reservation; 20 parallel loads vs $100 stop at $100.
- Duplicate webhook and webhook+poll race: event id claimed before
  mutation, forward-only payment states, total counted once.
- `payment.underpaid` / `payment.expired`: reservation rolled back,
  cap unlocked; underpaid money lands in API balance, card not loaded.
- Standard-card `activation_pending` gap: polling with backoff,
  10-minute deadline, `card.failed` releases reserved room; reveal
  and wallet buttons locked while activating (409 handled in plain
  words).
- Top-up `202 processing`: shown pending, not spendable, until
  `topup.completed`; `topup.failed` reverses accounting once.
- Forged, unsigned, unknown-target, wrong-livemode and sandbox-test
  webhooks in live mode: rejected or ignored with no state change.
- Role breaks: student token cannot load, freeze or see payment
  links; sponsor token cannot reveal card number or OTP codes.

Known limitations, scoped out for v1 on purpose:

- Nigerian cardholder use is unconfirmed with Vibed. Online dollar
  payments are the promise; local spending and Apple/Google Pay in
  Nigeria are not promised. Online card is the default for this
  reason; standard card is selectable with phone validation.
- Storage is a single JSON file with in-memory locks and rate limits:
  one server instance only. Real money needs Postgres with
  transactions and sponsor accounts.
- Card creation in sandbox/live is gated by a shared invite code, not
  per-sponsor accounts. Private links carry tokens; rotation kills
  old links, but a shared link works for whoever holds it.
- Real Vibed sandbox proof run and real tester pairs are pending the
  test key and testers; demo mode is a labelled mock and is never
  presented as sandbox or live.
- A purchase already in flight at a merchant cannot be pre-blocked;
  freeze applies to new payments, and Vibed declines what the balance
  cannot cover.
- `POST /cards/{id}/topup` and `topup.completed`/`topup.failed` webhooks
  identify the card and amount (`card_id`, `amount_usd`) without an
  upstream top-up ID, so webhook settlement matches the first unsettled
  top-up receipt of that amount. Net loaded totals stay exact when two
  identical-amount top-ups are in flight (covered by tests), though
  individual receipt row timestamps may swap if one succeeds and one
  fails.

## Run it

```bash
cd sponsorcard
npm test          # limit, webhook, USDC payment and HCI plain-words tests
npm start         # http://localhost:3000  (local demo, mock card)
```

For the real Vibed sandbox:

1. Sign in at https://vibed.cards/developers and create a **test key**
   (API keys → Create test key). It starts with `vbd_test_`.
2. Copy `.env.example` to `.env` and set `VIBED_API_KEY` to the test key.
   Never commit `.env`, never paste the key in chat or browser code.
3. Save your webhook URL in the Vibed dashboard
   (`https://<your-host>/webhooks/vibed`) and put the webhook secret it
   shows **once** into `VIBED_WEBHOOK_SECRET` immediately — rotating it
   invalidates the old secret at once. Use the dashboard **Send test
   event** (`test.ping`) to verify the signature check end to end. Required: sandbox/live refuse
   to start without it, and every webhook signature is always verified.
4. Set `SPONSORCARD_ADMIN_TOKEN` to a long random invite code (16+
   characters). Required in sandbox/live: card creation is invite-only,
   so a stranger cannot spend the Vibed balance. Sponsors enter it in
   the invite-code field. Demo mode is open but rate-limited.
5. `npm start`. The badge should read "Vibed sandbox · no real money".

Going live is swapping the test key for a live key. Sponsor USDC payment
links need no API balance funding at all; only card issuing and
balance top-ups draw on it. Set the builder fee (0–3%) in the dashboard.

## Deploy (Render free tier) + submit early

Votes only start once the live product link is submitted and listed, and
the submission can be edited until 7 January, so deploy and submit early
in demo mode, then improve. `render.yaml` (Blueprint) and `Procfile`
are included; health check is `GET /api/health`; the server reads
`PORT` from the environment (Render sets it).

1. Push this folder to a GitHub repo.
2. Render dashboard → New → Blueprint → pick the repo. Free plan.
   No environment variables needed: with no Vibed key the app defaults
   to clearly-labelled **demo mode** (mock virtual card, no real
   money), so judges can try it instantly with no signup.
3. Open the Render URL, run the 30-second flow, check `/api/health`.
4. Submit that URL on https://vibed.cards/hackathon (sign in with the
   email you applied with). Only the live link is required; repo link
   and short note (see `SUBMISSION.md`) are optional. No token mint:
   the mint is optional at submit and can be added later.
5. Later, to switch the same deploy to the Vibed sandbox: set
   `VIBED_API_KEY` (test key), `VIBED_WEBHOOK_SECRET` and
   `SPONSORCARD_ADMIN_TOKEN` in Render → Environment, save
   `https://<your-host>/webhooks/vibed` in the Vibed dashboard, redeploy.
   The server refuses to start in sandbox/live without all three.

**Persistent-data warning:** Render's free tier has no persistent disk.
The JSON store (`data/db.json`) is ephemeral and resets on deploy,
restart, or spin-down after inactivity — demo virtual cards and private
links may disappear, and the first load after spin-down is slow. Fine
for judging; real users need a database.

## Stack

Node.js, zero dependencies. `server.js` (routes), `lib/vibed.js` (Cards +
Payments API client + local mock), `lib/payments.js` (USDC payment status,
limit reservation, receipts), `lib/limits.js` (sponsor limit rules),
`lib/webhook.js` (signature verify + receipt shaping), `lib/plain.js`
(plain words for both screens), `lib/store.js`
(JSON store), `public/` (sponsor + student UI).
