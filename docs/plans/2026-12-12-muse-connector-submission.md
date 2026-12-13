# Muse Connector Platform submission: plan

Written 2026-12-12. Checked against `origin/main`
`ba07a61b1b9b4fb61c3b4eb67ec4481eeb6ecc57` (2026-12-11). Source packet:
the Muse Connector Platform submission packet prepared 2026-12-12 and
reconfirmed against that SHA (kept outside the repo; its section numbers
are cited below as "packet section N"). Related records: ADR-063 (signup
open, invite gate retired 2026-10-03), ADR-083 (scope default as legacy
compatibility, with M55 and M60), ADR-089 (no self-serve account deletion
alternative today), KI-20261111-a (Poppy walkthrough proof still open).

This is a non-milestone plan. Delete it when the submission work closes:
either the connector is submitted and any review questions that need this
plan are answered, or Mitchell decides not to submit. Before deleting,
promote anything durable (decisions on deletion, retention, scope default,
or a free tier) to an ADR or a known-issue entry, per
`docs/plans/README.md`.

Nothing in this plan authorizes submitting to Meta, creating accounts,
running production migrations, or running live evals. Each of those needs
Mitchell's explicit go-ahead at the time.

Paths are relative to `apps/web/src/` unless they start with `packages/`,
`apps/` or `docs/`. Sizes are rough: S is hours, M is a day or two, L is
multi-day or needs a product decision first.

## Where things stand, in one paragraph

Caesura already has a production MCP server with 27 tools, OAuth 2.0 with
PKCE, a consent screen where reads start ticked and writes start unticked,
a security page and security.txt, developer docs, and OpenAPI 2.13.0. The
submission blockers are not the connector. They are the missing privacy
and terms pages, the reviewer test-account path (Google-only sign-in plus
a Premium gate), and business identity facts only Mitchell can supply.
Everything else is disclosure, a decision, or a small fix.

## Slices, in order

| Slice | What | Depends on | State |
|---|---|---|---|
| 1 | This plan, `/privacy`, `/terms`, and links to them from signup and the public footers | Nothing | This PR (draft) |
| 2 | Mitchell confirms the remaining facts under "Decisions only Mitchell can make"; the legal-page decisions were made 2026-12-12 and applied to slice 1 | Slice 1 review | Decisions applied; effective date filled at deploy |
| 3 | Reviewer test-account path (gap 2) | Decided 2026-12-12: allowlisted password login (option B) | Being built, in its own PR |
| 4 | Deletion and retention policy, then the smallest honest implementation (gap 7) | Mitchell decision | Not started |
| 5 | Muse end-to-end verification and example-prompt transcripts (gaps 8 and 12) | A real Muse client; slice 3 helps | Not started |
| 6 | Optional polish: support page or FAQ, featured story. Gap 9 scope relaxation is draft PR #863 | Mitchell appetite | Gap 9 fix in PR #863; the rest not started |
| 7 | Submit, then keep the test account seeded and Premium while listed | Slices 1 to 5 | Not started |

Every slice targets `main` in its own PR. Slice 1 is deliberately narrow:
no new auth surface, no account deletion implementation, no Premium or
free-tier change, no scope catalogue or default change, no handler scope
relaxation, and no MCP tool change.

Decided 2026-12-12, after this plan's first draft, and recorded here so
the plan does not go stale: a free read-only connector tier will be
built (gap 4; its own slice, not this PR), the reviewer test account
will use an allowlisted password login (gap 2, option B) and that is
being built, and the gap 9 scope relaxation is draft PR #863.

## Deploy gate for the legal pages

Merging this PR presumably deploys to production, so merge is the
go-live moment for `/privacy` and `/terms`. The pages do not go live
until all four of these hold:

a. The refund implementation in PR #864 (a full refund ends Premium
   access and cancels renewal) is merged, or Mitchell explicitly
   accepts a manual Stripe-cancel runbook instead. Until one of those
   is true, the terms promise that a refund ends access and cancels
   renewal is not something the code does by itself: today the webhook
   records refunds and changes no subscription state.
