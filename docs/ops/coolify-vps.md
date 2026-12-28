# Running Caesura on the box (M59, M64)

How Caesura runs on its one box: the server, Coolify, Postgres and its backups,
the SSH tunnel, Umami, the two applications (production and the one preview),
the crons, the costs and how to roll back. M59 built the first box
(`docs/plans/2026-11-06-M59-self-host-on-coolify-vps.md`, deleted at M59's close on
2026-11-24; `docs/plans/README.md`, *Retrieving a deleted plan*); M64 moved the
database onto it, off Neon, and replaced the box
(`docs/milestones/M64-one-cheap-box-own-postgres.md`, ADR-093; its plan was deleted at the
close, 2026-11-27).
**Names only. A value never goes in this file**, a PR or a log; values move from
tool to tool. Tokens and passwords live in Coolify and the operator's password
manager, not here.

## The box

- **Provider: Netcup (2026-11-26).** A Netcup VPS 1000 G12 in Manassas, VA:
  4 vCPU, 8 GB, 128 GB SSD, `linux/amd64`, Ubuntu 24.04, EUR 16.11 a month at
  checkout. M64 first picked an OVHcloud VPS-2, but OVHcloud had no US stock, so
  it was ruled out. This is the one place a provider is named: every other doc
  says "the box". The address is in Coolify, not here.
- **Coolify** answers on `http://<the box>:8000` (the dashboard, `coolify.caesura.today`
  once its DNS record is up). Concurrent builds are set to 1. Nothing builds on
  the box once production is on images (*Images built in Actions*), so the old
  4 GB `next build` spike (KI-2026-11-14-d) is gone.
- **Firewall (`ufw`):** 22, 80, 443, 8000. Postgres has no public port.
- **Swap:** a 2 GB swap file, a cushion and not a plan: memory is sized for
  production, one preview, Postgres, Redis and Umami together.
- **What runs on it**, as Coolify resources on one private network:
  `caesura-web` (production), `caesura-preview` (the one preview), Postgres 17
  with pgvector (*Postgres*), Redis with serverless-redis-http (the cache) and
  Umami (*Umami*). Redis and Umami's database are not published to the internet:
  `caesura-redis-http` has no domain (Coolify generates an sslip.io one on
  create; remove it). It must have *consistent container name* on, because
  `KV_REST_API_URL` names it by its bare resource ID; with it off the container gets a
  timestamp suffix, the name does not resolve, and the cache fails open silently
  (KI-2026-11-15-a).
- **One web container each.** Production and preview each run a single web
  container, and the assistant's Stop registry (`askStop.ts`, in memory) depends on it:
  a second replica would answer a Stop for a turn it is not running with a miss, and
  the client would fall back to hanging up, which loses the proposal card.
- **DNS** is a Cloudflare zone since 2026-11-09 (Vercel DNS stopped taking writes when the
  account was blocked). The domain is a Vercel-resold registration, so its nameservers are
  set in Vercel's domain dashboard. The apex, `www`, `staging.`, `coolify.`, `umami.`
  and `preview.` are A records to the box. The apex and `www` are **proxied (orange
  cloud)**, with SSL Full (strict) (M64, corrected 2026-11-26); the others are **DNS-only
  (grey cloud)**, so Let's Encrypt and HSTS are the box's. The email records (SPF, DKIM, DMARC, MX)
  and a CAA for `letsencrypt.org` sit in the same zone. A Cloudflare API token with DNS edit
  on the zone lives with the operator, not here.

## Costs

The target was a bill under about $20 a month for everything. Measured, not
asserted (M64 decision 14): the gate records the monthly bill before and after.

| Line | Before M64 | After |
|---|---|---|
| The box | Hetzner `cpx31`, Ashburn: 73.49/mo | about 8.50 to 10/mo (Netcup, above) |
| Database | Neon: its last invoice (the gate records it) | none: Postgres is on the box |
| Backups | none beyond Neon's history window | Cloudflare R2, a 14-day nightly dump: cents |
| Analytics | Plausible, on the old box | Umami, on the new one: none |
| Builds | on the box | GitHub Actions minutes (`docs/guidelines/ci-cost-and-capacity.md`) |

The old box (Hetzner `caesura-1`, with its IPs and firewall) is deleted after a
day with no rollback. Neon is suspended or dropped to its free plan, not deleted,
for two weeks after the cutover. Deleting the Neon project is a follow-up on
Mitchell's OK. `docs/ops/cheap-operations.md` is the 2026-10-25 analysis and its
Neon and Vercel prices are history.

## The image

The root `Dockerfile`, built from the repo root, **in GitHub Actions** (*Images
built in Actions*). It installs with pnpm (the version in the root
`package.json`), runs the public-origin check, copies the map worker, runs
`next build`, and ships only the standalone server, as a non-root user on port
3000. It migrates nothing: `next build` has no database to migrate. Locally:
`docker build --platform linux/amd64 .` (the placeholder `DATABASE_URL` is
enough).

The image has a `HEALTHCHECK` that runs `node` against `GET /api/health`, which
answers `{"ok":true}` without a session and without the database, so Docker's
container health reads "healthy" only once the server is serving. **Coolify's own
healthcheck is off** for the application: the Dockerfile's governs. (Two checkers
disagreeing about the same container is how a healthy deploy gets rolled back.)

Both applications are Coolify "Docker image" applications (*Images built in
Actions*); the image's port is 3000. The Dockerfile still reads its build
variables as BuildKit secrets (`--mount=type=secret,id=<NAME>,required=false`,
`# syntax=` pin 1.12), which is how the workflow passes them.

## Environment variables, by name

Runtime variables are set in Coolify on each application. The **build**
variables (the public ones Next inlines into the browser bundle: `PUBLIC_ORIGIN`,
`APP_ENV`, `NEXT_PUBLIC_*`) are **not** set in Coolify any more: they are Actions
variables with a `PRODUCTION_` or `PREVIEW_` prefix, passed to the image build as
BuildKit **secrets** (`--mount=type=secret,id=<NAME>,required=false`), never as
build arguments, so none is in a layer, an `ENV`, `docker history` or a build
log. The image build holds no `DATABASE_URL`: `next build` only needs one to
exist, and the Dockerfile stands in a placeholder. The build log prints one
`[docker] <NAME>: from build secret | from build arg | unset` line per name
(never a value). A new build-time variable needs a `--mount` line and a name in
the loop in the Dockerfile, or it is silently absent, and an Actions variable
for each image. The Dockerfile's `ARG`s are only the fallback for a laptop
`docker build --build-arg`.

