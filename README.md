<p align="left">
  <img src="public/logo.svg" alt="SponsorCard logo" width="56" height="56">
</p>

# SponsorCard

**Sponsor abroad loads dollars. Nigerian student spends them. Sponsor sees every receipt.**

- **Live product:** https://sponsorcard.onrender.com
- **2-minute demo:** `TODO: add 2-minute demo video link once recorded`
- **Two paths on the live URL:**
  - **Try the demo** (voters, no code): one click opens a pre-loaded mock card (`$100` limit, `$70` loaded, `$55` balance, `$30` room, receipts), labelled demo everywhere.
  - **Judge sandbox** (real Vibed test cards): runs against the live Vibed sandbox API with fake money; the judge invite code and why it exists are shown right on the landing tab.

A Nigerian student gets into an online course or needs to pay an exam fee, and the checkout wants a dollar card. Local bank cards decline. Wire transfers take days, eat fees, carry no spending cap, and never show the sponsor abroad what the money bought. SponsorCard gives the student a capped virtual dollar card funded by the sponsor in USDC on Solana. The student never touches crypto.

Built on the Vibed white-label Cards API with plain Node.js, zero dependencies, and vanilla HTML/CSS/JS (~21 KB gzipped, no web fonts) so it loads fast on slow mobile networks. Architecture and API contracts live in [SPEC.md](SPEC.md).

## Screenshots

| Landing (dual-mode toggle) | Sponsor screen | Student screen (zero crypto) |
|---|---|---|
| ![SponsorCard landing](docs/screenshots/landing.png) | ![SponsorCard sponsor screen](docs/screenshots/sponsor.png) | ![SponsorCard student screen](docs/screenshots/student.png) |

## Proof

Real runs only. Nothing here is invented.

| Run | What happened | Result |
|---|---|---|
| Sponsor creates cards (Vibed sandbox, 28 Dec 2026) | 5× online cards (`last4`: `8464`, `7677`, `8516`, `2053`, `3000`) + 1× standard card (E.164 phone, `$10` load + `simulate-activate`); live `GET /api/v1/pricing` (`$10.05` online / `$20.10` standard); `livemode: false` | **5/5 PASS** (real Vibed sandbox API) |
| Sponsor loads via USDC payment link (Vibed sandbox, 28 Dec 2026) | 5× `$20` USDC payment links (`pay_test_hi0vt64lw2ct`, `pay_test_bn5gx06eod68`, `pay_test_v9spblqq1brm`, `pay_test_drw4sgl5gr54`, `pay_test_soshnabei80q`): `20.86 USDC`, fee `$0.00`, `simulate-pay` → `waiting → completed`, balance `$0 → $20`, counted once | **5/5 PASS** |
| Student pays online + freeze kill-switch (Vibed sandbox, 28 Dec 2026) | 5× `$5` Coursera approved (`$20 → $15`, 2 Vibed txns), then `POST /freeze` → `$5` Netflix `declined` → unfreeze `active` | **5/5 PASS** |
| Edge cases + dual-mode isolation (Vibed sandbox, 28–29 Dec 2026) | Over-limit `$85` vs `$80` room blocked (`400`); `$10` top-up returned `202 processing` pending then settled on `topup.completed`; `underpaid`/`expired` rollbacks; duplicate webhook counted once; `card.otp` student-only; 11/11 role breaks `403`; demo seed in sandbox spends `$0` sandbox balance | **8/8 PASS** + **73/73** (`npm test`) |
| Live webhook delivery (`test.ping`, 29 Dec 2026) | Real Vibed webhook `POST https://sponsorcard.onrender.com/webhooks/vibed` verified raw-body HMAC-SHA256 against `VIBED_WEBHOOK_SECRET` (two deliveries logged at `11:50:42Z` and `11:52:32Z`) | **200 OK** (verified live on Render) |
| Real sponsor/student testers | 2–3 real pairs planned with one-line quotes | _pending_ |

## For judges: 30 seconds

Open https://sponsorcard.onrender.com. No signup required.