b. The close-account slice ships (the closed flag, and whatever stops
   a closed account signing in), or Mitchell explicitly accepts that
   closing by email cannot yet end access. The manual email process
   is not equivalent to the closed flag: sign-in is Google only and
   there is no closed flag in the schema, so an operator cannot end a
   person's access by hand today. Accepting (b) means accepting that
   gap knowingly, not treating email as a substitute that works.
c. Stripe tax behavior is confirmed and enabled. No tax handling was
   found in the billing code (no `automatic_tax` anywhere under
   `apps/web/src`), and the terms say taxes are added where required,
   so checkout must actually add tax where required before that
   sentence is published.
d. The effective-date placeholder on each page is replaced with the
   publication date in the same deploy, never backdated.

Mitchell approving the words is necessary but not sufficient: the
gate above is what makes the published pages true.

## Gap by gap

### Gap 1. No privacy policy or terms pages (blocker)

Current state, with evidence: `/privacy` and `/terms` return 404 live
(checked 2026-12-12) and have no routes in the repo. The signup footnote
says "By continuing you agree to the terms and the privacy notice." as
unlinked plain text (`components/front/authCopy.ts`). The landing and
phone footers carry Privacy and Terms as plain text
(`components/front/LandingScreen.tsx`,
`components/front/PhoneFrontDoor.tsx`), with a comment saying a footer
link that 404s is worse than no link. There is no shared footer: the
developers, AI and security screens have their own smaller footers.

Fix in this PR: publish both pages following the front page pattern
(`app/(front)/<slug>/page.tsx` plus a screen in `components/front/`,
static, `pageMetadata`, JSON-LD, own share image in `apps/web/public/og/`,
colocated page test), drafted from the verified data practices in packet
section 4. Link them from the signup footnote, the landing and phone
footers, and the developers, AI and security footers. Add both to the
sitemap's static paths. Decided 2026-12-12 and applied to the drafts:
operator identity is an individual sole proprietor doing business as
Caesura, with no personal name on the site; governing law is California
with venue in the state or federal courts in Alameda County, small
claims either way, no arbitration, jury, or class-action waiver;
refunds are full on request within 30 days of a charge (see gap 4);
the pages take effect on the day they are published, with that date
filled in at deploy and never backdated; accounts are 13 and over,
paid plans 18 and over, under-13 accounts are closed if discovered, a
higher local consent age needs parent or guardian permission, and the
service is available worldwide except where prohibited by law;
closing an account flags it closed and retains the data, with erasure
by email where the law requires it (gap 7); processors are published
by name and purpose only, with no regions or detail; personal data is
not sold and anonymized data may improve the service, with no
published promise about advertising or model training beyond the
privacy page's factual cookies sentence that there is no advertising
cookie (decision 5 honored in substance); checkout
pricing is the source of truth, plans renew automatically until
cancelled, price changes get 30 days' notice and apply from the next
renewal, and taxes are added where required (gap 4); liability is
capped at the greater of $100 or the amount paid in the 12 months
before a claim, with no indirect or consequential damages and
carve-outs for fraud, willful misconduct, and non-waivable consumer
rights; material changes are posted on the site only and take effect
when posted, with a new effective date. The one placeholder left on
each page is the effective date itself, filled in at deploy.

Size and risk: M. The code is small; the risk is publishing a statement
that is not true, so every claim traces to packet section 4 or to a
recorded decision, and anything unconfirmed is left out. These drafts
are for Mitchell's review and are not legal advice. Legal review is
Mitchell's call.

Mitchell decision needed: approve the words before merge. The
decisions above were made 2026-12-12 and are in the drafts. Still
open: fill in the effective date at deploy (the publication day, not
backdated), create and verify the support mailbox (gap 3), and
confirm the processor list is complete in production, since the
pages now publish names and purposes only.

### Gap 2. No reviewer test-account path (blocker)

