# Testing billing without spending a penny

Everything in M21 — checkout, the webhook, the grace window, a lapse, a
restore — can be walked end to end for **$0.00**, and the whole of the reason is
that Stripe ships a complete parallel universe called **test mode**. This file is
the recipe. Read it before touching a Stripe dashboard, because the two mistakes
that cost real money are both made in the first five minutes.

Related: `docs/milestones/M21-subscriptions-and-billing.md` (the exit gate this
lets you walk), **ADR-047** (why the webhook is the sole writer, and why there is
no SDK), `docs/guidelines/environments-and-deploys.md` (how a variable reaches a
deployment at all).

---

## The one rule

**A key beginning `sk_live_` must never be set anywhere except Production.**

Not in `.env.local`, not in a Preview environment, not "just to check something".
There is no test card that fails safely against a live key: a live key charges
the card it is given, and the card you will give it is yours.

The code refuses to help you get this wrong in the ways it can:

- `modeOfSecretKey` reads test-vs-live **out of the key itself**, so there is no
  `STRIPE_MODE` variable that can disagree with the key beside it. That variable
  not existing is the design.
- **The second pair is not a mode switch** (ADR-076). A deployment may also hold
  `STRIPE_TEST_SECRET_KEY` and `STRIPE_TEST_WEBHOOK_SECRET`, and the mode is
  still read from a key: the webhook tries every configured signing secret, and
  the one that verifies is the delivery's mode. A delivery whose own `livemode`
  disagrees with that secret is refused `400 mode-mismatch` and writes nothing.
- A publishable key (`pk_`), a restricted key (`rk_`) or a webhook secret in
  `STRIPE_SECRET_KEY` is refused at the first call with a message naming the
  mistake, rather than surfacing as a failed checkout later.
- A secret key in `STRIPE_WEBHOOK_SECRET` is refused too. Swapped round, it would
  verify no signature and reject every delivery — which looks exactly like Stripe
  being down.
- **`sk_test_` in `STRIPE_TEST_SECRET_KEY`, and never `sk_live_` there.** The
  config refuses a live key in it, half a test pair, the live endpoint's
  `whsec_` again, and a test pair beside a `STRIPE_SECRET_KEY` that is already a
  test key (two pairs of one mode). **A refused test pair turns off test mode
  only**: it reads as absent, with one warning in the logs and Sentry, and live
  checkout and live deliveries carry on.

What the code **cannot** check is that the live key is in the right *environment*.
Only you can, and the check is one command:

```bash
# Anything that prints sk_live_ outside Production is the mistake.
grep -r "sk_live" apps/web/.env.local .env.example 2>/dev/null   # must print nothing
```

---

## Setting up, once

1. **Get the test keys.** Stripe dashboard → toggle **Test mode** on (top right)
   → Developers → API keys. The secret one starts `sk_test_`.
2. **Put them in `apps/web/.env.local`**, which is gitignored and never reaches a
   deployment:

   ```
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_WEBHOOK_SECRET=whsec_...   # from step 3, not from the dashboard
   ```

3. **Forward webhooks to your machine.** Stripe cannot reach `localhost`, so its
   CLI tunnels for it:

   ```bash
   stripe login                                    # once, per machine
   stripe listen --forward-to localhost:3001/api/stripe/webhook
   ```

   It prints a signing secret of its own — `whsec_...` — **for that session**.
   That is the value `STRIPE_WEBHOOK_SECRET` needs locally; the dashboard's
   endpoint secret is a different string and will verify nothing here. Restart
   `pnpm dev` after setting it, because Next reads the file at boot.

4. **Check it is on.** `GET /api/account/plan` returns `billing.available: true`,
   and `/plans` stops showing the "not available on this deployment" banner.

**With no keys set, nothing here breaks.** That is a supported state, not a
half-configured one: every surface that would sell something asks
`billingConfigured()` first, `/plans` says so plainly, and the e2e suite walks
exactly that deployment. You only need this file when you want to walk the paid
half.

---

## The cards

Stripe's test cards are the whole game. Any future expiry, any CVC, any postcode.

