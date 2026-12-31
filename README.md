<p align="left">
  <img src="public/logo.svg" alt="SponsorCard logo" width="56" height="56">
</p>

# SponsorCard

Sponsor abroad loads dollars. Nigerian student spends them. Sponsor sees every receipt.

- Live product: https://sponsorcard.onrender.com
- Promo video: https://youtu.be/DjPbvF_AKMA
- Two paths on the live link:
  - Try the demo (voters, no code): opens a pre-loaded mock card ($100 limit, $70 loaded, $55 balance, $30 room, 4 receipts). Labelled demo everywhere.
  - Judge sandbox (real Vibed test cards): hits the live Vibed sandbox API with fake money. The judge invite code and the reason it exists sit right on the landing tab.

When a Nigerian student needs to pay for an online course or an exam fee in dollars, local naira cards usually decline. A wire transfer from family abroad takes days, loses money to fees, has no spending cap, and leaves the sponsor guessing what was bought. SponsorCard lets the sponsor load a capped virtual dollar card using USDC on Solana. The student opens a link, copies the card details, and pays. She never sees a wallet or a crypto term.

Everything runs on the Vibed white-label Cards API with plain Node.js, zero npm dependencies, and vanilla HTML/CSS/JS (~21 KB gzipped, no web fonts) so the student view still loads on slow mobile data. Full schema and API contracts are in [SPEC.md](SPEC.md).

## Screenshots

| Landing (dual-mode toggle) | Sponsor screen | Student screen (zero crypto) |
|---|---|---|
| ![SponsorCard landing](docs/screenshots/landing.png) | ![SponsorCard sponsor screen](docs/screenshots/sponsor.png) | ![SponsorCard student screen](docs/screenshots/student.png) |

## Proof

Real runs only.

| Run | What happened | Result |
|---|---|---|
| Sponsor creates cards (Vibed sandbox, 28 Dec 2026) | 5 online cards (`last4`: `8464`, `7677`, `8516`, `2053`, `3000`) and 1 standard card (E.164 phone, $10 load + `simulate-activate`); live `GET /api/v1/pricing` ($10.05 online / $20.10 standard); `livemode: false` | 5/5 pass (real Vibed sandbox API) |
| Sponsor loads via USDC payment link (Vibed sandbox, 28 Dec 2026) | 5 payment links for $20 each (`pay_test_hi0vt64lw2ct`, `pay_test_bn5gx06eod68`, `pay_test_v9spblqq1brm`, `pay_test_drw4sgl5gr54`, `pay_test_soshnabei80q`): 20.86 USDC, fee $0.00, `simulate-pay` moved `waiting` to `completed`, balance $0 to $20, counted once | 5/5 pass |
| Student pays online + freeze kill-switch (Vibed sandbox, 28 Dec 2026) | 5 Coursera purchases for $5 approved ($20 to $15, 2 Vibed txns), then `POST /freeze`, then $5 Netflix declined, then unfreeze back to `active` | 5/5 pass |
| Edge cases + dual-mode isolation (Vibed sandbox, 28-29 Dec 2026) | Over-limit $85 against $80 room blocked (`400`); $10 top-up returned `202 processing` pending then settled on `topup.completed`; `underpaid` and `expired` rollbacks; duplicate webhook counted once; `card.otp` student-only; 11/11 role breaks `403`; demo seed in sandbox spends $0 sandbox balance | 8/8 pass + 73/73 (`npm test`) |
| Live webhook delivery (`test.ping`, 29 Dec 2026) | Real Vibed webhook `POST https://sponsorcard.onrender.com/webhooks/vibed` verified raw-body HMAC-SHA256 against `VIBED_WEBHOOK_SECRET` (two deliveries logged at `11:50:42Z` and `11:52:32Z`) | 200 OK (verified live on Render) |
| Real sponsor/student testers | 2-3 real pairs planned with one-line quotes | pending |

## For judges: 30 seconds

Open https://sponsorcard.onrender.com. No signup.

1. Click "Try the demo" on the default tab. You land on a populated sponsor screen ($100 limit, $70 loaded including a $20 USDC-on-Solana payment, $15 Coursera course paid, $55 balance, $30 room left, 4 receipts, and the live "Under the hood" trace). It runs on an isolated mock client (`demo_card_*`), shows `Demo mode`, and never touches sandbox balance or webhooks.
2. Try loading $50 past the $30 room. It blocks before creating a payment. Then load $20 with USDC and click "Test: pretend I paid" to watch the status move Waiting -> Paid -> Loaded. Open Demo Controls to simulate a student purchase, pause the card, simulate again, and watch it decline.
3. Expand "Judge split view" below the main actions and switch to Student view (or paste the copied student link into a private tab). Balance sits at the top, "Show virtual card" reveals copyable details, "Payment codes" holds 3DS codes, and no crypto terms appear.
4. Switch back to the landing page and open the "Judge sandbox" tab. Copy the invite code shown there and click "Create a sandbox card" to hit Vibed's real `vbd_test_` sandbox (`card_test_*`, `pay_test_*`, real checkout and Solana Pay links, real webhooks) on Vibed's fake $1,000 balance.