Current state: sign-in is Google OAuth only, with no password login. A
dev-login form exists only when `AUTH_DEV_LOGIN` is set on a
non-production deployment, and it takes an arbitrary username with no
secret, so it cannot be switched on in production as it stands. The test
account must also hold Premium or consent cannot complete; the 7-day
trial is Plus, which lacks the `api.tokens` entitlement, so the trial
does not enable the connector. Two-step sign-in (passkeys, TOTP, recovery
codes) is optional and sits on top of Google; if it is on, consent can
require a fresh second-factor check, so the reviewer account keeps it
off. Seeded data matters too: a current trip that is safe to edit and
undo, a future trip, a Notebook page, a private Playbook and a published
Playbook, or half the tools return empty lists.

Options (packet section 6, smallest first):

- A. Ask Meta first, build nothing. A dedicated Google test account,
  Premium granted through admin grants, seeded data, credentials through
  the form's secure channel. Zero code, but Google sign-in from an
  unfamiliar location commonly triggers verification challenges, which
  is the interactive MFA the guidelines exclude, and sharing a Google
  password sits badly with Google's terms.
- B. Allowlisted password login for exactly one reviewer account, with a
  hashed password, rate limiting, audit logging, a kill switch, and no
  public signup path. This cleanly meets the guideline as written. Cost
  is a new production auth surface and a permanent obligation to keep
  the account seeded, Premium, and rotated if the password leaks.
- C. Harden the existing dev login into a reviewer login. Less new code
  than B, but it stretches a mechanism designed to be environment-gated
  and secret-free, and may read as a backdoor in security review.
- D. Pre-authorized grant with no sign-in, if the platform supports it.
  Probably does not test the real connect flow.
- E. Remove the Premium gate or add a free read-only tier (gap 4). Helps,
  but does not solve sign-in by itself.

Recommendation was A as a question to Meta while preparing B as the
fallback. Decided 2026-12-12: B, the allowlisted password login for
exactly one reviewer account, and it is being built in its own PR.
This PR builds none of it. The free read-only tier (option E) was also
decided the same day; see gap 4.

Size and risk: B is M to L with real auth risk and needs its own plan
and tests. C is M with a worse story. D is S if Meta allows it.

Mitchell decision needed: no, decided. Still owed once it ships:
seed the reviewer account, keep it Premium and seeded while listed,
and keep two-step sign-in off for it.

### Gap 3. Business identity and support contact (blocker)

Current state: the support and security contact already exists.
`mitchell@demarcosoftware.com` is `SUPPORT_ADDRESS` in
`server/email/templates.ts`, appears in the public footers, and is named
by `/security` and `/.well-known/security.txt` (expiring 2027-10-01). The
landing and phone footers show a 2026 Caesura copyright line. No legal
entity or company name was found anywhere in the repo, and no distinct
support or help address exists.

Decided 2026-12-12: there is no legal entity. Caesura is operated by an
individual sole proprietor doing business as Caesura, and that wording,
with the existing public support address and no personal name, is what
the privacy and terms drafts now say. Also decided 2026-12-12: create
and publish `support@caesura.today`. Mitchell has not created that
mailbox yet, so the pages keep the verified
`mitchell@demarcosoftware.com` until he creates it and verifies it
receives mail; only then is the address swapped in the pages and the
form. Still open: the maintaining developer name, work email, and
company address the form asks for (those go to Meta privately, not on
the site).

Closed 2026-12-13: Mitchell decided he will not file a Fictitious
Business Name statement. It is not a submission blocker and is not to be
raised again.

Size and risk: S once Mitchell answers. Risk is inconsistency between
the site, the form, and the listing, so the same strings go everywhere.

Mitchell decision needed: partly decided 2026-12-12 (sole proprietor
trade name and the support address, above). Still open: creating and
verifying the `support@caesura.today` mailbox, maintaining developer
details, and whatever business verification evidence the form requests.
(The Fictitious Business Name filing was closed by Mitchell's decision
2026-12-13: he will not file one.)

### Gap 4. Premium paywall in front of the connector (review friction)