| Card number | What it does | What it is for |
|---|---|---|
| `4242 4242 4242 4242` | Succeeds | The happy path, and the first purchase |
| `4000 0000 0000 0341` | Attaches fine, then **fails when charged** | The decline that starts the grace window |
| `4000 0000 0000 9995` | Declined: insufficient funds | A decline at checkout rather than at renewal |
| `4000 0025 0000 3155` | Requires 3D Secure | The authentication step, which hosted checkout handles |
| `4000 0000 0000 0069` | Expired card | A renewal failing months later |

**We never type one of these into this application**, and that is a gate box
rather than a convention: *"no card number, CVC or expiry is ever entered into,
posted to, or logged by this application."* Every one of them is typed on
Stripe's own hosted page, which is the entire reason checkout is hosted. If you
find yourself putting a card number into a field this repo renders, stop — the
milestone has gone wrong.

---

## Driving each exit-gate box

### A free account subscribes, and nothing is granted until the webhook

1. Sign in, open **Your account → Change plan**, pick `plus`, confirm.
2. Pay with `4242 4242 4242 4242`.
3. You land back on `/plans` in the **pending** state — *"waiting for Stripe to
   confirm"*. That is the build being honest: the redirect proved a browser
   followed a URL.
4. Watch `stripe listen`'s output. When `checkout.session.completed` is
   forwarded, the page moves to the result state on its own.

**To prove the redirect grants nothing** — the gate box's own wording, *"proven
by exercising the redirect without the webhook"* — stop `stripe listen` first,
then buy. You will sit in pending forever and `GET /api/account/plan` keeps
saying `free@v1`. Start the listener again and Stripe replays the backlog; the
account catches up with no further action. That is the whole architecture in one
observation.

You can also just type the URL, which is what a forger would do:

```bash
open "http://localhost:3001/plans?checkout=cs_test_i_made_this_up"
```

Pending, never granted. The e2e suite walks this one on every run.

### The same event twice applies once

```bash
stripe events resend evt_...     # the id is in `stripe listen`'s output
```

The endpoint answers `{"applied":false,"note":"replay"}` and the row does not
move. `billing_events` has one row for that id, and it always will.

### Out-of-order delivery converges

Hard to arrange by hand and already proven against a real database in
`webhook.int.test.ts` — the newer event wins whichever order the two arrive in,
because the comparison is in the UPDATE's own WHERE clause. If you want to see it
live, resend an **older** event after a newer one has landed and watch the reply
say `stale`.

### A bad signature is rejected before the body is parsed

```bash
curl -i -X POST localhost:3001/api/stripe/webhook \
  -H 'Content-Type: application/json' \
  -H 'Stripe-Signature: t=1,v1=deadbeef' \
  -d '{"id":"evt_forged","type":"customer.subscription.updated"}'
```

`400 bad-signature`. Send it with no signature header at all, and with a body
that is not JSON — same answer, because verification happens first and there is
no other path from a body to an event in the application.

### Failed payment, the three-day grace window, and the lapse

This is the one that would need you to **wait three days**, and you do not have
to. Stripe has **Test Clocks**: a simulated clock you can advance, with
subscriptions attached to it.

```bash
# 1. A clock, starting now.
stripe test_helpers test_clocks create --frozen-time $(date +%s)

# 2. Make the subscription against that clock. In the dashboard:
#    Customers → the customer → ⋯ → "Attach to test clock",
#    or create the customer with `test_clock=clock_...` and buy as usual.

# 3. Put a card on it that will fail at renewal: 4000 0000 0000 0341.

# 4. Jump to just after the period end so the renewal is attempted and fails.
stripe test_helpers test_clocks advance --frozen-time <period_end + 60>
```

`invoice.payment_failed` arrives, the status becomes `past_due`, and
`past_due_since` is stamped with **that event's time**. Now the interesting part
needs no Stripe at all, because **a lapse is a derivation, not a write**
(ADR-047 decision 3): the row never changes again, and what it *means* is
computed against the clock every time anyone reads it.

So walk the window with your own clock:

- **Day 2** — open the account sheet. The banner names the decline date, the date
  the window ends, and what stops then, including the collaborators. Nothing has
  been taken: the assistant still answers, invites still work.
- **Day 3** — still nothing taken. The instant the window ends is the last
  instant inside it.