| Name | Production | Preview | Note |
|---|---|---|---|
| `DATABASE_URL` | runtime | runtime | Runtime only: the image build has no database. Production: the `caesura` database on the box's private network (`sslmode=disable`, no pooler). `caesura-preview`: `caesura_preview`, never production's (see *Previews*) |
| `APP_ENV` | `production` | `preview` | Runtime on the application, and an Actions variable for the build (`PRODUCTION_APP_ENV` and `PREVIEW_APP_ENV`) |
| `PREVIEW_DB_IS_DISPOSABLE` | never set | set by `coolify-preview.yml` | Not a Coolify variable: the workflow sets it for the migrate step, which also refuses any database not named `caesura_preview` |
| `PUBLIC_ORIGIN` | `https://caesura.today`, build and runtime | build and runtime | `lib/deployment/env.ts`. **Build too**: prerendered pages bake `metadataBase` from it, and without it they name `http://localhost:3001` as their canonical (found 2026-11-09). `scripts/check-public-origin.mjs` fails a production build that lacks it |
| `APP_VERSION` | runtime | runtime | `lib/deployment/env.ts` |
| `NEXT_PUBLIC_UMAMI_SRC`, `NEXT_PUBLIC_UMAMI_WEBSITE_ID` | build | build | Umami. The tag is absent when either is unset. Since M65 the browser loads the script from our own origin (`/m/s.js`) and posts events to `/m/e`; the route handlers `app/m/s.js` and `app/m/e` proxy both to `UMAMI_INTERNAL_URL` (below), read at runtime |
| `UMAMI_ID_SECRET` | **not set** (verified 2026-12-27) | not set | Key of the HMAC that makes a signed-in visitor's distinct id (M65, ADR-097 decision 1): `HMAC-SHA256(secret, users.id)`, 32 hex characters, computed on the server. It is absent from production, so nobody is identified and every visitor is anonymous — the identity feature is silently off until Mitchell sets it. Any long random string; rotating it splits every identified visitor in Umami in two, so rotate only on a leak |
| `UMAMI_BOARD_SHARE_URLS`, `UMAMI_PUBLIC_URL` | runtime | runtime | The console's *Analytics* tab and the account page's *View in Umami* (M65 decisions 4, 8, 9; `docs/ops/analytics.md`). `UMAMI_BOARD_SHARE_URLS` is one JSON object of the four boards' view-only share links; `UMAMI_PUBLIC_URL` is Umami as an operator's browser reaches it. Both server-only, read behind the admin gate; unset, the tab says *Not configured* and the button is absent |
| `GSC_SERVICE_ACCOUNT_JSON`, `UMAMI_API_KEY` | runtime | runtime | The console's *Search performance* section (M65 decisions 16 and 17; `docs/ops/analytics.md`). `GSC_SERVICE_ACCOUNT_JSON` is a Google service account's key file as one JSON string, read-only on the `sc-domain:caesura.today` property. `UMAMI_API_KEY` is an Umami API key the server reads annotations with, for the release markers. Both server-only; unset, the section reads *Search Console unavailable* and the boards above it still render |
| `UMAMI_INTERNAL_URL`, `UMAMI_WEBSITE_ID` | runtime | runtime | Server-sent analytics events (M65, ADR-097). `UMAMI_INTERNAL_URL` is Umami's address on Coolify's private network (e.g. `http://umami:3000`), never public; unset, every send is a no-op **and `/m/s.js` and `/m/e` answer 404**, so the tracker never loads. `UMAMI_WEBSITE_ID` is the website the events are filed under and falls back to `NEXT_PUBLIC_UMAMI_WEBSITE_ID`, so set it only if the two differ. A send times out after 2 seconds and never fails a request |
| `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE`, `NEXT_PUBLIC_SENTRY_PROFILE_SESSION_SAMPLE_RATE`, `NEXT_PUBLIC_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE`, `NEXT_PUBLIC_SENTRY_REPLAYS_SESSION_SAMPLE_RATE` | build | build | Sentry, browser side |
| `SENTRY_TRACES_SAMPLE_RATE`, `SENTRY_PROFILE_SESSION_SAMPLE_RATE` | runtime | runtime | Sentry, server side |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | runtime | runtime | Google sign-in |
| `AUTH_SECRET`, `AUTH_URL` | runtime | runtime | Auth.js. Off Vercel, Auth.js trusts no host unless `AUTH_URL` (the public origin) or `AUTH_TRUST_HOST=true` is set, and every visitor then reads as signed out. **`AUTH_URL` must equal the public origin** (`https://caesura.today` in production, the same as `PUBLIC_ORIGIN`): without it Auth.js builds its origin from the container's bind address and sends `https://0.0.0.0:3000/api/auth/callback/google` as the OAuth callback, which Google refuses (found at the cutover). With `AUTH_URL` set, `proxy.ts` must build its rewrites from the request's own URL, not Auth.js's copy of it (fixed 2026-11-09) |
| `API_TOKEN_PEPPER`, `API_TOKEN_PEPPER_PREVIOUS`, `COVER_PROXY_SECRET`, `INVITE_SUPER_CODE`, `CRON_SECRET` | runtime | runtime | Secrets the app signs or checks with |
| `ADMIN_USER_IDS` | runtime | runtime | |
| `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `AI_LIVE`, `AI_MODEL`, `AI_MODEL_CHEAP`, `AI_MODEL_MID`, `AI_MODEL_STRONG`, `AI_CLASSIFIER_MODEL`, `AI_FALLBACK_CHEAP`, `AI_FALLBACK_MID`, `AI_FALLBACK_STRONG` | runtime | runtime | The assistant. `OPENROUTER_API_KEY` must be set before any `AI_MODEL_*` or `AI_FALLBACK_*` names a non-`anthropic/` id, or every turn fails. `/security` reads them when it renders (it is not prerendered), so its "Your data" paragraph follows what the running server holds |
| `EMBEDDING_URL`, `EMBEDDING_MODEL` | runtime | runtime | The TEI service's internal URL (port 80, no trailing slash) and the model it serves; they must name the same model (*TEI*, ADR-094). Unset `EMBEDDING_URL` means no embedding: the sweep skips and retrieval returns nothing |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`; `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_WEBHOOK_SECRET` | runtime | test keys only | |
| `RESEND_API_KEY`, `RESEND_EMAIL_DOMAIN` | runtime | runtime | Sign-in email |
| `LOCATIONIQ_API_KEY`, `UNSPLASH_ACCESS_KEY` | runtime | runtime | Geocoding, cover photos |
| `CACHE_DRIVER`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` | runtime | runtime | Cache through serverless-redis-http on the box. The URL is the private service address, never public |
| `FLAG_AI_LIVE` | runtime | runtime | The `ai-live` flag; `true` is the only value that turns it on. See `environments-and-deploys.md`, *Feature flags* |
| `RAG_PLAN_RETRIEVAL` | `1` (since 2026-12-12) | `0` | Plan retrieval. Set `1` only once TEI answers and `embed-days` has drained `pending` to 0 (*TEI*), then redeploy |

There is no `VERCEL_AUTOMATION_BYPASS_SECRET`: previews are public and NOINDEX, so
there is nothing to bypass. A `VERCEL_*` variable left on the application does
nothing after the cutover except feed the fallbacks in `lib/deployment/env.ts`;
delete them.

The Vercel-copy leftovers are gone: `NEXT_PUBLIC_VERCEL_ENV`, `LOCATION_API_KEY` and
`UNSPLASHED_ACCESS_KEY` were verified absent from `caesura-web` on 2026-12-27 (env key
names read through the Coolify API). What that same check found still set and unread:
`NEXT_PUBLIC_PLAUSIBLE_DOMAIN` and `NEXT_PUBLIC_PLAUSIBLE_SRC` (Umami replaced
Plausible), and seven preview-scope duplicate entries on `caesura-web` itself —
previews are a separate application, so the duplicates are inert but invite the
KI-2026-09-06-h class of confusion. Both are delete candidates (`KI-20261109-b`,
updated). The check also found keys set in production that this table does not name —
`AUTH_REDIRECT_PROXY_URL`, `AUTH_TRUST_HOST`, `EXTERNAL_DATA_CONTACT`, `MFA_SECRET_KEY`,
`SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_OTLP_TRACES_URL`, `SENTRY_PROJECT`,
`SENTRY_PUBLIC_KEY` — undocumented rather than necessarily wrong; the Sentry
org/project/token set reads as build/upload leftovers.

**Embeddings live in the app's own Postgres.** `day_embeddings` is a pgvector table in it
(the `vector` extension, migration `0054`; `vector(384)` since `0080`). There is no Upstash Vector, and no index to move. The vectors come from the TEI service below.

## TEI

Embeddings are computed on the box (ADR-094), not by a hosted API. One Coolify service,
shared by production and previews (it is stateless):

- **App:** Coolify application `caesura-embeddings`, uuid `son3xz6gjrgcdrc4q8qbhxeb`, consistent container name
  on, so its internal hostname is the uuid.
- **Image:** `ghcr.io/huggingface/text-embeddings-inference:cpu-1.8.2`, the tag `docker-compose.yml` and
  `.github/workflows/recall-eval.yml` use. Bump all three together.
- **Model:** env `MODEL_ID=BAAI/bge-small-en-v1.5` (TEI reads it in place of `--model-id`; Coolify's image app takes
  no start command). It won the D3 recall eval (recall-eval run 48869413165): macro recall@5 0.827 against 0.820 for
  `intfloat/multilingual-e5-small`, bar 0.7 (OpenAI scored 0.84); run 48911654999, dispatched on main, scored bge
  0.827 again. A persistent volume at `/data` keeps a restart from downloading the model again.
- **Network:** no domain, no public port. `EMBEDDING_URL=http://son3xz6gjrgcdrc4q8qbhxeb:80` and
  `EMBEDDING_MODEL=BAAI/bge-small-en-v1.5` on both `caesura-web` and `caesura-preview`; `OPENAI_API_KEY` is set on
  neither.