Current state: connecting any AI tool requires Premium, because only
`premium@v2` grants `api.tokens`. Prices in code
(`server/entitlements/planVersions.ts`, checked 2026-12-12): Plus is
$9 per month (`plus@v1`, 900 minor units) and Premium is $19 per month
(`premium@v2`, 1900). Billing is monthly only: Stripe Prices are
created with a monthly interval (`server/billing/stripeApi.ts`), the
price check refuses a non-monthly interval
(`server/billing/prices.ts`), and annual billing is recorded there as
deliberately not built. Confirm live pricing before submitting, since
code is not the billing dashboard. The 7-day Plus trial does not include
connector access. If Premium lapses, the grant is disabled without being
revoked, and resubscribing restores access with no new consent. A Muse
user who finds Caesura in the directory, signs up free, and tries to
connect hits a wall before getting any value. That is allowed if
disclosed, but it reads as a broken connector in end-to-end QA unless
the test account is Premium and the listing copy says Premium up front.

Fix: disclose plainly in the submission overview (drafted in packet
section 1) and seed a Premium test account. Decided 2026-12-12: build
a free read-only connector tier, which makes the listing usable and
fits the consent screen's read-first design, with writes staying
Premium. That is its own slice and is not in this PR; until it ships,
the Premium disclosure above is the honest one.

Size and risk: disclosure is S. A free tier is L: entitlement changes,
consent behavior, abuse and allowance questions, and pricing copy.

Refund policy decided 2026-12-12 and written into the terms draft:
cancel online in the account at any time, access through the end of the
paid period, full refund on request within 30 days of a charge (first
purchase or renewal, no questions, to the original payment method),
after 30 days no partial refunds except duplicate or erroneous charges,
a material outage preventing use, or where law requires, with
non-waivable consumer rights overriding. Also decided 2026-12-12: a
refund ends the paid access it covers, including Premium, when it is
issued and cancels renewal automatically; the account and data remain.
Pricing terms decided the same day and written in: the price shown at
checkout is the price that applies (no prices are hardcoded in the
terms), plans renew automatically until cancelled, price changes get
30 days' notice and apply from the next renewal, and taxes are added
where required. One check before the terms go live: no tax handling
was found in the billing code (no `automatic_tax` anywhere under
`apps/web/src`), so confirm the Stripe checkout setup actually adds
tax where required, or the taxes sentence overpromises. Two
implementation notes: there is no self-serve refund request, so
requests arrive by email to the support address and are actioned
manually in Stripe. Today whoever issues a refund must also end the
access and cancel the renewal there, because the webhook records
refunds for analytics and changes no subscription state
(`server/billing/webhook.ts`); PR #864 implements the decided
behavior (a full refund ends Premium and cancels renewal), and the
deploy gate above makes the pages wait for it or for Mitchell
explicitly accepting a manual Stripe-cancel runbook. The plans screen cancel confirmation
copy was fixed in this PR: it no longer says "nothing is refunded"
and instead points at the 30-day full-refund window in the terms
(`components/plans/PlansScreen.tsx`).

Mitchell decision needed: the free read-only tier is decided
(above). Still his: confirming live Premium pricing and the Stripe
tax setup (deploy gate item c). No decision needed to disclose. The
refund and pricing policies themselves are decided.

### Gap 5. MCP completeness limits (largely closed)

Current state: main has 27 MCP tools, including `create_trip`,
`update_trip`, `add_day`, `add_stop`, `update_stop`,
`apply_playbook_to_trip`, `undo_trip_change` and
`create_notebook_page`. `publish_playbook` is still the one clearly
public-facing sensitive write. What is missing: deleting anything,
removing a stop or day as its own action, inviting or sharing, managing
members, and billing or account actions. No delete, sharing, or invite
tool exists, which is deliberate in code and narrows the review surface.
The raw API can do some of that, which a reviewer may notice.

Fix: state the limits plainly in the overview, keep example prompts
inside them (packet section 1), and present `undo_trip_change` as the
way back from trip edits, with approval care because repeated calls undo
further changes. No tool changes in this PR.

Size and risk: S, copy only. Adding delete or sharing tools later is a
separate product and security decision.

Mitchell decision needed: no, unless he wants new tools before
submitting.