1. **Try the demo (default tab, no code):** click **Try the demo**. In one click you land on a populated sponsor screen (`$100` limit, `$70` loaded including a `$20` USDC-on-Solana payment, `$15` Coursera course paid, `$55` balance, `$30` room left, 4 receipts, live **Under the hood** trace). The demo runs on an isolated mock client (`demo_card_*`), clearly labelled `Demo mode`, and never touches sandbox balance or real webhooks.
2. **Test the guardrails:** try loading `$50` past the `$30` room — blocked before any payment is created. Load `$20` with USDC and click **Test: pretend I paid** to watch **Waiting → Paid → Loaded**. Expand **Demo Controls** to simulate a student purchase, pause the card, simulate again, and watch it decline.
3. **Open the student view:** expand **Judge split view** (below main actions) and switch to **Student view**, or copy the truncated student link into a private tab. Balance is big, **Show virtual card** reveals copyable details, **Payment codes** shows 3DS codes, and zero crypto words appear.
4. **Judge sandbox (real Vibed API):** switch to the **Judge sandbox** tab on landing, copy the displayed judge invite code, and click **Create a sandbox card**. That hits Vibed's real `vbd_test_` sandbox (`card_test_*`, `pay_test_*`, real `checkout_url` + `solana_pay_url`, real webhooks) using Vibed's fake `$1,000` balance.

## How it works

**The Vibed-only edge:** other card issuers make the builder pre-fund an account by bank wire before loading cards. Vibed's customer payments (`POST /api/v1/payments`) let the sponsor fund the student's card directly in USDC on Solana via a one-time `checkout_url` and `solana_pay_url`. When the exact USDC arrives, Vibed loads the card automatically and pushes `payment.completed` to our webhook.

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

- **Card types:** Online is the default (no phone, no switch-on wait, pays online immediately). Standard is selectable (E.164 phone validated UI + server, first load `>= $10`, polls `GET /cards/{id}` through `activation_pending`).
- **Live pricing:** fetched from public `GET /api/v1/pricing` (5-minute cache, labelled `fallback` only if unreachable). Minimums are enforced UI + server on every load path (`$5` online; `$10` first / `$9` later standard). Builder fee (`0–3%`) is configured in the Vibed dashboard and shown to the sponsor as `fee_usd` before paying.
- **Limit enforcement:** `committed = derived loaded + open payment links + pending reservations + unsettled 202 top-ups`. Checked synchronously under a per-student lock before any Vibed call. Reaching the limit auto-freezes the card via `POST /cards/{id}/freeze`.
- **Two private screens:** sponsor and student each hold a private token (stored only as SHA-256 hashes). Student tokens get `403` on sponsor routes; sponsor tokens get `403` on card reveal, payment codes, and wallet-code routes.

## Judging rubric — evidence per criterion

### Real users and usage

