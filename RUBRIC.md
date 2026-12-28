# SponsorCard — rubric, reverse-engineered

Vibed $25,000 hackathon. Building + community voting end **7 Jan 2027,
end of day UTC**. Applications close 31 Dec 2026. Only required submit
field: live product link (editable until Jan 7). Repo link, short note
and token mint optional. No demo video required. Votes start only once
the live link is submitted and listed; anyone with a Vibed account can
vote, one vote per project.

Hook: **Sponsor abroad loads dollars. Nigerian student spends them.
Sponsor sees every receipt.**

## Tracks: where SponsorCard actually competes

| Track | Fit | Evidence in the build | Gap / action before Jan 7 |
|---|---|---|---|
| Cards | **Primary.** Built on white-label Cards API end to end | Online virtual card issuing, USDC customer payments, top-ups, freeze, reveal, codes, signed webhooks (`lib/vibed.js`, `server.js`) | Switch live link from demo to Vibed sandbox with test key; fill proof table with that run |
| Bring users to Solana | **Strong secondary.** Every sponsor is a new Solana payer; every student is a new card user who never touches crypto | Sponsor pays USDC on Solana via `POST /payments`; student needs no wallet, no KYC documents for the online card | 2–3 real sponsor/student pairs; quote each. That is the track evidence, not claims |
| Community choice | Winnable only with early listing + votes | Live link submittable in demo mode today; one-click seeded demo for voters | Deploy + submit **now** (votes = 0 until listed); X thread with live link + vote ask; update submission note as proof lands |
| Social trading | **Not entered.** No trading terminal, no token | — | Do not chase it. No token mint: optional at submit, adds nothing to a sponsor paying school fees, costs a launch fee and reputation risk. Decision recorded in `SUBMISSION.md` |

## Judging criteria → evidence → gap

Judges weight, in Vibed's words: real users and usage, product quality,
how deeply the project uses Vibed, use of Solana, originality.
"A working product that real people use beats a polished slide deck."

| Criterion | Evidence today | Gap | Action (owner, by when) |
|---|---|---|---|
| Real users / usage | Demo flow works end to end; 0 real pairs yet | **Biggest gap.** No tester quotes, no sandbox run recorded | Nonso: deploy + submit live link; test key into Render env; 2–3 sponsor/student pairs test, one-line quote each (before Jan 6 freeze) |
| Product quality | 4-layer build: UI states, derived totals, state machines, authz, idempotency, structured logs; `npm test` green; security attack-tested | JSON store single-instance; invite code not accounts; Render free disk ephemeral | Accept for hackathon, stated honestly in README. No new features after Jan 6 |
| Depth of Vibed use | Sponsor tech is the engine (below), not a wrapper | Sandbox proof pending test key | Run sandbox: create card → USDC payment → simulate pay → completed → purchase receipt; record numbers in README/SUBMISSION proof tables |
| Use of Solana | Sponsor funds in USDC on Solana, exact amount, one-time address, Solana Pay link, auto-load on `payment.completed` | Demo address is fake and labelled; live/sandbox payment not yet shown | Same sandbox run; screenshot checkout + Loaded status for X thread |
| Originality | Specific person, specific pain: Nigerian student, dollar-only course/exam payments, sponsor limit + receipts. Field check Dec 26: 45 applied, crowded with agent spend-guards, freelancer cards, Telegram bots; nearest neighbour was a medical-bill family card | Generic "family card" framing would lose; keep student/sponsor framing everywhere | Hook line identical on landing, README, submission note, X thread. Say "virtual card" (Vibed's word) in product |

## Sponsor tech is the engine — verified, not claimed

Remove Vibed and SponsorCard has no card, no load, no receipt:

- Card issuing: `POST /api/v1/cards` (`type:"online"`, `client_ref` = student id)
- **Vibed-only edge:** `POST /api/v1/payments` — sponsor pays USDC on
  Solana to a one-time checkout/Solana Pay link, Vibed loads the card
  automatically, builder fee 0–3% to earnings. No bank wire, no
  prepaid API balance. Generic issuers cannot offer this flow.
- Top-up, freeze/unfreeze, card reveal, payment codes: Cards API
- Receipts: signed webhooks (`card.transaction`, `payment.*`,
  `topup.*`) verified HMAC-SHA256, deduped, trust-checked
- Sandbox simulation endpoints drive the demo loop without real money

Our layer is only what Vibed does not do: sponsor limit (enforced
before every load, reservations counted, race-proof), receipt feed in
plain words, two private screens (sponsor/student).

## Run to Jan 7 (order matters)

1. **Today:** deploy demo (Render free), submit live link, voting starts.
2. Test key + webhook secret + admin invite code into Render env;
   redeploy into Vibed sandbox; run proof; update proof tables + note.
3. 2–3 real sponsor/student pairs; quotes into submission note.
4. X thread: problem → hook → live link → vote ask (script in `DEMO.md`).
5. **Jan 6: feature freeze.** Record backup demo (`DEMO.md`).
6. Jan 7 end of day UTC: submissions + voting close. Final note check.

## Honest limits judges will find anyway (say them first)

- Nigerian cardholder use unconfirmed with Vibed; online dollar
  payments only promised, nothing local, no Apple/Google Pay claim.
- Live prices: online card $10.05 once, load +3.8% + $0.10, min $5.
- Demo mode is a mock, labelled everywhere; sandbox is the real API
  with fake money. Never blur the two.
- No token, by decision, mint optional at submit.

## Idea selection: depth first, 90s is a filter

Filters in order: (1) rubric/sponsor fit, (2) technical depth —
the "wait, how?" factor, (3) demoability. The 90-second test filters
scope and clarity; it is never a substitute for depth, and a deep
system is not killed for complexity — its demo is staged so judges
see the depth work in real time. Kill only if core value cannot be
shown inside the hackathon window.

SponsorCard depth: atomic limit reservation under per-student lock
(parallel loads cannot race past), exactly-once counting when signed
webhook and poll race, explicit payment/card state machines
(terminal states final), USDC-on-Solana payment auto-load via Vibed,
idempotent money mutations, derived loaded total. Staged in 90s:
one-click seeded demo lands populated, then the sponsor screen's
**Under the hood — live trace** panel narrates each step as it
happens (limit check/reservation, Vibed payment created, state
waiting->paid->processing->completed, webhook signature verified,
freeze-at-limit, duplicate retry returned original). Plain labels,
sponsor-only, no secrets/tokens/card details.