### Gap 6. Scope default grants everything (review friction)

Current state: there are 11 OAuth scopes. The explicit set the 27 tools
need is eight: `trips:read`, `trips:write`, `notebook:read`,
`notebook:write`, `library:read`, `library:write`, `account:read`,
`places:read`. An ordinary public client naming no scope, or only
`offline_access`, defaults to all 11, including `sharing:write`, which no
MCP tool needs. That default is intentional, tested
(`authorizeRequest.test.ts`), and documented in M55, M60 and ADR-083 as
legacy compatibility for clients that predate the rule that an agent says
what it needs. `private_key_jwt` Personal Agent clients must already name
scope. The consent screen mitigates the default because write scopes
start unticked.

Conclusion, already reached: do not change the scope-default behavior in
this PR. Changing it could break existing clients that send no scope and
would need its own compatibility check, test updates, and doc updates.
The submission instead requests the explicit eight-scope set and says so.

Size and risk: S to document in the submission. Changing the default is
M with compatibility risk, as a separate Mitchell decision.

Mitchell decision needed: only if he wants the default changed at all,
and then as its own slice, never folded into submission prep.

### Gap 7. Closing an account, export, and retention (review friction)

Current state: per-trip and per-Playbook export routes exist and download
that content as JSON. There is no whole-account export and no account
deletion flow; ADR-089 records that account deletion has no self-serve
alternative today. Retention is partly decided: agent feedback defaults
to 90 days, agent sessions are swept at 60 days from last seen, and
nightly database backups to Cloudflare R2 are kept 14 days, so deleted
content can persist in backups until rotation. It is partly undecided:
`ai_capability_gaps` is marked undecided in the schema, `ai_usage`
metadata is not pruned, and several record types are deliberately not
swept (entitlement grant history, revoked or expired token rows, billing
events, MFA attempts, weather and geocode caches). Soft deletes and trip
event history mean deleted or undone planning content can remain in
history. There is no general retention schedule for account content.

Decided 2026-12-12: closing an account flags it as closed and ends
access, and the data is retained after closing. It is called closing,
not deletion, and the pages must not promise deletion. Individual
erasure requests are honored by email where the law requires it. The
privacy and terms drafts now say exactly that, including that there
is not yet a self-serve way to close an account and closing is asked
for by email. Still owed as implementation, in its own slice: the
closed flag itself and whatever stops a closed account signing in
(no such flag was found in the schema on 2026-12-12), plus a
whole-account export. Disconnecting the connector revokes access but
deletes nothing, and the privacy page says so.

Size and risk: the policy decision is S to M and is Mitchell's. A
manual email path alone does not end access and is not equivalent to
the closed flag: sign-in is Google only and no closed flag exists, so
an operator cannot end a person's access by hand today. Self-serve
deletion is L: it touches event history, shared trips, published
Playbooks, billing records, and backups.

Mitchell decision needed: the policy is decided (above). Still open:
when the closed-flag implementation and whole-account export ship,
and the retention statement for logs. The deploy gate above makes
the pages wait for the close-account slice, or for Mitchell
explicitly accepting that closing by email cannot yet end access.

### Gap 8. Muse end-to-end auth verification (review friction)

Current state: Muse end-to-end behavior is unverified. KI-20261111-a is
still open, but its subject is the Poppy walkthrough proof still owed
after an OAuth outage that ended 2026-11-12; a Claude connector
reconnected and answered `whoami` after that. Do not cite that KI as
proof either way for Muse. The platform integration may behave
differently.

Fix: before submitting, walk the full connect, consent, read, write,
publish, unpublish, and disconnect flow with a real Muse client if
possible, and keep the evidence for review questions. Include the
failure paths: an unentitled account meeting the Premium banner, a grant
with write scopes left unticked, and a revoked connection. This is
plan-only in this PR; no live evals run without Mitchell asking.

Size and risk: S to M depending on client access. Risk is discovering a
real auth break late, which is the point of doing it before submitting.

Mitchell decision needed: yes, on when and how to run the walk, since it
needs a real account and possibly a paid client.

