# SponsorCard — questions for Vibed Discord / support

Copy-ready. Nonso sends these himself, early, one thread. Sharp and
specific beats generic: each question names the endpoint, what we built,
and the exact answer we need. Asking early also puts SponsorCard on the
sponsor's radar before judging.

Intro line (paste first):

> Building SponsorCard for the hackathon: sponsor abroad funds a Nigerian
> student's virtual card in USDC on Solana via `POST /payments`, sponsor
> sets a limit and gets signed-webhook receipts. A few precise questions
> so our guardrails match your API exactly:

1. **Nigerian cardholder, online card:** Can a cardholder physically in
   Nigeria use an `online` card issued through the Cards API for online
   dollar payments (courses, exams)? Any supported-country list for
   cardholders we should check before promising it?
2. **Nigerian cardholder, standard card:** Does a standard card with a
   +234 phone number issue successfully, and can it be added to Google
   Pay / Apple Pay and used in Nigeria? We default to online until this
   is confirmed.
3. **Activation timing:** After first top-up ≥ $10 on a standard card,
   what is the typical `activation_pending` duration, and is polling
   `GET /cards/{id}` every 30–60s the intended pattern? We mirror your
   10-minute auto-cancel with a local deadline that releases the
   sponsor's reserved limit on `card.failed` — any case where the card
   activates after `card.failed` fires?
4. **Underpaid handling:** On `payment.underpaid`, the partial amount
   credits our API balance without the builder fee and the card is not
   loaded — correct? Is there a way to apply that balance to the same
   card, or should the sponsor start a fresh payment link?
5. **Prize split:** $25,000 across Cards, Social trading, Bring users to
   Solana and Community choice — is the per-track split and number of
   paid spots per track published anywhere?
6. **Voting listing:** Once we submit the live link, how quickly does the
   project appear for voting, and can we update the link/note after
   listing without losing votes? Votes need a Vibed account — any
   referral or share link format you recommend for the vote ask?
7. **Builder fee:** Partner fee 0–3% set in the dashboard rides on
   `POST /payments` — does it also apply to balance top-ups via
   `POST /cards/{id}/topup`, or payments only?

Log answers here with dates; update README/SUBMISSION honest limits the
same day an answer lands.