- **Memory:** limit **1536 MB**. At 1 GB it sat at 1015 MiB of 1024 (99%) after the first drain (2026-12-12 ~00:50Z,
  `docker stats`), so Mitchell raised it; the milestone's estimate of 300–500 MB was wrong for TEI's CPU build. The same
  reading of the box: `free -m` total 7945, used 3428, available 4516, swap 450 of 2047; web 406 MiB, Coolify 500,
  Umami 259, the rest under 120 each.
- **Health:** health check on `GET /health`, which answers 200 once the model is loaded. If TEI is down, retrieval
  degrades to no examples and the sweep leaves rows `pending`; nothing else breaks.
- **Changing the model:** change `MODEL_ID` and `EMBEDDING_MODEL` together. The sweep re-embeds every row whose
  `embedding_model` differs, in `embed-days` batches. Read `dead` as well as `pending` after the first run:
  `pending` falling to 0 with `dead` above 0 means rows gave up, not that the drain finished.
- **Previews:** `caesura-preview` has its own `CRON_SECRET` (random, not production's) and a task `embed-days (manual)`, disabled, so a preview embeds only when someone presses *Execute now*. It writes to `caesura_preview` only. M67's check, 2026-12-12: 50 embedded on the first run.
- **The first drain (2026-12-12):** 17 runs of `embed-days` by hand embedded 833 days and tombstoned 26, `dead` 0,
  `pending` 0; the first scheduled run (01:00:08Z) claimed 0, `pending` 0.
- **Choosing a model:** dispatch `recall-eval` (Actions) once per candidate and compare macro recall@5 against the
  0.7 bar (`docs/evals/gate1-recall-runbook.md`); the score is the last line of the job's log.

## Deploy

`main` deploys to production through `.github/workflows/deploy-production.yml`,
on every push (ADR-091): it applies pending migrations, checks production has
them all, builds the image in Actions and deploys it to `caesura-web` through
Coolify's API, and waits for the deployment to finish. A failed migration deploys
nothing. No build migrates: the image build has no database (*Images built in
Actions*).

**`caesura-web` is an image application, with no Git source,** so no GitHub
webhook can deploy a push ahead of the workflow's migration (the way PR 752's
code served for 20 hours without migration 0078, KI-2026-11-15-b). If it is ever
recreated from a Git repository, turn Auto Deploy OFF (Configuration → Advanced)
before the first push.