### Gap 9. Two read tools ask for more scope than their data needs

Current state, confirmed on main: `search_library_cities` returns public
library city counts but requires `trips:read` with no alternative scope.
`list_discover_playbooks` requires `library:read` or `current:read` even
though published Playbooks are public and the handler declares a
signed-out public read. A grant that unticks `trips:read` loses city
search, and one that unticks `library:read` loses the Discover tool.

Fix: draft PR #863 relaxes both handlers to public reads that ask
for no scope, with handler tests. It is a separate PR from this one,
to keep this PR focused on the legal pages; no handler scope changes
here.

Size and risk: S to M. The risk is widening access by accident, so the
relaxation needs tests that prove private data stays private.

Mitchell decision needed: no. The fix is PR #863; merging it is his
call, as with every PR.

### Gap 10. Cover tools fetch image URLs server-side (document, do not rebuild)

Current state: `set_playbook_cover` and `set_trip_cover` take an https
image URL and Caesura fetches it, with guards in code: https only,
default port, no URL credentials, raster image types only (JPEG, PNG,
WebP, GIF, AVIF), a 10 MB cap counted as the body arrives, SVG refused,
at most 3 redirects, an 8 second timeout, and every resolved address on
every redirect hop must be a public address, with the socket pinned to
the checked address so DNS rebinding cannot swap it. Cover images are
served to viewers through a signed same-origin proxy with a 30-day CDN
cache, so the host never sees a viewer's IP, cookies, or referrer and a
cached copy exists; only Unsplash covers load directly from
images.unsplash.com.

Fix: none in code. Describe the guards in the tool documentation and in
the submission so security review does not have to discover them. The
privacy draft describes the split: Unsplash covers load from Unsplash,
and URL covers are fetched by Caesura's server on set and on cache
misses during viewing, then served from Caesura's origin.

Size and risk: S, documentation only.

Mitchell decision needed: no.

### Gap 11. Support page or FAQ (nice to have)

Current state: support is an email address in the footers and product
email. There is no support page, so directory users would email that
address cold.

Fix: either a small support page or FAQ for connector users (connecting,
scopes, disconnecting, Premium requirement, where to write), or a
deliberate decision that email plus the existing `/ai`, `/developers`
and `/security` pages are enough. This PR only surfaces the existing
contact consistently where the pattern already exists; it does not add
a support page. The public address becomes `support@caesura.today`
once Mitchell creates and verifies that mailbox (gap 3); until then
the pages keep `mitchell@demarcosoftware.com`.

Size and risk: S to M. Low risk; the cost is keeping another page true.

Mitchell decision needed: yes, whether he wants the page. The public
contact decision is made (gap 3); creating the mailbox is his action.

### Gap 12. Example-prompt testing (nice to have, cheap insurance)

Current state: packet section 1 drafts example prompts, each mapped to
real tools, and lists prompts deliberately not offered because no tool
supports them.

Fix: run the prompts against a seeded account with a real MCP client and
keep transcripts, including the sensitive publish prompt and its
unpublish reverse. Do this with gap 8 so one walk produces both kinds of
evidence.

Size and risk: S once a seeded account and client exist.

Mitchell decision needed: only on the account and client, as in gap 8.

### Gap 13. Featured-placement story (nice to have)

Current state: the usefulness beyond the browser is private trip and
Notebook data plus one-step publishing, with structured, permission
scoped access, version-checked Playbook edits, idempotent Playbook
creation, and an undo tool.

Fix: say that in one sentence in the overview, and check the icon under
a directory mask (`apps/web/public/icons/icon-512-v2.png` is a real
512 by 512 PNG; the maskable variant is byte-identical on main, so safe
padding still needs a visual check).

Size and risk: S.

Mitchell decision needed: confirm the icon is the current brand mark.

### Gap 14. Age and region posture (decided 2026-12-12)

Current state: no age or region restriction was found in the repo.

