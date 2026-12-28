# Spec: SponsorCard — sponsor loads, student spends, receipts seen

Hook: **Sponsor abroad loads dollars. Nigerian student spends them.
Sponsor sees every receipt.** Execution plan: `PLAN.md`.
Rubric: `RUBRIC.md`. Demo: `DEMO.md`.

## 1. Problem & Target User

- **User:** Nigerian student paying dollar-only online charges
  (courses, exams, school tools); sponsor abroad (family) funding her.
- **Pain:** Local cards are declined for dollar payments. Wire
  transfers are slow, fee-heavy, uncapped, and the sponsor never
  sees what the money bought.
- **Sponsor Tech Required:** Vibed white-label Cards API — card
  issuing, `POST /payments` USDC-on-Solana customer payments (the
  Vibed-only edge: sponsor pays from wallet, card loads itself, no
  bank/prepaid balance), top-up, freeze, reveal, codes, signed
  webhooks. Remove Vibed, no card.

## 2. Scope Boundaries

- **In Scope (Must Work):**
  1. Sponsor creates student virtual card, sets limit, gets two
     private links (demo: one-click seeded demo, populated screen).
  2. Sponsor loads via USDC on Solana; status Waiting → Paid →
     Loaded; over-limit load blocked before payment creation.
  3. Student opens link: balance big, Show virtual card, one-tap
     copy, payment codes. No crypto words, no wallet, no signup.
  4. Student pays online; sponsor receipt feed shows load,
     purchase, decline. Spend to limit → card pauses itself.
- **Explicitly Out of Scope (DO NOT BUILD):**
  - Real OAuth/signup/accounts (private token links + invite code)
  - Token launch, trading terminal, social trading track
  - Settings, billing, dark mode, database migration (Postgres is
    the real-money step, after Jan 7)
  - Apple/Google Pay or local-spending claims (unconfirmed)

## 3. Tech Stack & Constraints

- **Frontend:** vanilla HTML/CSS/JS, no build step, no web
  fonts/images (~30KB, slow-network friendly), mobile-first.
- **Backend/DB:** Node ≥18, **zero dependencies**, `server.js` +
  `lib/`; JSON store `data/db.json` (atomic writes, integrity
  checked on load, single-instance only).
- **External APIs:** Vibed Cards API only. Base
  `https://vibed.cards/api/v1`, server-only Bearer key
  (`vbd_test_` sandbox / `vbd_live_` live). Docs:
  https://vibed.cards/developers/docs · reference
  https://vibed.cards/llms.txt · OpenAPI https://vibed.cards/openapi.json
  — never invent endpoints or field names.
- **Rules:** business logic in `lib/` plain functions; explicit
  state machines; idempotency on money mutations; no silent
  `catch`; fail fast; modes explicit demo/sandbox/live, unknown
  key format refuses startup; secrets env-only (`VIBED_API_KEY`,
  `VIBED_WEBHOOK_SECRET`, `SPONSORCARD_ADMIN_TOKEN`).

## 4. Data Schema & API Contracts

```
students: { [id]: {
  id, sponsorName, studentName, studentEmail,
  cardId, last4, cardType: online|standard,
  cardStatus: switching_on|active|frozen|failed, frozen, frozenByLimit,
  activationPending, activationDeadlineAt,   // standard cards only
  otpCodes: [{ code, kind, receivedAt }],    // student-only, 30-min TTL
  limitUsd, totalLoadedUsd (cache; truth derived from ledger),
  sponsorTokenHash, studentTokenHash,        // sha256, never plaintext
  receipts:     [{ id, at, kind, label, amountUsd, status,
                   countedLoaded?, settled?, paymentId?, declineReason? }],
  payments:     [{ id, status, cardId, clientRef, amountUsd, priceUsd,
                   feeUsd, payAmount, payCurrency, payNetwork, payAddress,
                   checkoutUrl, solanaPayUrl, expiresAt, countedLoaded }],
  reservations: [{ id, kind, amountUsd, status: pending|done|released, at }],
  createdAt, demoSeed? } }
seenEvents: [webhook event ids]              // dedupe, capped 5000
idempotency: { [scope:key]: { fingerprint, status, response,
                              responseStatus, studentId, at } }
```