- Live dual-mode URL (https://sponsorcard.onrender.com) with no signup: **Try the demo** opens a populated flow in one click; **Judge sandbox** creates real Vibed test cards with the displayed invite code.
- Separate sponsor and student private links with one primary action each; student view contains zero crypto words (asserted in `test/hci.test.js`).
- Real sponsor/student tester pairs are pending before final submission; no user count or quote is invented.

### Product quality

- **73/73** automated tests pass (`npm test`, 10 test files) covering limit races, idempotent retries, webhook forgery, underpaid/expired rollbacks, activation timeouts, freeze declines, Windows-safe atomic saves, and dual-mode isolation.
- Every view implements loading skeleton, empty state, error-with-retry, and populated states; money loads are never optimistic; `GET /api/health` reports mode, error rate, and latency buckets.

### Depth of Vibed use

- Real endpoints wired in `lib/vibed.js`: `POST /payments`, `GET /payments/{id}`, `POST /cards`, `POST /cards/{id}/topup`, `GET /cards/{id}` (`?reveal=true`), `/transactions`, `/codes`, `/freeze`, `/unfreeze`, `/wallet-code`, `GET /pricing`, plus sandbox simulate-pay / activate / transactions / reset.
- Signed webhooks handled at `POST /webhooks/vibed`: `payment.completed/failed/expired/underpaid`, `card.issued/failed/transaction/otp`, `topup.completed/failed`, `test.ping` — raw-body HMAC-SHA256 verified, event ID claimed before state mutation.
- Remove Vibed and the product has no card, no load, and no receipts.

### Use of Solana

- Sponsor funds in USDC on Solana via Vibed customer payments (`checkout_url`, `solana_pay_url`, exact `pay_amount`, one-time `pay_address`, 24-hour expiry); card auto-loads on `payment.completed`.
- Forward-only payment state machine (`waiting → paid → processing → completed`, terminal `failed`/`expired`/`underpaid`) in `lib/state.js`; `underpaid` and `expired` immediately roll back limit reservations.
- Every sponsor is a Solana payer; every student is a card user who never handles crypto.

### Originality

- Built for a concrete remittance pain: diaspora sponsor funding a Nigerian student's dollar-only online invoices with a hard spend cap, live receipts, and a pause switch.
- Local guardrails not built into the raw API: atomic limit reservations across parallel payment links, exactly-once webhook+poll accounting, derived ledger totals, and auto-freeze at limit.
- No token mint (optional at submit; adds nothing to paying school fees in USDC).

## Code Map

Exact files and functions behind every claimed behavior:

- **Vibed USDC payment creation:** `lib/vibed.js` → `createClient().createPayment()` (`POST /api/v1/payments`); route + limit reservation in `server.js` (`POST /api/students/:id/payments`); normalization & reservation math in `lib/payments.js` → `normalizePayment()`, `reservedUsd()`.
- **Webhook HMAC + idempotency:** `lib/webhook.js` → `verifySignature()` (constant-time hex HMAC-SHA256 on raw body); `server.js` (`POST /webhooks/vibed`) verifies signature, mode, and known target, then `lib/store.js` → `claimEvent()` persists the event ID before mutation. Outbound POSTs carry `Idempotency-Key` in `lib/vibed.js` → `call()`; inbound retries use `server.js` → `idempotencyGate()`.
- **Atomic limit:** `server.js` → `withLock()` (per-student lock, cleans up settled keys) + `lib/domain.js` → `checkLoad()`, `committedUsd()`, `pendingReservationsUsd()`; base rules in `lib/limits.js` → `checkTopup()`, `shouldFreeze()`.
- **State machines:** `lib/state.js` → `PAYMENT_TRANSITIONS`, `canTransitionPayment()`, `CARD_TRANSITIONS`, `setCardState()`; updates applied in `lib/domain.js` → `applyPaymentUpdate()`.
- **Dual-mode routing:** `server.js` → `studentMode()`, `clientFor()` route demo students strictly to `mockClient` and sandbox/live students to `realClient`; webhooks ignore demo students in sandbox/live deployments.
- **Activation poller:** `lib/activation.js` → `pollActivation()` (30s → 45s → 60s backoff, 10-minute deadline); restart resume in `server.js` → `ensureActivationPoller()`; failure cleanup in `lib/domain.js` → `failCard()`.
- **Live pricing:** `lib/pricing.js` → `createPricingService()`, `normalizePricing()`, `minLoadUsd()`; served at `GET /api/pricing`.
- **Judge trace & derived totals:** `lib/trace.js` → `addTrace()`, `publicTrace()` (sponsor-only, secret-scrubbed); `lib/domain.js` → `derivedLoadedUsd()`, `pendingTopupUsd()`.
- **Auth & config guards:** `lib/security.js` → `hashToken()`, `tokenMatches()`, `resolveMode()`, `assertConfig()`.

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

- **UI:** loading skeletons, empty states with next actions, error-with-retry, and populated views across landing (`#home`), 3-step create (`#create`), sponsor, and student screens. Freeze and limit changes are optimistic with rollback; money loads never are.
- **State/data:** loaded total is derived from the ledger (settled top-ups + completed payments), never trusted from a stored cache; startup checks referential integrity and repairs drift. Atomic temp+rename writes with bounded retry on transient locks (`lib/store.js`).
- **Core logic:** framework-agnostic rules in `lib/domain.js` and explicit state machines in `lib/state.js`; terminal states never regress.
- **Security/observability:** role ownership on every route, SHA-256 token hashes at rest, CSP + `no-referrer` headers, 64 KB body cap, IP/global rate limits, structured JSON logs (paths only, never query strings or tokens), and `GET /api/health` metrics.

## Honest limits and edge cases

### Handled edge cases (covered by tests)
- **Parallel load races:** per-student lock + synchronous reservation before Vibed calls; parallel loads against a `$100` cap stop at `$100`.
- **Webhook + poll races & replays:** event ID claimed before mutation, forward-only payment transitions, ledger-derived totals — money counts once.
- **`payment.underpaid` / `payment.expired`:** both terminal; open link stops reserving room immediately so the sponsor cap unlocks. Underpaid partial credits the API balance (card not loaded).
- **Standard-card `activation_pending`:** polls `GET /cards/{id}` with backoff up to 10 minutes; timeout or `card.failed` releases reserved room; reveal and wallet buttons stay locked while activating (`409 CARD_NOT_ACTIVE`).
- **`202 processing` top-ups:** shown as pending and excluded from spendable loaded total until `topup.completed` settles them; `topup.failed` reverses accounting once.
- **Security & mode boundaries:** forged, unsigned, unknown-target, wrong-livemode, and `x-vibed-test` webhooks in live mode are rejected or ignored. Demo students in a sandbox deployment cannot hit real Vibed endpoints, cannot call `/sandbox-reset` (`403`), and are ignored by webhooks.

### Known limitations (deliberate v1 scope)
- **Nigerian cardholder support is unconfirmed with Vibed.** Supported cardholder countries are not yet published. We promise online dollar payments only — never local naira spending or Apple/Google Pay tap-to-pay in Nigeria.
- **Single-instance JSON storage:** `data/db.json` and in-memory locks/rate limiters require one server instance. On Render's free tier, disk is ephemeral and resets on deploy or spin-down. Real money needs Postgres with transactions and sponsor accounts.
- **Invite-gated card creation:** sandbox/live card creation is gated by `SPONSORCARD_ADMIN_TOKEN` (not per-sponsor accounts). In sandbox mode, the judge invite code is rendered into the landing page with tightened rate limits (`5`/IP/hr, `25`/global/hr) while demo seed uses separate buckets (`15`/IP/hr, `100`/global/hr). Live mode never renders the admin token.
- **In-flight purchases:** freeze blocks new charges; a merchant charge already in flight cannot be pre-blocked by this app (Vibed declines what the balance cannot cover).
- **Top-up webhook matching:** Vibed's `POST /cards/{id}/topup` and `topup.*` webhooks carry `card_id` and `amount_usd` without an upstream top-up ID, so settlement matches the first unsettled top-up receipt of that amount. Net loaded totals stay exact when two identical-amount top-ups are in flight (covered by tests), though individual receipt timestamps may swap if one succeeds and one fails.
- **Live pricing:** always fetched at runtime from `GET /api/v1/pricing` (labelled fallback if unreachable; never hardcoded as truth).

## Run it

```bash
git clone https://github.com/Emmanuel-webDev/SponsorCard.git
cd SponsorCard
npm test
npm start
# Open http://localhost:3000 (local demo mode, no API key needed)
```

### Run with Vibed Sandbox locally
1. Create a free **test key** (`vbd_test_...`) at https://vibed.cards/developers.
2. Copy `.env.example` to `.env` and set:
   - `VIBED_API_KEY=vbd_test_...`
   - `VIBED_WEBHOOK_SECRET=...` (from Vibed dashboard, or a local placeholder when testing polling on localhost)
   - `SPONSORCARD_ADMIN_TOKEN=...` (16+ characters; invite code for creating sandbox cards)
3. Run `npm start`. Health endpoint (`GET /api/health`) reports `mode: "sandbox"`, `demoEnabled: true`.

### Deploy on Render (Blueprint)
`render.yaml` and `Procfile` are included (`healthCheckPath: /api/health`, zero build dependencies).

1. Render Dashboard → **New** → **Blueprint** → select this repository → **Apply**.
2. In the Vibed Developer Dashboard → Webhooks, save `https://<your-render-host>/webhooks/vibed` and copy the webhook secret shown once.
3. In Render → **Environment**, set `VIBED_API_KEY` (`vbd_test_...`), `VIBED_WEBHOOK_SECRET`, and `SPONSORCARD_ADMIN_TOKEN` (16+ chars), then redeploy.
4. Verify `GET https://<your-render-host>/api/health` returns `200` with `mode: "sandbox"`, `demoEnabled: true`, and trigger **Send test event** (`test.ping`) in Vibed to confirm `200 OK` in Render logs.

*(Note: Render's free tier uses ephemeral disk, so `data/db.json` resets on deploy or spin-down.)*

## Stack

- **Runtime:** Node.js ≥18, **zero npm dependencies**
- **Backend:** `server.js` + `lib/` (`vibed.js`, `domain.js`, `state.js`, `payments.js`, `limits.js`, `webhook.js`, `security.js`, `store.js`, `activation.js`, `pricing.js`, `plain.js`, `trace.js`, `log.js`)
- **Frontend:** vanilla HTML/CSS/JS in `public/` (`index.html`, `style.css`, `app.js`, `logo.svg`)
- **License:** [MIT](LICENSE)