Decided 2026-12-12 and written into both pages: 13 and over for an
account, 18 and over to buy a paid plan, under-13 accounts not
allowed and closed if discovered, a higher local consent age needs
parent or guardian permission, and the service is available worldwide
except where prohibited by law. No age check exists in code; this is
a stated policy, not an enforced gate.

Size and risk: S. Getting it wrong is a legal exposure, which is why
it waited for Mitchell's answer.

Mitchell decision needed: no, decided.

## What this PR does, and what it deliberately does not

This PR (slice 1, draft):

- Adds this plan.
- Adds `/privacy` and `/terms` as static front pages with their own share
  images, drafted from packet section 4. The policy decisions of
  2026-12-12 are written in: operator identity, governing law and
  venue, refunds and their effect on access, effective date on
  publication, age and region posture, closing an account with data
  retained, processors by name and purpose only, no sale of personal
  data with anonymized use to improve the service, checkout pricing
  with automatic renewal and 30 days' price-change notice, the
  liability cap, and material changes posted on the site only. The
  only placeholder left on each page is the effective date, filled in
  at deploy. The plans screen cancel copy now points at the 30-day
  refund window instead of saying nothing is refunded.
- Links Privacy and Terms from the signup footnote, the landing and
  phone footers, and the developers, AI and security footers, and adds
  both pages to the sitemap.
- Adds page tests for both pages and updates the signup, footer, and
  sitemap tests, red first.

Deliberately not in this PR, and why:

- Reviewer test-account auth (gap 2): decided 2026-12-12 as an
  allowlisted password login (option B) and being built in its own
  PR. A new auth surface does not belong in a legal-pages PR.
- Account deletion or whole-account export implementation (gap 7): the
  policy decision comes first; the privacy draft states the current
  state honestly instead of promising a flow that does not exist.
- Premium or free-tier changes (gap 4): the free read-only tier is
  decided and gets its own slice; nothing here changes entitlements.
- Scope catalogue or scope-default changes (gap 6): the default is
  intentional and tested; the submission requests the explicit
  eight-scope set instead.
- Handler scope relaxation (gap 9): that fix is draft PR #863, with
  its own tests, so this PR stays reviewable as legal pages plus
  links.
- MCP tool changes (gap 5): the tool set is largely complete; limits are
  disclosed, not rebuilt.
- Support page (gap 11), prompt transcripts (gap 12), and the Muse
  end-to-end walk (gap 8): they need Mitchell's choices, a seeded
  account, or a real client.

## Decisions only Mitchell can make

Decided 2026-12-12 and applied to the privacy and terms drafts, this
plan, and the packet:

- No legal entity; an individual sole proprietor doing business as
  Caesura, no personal name on the site. Mitchell decided 2026-12-13 he
  will not file a Fictitious Business Name statement; closed (gap 3).
- California governing law, venue in the state or federal courts in
  Alameda County, small claims either way, no arbitration or jury or
  class-action waiver.
- Effective date: the day the pages go live on caesura.today, filled
  in at deploy, never backdated. This is the one placeholder left on
  each page.
- Age and region: 13 and over for an account, 18 and over to pay,
  under-13 accounts closed if discovered, higher local consent age
  needs parent or guardian permission, worldwide except where
  prohibited by law (gap 14).
- Closing an account flags it closed and retains the data; erasure
  by email where the law requires it; no deletion promise (gap 7).
- Processors published by name and purpose only, no regions or
  detail. The Meta questionnaire may still ask for regions.
- Data use: no selling personal data; anonymized data may improve
  the service; no published promise about advertising or model
  training beyond the privacy page's factual cookies sentence that
  there is no advertising cookie. Decision 5 honored in substance.
- Pricing: checkout is the source of truth, automatic renewal until
  cancelled, 30 days' notice for price changes applying from the
  next renewal, taxes added where required (gap 4). Plus is $9 per
  month and Premium $19 per month in code, monthly only, no annual
  billing.
- Refunds: full refund on request within 30 days of a charge, and a
  refund ends the paid access it covers, including Premium, when
  issued and cancels renewal automatically; account and data remain.