Invariants: loaded total derived (counted top-ups + completed
payments); committed = loaded + open payments + pending reservations
≤ limit, enforced under per-student lock before any Vibed call;
payment states `waiting→paid→processing→completed|failed|expired|
underpaid` (terminal final); card states `switching_on→active↔frozen`,
any `→failed` (terminal); referential integrity on load.

### Vibed edge cases baked into the state machine

1. **activation_pending gap (standard cards).** Issued with
   `activation_pending: true`; first top-up ≥ $10
   (`first_topup_min_usd`); switches on minutes later with **no
   webhook**. `lib/activation.js` polls `GET /cards/{id}` every 30s
   (backoff 30→45→60s) until it clears → `switching_on→active`,
   receipt + trace. Deadline mirrors Vibed's 10-minute auto-cancel:
   on timeout or `card.failed`, `domain.failCard()` sets `failed`,
   releases pending reservations, fails open payment links, and
   drops unsettled counted loads, so reserved limit room returns.
   Pollers resume after restart (`activationDeadlineAt` persisted);
   UI shows "Switching on…" and re-checks every 10s; reveal/freeze
   answer plainly while switching on. Online cards (default) have
   no phone, no minimum, no switch-on wait.
2. **payment.underpaid / payment.expired.** Links live 24h. Both are
   terminal; the open link stops reserving room the moment the
   state lands (poll or webhook), so the sponsor cap unlocks.
   Underpaid partial credits the API balance, never the card;
   loaded total does not move. Trace records the rollback.
3. **Exactly-once both sides.** Inbound: `X-Vibed-Signature` =
   hex HMAC-SHA256(raw body) verified before parsing trust; event
   id claimed in the store (`claimEvent`, persisted) **before** any
   mutation, so concurrent replays lose; known card/payment,
   amount, client_ref and livemode checked. Outbound: every Vibed
   POST carries `Idempotency-Key` (stable per intended operation
   where a retry must not double-apply); our own money routes
   require a client key and return the original on retry.
4. **card.otp + freeze + card.transaction.** `card.otp` codes are
   stored student-only (30-min TTL, capped 5), merged with
   `GET /cards/{id}/codes`, never in sponsor receipts/trace/logs;
   sponsor gets 403. Sponsor freeze/unfreeze is the kill-switch
   (blocked while `switching_on`/`failed`; unfreeze blocked at
   limit). `card.transaction` lands as a live sponsor receipt and
   re-checks freeze-at-limit.

Concrete Vibed details (27 Dec 2026 audit, `test/vibed-details.test.js`):

5. **Card types.** Online (default): no phone, pays online at once.
   Standard: Apple/Google Pay ready, student E.164 phone validated
   UI + server before any payment link (`400 PHONE_REQUIRED` /
   `BAD_PHONE` mapped to plain words), first load ≥ $10, then
   `activation_pending` polling. Nigerian wallet/tap-to-pay use is
   **unconfirmed** — stated in UI, never promised.
6. **Pricing never hardcoded.** `lib/pricing.js` fetches public
   `GET /api/v1/pricing`, caches 5 min, labelled `source: fallback`
   last-known numbers only on fetch failure. UI shows live prices;
   minimums enforced UI + server on every load path (standard
   first $10 / later $9, online $5 — from pricing fields).
   Partner fee 0–3% set in Vibed dashboard, added by Vibed on
   `POST /payments`; `fee_usd` from the response is shown to sponsor.