## How it works

Most card APIs make the builder pre-fund an account by bank wire before issuing or loading cards. Vibed's customer payments (`POST /api/v1/payments`) skip that step. SponsorCard requests a one-time `checkout_url` and `solana_pay_url` for the student's card; when the sponsor sends the exact USDC amount on Solana, Vibed loads the card automatically and sends `payment.completed` to our webhook.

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

Online cards are the default because they need no phone number and pay online right away. Standard cards are selectable if the sponsor enters an E.164 phone number and a first load of at least $10; after that load, the server polls `GET /cards/{id}` until `activation_pending` clears.

Prices come from `GET /api/v1/pricing` at runtime with a 5-minute cache, falling back to last-known numbers only if the fetch fails (labelled as fallback when that happens). Minimums are enforced in both the browser and the server ($5 online; $10 first load and $9 after on standard). The 0-3% builder fee is configured in the Vibed dashboard and shown to the sponsor as `fee_usd` before payment.

Before any Vibed load call runs, `server.js` takes a per-student async lock and checks `committed = derived loaded + open payment links + pending reservations + unsettled 202 top-ups` against the sponsor limit. When recorded spending hits the limit, the server freezes the card through `POST /cards/{id}/freeze`.

Sponsor and student each get a private token link, stored only as a SHA-256 hash. Student tokens get `403` on sponsor routes; sponsor tokens get `403` on card reveal, payment codes, and wallet-code routes.

## Trust rails, not just a card

A wire transfer gives the sponsor no cap and no visibility. SponsorCard is the control layer between the person paying and the person spending:

- Scoped spend: the student gets a virtual card for online dollar payments and never sees a wallet or a crypto term. Sponsor and student screens are split by private token; student tokens get 403 on sponsor routes.
- Spend cap: the sponsor sets the limit. Before any load call runs, the server reserves against that limit under a per-student lock, so parallel payment links cannot overshoot it. At the limit, the card freezes automatically.
- Receipts: every load, purchase, and decline lands in the sponsor's feed through signed Vibed webhooks, verified by HMAC and counted exactly once even when Vibed retries.

The same pattern the agent-spending tools are building for AI agents — scoped wallet, spend cap, audit trail — applied to a sponsor and a student, where the trust problem is already real.

## Judging rubric: evidence per criterion

### Real users and usage