What the workflow needs: the `COOLIFY_API_TOKEN` repository secret, the one token
for production and previews, with `read` (to follow a deployment to finished),
`write` (to set the image tag) and `deploy` (to queue it), never `root`; the
`COOLIFY_APP_UUID` variable; `PRODUCTION_DATABASE_URL`.
The call is `POST /api/v1/deploy?uuid=<app>&force=false` (`GET` answers "use
POST" on v4.7.5), then `GET /api/v1/deployments/<deployment uuid>` until its
`status` is `finished`, `failed` or `cancelled-by-user`
(`scripts/coolify-deploy.mjs`).

Once the new container answers its health check it reads every page in its own
sitemap, signed out, to fill the library's cache before crawlers ask (ADR-063, amendment
2026-11-19), again once a day, and again a minute after a publish, unpublish, rename or rank
change clears the library's lists (amendment 2026-11-21, logged as `[warm-up] the library's
lists were cleared; reading them again in 60 s`). Its log shows `[warm-up] read <ok> of <n> public pages`
a few minutes after the deploy, or `[warm-up] skipped: <why>`. After that, each
library read that still reaches Postgres logs `[library] cache miss: <what was read>`
(2026-11-20): a steady run of them is a steady load of reads, and the key names the
page kind, filter or page number a crawler asked for. Since 2026-11-22 a stranger's lists come
from one entry, `snapshot`, so its misses should be one after each deploy or clear; a
`library snapshot too large to cache` line means the library outgrew one entry and the lists
are back to one read per URL (ADR-063, amendment 2026-11-22).

By hand: Actions → *deploy-production* → Run workflow on `main` (migrates, then
deploys the head). The dashboard's Redeploy and redeploying an older deployment
(*Rollback*, below) still work and skip the migration step, which is fine: the
schema only moves forward, and every migration works with the code deployed before it (ADR-091).

### Traefik labels are hand-edited (2026-11-09)

Next's standalone server copies a rewrite's target into the response as
`x-middleware-rewrite` (`resolve-routes.js`, after `proxy.ts` has returned), so
every library page told its visitor `x-middleware-rewrite: /playbooks/cached`.
`proxy.ts` cannot drop it: it is the header the rewrite itself travels on. The
App Router client reads `x-nextjs-rewritten-path`, so Traefik strips it:

```
traefik.http.middlewares.strip-next-internal.headers.customresponseheaders.X-Middleware-Rewrite=
```

with `strip-next-internal` appended to the `middlewares=` of each `https-*`
router. To keep those labels, **Readonly labels is off** on `caesura-web`
(Advanced), and Coolify no longer regenerates them. So after adding or changing
a domain: switch Readonly labels on, save, copy the regenerated labels, switch
it off, and put the middleware back. Check: `curl -sI https://caesura.today/playbooks`
shows no `x-middleware-rewrite`.