7. **Sandbox Demo Controls** (sponsor-only drawer, hidden + refused
   in live): `POST /sandbox/payments/{id}/pay`,
   `POST /sandbox/cards/{id}/activate`,
   `POST /sandbox/cards/{id}/transactions` (approved/declined,
   merchant/amount), `POST /sandbox/reset` (fresh fake $1,000,
   warns existing test cards may die). Live rejects
   `livemode:false` / `x-vibed-test: 1` webhooks.
8. **Gotchas.** Top-up `202 processing` is pending, not spendable:
   derived loaded excludes unsettled top-ups until
   `topup.completed` settles them (they still reserve limit room;
   UI pending line both screens). `409 CARD_NOT_ACTIVE` locks
   Show-card + Add-to-phone-wallet behind "Activating card
   (~2 min)…" (`POST /cards/{id}/wallet-code`, student-only,
   link never stored/logged). Webhook secret is shown once in the
   dashboard — save immediately; rotating invalidates the old one;
   verify with dashboard **Send test event** (`test.ping` → HMAC
   verified, claimed, ignored, no state change).
9. **Positioning.** Judge split view (demo session): sponsor +
   student summaries on one screen with role switcher; staged flow
   cap → USDC fund → student buys → sponsor receipt → freeze →
   next payment declines (Demo Controls outcome=declined).

Sandbox stress shape: `vbd_test_` key, `pp_test_` card ids,
`livemode: false`, `x-vibed-test: 1` webhook header, fake $1,000
balance. Test webhooks are accepted in sandbox/demo and **rejected
in live** (header or livemode mismatch → 400). Sandbox-only
endpoints used: `POST /sandbox/payments/{id}/pay`,
`POST /sandbox/cards/{id}/transactions`,
`POST /sandbox/cards/{id}/activate` (client support).

Webhook handlers (`POST /webhooks/vibed`, all HMAC + claim-first):

| Event | Handler | State effect |
|---|---|---|
| `payment.completed` | applyPaymentUpdate | terminal, counted once, poller armed if switching_on |
| `payment.failed` | applyPaymentUpdate | terminal, reservation released |
| `payment.expired` | applyPaymentUpdate | terminal, 24h link dead, reservation rolled back |
| `payment.underpaid` | applyPaymentUpdate | terminal, partial to API balance, reservation rolled back |
| `topup.completed` | settle pending top-up | counted load settled; arms activation poller |
| `topup.failed` | settle pending top-up | load marked failed, derived total drops |
| `card.transaction` | receipt + freeze check | live sponsor receipt, freeze-at-limit |
| `card.otp` | recordOtp | code to student view only, 30-min TTL |
| `card.issued` | receipt | card issued |
| `card.failed` | failCard | terminal, refund, all reservations released |
| `test.ping` / other | claim + ignore | no state change |

Our API — auth: private token per role (`x-sponsorcard-token`),
ownership per endpoint; money mutations require `Idempotency-Key`,
retry returns original; errors plain words + next step; body ≤64KB.

| Route | Who | Does |
|---|---|---|
| `GET /api/health` | anyone | mode, counts, error rate, latency |
| `POST /api/demo/seed` | anyone, **demo only** (404 otherwise) | pre-populated demo student + both links |
| `POST /api/students` | invite code (sandbox/live) | issue card, optional first load, both links |
| `GET /api/students/:id` | sponsor/student | own screen state; payments sponsor-only |
| `POST /api/students/:id/payments` | sponsor | USDC-on-Solana load link (limit checked first) |
| `GET /api/students/:id/payments/:paymentId` | sponsor | poll Waiting→Paid→Loaded |
| `POST .../payments/:id/simulate-pay` | sponsor, not live | sandbox/demo pretend-paid |
| `POST /api/students/:id/topup` | sponsor | prepaid-balance load, same limit check |
| `POST /api/students/:id/limit` · `/freeze` · `/rotate-tokens` | sponsor | limit / pause / new private links |
| `GET /api/students/:id/card-details` · `/codes` | **student only** | reveal + payment codes, never stored/logged |
| `POST /api/students/:id/simulate-purchase` | sponsor, not live | sandbox/demo student payment, approved/declined |
| `POST /api/students/:id/simulate-activate` · `/sandbox-reset` | sponsor, not live | Demo Controls: skip switch-on wait, fresh fake $1,000 |
| `POST /api/students/:id/wallet-code` | **student only**, standard | Apple/Google Pay link; activating lock state |
| `GET /api/pricing` | anyone | live Vibed pricing, 5-min cache, labelled fallback |
| `POST /webhooks/vibed` | Vibed, HMAC-signed | receipts; known card/payment only, forward-only |