- **Day 4** — `/ask` answers 402, the invite form is gone, and collaborators on
  your trips can read and not edit. **Nothing ran to make that happen.** No job,
  no cron, no scheduled write — check `subscriptions` and see the row is
  byte-identical to how it was on day 2.
- **Fix the card** (Stripe's portal, `4242…`, then advance the clock to trigger a
  retry). `invoice.payment_succeeded` clears `past_due_since`, and everything is
  back — including the collaborators, with nobody re-invited.

To check the boundary without any of this, `standing.test.ts` walks it to the
millisecond and `lapse.int.test.ts` walks it through the real resolver against a
real database. The clock recipe above is for seeing it, not for proving it.

### Cancelling runs to the end of the paid period

Account sheet → **Payment and invoices** → cancel in Stripe's portal. The webhook
records `cancel_at_period_end`, the sheet says *"Ends on 20 October. Until then
nothing changes"*, and everything keeps working. Advance the test clock past the
period end and it lapses **through M20's resolver** — there is no second
downgrade path, which is exactly why there is nothing else to check.

### A price change leaves an existing subscriber alone

1. Buy `plus` at $9.
2. Publish a new version in `planVersions.ts` — append a `plus` entry at
   `version: 2` with a different price. **Never edit the v1 entry**; a test fails
   if you do, which is the point.
3. `pnpm dev` picks it up. The existing subscriber's row still pins `plus@v1`,
   their bill does not move, and their terms do not move.
4. Buy `plus` on a second account: it pins `v2`, pays the new price, and gets a
   **different Stripe Price**, because the lookup key is derived from the amount.

---

## Walking it on a preview deployment

Everything above forwards webhooks to **your machine**. A preview is the one
thing local cannot show you: Stripe's hosted Checkout page, in a real browser,
against a real deployment with the real CSP. It works, and there is exactly one
thing that makes it different from local.

**The database is safe.** A preview points at a disposable database (`caesura_preview`), never
production (`environments-and-deploys.md`), and `coolify-preview.yml` applies pending
migrations to it before the deploy (it sets `PREVIEW_DB_IS_DISPOSABLE=true` for that step) — so `0021` and `0022`
are already there. Test-mode subscription rows land somewhere throwaway.

### The webhook can reach a preview, if the gate exempts it

**The preview is behind basic auth** (`environments-and-deploys.md`, *Testing
against a preview deployment*), and Stripe cannot send basic auth. With the
gate over the whole host, both ways of delivering an event, a dashboard
endpoint and `stripe listen --forward-to https://preview.caesura.today/...`,
get a 401 and grant nothing. So **a Stripe walk on the preview needs the gate to
exempt `/api/stripe/webhook`, and only that path**: the route authenticates
itself by verifying Stripe's signature, so the exemption exposes nothing else.
The recipe is manual Traefik labels, in `docs/ops/coolify-vps.md` (*The gate,
and which way to set it up*). The native toggle gates every path and is fine
only when no Stripe walk is planned.

Without the exemption, forward to local instead:
`stripe listen --forward-to localhost:3001/api/stripe/webhook` reaches your
own dev server, not the preview, so it proves nothing about the preview's own
flow. Walk the preview without a webhook (below) or set up the exemption.

**The webhook matters more here than anywhere else in the app**, because it is
the *sole writer* (ADR-047). Without it a checkout completes, Stripe takes the
test payment, and the account is granted nothing — which looks exactly like a
broken product and is really an endpoint that was never registered.

With the exemption in place there are two ways to get the event to a preview:

**1. A dashboard endpoint** at the preview's `/api/stripe/webhook`, in Stripe's
test mode. Its `whsec_` is the `caesura-preview` application's `STRIPE_WEBHOOK_SECRET`. A test-mode
event applies only on the deployment its checkout began on (the
`deploymentOrigin` metadata `startCheckout` writes), so a second endpoint hearing
the same event records it as `unattributable` and grants nothing.

**2. `stripe listen` forwarding to the preview**, which needs no registration
(the exemption makes the URL reachable without a credential, so the command
carries none):

```bash
stripe listen --forward-to https://preview.caesura.today/api/stripe/webhook
```