`ClientHost` `10.0.1.1` in `/data/coolify/proxy/access.log` is the app calling
its own public URL from inside the container (Docker's bridge gateway), not a
visitor whose address was lost: visitors log their own address.

## Previews

**On demand only, and one at a time.** There is one preview application,
`caesura-preview`, at `https://preview.caesura.today` (M64 decisions 6 and 8;
*Images built in Actions* has its setup). A PR gets the preview only through
`.github/workflows/coolify-preview.yml`, when it carries the `preview` label
(`docs/guidelines/environments-and-deploys.md`, *Which pushes build a preview*,
has the why: KI-2026-11-14-d). Labelling a PR builds its image, migrates and seeds
the preview database, then deploys `web:pr-<n>` to that one application,
replacing the previous PR's, and takes the label off any other PR. Unlabelling or
closing the PR stops the app. Coolify's own git previews are not used, and no
per-PR URL exists.

- **The preview's database** is `caesura_preview`, one database in the box's
  Postgres shared by every PR in turn, never production's. The workflow migrates
  it and imports `content/` into it, without `--prune`, over the tunnel, before the
  new image is deployed (`apps/web/scripts/lib/build-steps.mjs`). The step refuses
  any database not named `caesura_preview`, and refuses to run without
  `PREVIEW_DB_IS_DISPOSABLE=true`, which the workflow sets. The role in
  `PREVIEW_DATABASE_URL` owns that database only. Verified on the box,
  2026-12-27: `postgres` is the only superuser; `caesura`, `caesura_preview`
  and `umami` are plain roles (no superuser, createdb or createrole); each
  database's `datacl` grants `CTc` to its owner only, with no PUBLIC entry;
  and `has_database_privilege('caesura_preview','caesura','CONNECT')` and
  `has_table_privilege('caesura_preview','public.users','SELECT')` both
  return false. Preview code cannot reach production data at the role level,
  not only by configuration.
- **A preview cannot inherit production's `DATABASE_URL`**, because it is a
  separate application with its own variables (the KI-2026-09-06-h failure came
  from Coolify filling a preview scope from production's). Still check, when
  creating `caesura-preview`: its `DATABASE_URL` names `caesura_preview`.
  The same goes for every other variable whose production value must not reach a
  preview: `STRIPE_*` (test keys only), `FLAG_AI_LIVE`, `CRON_SECRET` if a preview
  should not run the sweeps.
- **`version` in `GET /api/health`** is the commit baked into the image as
  `IMAGE_COMMIT`. `phase-verifier` and `preview-link-check` wait for it to equal
  the PR head sha.
- **The preview is behind basic auth** (Mitchell, 2026-11-30; reverses the
  2026-11-08 "previews are public"). The reason: `AUTH_DEV_LOGIN=true` lets
  anyone sign in as any username, so a public preview with dev login is unsafe.
  It still carries `X-Robots-Tag: noindex, nofollow` on every response; the app
  sends that itself (`next.config.ts`) when `APP_ENV` is `preview`, read at build
  time, so `PREVIEW_APP_ENV=preview` is an Actions variable.
- **The gate, and which way to set it up.** The credential is `user:password`
  in the `PREVIEW_BASIC_AUTH` GitHub Actions secret and in Mitchell's password
  manager. The callers that send it, and what a 401 means, are in
  `environments-and-deploys.md`, *Testing against a preview deployment*.
  Stripe cannot send basic auth, so a gate over the whole host also 401s its
  webhook POST (`billing-without-spending-money.md`). Two setups:
  - **Recommended whenever Stripe preview walks are needed: manual labels with
    `/api/stripe/webhook` exempt** (below). The route authenticates itself:
    `webhook.ts` verifies Stripe's signature, so nothing else is exposed.
  - **The native toggle is fine only when no Stripe walk is planned**:
    `caesura-preview`, General, Security, Authentication on, with a username
    and password. It gates every path, the webhook included.

  Either way, redeploy after the change (labels are applied when the container
  starts), then check. Send the credential on stdin, never `-u` (the password
  would sit on argv, readable by every process on the host):
  `curl -sI https://preview.caesura.today/api/health` is `401`, and
  `curl -s -K - https://preview.caesura.today/api/health <<<"header = \"authorization: Basic $(printf %s "$PREVIEW_BASIC_AUTH" | base64 -w0)\""`
  reports a `version`. For the exemption also check
  `curl -s -o /dev/null -w '%{http_code}' -X POST https://preview.caesura.today/api/stripe/webhook`
  is **not** `401` (the route answers 400 to an unsigned POST).
- **Manual labels with the webhook exempt**
  (after https://coolify.io/docs/core/networking/proxy/traefik/basic-auth).
  The toggle only works while Label management is "Managed by Coolify", and
  the exemption needs a second router, so the toggle goes off first: switch
  Authentication off, then on `caesura-preview` (Advanced) set Label
  management to **"Managed manually"** (Readonly labels off). Start from the
  labels Coolify generated and keep them, then add:

  ```
  # the credential: a bcrypt hash from `htpasswd -nbB <user> <password>`,
  # every $ doubled to $$; never the plaintext
  traefik.http.middlewares.preview-auth.basicauth.users=<user>:<bcrypt hash with $ doubled>

  # the main HTTPS router gets the middleware: if its generated label already
  # has a `middlewares=` list, append `,preview-auth` to it, never replace it
  traefik.http.routers.https-0-<app uuid>.middlewares=preview-auth

  # a second HTTPS router for the webhook only: a higher priority (the longer
  # rule would win anyway; the explicit number keeps it from depending on
  # that), the same service and TLS, and no basic-auth middleware
  traefik.http.routers.https-0-<app uuid>-stripe.rule=Host(`preview.caesura.today`) && Path(`/api/stripe/webhook`)
  traefik.http.routers.https-0-<app uuid>-stripe.priority=100
  traefik.http.routers.https-0-<app uuid>-stripe.entryPoints=https
  traefik.http.routers.https-0-<app uuid>-stripe.tls=true
  traefik.http.routers.https-0-<app uuid>-stripe.tls.certresolver=letsencrypt
  traefik.http.routers.https-0-<app uuid>-stripe.service=<service-name-from-generated-labels>
  ```

  **Installing the app from the preview** needs no exemption: the page links the
  manifest with `crossorigin="use-credentials"`, so Chrome sends the password it
  already holds (PR 912; proven in desktop Chromium, not yet on Android). If a
  phone still gets no install offer, or only a shortcut, Mitchell adds a third
  router like the webhook's, `…-install`, with
  `rule=Host(`preview.caesura.today`) && (Path(`/manifest.webmanifest`) || PathPrefix(`/icons/`))`,
  and nothing else: both are public on production and hold nothing of anyone's.

  `<app uuid>` and the router names are the ones in the generated labels. For
  `<service-name-from-generated-labels>`, copy the exact service name from the
  generated label ending `loadbalancer.server.port` for `caesura-preview`
  (`traefik.http.services.<name>.loadbalancer.server.port`), before switching
  to manual management; do not derive it from the router name. Copy the
  `certresolver` too, if yours is named differently.
  Mitchell should confirm in Advanced that Readonly labels is on for
  `caesura-preview` before starting: this repo cannot see that live state, and
  `caesura-web`'s hand edit (*Traefik labels are hand-edited*) is a separate
  app. If `strip-next-internal` is wanted on the preview too, add it to the
  main router's `middlewares=` (`preview-auth,strip-next-internal`). Redeploy,
  then run both checks above, and a third: a POST to `/api/stripe/webhook`
  without credentials must return 400 (Stripe-signature missing), not 401.
  The `caesura-web` production app is not gated and is untouched.
- **Environment checklist for `caesura-preview`** (Mitchell, in this order; every
  one a runtime variable on the application unless noted):
  1. `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`: the same Google OAuth client as production.
  2. `AUTH_SECRET`: the same value as production (the redirect proxy forwards a
     callback that production's secret must be able to read).
  3. `AUTH_URL` and `PUBLIC_ORIGIN`: `https://preview.caesura.today`.
  4. `AUTH_REDIRECT_PROXY_URL=https://caesura.today/api/auth`. Redeploy **both**
     apps afterwards (`environments-and-deploys.md`, *Signing in with Google on a preview*).
  5. `APP_ENV=preview`. (It is read at build time as well: the Actions variable
     `PREVIEW_APP_ENV=preview` covers the image.)
  6. `AUTH_DEV_LOGIN=true`, **only once the gate is on and checked** (the curl above
     answers 401 without the credential). Never before.
- **The workflow needs**, on the GitHub repository: `COOLIFY_API_TOKEN` (an
  Actions secret, permissions as under *Deploys*), `COOLIFY_PREVIEW_APP_UUID`
  (an Actions variable) and the tunnel and database secrets listed under *Images
  built in Actions*. Without them it warns and passes, and no preview is built.
  `preview-link-check.yml` also reads `PREVIEW_BASIC_AUTH` (an Actions secret);
  without it, once the gate is on, it fails with "preview is gated".

## Maintenance

`MAINTENANCE_MODE=true` on the application, then a restart (seconds), puts the
site behind one static notice (M64 decision 9). Unset it and restart to end it.
Pages answer 503 with the notice, `Retry-After: 600` and `noindex`; `/.well-known` and `/oauth` answer
`503 {"error":"maintenance"}`. `/api` is outside the proxy (it would buffer
every request body), so maintenance does not stop API writes: at the cutover those
stop by making the old database's application role read-only
(`ALTER ROLE <app role> SET default_transaction_read_only = on`, then end its open
sessions; set it back to `off` first on rollback; cutover runbook step 2). Until
then, and after, API, MCP, cron and sign-in requests still run and fail on the
read-only database, so clients see a server error (likely 500, no `Retry-After`),
not a 503. `/api/health`
stays 200 and adds `"maintenance":true`, so Coolify's rollout and the
container healthcheck keep passing. The notice reads no database. Used for the cutover to the new box;
`COMPARE_DB_A=<url> COMPARE_DB_B=<url> node scripts/compare-databases.mjs` compares the two databases
before and after (read-only, one snapshot per side; exits 1 on any
difference, 2 if it could not compare). It checks table row counts, migrations,
the `vector` extension and the HNSW index, not row contents or sequences. Expect equality only with maintenance
on: a live source keeps taking writes after the dump.

## Postgres

Postgres 17 with pgvector (`pgvector/pgvector:pg17`, the image CI and
`docker-compose.yml` use), a Coolify database resource on the box (M64 decision 1,
ADR-093). The only extension is `vector` (migration `0054`).

- **No public port.** The applications reach it on Coolify's private network, by
  the resource's internal name, with `sslmode=disable` (the traffic never leaves
  the box). Its host port is bound to `127.0.0.1` only, which is what the tunnel
  forwards to. Check after any change to the resource: `nc -vz <public ip> 5432`
  from outside must fail.
- **Databases and roles**, one role each, none a superuser: `caesura` (production),
  `caesura_preview` (the preview, a role that owns that database only) and
  `umami`. No application role can read another's database.
- **One pool per server.** `server/db/client.ts` sets `max: 10`, an idle timeout
  and a connect timeout. There is no pooler (no PgBouncer), so a connection string
  is the same for the app, a migration and a dump: DDL is safe from any of them.
- **Connection budget**, against Postgres's `max_connections` (default 100), worst
  case about 70: 10 per app process, two apps (`caesura-web`, `caesura-preview`)
  doubled during a rolling deploy (40), Umami's pool (about 5 by Prisma's default,
  not measured), the preview import (up to 11) and Actions sessions through the
  tunnel (migrate, state, compare; a few). Re-add this before raising a pool's `max`.
- **The ops database commands** (`db:migrate`, `db:state`, the compare script) run
  from Actions over the tunnel, never from a laptop shell with production's URL.
  The one other allowed production read path is a read-only query in Coolify's
  Terminal on the Postgres resource (needs Mitchell's Coolify login): the
  `ai-usage` skill's `ledger.sql` goes this way. Anything that needs a
  `DATABASE_URL` on a laptop, such as the paid evals, has no allowed path.

## Tunnel

Postgres listens on the box's loopback only (ADR-093). Actions
reaches it through an SSH tunnel that `.github/actions/db-tunnel` opens before
any step that names `PRODUCTION_DATABASE_URL`; `scripts/check-workflow-tunnel.mjs`
fails CI if a workflow names it without that step.

- **The user.** `tunnel` on the box, with no shell privileges beyond forwarding.
  Its `authorized_keys` line is restricted:
  `restrict,port-forwarding,permitopen="127.0.0.1:5432" ssh-ed25519 <deploy key>`,
  so the key can open that one forward and nothing else.
- **The forward.** `ssh -N -L 15432:127.0.0.1:5432 tunnel@<host>`, so on the
  runner the database is `127.0.0.1:15432`. `PRODUCTION_DATABASE_URL` carries
  that host and port, not the box's address.
- **The secrets, by name.** `BOX_SSH_KEY` (the private deploy key),
  `BOX_SSH_KNOWN_HOSTS` (the box's host key line, from `ssh-keyscan` checked
  against the box's own fingerprint) and `BOX_SSH_HOST`. The host key is pinned
  and `StrictHostKeyChecking` stays on. Run `ssh-keyscan` against the exact
  `BOX_SSH_HOST` value (name or IP, as written there): the pinned line is matched
  by that string, and a mismatch fails closed with a bare "Host key verification
  failed". The tunnel connects on port 22.
- **The order at cutover.** The tunnel step runs unconditionally on every
  deploy, so (1) set the three secrets, (2) merge, (3) re-point
  `PRODUCTION_DATABASE_URL`. Merging first fails every push-to-main deploy at
  the tunnel step; re-pointing first fails it at connect time.
- **sslmode.** The re-pointed URL must name it: `sslmode=disable`. `client.ts`
  applies `withExplicitSslMode`, and under pg@8 `require` means `verify-full`,
  which fails against the box's self-signed certificate and against `127.0.0.1`.
- **Not killed explicitly.** A composite action has no post step; the runner is
  discarded when the job ends. The action assumes ephemeral runners: on a
  self-hosted one it would leak the tunnel process. The private key is deleted
  once the forward is up, so later steps cannot read it.

## Images built in Actions

M64 (D6 and D8). `deploy-production.yml` and `coolify-preview.yml` build the
Dockerfile on a runner, push `ghcr.io/<repo>/web:<tag>` (`<sha>` for production,
`pr-<n>-<sha>` for a preview, so each push is a new tag; GHCR keeps them all, prune by hand), and call Coolify, which only pulls and runs the tag
(`scripts/coolify-deploy.mjs` and `scripts/coolify-preview.mjs` set
`docker_registry_image_tag` on the application, then deploy). The milestone is
`docs/milestones/M64-one-cheap-box-own-postgres.md`.

- **Two applications**, both "Docker image" applications with no git source:
  `caesura-web` (production) and `caesura-preview` at
  `https://preview.caesura.today`. Each names `ghcr.io/<repo>/web` as its image.
  Coolify must be able to pull from GHCR: a private package needs a registry
  login on the box (a read-only token).
- **`IMAGE_COMMIT`** is baked into the image by the build (from the
  `SOURCE_COMMIT` build argument), so `/api/health`'s `version` works with no git
  source and no *Include Source Commit in Build*. It is not baked as
  `SOURCE_COMMIT`: Coolify sets `SOURCE_COMMIT=HEAD` in every Docker-image
  application's container, over the image's value, and health then reported
  `HEAD`.
- **Actions variables**, per image: the public build variables with a
  `PRODUCTION_` or `PREVIEW_` prefix (`PRODUCTION_PUBLIC_ORIGIN`,
  `PRODUCTION_NEXT_PUBLIC_UMAMI_*`, `PRODUCTION_NEXT_PUBLIC_SENTRY_*`, and the
  same for `PREVIEW_`). `COOLIFY_APP_UUID` stays `caesura-web`'s;
  **`COOLIFY_PREVIEW_APP_UUID`** is `caesura-preview`'s. An unset or empty
  variable is left out of the build (`scripts/build-secrets.mjs` filters the
  list, because build-push-action rejects an empty secret), so the build never
  fails on one. Only `PRODUCTION_PUBLIC_ORIGIN` is required:
  `scripts/check-public-origin.mjs` refuses a production build without it.
- **Secrets**: `COOLIFY_API_TOKEN`, permissions as under *Deploys*.
  **`PREVIEW_DATABASE_URL`** is `caesura_preview` on `127.0.0.1:15432` (the
  tunnel), with a role that owns that database only. `build-steps.mjs` refuses to
  migrate any other database name, and `PREVIEW_DB_IS_DISPOSABLE=true` is set by
  the workflow, never by Coolify.
- **The preview app's runtime variables** (set on `caesura-preview` in Coolify,
  not in Actions): `DATABASE_URL` for `caesura_preview` on the box's private
  network, `APP_ENV=preview`, and test keys only for `STRIPE_*`. The image build
  holds no database URL.
- **`APP_ENV=preview` at runtime is the guard's only trigger.** The image's
  build secret is not in the running container, so `assertPreviewDatabase`
  (`apps/web/src/instrumentation.ts`) is a no-op on `caesura-preview` unless
  `APP_ENV=preview` is set there by hand. Check it at O6.
- **Trust.** After the tunnel opens, the PR head's own code runs on the runner
  (`build-migrate.mjs`, the Docker build) with the tunnel key's reach: the whole
  Postgres on the box, production's database included, not only
  `caesura_preview`. Forks are excluded, so the trust is push access, which can
  already edit the workflow; this is an accepted risk. The `remove` job checks
  out the default branch, not the PR, because it holds `COOLIFY_API_TOKEN`.
- **Not yet proven**, until the box is up (O6): that `APP_ENV=preview` is set on the
  preview app, that GHCR can be pulled from the
  box, that Coolify accepts the `docker_registry_image_tag` PATCH and the
  `/stop` call with the token's permissions, and that the preview's runtime
  `DATABASE_URL` names `caesura_preview` (the server refuses to start a preview
  that names another database).

## Umami

Umami replaced Plausible (M64 decision 4). It is a Coolify service on the box with
its own database and role (`umami`) in the box's Postgres, answering at
`https://umami.caesura.today`. The app loads its script from
`NEXT_PUBLIC_UMAMI_SRC` and names the site by `NEXT_PUBLIC_UMAMI_WEBSITE_ID`
(both build variables; the script is absent unless both are set).

**First-party script (M65 decision 11).** The browser never talks to Umami's host:
the page asks our own origin for `/m/s.js` and posts events to `/m/e`, and
the route handlers `app/m/s.js` and `app/m/e` (`server/analytics/proxy.ts`) proxy
both to `UMAMI_INTERNAL_URL` at the same paths, so the CSP names no Umami origin.
The proxy sends Umami only `User-Agent`, `Accept-Language`, `Content-Type`,
and the visitor's address as `X-Forwarded-For` and `X-Real-IP`; never a cookie,
`Authorization` or `Referer` (the tracker sends the referrer in its payload).
It is container to container, so it does not re-enter the box's public proxy,
which would replace the address with the box's own.

The **trusted hop** is the right-most `X-Forwarded-For` entry, the connection
Traefik accepted; entries to its left and `X-Real-IP` are the browser's and are
never read. On the orange-clouded apex and `www` that hop is a Cloudflare edge,
so the visitor is taken from `CF-Connecting-IP`, but only when the hop is inside
Cloudflare's published ranges (`CLOUDFLARE` in `server/analytics/proxy.ts`; a
request sent straight to the box with a forged header is not believed). On the
grey-clouded hosts (`preview.`, `staging.`) the hop is the visitor. So a phone's
country is only checked on production, never on `preview.`. If Cloudflare adds a
range that is missing from the list, visitors behind it are filed under the edge
address until it is added. With no `X-Forwarded-For` (local) Umami sees the
container. For that to work, set these on the **Umami service** in Coolify:
`TRACKER_SCRIPT_NAME=/m/s.js` and `COLLECT_API_ENDPOINT=/m/e`. (The format of
those two values was not checked against Umami's docs from the build
environment: confirm on the preview that `/m/s.js` returns JavaScript and that
the tracker posts to `/m/e`.) The paths are `ANALYTICS_SCRIPT_PATH` and
`ANALYTICS_COLLECT_PATH` in `lib/analytics.ts`.

**Identity (decisions 1 and 2).** `UMAMI_ID_SECRET` belongs on the app (table above)
but was verified **not set** in production on 2026-12-27, so identity is off and every
visitor is anonymous until Mitchell sets it.
A signed-in browser asks `/api/analytics/identity` and the script is given its
32-character distinct id plus exactly three properties: `plan`, `signup_week`
and `ref`. Do Not Track and Global Privacy Control each stop the script and every
event (decision 13).

It counts pageviews and the app's custom events (M65).

**Pinned (M65 decision 14).** The Coolify service pins `umami-software/umami` to a
3.5 tag (e.g. `v3.5.0`), never `latest`: the identity, boards and MCP work relies on
3.3 to 3.5 features. An upgrade is a choice, made by changing the tag here and in the
service, and checked against `docs/ops/analytics.md`.

**Boards in the console (M65 decisions 8 and 9).** `docs/ops/analytics.md` describes the
four boards and the three app variables that show them in `/admin?tab=analytics`
(`UMAMI_BOARD_SHARE_URLS`, `UMAMI_PUBLIC_URL`, `UMAMI_WEBSITE_ID`). On the **Umami
service** set `ALLOWED_FRAME_URLS=https://caesura.today`, or the embeds are refused.
`next.config.ts` gives `/admin` alone a `frame-src` for the origin of
`NEXT_PUBLIC_UMAMI_SRC`, a build variable, so changing Umami's host needs a rebuild.

**Search performance (M65 decisions 16 and 17).** `docs/ops/analytics.md` has the steps:
a Google service account added to Search Console as a restricted user, its key set as
`GSC_SERVICE_ACCOUNT_JSON`, and a second Umami API key set as `UMAMI_API_KEY`, here and as a
GitHub secret. Unset, the section reads *Search Console unavailable* and the tab renders.

**Left off (M65 decision 12).** Session replay off; Umami's error tracking off (Sentry
has it). The MCP server is on and **read-only**, behind an Umami API key that lives in
Mitchell's connector settings, not in this repo or in Coolify. It is on only while the
**Umami service** has `MCP_ENABLED=1`: unset, `https://umami.caesura.today/mcp` answers 404
(it was, until 2026-12-04); set, it answers 401 to a request with no key.

**Stripe's live endpoint must subscribe to `charge.refunded` (M65 decision 6).** A
dashboard step, since nothing in the repo can do it: Stripe → Developers →
Webhooks → the live endpoint at `/api/stripe/webhook` → add `charge.refunded`.
Until it is added no refund reaches Umami and its revenue reads as gross. The
other sends (`payment`, `subscription-started`, `plan-changed`,
`subscription-canceled`) ride on events the endpoint already receives. The
sandbox endpoint (test mode) needs nothing: test mode sends nothing to Umami.

Plausible's history starts 2026-11-09 and Umami cannot import it. A CSV export of
Plausible's data was put in the backup bucket before Plausible was switched off.

## Crons

Three Coolify **scheduled tasks** on `caesura-web`, each a `curl` to the app's own
route with `Authorization: Bearer $CRON_SECRET` (the app checks it,
`server/cronAuth.ts`). Never an in-app timer (M59 decision 8).

| Route | When (UTC) | Does |
|---|---|---|
| `/api/cron/embed-days` | `*/15 * * * *` | Embeds changed days into pgvector through TEI. Run it with *Execute now* after a model change and read `pending` fall to 0 |
| `/api/cron/tier-rollup` | 04:30 daily | Rewrites this week's plan-tier rollup rows (daily, so a missed day heals) |
| `/api/cron/discover-rank` | 04:17 daily (`17 4 * * *`) | Rewrites every public day's Discover rank row (ADR-090: the score decays) and clears the `discover-rank` cache tag only when the order a visitor sees moved; its answer's `cleared` says which. Was hourly until 2026-11-18 (ADR-090's amendment): every run woke Postgres |

Run one by hand to test it: Coolify → the application → Scheduled Tasks → the
task → *Execute now*, then read the task's execution log. A 401 is a wrong or
missing `CRON_SECRET` in the task's environment.

## Backups

A **nightly `pg_dump` to Cloudflare R2**, at 03:30 UTC, kept 14 days, from
Coolify's scheduled S3 backup on the Postgres resource (bucket `caesura-backups`,
with an S3 token scoped to it; the credentials live in Coolify). There is no
point-in-time restore: the worst case is losing up to a day of writes, which
Mitchell accepted (M64 decision 5). Umami's database is in the same Postgres, so
the same backup covers it. The Redis cache rebuilds itself and holds nothing worth
restoring.

**Restore drill** (gate box 3, repeat after any change to the backup): fetch one
dump from R2, restore it into a scratch database on the box, run
`COMPARE_DB_A=<source> COMPARE_DB_B=<scratch> node scripts/compare-databases.mjs`
and expect equality, then drop the scratch database. A backup nobody has restored
is not a backup.

**Restoring over `caesura`** (the cutover, or after losing the box's data):

1. Stop `caesura-web` and pause its scheduled tasks. Otherwise the drop fails with
   `55006 database "caesura" is being accessed by other users`, and a running app
   (or a cron) reconnects mid-restore. Check
   `SELECT count(*) FROM pg_stat_activity WHERE datname = 'caesura'` is `0`; end
   any straggler with `pg_terminate_backend(pid)` as the superuser.
2. `DROP DATABASE caesura;` then `CREATE DATABASE caesura OWNER caesura;`, and
   `CREATE EXTENSION vector;` in it as the superuser if the restore does not.
3. `pg_restore --no-owner --no-privileges --role=caesura -d caesura <dump>`,
   connected as the superuser so extensions can be created; `--role` makes every
   object be created as `caesura`. A dump from another provider carries that
   provider's owner and grants, which do not exist on the box; without these flags
   the tables stay owned by the superuser and the non-superuser `caesura` role gets
   `permission denied` on every query. Expect one non-fatal error, `must be owner of
   extension vector` from `COMMENT ON EXTENSION`: `pg_restore` still exits non-zero,
   so read the error list, and anything else is a stop. Fallback if objects came
   out owned by the superuser: as the superuser in `caesura`, `ALTER TABLE ...
   OWNER TO caesura` for each table in `pg_tables` (`public`) and `ALTER SEQUENCE
   ... OWNER TO caesura` for each sequence, or the coarser `GRANT ALL ON ALL TABLES
   IN SCHEMA public TO caesura` and the same `ON ALL SEQUENCES`. (`REASSIGN OWNED BY`
   the bootstrap superuser is not an option: it refuses roles Postgres needs.)
   The O6 rehearsal confirms which of these the box needs.
4. Check the app role can use it: connected as `caesura`, `SELECT count(*)` from a
   real table, then in a rolled-back transaction `INSERT` or `UPDATE` one row. A
   superuser's check passes even when the role cannot read, so never use one.
5. Compare with the app role's URL, then start `caesura-web` and its tasks.

The drill's scratch restore takes the same flags.

## Rollback

Production is DNS. The cutover to this box kept the old one, and Neon, untouched:

- **The new deploy is bad, the box is fine:** Coolify → `caesura-web` → Deployments
  → redeploy the previous one (an older image tag). Minutes. The schema stays where
  it is: migrations are forward-only, and expand/contract (ADR-091) is what keeps
  older code working against it. The next push to `main` deploys its head again
  through `deploy-production`.
- **The cutover failed, before any real user wrote:** point the apex and `www`
  A records back at the old box and turn maintenance off there (the runbook in the
  plan, O8). Neon was not written to after step 2, so nothing is lost. **After real
  writes**, the new box's rows have to be copied to Neon by hand first, which is why
  the window was short and walked straight away.
- **The box is bad later:** there is no second box. Order a new one, restore the
  latest R2 dump (*Backups*), point DNS at it, and accept losing up to a day.
  The old box and Neon are gone by then (the old box a day after cutover, Neon two
  weeks), so this is the cost of the single box M64 chose.
- **Vercel** stays paused, not deleted, for the same period; while its account is
  blocked (since 2026-11-08) it cannot serve.