- Liability cap: greater of $100 or the amount paid in the 12 months
  before a claim; no indirect or consequential damages; carve-outs
  for fraud, willful misconduct, and non-waivable consumer rights.
- Material changes: posted on the site only, effective when posted,
  with a new effective date. No email notice promise.
- Support contact: create and publish `support@caesura.today`.
  Pending Mitchell creating the mailbox and verifying it receives
  mail; the pages keep `mitchell@demarcosoftware.com` until then.
- Free read-only connector tier: decided 2026-12-12, to be built as
  its own slice, with writes staying Premium (gap 4).
- Reviewer test account: decided 2026-12-12 as an allowlisted
  password login for exactly one reviewer account (gap 2, option B),
  and being built in its own PR.
- Gap 9 scope relaxation: decided and implemented as draft PR #863,
  making both public library reads ask for no scope.

Still open:

1. Create and verify the `support@caesura.today` mailbox, then swap
   it into the pages and the form (gap 3). Maintaining developer
   name, work email, and company address for the form.
2. Confirm the processor list is complete and current in production.
   The pages publish names and purposes only, but the questionnaire
   may ask for regions and detail (Sentry sample rates and Replay
   masking, Umami pageview and IP handling and retention, whether
   the in-app assistant live flag is on, Cloudflare log retention,
   hosting details, encryption at rest, who has production access).
3. The deploy gate for the legal pages (above): PR #864 merged or a
   manual Stripe-cancel runbook explicitly accepted; the
   close-account slice shipped or Mitchell explicitly accepting
   that closing by email cannot yet end access (email alone is not
   equivalent, gap 7); Stripe tax behavior confirmed and enabled;
   the effective-date placeholder replaced in the same deploy.
   Whole-account export is still owed after that.
4. Confirm live pricing against the Stripe dashboard (gap 4). The
   free read-only tier is decided; building it is its own slice.
5. Reviewer account, once the allowlisted password login ships:
   seed it, keep it Premium and seeded while listed, two-step
   sign-in off (gap 2).
6. When and how to run the Muse end-to-end walk and prompt
   transcripts.
7. Whether the 512 icon is the current brand mark, checked under a
   directory mask.
8. Legal review of the pages, if he wants it. The words are his to
   approve before merge either way.

## Check commands for slice 1

Run from the worktree, with binaries invoked directly where the pnpm
wrappers are unreliable in the VM:

- Unit tests for the touched files:
  `cd apps/web && NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/vitest run -c vitest.unit.config.ts 'src/app/(front)/privacy/page.test.tsx' 'src/app/(front)/terms/page.test.tsx' src/app/sitemap.test.ts src/components/front/AuthScreen.test.tsx src/components/front/LandingScreen.test.tsx src/components/front/PhoneFrontDoor.test.tsx src/components/front/DevelopersScreen.test.tsx src/components/front/AiScreen.test.tsx src/components/front/SecurityScreen.test.tsx`
- Lint: root `pnpm lint`, which includes the docstring wall
  (`scripts/check-docstring-wall.mjs`). If the full root lint is
  infeasible in the VM, run the wall script directly plus eslint on the
  touched files and say so in the PR.
- Typecheck: `cd apps/web && ./node_modules/.bin/tsc --noEmit`, noting
  any pre-existing environment issue only after checking it exists on
  clean main.

Draft PRs run no CI in this repo. CI on the ready PR still has to verify
the full suite: typecheck, lint, unit, integration, and e2e.

## Submission-day checklist

Packet section 8 is the checklist, in order: legal pages live only
once the deploy gate above is satisfied, returning 200 with the
effective date filled in as the publication day in that deploy, identity and contacts consistent (support address swapped to
`support@caesura.today` once that mailbox exists and is verified), test account working as
a stranger with Premium active and two-step sign-in off, explicit
eight-scope set confirmed, tool table and classifications pasted,
questionnaire answers checked against the published privacy policy with
every confirmation resolved, icon checked, overview and disclosures
pasted with Premium and Google-only sign-in up front, credentials handed
over only through the form's secure channel, then submit and keep the
test account seeded and Premium while listed.