**The catch is the signing secret.** `stripe listen` mints a NEW `whsec_` each
run, and the deployment reads `STRIPE_WEBHOOK_SECRET` when it starts, so every
restart of the CLI means updating `caesura-preview`'s variable and restarting the preview.
Fine for one proving run; miserable as a loop. Iterate locally, and spend a
preview only on the thing local cannot show.

**If neither is worth it**, walk the preview without a webhook and know
what you are looking at: Checkout renders, takes the test card, and returns to
`?checkout=cs_…`; the pending screen waits, and after twenty polls says it is
taking a while. That is the honest failure of a webhook that never lands — what a
real user would see if the endpoint were down, and worth seeing once on purpose.

### Setting it up

1. **Set the keys on the `caesura-preview` application in Coolify** (not `caesura-web`) — `STRIPE_SECRET_KEY` (`sk_test_`,
   and read *The one rule* again before you paste) and `STRIPE_WEBHOOK_SECRET`.
2. **Make sure the gate exempts `/api/stripe/webhook`** (the check is in
   `coolify-vps.md`: an unsigned POST must not answer 401), then **point Stripe
   at whichever route you chose.** With `stripe listen` there is
   nothing to register; otherwise it is a dashboard endpoint.
   Subscribe to the types `HANDLED` lists in `webhook.ts`:
   `checkout.session.completed`, `customer.subscription.created|updated|deleted`,
   `invoice.payment_failed`, `invoice.payment_succeeded`, and `charge.refunded`,
   which is optional on a non-live endpoint: it only feeds Umami's revenue, and
   test mode sends nothing.
3. **Take the signing secret from whichever one you used.** `stripe listen`
   prints its own `whsec_` per session; a dashboard endpoint has a different one.
   They are not interchangeable, and the wrong one verifies nothing — a failure
   that looks like Stripe being down rather than like a wrong variable.
4. **Restart the preview**, because the container reads its environment when it starts.
5. **Check it took**: sign in, open `/plans`. The "not available on this
   deployment" banner is gone when `billingConfigured()` is true.

**A dashboard endpoint pointed at a preview must be deleted when the PR
merges.** It retries forever against a URL that no longer answers, and the
failures sit in the Stripe dashboard looking like a product that is broken.

### Getting yourself in

A preview is behind basic auth (the `PREVIEW_BASIC_AUTH` credential, from your
password manager): open its URL, give the browser that, then sign in as you
would anywhere.

### What a preview actually proves, which is less than you would think

**Hosted Checkout barely benefits from one.** The payment page is served by
`checkout.stripe.com` and is byte-identical whether you arrived from localhost or
from a deployment. Nothing in this flow loads a third-party script into our pages
or puts anything in an iframe — it is a redirect out and a redirect back — so the
CSP risk that usually makes a preview worth the trouble does not apply. Compare
the embedded-checkout alternative, which would put Stripe in an iframe and need
`frame-src` opened; *that* would be worth walking on a deployment.

**The one thing local genuinely cannot show you is the raw body.** Signature
verification is computed over the exact bytes Stripe sent, and body handling is
the classic thing that differs between a dev server and a deployed runtime — a
framework that helpfully parses JSON for you breaks `verifyStripeSignature` and
breaks it *only once deployed*. One delivery landing on a preview and verifying
is the proof. It is worth a redeploy; it is not worth a loop.

Otherwise: the return landing on the pending screen, the account being granted,
and the Billing Portal opening are all worth seeing once on a deployment because
they are cheap once the webhook reaches you at all.

**Leave the rest local.** Test Clocks, out-of-order delivery, a bad signature and
the three-day grace window are all faster and more controllable through
`stripe listen` and `stripe trigger`, and none of them look any different on a
deployment. A preview is for proving the hosted pieces, not for re-walking the
suite.

---

## Testing on production

Production holds the live pair, and since ADR-076 it can hold the test pair
beside it, so a paid flow can be walked there with `4242 4242 4242 4242` and no
real money. What it buys is checked by the code rather than by you: a test-mode
event is recorded `livemode = false`, and every money read (MRR, the underwater
report, the tier panel) counts live only.

Once:

