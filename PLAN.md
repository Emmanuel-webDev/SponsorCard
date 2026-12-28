# SponsorCard — execution plan to Jan 7, 2027

48-hour framework, adapted to an 11-day window (Dec 27 – Jan 7,
end of day UTC). Same ratios, longer clock.

**Single biggest rule: end-to-end before deep.** Rough working
skeleton by the 25% mark, freeze all new features at ~83%
(Hour 40/48), never rewrite working code after halfway.

- Window: Dec 27 → Jan 7 EOD UTC (11 days)
- 25% mark: **Dec 29** — skeleton live end to end
- Halfway: **Jan 1** — no rewrites of working code after this
- Freeze (~83%): **Jan 6** — bugs/copy/proof only after
- Submit final: **Jan 7, at least 60 minutes before close**

Hook: **Sponsor abroad loads dollars. Nigerian student spends them.
Sponsor sees every receipt.**

## Phases with hard gates

| Phase (48h equivalent) | Dates | Objective | Hard gate | Status |
|---|---|---|---|---|
| 0–2 Rubric & idea lock | Dec 26–27 | Judging criteria first; kill generic family card; lock sponsor/student | One idea mapped to Cards (primary) + Bring users to Solana (secondary); demoable in 90s; hardest piece named (USDC payment auto-load) | **Done** — `RUBRIC.md` |
| 2–4 Spec & repo setup | Dec 27 | 1-page spec, repo, env template, deploy config | Spec + repo + render.yaml ready; **live URL works; test key in hand** | Spec/repo **done**; live URL + test key **pending Nonso** |
| 4–12 Vertical slice | Dec 27 | One-click seeded demo, sponsor→load→student→receipt | 25% gate: one real input through backend renders one real output | **Done in demo mode** (174ms smoke); live-URL version pending deploy |
| 12–20 Core logic & sponsor tech | Dec 28–Jan 1 | Real Vibed sandbox: card, USDC payment, webhooks, limit, freeze | Core workflow runs **5 times in a row** in sandbox without crashing; proof table filled | Code done, 69/69 tests; sandbox proof **pending test key** |
| 20–26 Sleep & reset | Jan 1–2 | Rest; no broken commits; halfway rule starts | Rested; main demo-safe; no rewrites after Jan 1 | Pending (calendar) |
| 26–36 UI polish & real data | Jan 2–5 | Polish sponsor/student/landing; 2–3 real sponsor/student pairs; quotes | Stranger clicks full core flow with no explanation; realistic data only, no "Test User 1" | UI polished; real pairs **pending Nonso** |
| 36–40 Freeze & stress test | Jan 6 | Hard feature freeze; bug fixes only; risky tweaks on separate branch | Deployed build stable on presentation device (phone, mobile width) | Pending |
| 40–45 Demo & submission copy | Jan 6 | Record 2-min demo while it works; README, submission note, X thread | Backup video exported + playable; submission draft saved | Script done (`DEMO.md`); recording pending |
| 45–48 Rehearsal & submit | Jan 7 | Rehearse 3× timed; final submit ≥60min before EOD UTC close | Submission confirmed; backup video local | Pending |

## Honest state at Dec 27

Done: rubric lock, spec, repo (local git), vertical slice in demo
mode, core logic + security + 4-layer tightening, demo script,
submission note draft, deploy config.

Pending, all Nonso's hands:
1. Deploy demo to Render free → live URL → submit on
   vibed.cards/hackathon (votes start only once listed).
2. Create free Vibed test key; set `VIBED_API_KEY`,
   `VIBED_WEBHOOK_SECRET`, `SPONSORCARD_ADMIN_TOKEN` in Render;
   sandbox proof run ×5; fill proof tables.
3. 2–3 real sponsor/student pairs; one-line quote each.
4. X thread with live link + vote ask.
5. Record backup demo Jan 5–6; freeze Jan 6; rehearse Jan 7.

## Distribution: half the score (Community choice)

Voting is open while building, and votes only start once the live link
is submitted and listed. Shipping v1 now and posting short, concrete
clips of it working beats perfecting silently until Jan 7. Nonso posts;
nothing goes out without his go-ahead on the exact text/clip.

| When | Ship / post | Concrete content |
|---|---|---|
| Dec 27 (today) | Deploy demo v1, submit live link | Listing live = voting open. X post 1: hook line + live link + 20s clip of one-click demo (seed → sponsor screen → student balance) |
| Dec 28 | Mentor questions out (`MENTOR.md`) | Discord/support thread; sponsor radar before judging |
| Dec 29 | Sandbox proof clip | Test key in: real Vibed sandbox payment link → simulate pay → receipt lands. Clip the trace panel (waiting → paid → processing → completed) |
| Dec 30–31 | Real pairs, part 1 | 1–2 sponsor/student pairs test; post one-line quote + receipt screenshot (no card details, no tokens) |
| Jan 1–2 | Rest + one clip | Freeze-at-limit clip: load past $100 blocked, card pauses, student payment declines |
| Jan 3–4 | Real pairs, part 2 + vote ask | Remaining pairs, quotes into submission note; X thread: problem, live link, demo clip, vote ask |
| Jan 5–6 | Backup demo recorded | 2-min video per `DEMO.md`; link into README + submission; feature freeze Jan 6 |
| Jan 7 | Final push + submit early | Last vote-ask post morning; final submission check ≥60min before EOD UTC close |

Rules: every clip shows the real flow working, mode labelled out loud
(demo vs sandbox), never a mock presented as live money. One concrete
thing per post — a receipt, a blocked over-limit load, a quote — not
feature lists. Prize is upside: clips double as portfolio proof and
sponsor relationship regardless of the vote.

## Rules that protect the deadline

- End-to-end before deep: a live demo link today beats a perfect
  sandbox next week. Votes compound from listing day.
- No new features after Jan 6, no rewrites after Jan 1. Bug,
  copy, and proof updates only in the freeze.
- Commit after every working step; main stays demo-safe.
- Submit early, edit until Jan 7; final check 60+ minutes before
  close (platforms crash in the final 15 minutes).
- Never present demo as sandbox/live. Label the mode out loud.