The live link (https://sponsorcard.onrender.com) needs no signup. Voters can click "Try the demo" for a populated walkthrough, and judges can switch to "Judge sandbox" using the displayed invite code. Sponsor and student screens are split by private token, with zero crypto words on the student side (checked in `test/hci.test.js`). Real sponsor/student tester pairs are still pending; no user count or quote is claimed here.

### Product quality

All 73 automated tests pass (`npm test`, 10 files). They cover parallel load races, idempotent retries, forged webhooks, underpaid and expired rollbacks, activation timeouts, freeze declines, Windows-safe atomic saves, and dual-mode isolation. Every screen handles loading skeletons, empty states, errors with retry, and populated data. Money loads are never optimistic. `GET /api/health` exposes mode, error rate, and latency buckets.

### Depth of Vibed use

`lib/vibed.js` calls `POST /payments`, `GET /payments/{id}`, `POST /cards`, `POST /cards/{id}/topup`, `GET /cards/{id}` (including `?reveal=true`), `/transactions`, `/codes`, `/freeze`, `/unfreeze`, `/wallet-code`, `GET /pricing`, and the sandbox simulate-pay, activate, transactions, and reset endpoints. `POST /webhooks/vibed` handles `payment.completed/failed/expired/underpaid`, `card.issued/failed/transaction/otp`, `topup.completed/failed`, and `test.ping` with raw-body HMAC-SHA256 verification and claim-before-mutate deduplication. Without Vibed there is no card, no load, and no receipt feed.

### Use of Solana

Sponsors fund cards in USDC on Solana via Vibed customer payments (`checkout_url`, `solana_pay_url`, exact `pay_amount`, one-time `pay_address`, 24-hour expiry), and Vibed auto-loads the card on `payment.completed`. `lib/state.js` enforces a forward-only payment state machine (`waiting -> paid -> processing -> completed`, with terminal `failed`, `expired`, `underpaid`). When a link expires or arrives underpaid, its reservation drops immediately so the sponsor limit unlocks. Every sponsor pays on Solana; every student spends dollars without touching crypto.

### Originality

SponsorCard targets one narrow, real problem: a sponsor abroad paying a Nigerian student's dollar-only school invoices with a hard cap, live receipts, and a pause button. On top of Vibed, the local code adds atomic limit reservations across parallel payment links, exactly-once webhook-plus-poll accounting, ledger-derived totals, and automatic freeze at the limit. There is no token mint; it is optional at submit and adds nothing to paying course fees in USDC.

## Code map

Where each piece of logic lives:

- Vibed USDC payment creation: `lib/vibed.js` (`createClient().createPayment()` -> `POST /api/v1/payments`), route and limit reservation in `server.js` (`POST /api/students/:id/payments`), status normalization and reservation math in `lib/payments.js` (`normalizePayment()`, `reservedUsd()`).
- Webhook HMAC and idempotency: `lib/webhook.js` (`verifySignature()`, constant-time hex HMAC-SHA256 on raw body); `server.js` (`POST /webhooks/vibed`) checks signature, mode, and known target, then `lib/store.js` (`claimEvent()`) persists the event ID before mutating state. Outbound POSTs send `Idempotency-Key` in `lib/vibed.js` (`call()`); inbound retries go through `server.js` (`idempotencyGate()`).
- Atomic limit: `server.js` (`withLock()`, per-student lock that deletes settled keys) + `lib/domain.js` (`checkLoad()`, `committedUsd()`, `pendingReservationsUsd()`); base rules in `lib/limits.js` (`checkTopup()`, `shouldFreeze()`).
- State machines: `lib/state.js` (`PAYMENT_TRANSITIONS`, `canTransitionPayment()`, `CARD_TRANSITIONS`, `setCardState()`); updates applied in `lib/domain.js` (`applyPaymentUpdate()`).
- Dual-mode routing: `server.js` (`studentMode()`, `clientFor()`) routes demo students strictly to `mockClient` and sandbox/live students to `realClient`; webhooks ignore demo students in sandbox and live deployments.
- Activation poller: `lib/activation.js` (`pollActivation()`, 30s -> 45s -> 60s backoff, 10-minute deadline); restart resume in `server.js` (`ensureActivationPoller()`); failure cleanup in `lib/domain.js` (`failCard()`).
- Live pricing: `lib/pricing.js` (`createPricingService()`, `normalizePricing()`, `minLoadUsd()`); served at `GET /api/pricing`.
- Judge trace and derived totals: `lib/trace.js` (`addTrace()`, `publicTrace()`, sponsor-only and secret-scrubbed); `lib/domain.js` (`derivedLoadedUsd()`, `pendingTopupUsd()`).
- Auth and config guards: `lib/security.js` (`hashToken()`, `tokenMatches()`, `resolveMode()`, `assertConfig()`).

Test suite (`npm test`, Node built-in runner):

```text
tests 73, pass 73, fail 0
test/demo-seed.test.js     6 tests   test/limits.test.js      6 tests
test/edge-cases.test.js   13 tests   test/payments.test.js    6 tests
test/hci.test.js           7 tests   test/security.test.js   11 tests
test/layers.test.js        9 tests   test/trace.test.js       2 tests
test/vibed-details.test.js 7 tests   test/webhook.test.js     6 tests
```

## Built to hold up (4 layers)

- UI: loading skeletons, empty states with next actions, error-with-retry, and populated views across landing (`#home`), 3-step create (`#create`), sponsor, and student screens. Freeze and limit edits are optimistic with rollback; money loads wait for the server.
- State and data: loaded total is derived from the ledger (settled top-ups plus completed payments) instead of trusting a cached number. Startup checks referential integrity and logs any repaired drift. Writes use temp-file + rename with bounded retry on transient locks (`lib/store.js`).
- Core logic: pure rules in `lib/domain.js` and explicit state machines in `lib/state.js`; terminal states never move backward.
- Security and observability: role checks on every route, SHA-256 token hashes at rest, CSP and `no-referrer` headers, 64 KB body limit, IP and global rate limits, structured JSON logs (paths only, never query strings or tokens), and `GET /api/health` metrics.

## Honest limits and edge cases

### Handled edge cases (covered by tests)

- Parallel load races: per-student lock plus synchronous reservation before any Vibed call. Parallel loads against a $100 cap stop at $100.
- Webhook and poll races: event ID is claimed before mutation, payment transitions only move forward, and totals derive from the ledger, so money counts once.
- `payment.underpaid` and `payment.expired`: both are terminal and immediately release the link's limit reservation. Underpaid partial funds go to the API balance; the card is not loaded.
- Standard-card `activation_pending`: polls `GET /cards/{id}` with backoff for up to 10 minutes. Timeout or `card.failed` releases reserved limit room; card reveal and wallet-code stay locked while activating (`409 CARD_NOT_ACTIVE`).
- `202 processing` top-ups: shown pending and kept out of spendable loaded total until `topup.completed` arrives; `topup.failed` reverses accounting once.
- Security and mode isolation: forged, unsigned, unknown-target, wrong-livemode, and `x-vibed-test` webhooks in live mode are rejected or ignored. In a sandbox deployment, demo students cannot hit real Vibed endpoints, get `403` on `/sandbox-reset`, and are ignored by webhooks.

### Known limitations (deliberate v1 scope)

- Nigerian cardholder support is unconfirmed with Vibed. Supported cardholder countries are not published yet. We only promise online dollar payments, not local naira spending or Apple/Google Pay tap-to-pay in Nigeria.
- Storage is a single JSON file (`data/db.json`) with in-memory locks and rate limiters, so this runs on one instance only. Render's free tier has ephemeral disk and resets on deploy or spin-down. Real money needs Postgres with transactions and sponsor accounts.
- Card creation in sandbox and live is gated by `SPONSORCARD_ADMIN_TOKEN` rather than per-sponsor accounts. In sandbox mode the judge invite code is rendered into the landing page with tightened rate limits (5/IP/hr, 25/global/hr), while demo seed uses separate buckets (15/IP/hr, 100/global/hr). Live mode never renders the admin token.
- Freeze stops new charges, but a merchant charge already in flight cannot be pre-blocked by this app; Vibed declines whatever the card balance cannot cover.
- Vibed's `POST /cards/{id}/topup` and `topup.*` webhooks carry `card_id` and `amount_usd` without an upstream top-up ID, so settlement matches the first unsettled top-up receipt of that amount. Net loaded totals stay exact when two identical-amount top-ups are in flight (tested), though individual receipt timestamps can swap if one succeeds and one fails.
- Prices are fetched at runtime from `GET /api/v1/pricing` and fall back to last-known numbers (labelled as fallback) only when unreachable.

## Run it

```bash
git clone https://github.com/Emmanuel-webDev/SponsorCard.git
cd SponsorCard
npm test
npm start
# Open http://localhost:3000 (local demo mode, no API key needed)
```

### Run with Vibed Sandbox locally

1. Create a free test key (`vbd_test_...`) at https://vibed.cards/developers.
2. Copy `.env.example` to `.env` and set:
   - `VIBED_API_KEY=vbd_test_...`
   - `VIBED_WEBHOOK_SECRET=...` (from the Vibed dashboard, or a local placeholder when testing polling on localhost)
   - `SPONSORCARD_ADMIN_TOKEN=...` (16+ characters; invite code for creating sandbox cards)
3. Run `npm start`. `GET /api/health` returns `mode: "sandbox"` and `demoEnabled: true`.

### Deploy on Render (Blueprint)

`render.yaml` and `Procfile` are included (`healthCheckPath: /api/health`, zero build dependencies).

1. In the Render dashboard, pick New -> Blueprint, select this repository, and apply.
2. In the Vibed developer dashboard under Webhooks, save `https://<your-render-host>/webhooks/vibed` and copy the webhook secret shown once.
3. In Render under Environment, set `VIBED_API_KEY` (`vbd_test_...`), `VIBED_WEBHOOK_SECRET`, and `SPONSORCARD_ADMIN_TOKEN` (16+ chars), then redeploy.
4. Check `GET https://<your-render-host>/api/health` for `200` with `mode: "sandbox"` and `demoEnabled: true`, then send a test event (`test.ping`) from Vibed and confirm `200 OK` in Render logs.

Render's free tier uses ephemeral disk, so `data/db.json` resets on deploy or spin-down.

## Stack

- Runtime: Node.js >=18, zero npm dependencies
- Backend: `server.js` and `lib/` (`vibed.js`, `domain.js`, `state.js`, `payments.js`, `limits.js`, `webhook.js`, `security.js`, `store.js`, `activation.js`, `pricing.js`, `plain.js`, `trace.js`, `log.js`)
- Frontend: vanilla HTML/CSS/JS in `public/` (`index.html`, `style.css`, `app.js`, `logo.svg`)
- License: [MIT](LICENSE)