1. **Make a dedicated Stripe sandbox for production, and register its webhook
   endpoint.** Not the account's shared test mode that local and every preview
   use: Stripe delivers each test-mode event to every endpoint in that test
   account, so production would hear every developer's and every preview's
   checkout, naming accounts it does not have or, by a coincidence of id, does.
   In the Stripe dashboard, create a sandbox → Developers → Webhooks → add an
   endpoint at production's `/api/stripe/webhook`, for the same events as the
   live one. Its signing secret is the `whsec_` for step 2. 
2. **Set the pair in Coolify's Production scope**: `STRIPE_TEST_SECRET_KEY` (the
   sandbox's own `sk_test_`) and `STRIPE_TEST_WEBHOOK_SECRET` (step 1's
   `whsec_`).
3. **Restart the application.** Coolify injects variables when it starts the container.

Then, each time: switch the account on in the console (its account page's
**Stripe test mode**, which M47 part 3 adds; until then checkout sells in the
primary pair's mode, live on production), sign in as it, and buy with `4242…`. The account holds
the plan with `plan_livemode = false`, and the console's money panels do not
move. That is the M47 walk.

**A red `mode-mismatch` delivery in Stripe's dashboard means the two signing
secrets are crossed**: the test endpoint's `whsec_` is in `STRIPE_WEBHOOK_SECRET`,
or the live one's in `STRIPE_TEST_WEBHOOK_SECRET`. Nothing was written for it.

**A test-mode delivery answered `unattributable`** was recorded and applied to
nothing: its subscription carries no `deploymentOrigin`, or another
deployment's, or names an account this database does not have. That is the
code holding the line step 1 draws; if it happens often, the test pair is the
shared test mode's rather than a sandbox's.

### What Umami hears, and how to see a refund (M65)

A **live** delivery that is newly claimed and applied also tells Umami: `payment`
(amount paid in major units, currency, plan), `subscription-started`,
`plan-changed` (only when the plan differs) and `subscription-canceled`. A replay
sends nothing, so a retry never doubles revenue, and **test mode sends nothing**:
a test checkout, including every walk above, leaves Umami unchanged. That is the
test, not a gap; do not look for the event.

To see a `refund`, you need a live one: refund a real charge from the dashboard
(the live endpoint must subscribe to `charge.refunded`, `docs/ops/coolify-vps.md`),
then look for a `refund` event with negative `revenue` in Umami's event list
for that visitor. Its integration test is
`webhook.int.test.ts`, *the analytics a delivery sends*. `charge.refunded` is
claimed and recorded in `billing_events` like any handled event. A partial
refund writes nothing to `subscriptions`; a full refund (the charge's whole
amount back, in one step or several) also cancels that charge's subscription
in Stripe immediately and drops the account to free (Mitchell, 2026-12-12),
so do not fully refund a charge whose subscription should stay on. Refund
part of it instead.

---

## Things that cost money and how not to do them

- **Do not use your own card to "check the real thing works".** If you need
  confidence in live mode, Stripe's own dashboard shows a successful test-mode
  charge with the same code path. The only thing live mode adds is a real bank.
- **Do not point a live key at a preview deployment.** Preview URLs are shared,
  and a preview with live keys is a checkout anyone with the link can complete.
- **Do not leave a test clock attached to anything that matters.** Clocks can be
  advanced by anyone with dashboard access, and a subscription on a clock is a
  subscription whose dates are somebody's toy.
- **Do not create Prices by hand in the dashboard.** `stripePriceFor` creates
  them from the committed plan file under a derived lookup key, and a hand-made
  Price carrying the same key is how the pricing page and the card statement end
  up disagreeing — the one billing bug that errors nowhere. If you have already
  done it, delete it in test mode and let the code make it.

---

## Cleaning up

Test mode is disposable and deleting it costs nothing:

```bash
stripe customers list --limit 100      # test-mode customers only
stripe customers delete cus_...        # takes its subscriptions with it
```

Locally, `pnpm db:reset` clears `subscriptions` and `billing_events` with
everything else. **On preview and production, `billing_events` must never be
swept** — the row *is* the idempotency guarantee, and deleting old rows re-opens
replay for exactly the events old enough that nobody is watching.