Vibed endpoints used: `POST /cards` (online default or standard
with phone, `client_ref` = student id), `POST /cards/{id}/topup`,
`GET /cards/{id}` (+`?reveal=true`, activation polling),
`GET /cards/{id}/transactions`, `GET /cards/{id}/codes`,
`POST /cards/{id}/freeze|unfreeze`, `POST /payments`,
`GET /payments/{id}`, sandbox `POST /sandbox/payments/{id}/pay`,
`POST /sandbox/cards/{id}/transactions`,
`POST /sandbox/cards/{id}/activate`,
`POST /sandbox/reset`, `POST /cards/{id}/wallet-code`,
`GET /pricing` (public). Webhooks: hex HMAC-SHA256 of
raw body, `X-Vibed-Signature`; sandbox adds `x-vibed-test: 1`.

## 5. Files to Touch / Protect

- **Create/Edit:** `public/` (3 judge screens), `README.md`,
  `SUBMISSION.md`, `PLAN.md`, `DEMO.md`, proof tables.
- **Edit with tests:** `server.js`, `lib/domain.js`,
  `lib/payments.js`, `lib/plain.js` — run `npm test` after.
- **Do Not Modify without asking:** `lib/security.js`,
  `lib/state.js`, `lib/webhook.js`, `lib/store.js`,
  `package.json` (zero dependencies is a feature),
  `render.yaml` secret wiring. Never commit `.env` or `data/`.

## 6. Done When (Verifiable Checks)

1. Given the live link, when a judge taps **Open the ready-made
   demo**, then the sponsor screen renders populated ($100 limit,
   $70 loaded, $55 balance, $30 room, receipts) in seconds,
   labelled demo, no signup.
2. Given a $20 USDC load, when the sponsor pays the exact amount,
   then status goes Waiting → Paid → Loaded, balance rises once,
   and a receipt lands — retry/webhook+poll race never double-counts.
3. Given $30 room, when the sponsor tries to load $50, then it is
   blocked before payment creation with room left shown.
4. Given the student link, when she taps **Show virtual card**,
   then details copy in one tap; sponsor token gets 403; no
   payment links or crypto words on her screen.
5. Given bad input or API failure, then a plain-words error with
   next step appears, page never crashes, no error codes shown.
6. Edge cases: standard card switches on via polling (or fails at
   10 min with limit released); underpaid/expired links roll back
   reservations; duplicate webhooks count once; OTP reaches the
   student only — all covered in `test/edge-cases.test.js`.
7. Sandbox proof: core flow 5× in a row in Vibed sandbox, numbers
   recorded in README/SUBMISSION proof tables (pending test key).
8. Deploy: live URL submitted on vibed.cards/hackathon, voting
   open; final check Jan 7 ≥60min before EOD UTC close
   (pending Nonso deploy).

## Depth, staged visibly (90s filter, not depth substitute)

Idea filters: rubric/sponsor fit, then technical depth, then
demoability. Hard parts: atomic limit reservation, exactly-once
webhook+poll counting, payment/card state machines, USDC payment
auto-load, idempotency. `lib/trace.js` + sponsor-only live trace
panel stage them in the demo seed and live flows; student screen
never sees it. Trace entries carry amounts/state names only.
