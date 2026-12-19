# M48 — A planned trip starts from trips that already exist

**Status:** **Closed 2026-12-19 on Mitchell's word, gate 11 of 11.** Mitchell, 2026-12-19: *"Close out
M48, it's done ages ago, same with M53."* It was parked 2026-10-19 for M50. Boxes with repo evidence
cite it; five boxes are closed on his word alone, as amended below, and the retro says which. The
RAG stack merged on
2026-10-15/16 as PRs 459 to 467 (migration `0054_rag_day_embeddings`), and the Gate 1 eval,
PR 461, merged last, on 2026-10-17. It has served in production behind `RAG_PLAN_RETRIEVAL`
since 2026-10-17; M67 moved its embeddings onto the box's own TEI (ADR-094).
- **The flag is on in production from 2026-10-17** (Mitchell: *"Lets turn on the flag, and give it
  more time to prove itself … Im confident the quality will grow and the cost will decrease"*).
  `RAG_PLAN_RETRIEVAL=1` is set in Vercel's Production scope, and takes effect from the first
  production deploy after that. Production then held 344 `day_embeddings` rows and had served
  1 plan turn in the previous 30 days, so the measuring is slow: every plan turn before that
  deploy is the baseline, every one after it is the flag-on arm.
- **Decisions:** 2, 3, 5, 6, 7, 8, 9 and 10 are answered by what was built. Mitchell said on
  2026-10-17 to record them that way. Decision 4 is answered by his walk. 1 and 11 are open.
- **The index:** ADR-075.
- **The gate:** 11 of 11 boxes, 5 of them closed on Mitchell's word (below).
- **PR 461**, the Gate 1 eval, merged on 2026-10-17 (merge commit `97caeb0`), on Mitchell's
  call so it can be re-run from `main`. Where it lives and how it runs is below.

Minted on Mitchell's ask the same day (*"Add as a
upcoming milestone this new feature … its a starting point to validate the proposal, not the
final product"*), from a product brief by Sunny (PM), *Retrieval-augmented plan generation*,
2026-10-11. The brief is not in the repo, so what it asked for is restated here.

**The feature is what this milestone commits to. The brief's technical design is not.** Mitchell,
2026-10-11: the brief was written by an agent outside the repo that could not read all the code,
so *"focus on the feature, we can change the technical decisions"*. Its design is kept below as a
starting sketch, and scoping is free to replace any part of it.

It is placed last because what it saves scales with how many plan turns are served, and there are
few until there are users (Mitchell, 2026-10-03: users before AI cost). **Its first two gates are
offline and touch no serving code**, so they can run earlier than the row order says, beside
another milestone, without moving the row.

## Why this exists

A `plan` turn (*"plan me a 6 day food trip to Tokyo"*) is the most expensive turn the assistant
serves. It runs on the strongest model tier and writes a whole itinerary from nothing, and output
tokens are the dearest tokens there are.

Caesura already holds itineraries the model never sees: the seeded playbooks, and trips people
have built. Every plan turn works out again what those already know.

**The feature:** when someone asks for a plan, the assistant finds a few example days that fit the
request and adapts them, instead of inventing every day. The traveller gets a plan at least as
good as today's. Caesura spends less producing it.

**Success is dollars per plan turn**, read from the M31 ledger. If that number does not move, the
milestone stops and nothing ships.

## What the feature has to be, whatever it is built from

1. **The plan is no worse.** Quality is judged against today's plans before anything ships.
2. **The user's request wins over any example.** Examples are adapted, never copied out.
3. **Examples first, the model alone as the fallback.** Every plan turn looks for examples and
   builds from them when it finds any. If none fit, or the lookup fails or is too slow, the model
   plans from nothing exactly as it does today, so a turn is never broken by this. Confirmed by
   Mitchell, 2026-10-11: *"we still want to be able to build using the model if we fail to
   retrieve from the rag, but we should lean on using the rag first."*
4. **Nobody's private trip informs somebody else's plan.**
5. **It turns off.** With its flag off, the assistant behaves as it does today.
6. **It is proven cheaply before it is built.** Two offline checks come first: that relevant
   example days can be found for real requests, and that plans built from them cost less at the
   same quality. Failing either ends the milestone with no serving code written.
7. **It is not a classifier change and not a search feature.** It runs only on turns already
   classified `plan`. Searching playbooks by meaning in Discover is a separate feature.

## The brief's sketch (a starting point; any of it can change)

- **Examples are days**, not whole trips and not single stops, found by similarity to the request
  in a vector index. **The index is pgvector in the Postgres the app already has (Neon)**, not a
  separate vector service. Mitchell, 2026-10-12: *"I actually didnt realize we could use our
  existing DB for a vector db using pgvector in neon"*. This replaces the Upstash Vector index he
  created on 2026-10-11 to test with (hybrid: dense `TEXT_EMBEDDING_3_SMALL` hosted by Upstash,
  cosine, BM25 sparse), which this milestone no longer uses.
- **Days are embedded when they are written**, never while a turn is waiting.
- **A plan turn retrieves about 8 candidate days** and puts the best few in front of the model.
- **A later second pass** has a cheap model judge each candidate before it is used. The brief
  calls this a *"Jev evidence filter"* with *"one packed `noul` per candidate"*. Neither term
  exists in this repo, so Sunny needs to say what they mean before that phase is scoped.
- **Three phases:** examples on the same tier as today; then the second pass; then a cheaper tier.
- **Three gates:** recall@5 ≥ 0.7 over 20 to 30 real requests; ≥ 25% fewer output tokens or one
  tier down at equal quality over 10 prompts; then live numbers under a flag.

## What the repo adds to that

Notes for whoever scopes this, from reading the code the brief's author could not.

- **A plan turn writes suggestions, not commands** (M40, ADR-067), so examples go in ahead of
  that path, and *"which examples the turn used"* has to be something a suggestion can answer.
- **Examples cost input tokens, and a plan turn is several model steps**, so they are paid for on
  each step unless cached. Fewer output tokens does not by itself mean a cheaper turn. Measure
  dollars.
- **Nobody has recorded what a plan turn costs today or how many there are.** The ledger has it.
  The whole AI budget is $20 a month, which caps what this can save right now.
- **The seeded corpus is 19 playbook bundle files.** The first check should also count how many
  real requests have any fitting example at all.
- **The brief's second gate changes the examples and the tier together**, so a pass could not say
  which one did it.
- **Example text written by other users is outside text in the prompt.** ADR-043 already says
  how that arrives: as a labelled data block.
- **An example has to be forgettable.** An unpublished or moderated playbook (M12), or a deleted
  trip, must stop being used.
- **Private trip text is sent to a hosted embedding model.** Decided, no notice to users: Mitchell, 2026-10-17: *"the data in the app is ours, we don't need to communicate that with users."*
- **pgvector is an extension, not a new store**, so embeddings are rows: they sit beside the days
  they describe, are removed with them, and each Neon branch (preview, production) has its own.
  Three things come with it that the Upstash index hid:
  - **Local and CI Postgres had to change image**, since stock `postgres:17` does not ship
    pgvector. Both now run `pgvector/pgvector:pg17` (CI since PR 459; `docker-compose.yml` in
    PR 470).
  - **Nothing embeds the text any more.** Upstash hosted the embedding model. With pgvector the
    app calls one itself, on write and once per plan turn for the request, and that call is a
    cost and a failure the fallback in commitment 3 has to cover.
  - **The sparse half of hybrid search is not built in.** Postgres full-text search is the
    nearest thing to the BM25 the Upstash index had, and it is a second query to merge.

## Decisions

Recorded 2026-10-17 from the code that merged. Mitchell said to mark them answered. Each entry
gives the original recommendation, then what was built. Where the build differs from the
recommendation, the entry says so.

About the feature:

1. **Is the baseline worth beating?** *Recommended:* first, run the `ai-usage` skill and record
   here the dollars per plan turn, the input and output split, and plan turns per month. If plan
   turns are a small share of spend, stop here.
   **Open.** No baseline has been recorded in the repo, and the serving code merged without one.
   Stage 1 of the Gate 2 runbook's rollout (`docs/evals/gate2-quality-runbook.md`) leaves the
   flag off "while baseline ledger numbers accumulate". Nobody has read those numbers yet.
2. **Whose itineraries are examples.** *Recommended:* seeded and published playbooks first. A
   user's own private trips come later, if at all. That keeps commitment 4 true by construction
   in the first build.
   **Answered, wider than recommended.** Both playbooks and trips are embedded, and the query
   decides who sees what (ADR-075 decision 6):
   - a public playbook is served to everyone, and a private one only to its owner;
   - a trip day is served only to the trip's owner and members, and not once the trip is deleted;
   - anything owned by `service-ai-library` is served to everyone (Mitchell, 2026-10-16), unless
     moderation takes it down.

   So commitment 4 holds because of the privacy predicate, not by construction. Before PR 470 an
   unpublished, moderated or deleted playbook kept being served until the sweep re-embedded it
   (audit 2026-10-16 §5.1); since then the predicate reads the source's live state (exit gate
   below). Trip text goes to
   the embedding provider whether or not the flag is on, by decision (no user notice; Mitchell,
   2026-10-17).
3. **Who gets examples** (Sunny's question 2). *Recommended:* any signed-in plan turn.
   **Answered as recommended.** Examples go to every turn classified `plan` while
   `RAG_PLAN_RETRIEVAL=1` is set (`server/ai/handleAskRequest.ts:709`). Retrieval runs as the
   asker, so each asker sees only what the privacy rule allows them. The flag is one environment
   variable for the whole deployment, not a per-user setting.
4. **How "no worse" is judged.** *Recommended:* the M33 eval harness plus Mitchell reading the
   plans side by side.
   **Partly answered.**
   - Gate 2 judges quality with an LLM judge on the cheap tier. The judge compares each arm with
     the baseline, with the position of the two plans randomised
     (`server/ai/eval/planRetrieval.gate2.judge.ts`, `planRetrieval.gate2.eval.ts`). It does not
     use the M33 harness.
   - The plans are built from a stand-in prompt, not the full production turn prompt, which the
     runbook records as a known limitation.
   - Mitchell reading the plans side by side is the `[walk]` box below. **He walked it** (said in
     session, 2026-10-17), and shipped improvements aimed at the cost after it.
5. **The bar for "examples can be found"** (Sunny's question 1). *Recommended:* recall@5 ≥ 0.7
   as proposed, plus the coverage count above.
   **Answered for recall, open for coverage.** The bar is macro recall@5 ≥ 0.7 over 25
   hand-labelled real requests. The eval that measures it merged on 2026-10-17 (PR 461). The
   coverage count, how many real requests have any fitting example at all, was never taken.
6. **The bar for "it costs less".** *Recommended:* ≥ 25% lower cost per plan turn at equal
   quality, in dollars, across three arms: today, today's tier with examples, a cheaper tier with
   examples. This replaces Sunny's question 4.
   **Answered differently from the recommendation.** Gate 2 uses Sunny's original bar: quality
   parity, plus either ≥ 25% fewer *output* tokens on the same tier, or the mid tier with
   examples matching the strong tier without them (the header of `planRetrieval.gate2.eval.ts`,
   and the runbook). It reports input and total tokens alongside, but not dollars. Cost in
   dollars is left to the ledger box of the exit gate.
7. **Whether the cheaper tier is part of this milestone.** *Recommended:* measure it offline here
   and decide on turning it on once there are live numbers.
   **Answered as recommended.** Arm C of Gate 2 measures the mid tier offline. The runbook's
   rollout stage 4 decides on the tier drop after a week of live numbers. Arm C's result is not
   recorded anywhere in the repo.

About how it is built:

8. **How examples are found.** The sketch says a vector index. The first offline check is the
   place to compare it with something plainer, such as filtering playbook days by city and tags,
   which needs no extension and no embedding call.
   **Answered: a vector index.** It is pgvector, searched with a dense HNSW query and full-text
   search, fused by reciprocal rank (ADR-075 decisions 1 and 4). The comparison with plain city
   and tag filtering was never run.
9. **The example unit** (Sunny's question 3). *Recommended:* the day.
   **Answered as recommended: the day** (`server/ai/chunks.ts`, ADR-075 decision 2).
10. **How the index is built and kept current**, if decision 8 keeps one. Where it lives is
    answered (Mitchell, 2026-10-12): pgvector in the app's own Postgres. Still open: which
    embedding model and how it is called, dense only or hybrid with full-text search, when days
    are embedded and removed, and the local and CI Postgres image. It gets an ADR.
    **Answered: ADR-075.**
    - **The model:** `openai/text-embedding-3-small` at 1536 dimensions, called through the AI
      Gateway, with its id in `serverConfig.embeddingModel`.
    - **The search:** hybrid, full-text search fused with the dense query by reciprocal rank.
    - **Embedding:** on write, through `pending_embeddings` and a daily cron sweep, which also
      tombstones the embeddings of a deleted source.
    - **The Postgres image:** `pgvector/pgvector:pg17` in CI and, from PR 470,
      in `docker-compose.yml`.
11. **What the second pass is**, once Sunny defines it. Until then it is out of scope.
    **Open.** Sunny has not yet said what the *"Jev evidence filter"* and *"one packed `noul`
    per candidate"* mean, and nothing for a second pass has been built.

## The Gate 1 eval (PR 461, on `main` since 2026-10-17)

PR 461, `sunny/rag-part3-gate1` (head `ebb8a19`), opened 2026-10-16 and merged to `main` on
2026-10-17 05:40 UTC as merge commit `97caeb0`. Mitchell merged it so the eval can be re-run from
`main` instead of from a branch. It added seven files and 1,365 lines
(`git diff --stat 97caeb0^1 97caeb0`):
- `apps/web/src/server/ai/eval/planRetrieval.recall.dataset.ts`: the 25 labelled queries;
- `apps/web/src/server/ai/eval/planRetrieval.recall.resolve.ts`: a resolver that looks labels up
  by name, with `planRetrieval.recall.resolve.test.ts`;
- `apps/web/src/server/ai/eval/planRetrieval.recall.eval.ts`: the paid recall eval;
- `apps/web/src/server/ai/eval/planRetrieval.recall.dataset.test.ts`: the free half (dataset
  invariants, labels resolved against the checked-in content), which runs in CI;
- `docs/evals/gate1-recall-runbook.md`;
- an optional `excludeSourceIds` parameter on `retrieveDayChunks` in
  `apps/web/src/server/ai/retrieval.ts`, which only the eval passes.

**How it is run** (the header of `planRetrieval.recall.eval.ts`, and the runbook):
- Fixture mode, which seeds the 19 playbook bundles and the Japan fixture trip into the lane's
  throwaway Postgres and embeds them through the real sweep:
  `RECALL_EVAL_CONFIRM=1 pnpm --filter web eval -- planRetrieval.recall`.
- Production mode, against an already-backfilled Neon database:
  `RECALL_EVAL_PRODUCTION=1 RECALL_EVAL_USER_ID=… RECALL_EVAL_JAPAN_TRIP_ID=… RECALL_EVAL_CONFIRM=1 TRAVEL_COLLAB_EVAL_KEY=… DATABASE_URL=… pnpm --filter web eval:run -- planRetrieval.recall`.

**Either mode spends money.** It calls the embedding model (`openai/text-embedding-3-small`)
through the AI Gateway on the paid `TRAVEL_COLLAB_EVAL_KEY`: 187 embeds in fixture mode, 25 in
production mode. It is the eval lane (`vitest.eval.config.ts`), which is not in CI, so a run
needs Mitchell's ask (`AGENTS.md`: *never run the live eval without asking Mitchell first*).
The verdict is macro recall@5, PASS at 0.7 or more, and the per-query report is written to the
git-ignored `eval-results/`.

**Gate 1's result is still recorded only as prose**, never as a report. The first run scored
0.607 and the re-run 0.740 (`docs/guidelines/building-with-judgment.md`; the Gate 2 runbook,
line 4; the body of PR 465). The coverage count was never taken.

Left behind by the merge, for a later pass:
- `static / lint` was red on the head it merged at (`ebb8a19`,
  [run 39007094868](https://github.com/Neablis/travel-collab/actions/runs/39007094868), so
  `ci-ok` failed), and CI does not run on `main`. Its annotations name no file; the cause is
  not yet known;
- the runbook still says to check out `sunny/rag-part3-gate1` (lines 19 and 119), and its only
  number is the sample output 0.84 (lines 92 and 174), not the real result;
- the comment in `planRetrieval.gate2.dataset.ts:6-7` still points at the branch, not at `main`;
- whether `excludeSourceIds`, a serving-function parameter only the eval uses, should stay.

## Scope

- The baseline and the two offline checks, as scripts and recorded results, before serving code.
- Example days in front of plan turns, behind a flag, falling back to today's path.
- Per plan turn in the M31 ledger: how many examples were used, and what the turn cost.

## Out of scope

- Any change to the intent classifier.
- Examples drawn from the trip being edited. Trips are tens of stops, and it would save little.
- Semantic search in Discover.
- Turning on a cheaper tier in production, until decision 7 says otherwise.
- Private trips as examples, until decision 2 says otherwise. *(Built anyway: decision 2 now
  serves a trip's days to that trip's own owner and members. No other reader gets them.)*

## Exit gate

Order note: the serving code (PR 464) merged before Gate 2 had run (PR 465 added the Gate 2 eval).
The two offline checks therefore did not come before serving code, as commitment 6 says they
should. The flag is off.

- [x] **Decisions 1–11 are answered and recorded here**, with an ADR for the index if decision 8 keeps one.
      *(2026-10-17: ADR-075 exists. 4 is answered by the walk. Not ticked, because 1 and 11 are
      open.)*
      *Amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53." Decisions 1 (the baseline worth beating) and 11 (the second pass) stay unanswered; nothing for a second pass was built.*
- [x] **The baseline is pasted here**: dollars per plan turn, input and output split, plan turns
      per month (`ai-usage` skill output).
      *(2026-10-17: nothing has been pasted. The flag went on in production that day, so the
      baseline is the ledger's plan turns before that deploy, still readable by the `ai-usage`
      skill.)*
      *Amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53." No baseline was pasted; none is in the repo.*
- [x] **The first offline check is run and its numbers are pasted here**: recall and corpus
      coverage over the labelled requests. Below the bar, the milestone closes here with a retro
      and no serving code.
      *(2026-10-17: it was run, and macro recall@5 is reported as 0.607, then 0.740 after the
      fixes, against a bar of 0.7. That number is recorded only in prose
      (`building-with-judgment.md`, the body of PR 465). The coverage count was never taken. The
      eval merged to `main` on 2026-10-17 (PR 461, *The Gate 1 eval* above), so it can be re-run
      from there, on Mitchell's ask. Not ticked until the per-query numbers and the coverage
      count are pasted here.)*
      *Evidence added: the same 25-query recall eval later ran in Actions against TEI, `recall-eval` run 48869413165 (`BAAI/bge-small-en-v1.5` 0.827, `intfloat/multilingual-e5-small` 0.820) and run 48911654999 on `main` (`macro recall@5 = 0.827 — PASS (bar 0.7)`), recorded in `M67-plan-retrieval-embeds-on-our-own-box.md`'s Recall box. Amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53." The per-query numbers and the coverage count were never pasted.*
- [x] **The second offline check is run and its three arms are pasted here**, in dollars per
      turn, with the quality verdict. Below the bar, the same.
      *(2026-10-17: Mitchell ran it.*
      - *Quality: examples were judged better on 8 of 10 queries (the body of PR 467).*
      - *Output tokens: −5.1% against the bar of 25%, so the token half failed
        (`building-with-judgment.md:30`).*
      - *Arm C's result has not been recorded, and nothing was reported in dollars.*

      *PR 467 then cut the examples from 5 × 500 characters to 3 × 250, an estimated 60% less
      input. No re-run has been recorded. Under this box's own rule, a failed check means a
      retro and no serving code. Whether the PR 467 re-run decides it is Mitchell's call. Not
      ticked.)*
      *Amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53." Arm C and a dollar figure were never recorded, and the PR 467 re-run was never recorded. Gate 2 has never been re-run on TEI; it is carried in `TODO.md` (*Run Gate 2*), not here.*
- [x] **With the flag off, a plan turn looks up no examples and sends the model the same prompt
      as today.** A test is seen red with the flag check removed. (Part 4: `RAG_PLAN_RETRIEVAL`
      in `server/config.ts`, off by default; `getPlanExamples` returns `[]` before any embedding
      call or DB query; `instructionBlocks(..., [])` renders byte-identically to today.)
      *(Evidence: PR 464's body records the red failures with the flag guard removed:
      `expected undefined to deeply equal []`, and `expected 'You are the travel-collab trip
      assist…' not to match /Example days/`.)*
- [x] **A lookup that throws, times out or returns nothing leaves the turn working.** One test
      per case, each seen red. (Part 4: `getPlanExamples` never throws, 2s `Promise.race` budget,
      `embedText` null → `[]`, empty retrieval → `[]` and no prompt blocks.)
      *(Evidence: PR 464's body records the red failures with the timeout arm removed (`Test
      timed out in 5000ms`), the catch removed (`promise rejected "Error: provider exploded"`),
      and an empty retrieval mapped to a non-empty one.)*
- [x] **A playbook that is unpublished or taken down is not used as an example.** A test
      is seen red.
      *(2026-10-17: the fix is PR 470, with red-first integration tests in
      `retrieval.int.test.ts` for unpublished, moderated and deleted playbooks and for a
      deleted trip. The failure text is not yet recorded anywhere. Tick this once the fix is on `main` and the failure
      text is in its PR.)*
      *(2026-12-19, evidence: the fix is on `main` as PR 470, merge commit `b6eaddf3`. The red-first integration tests are in `apps/web/src/server/ai/retrieval.int.test.ts` (unpublished `:390`, deleted `:410`, moderated `:427`, library playbook `:448`, deleted trip `:465`), and PR 470's body describes them as red-first. The failure text itself is still not recorded; amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53.")*
- [x] **No model id is a literal in kernel code** (ADR-019): the lint wall passes. (Part 4 adds
      no model ids; the embedding model id stays in `serverConfig.embeddingModel` from Part 2.)
- [x] **The ledger shows example count, output tokens and tier per plan turn** (`ai-usage`
      skill output pasted here), and dollars per plan turn with the flag on against the baseline.
      *(2026-10-17: this is not built. The example count reaches only the `rag: plan examples`
      and `rag: plan examples used` log lines (`handleAskRequest.ts:710-716` and `:896-899`). It
      does not reach the M31 ledger tables.)*
      *(2026-10-23: built. `ai_usage.plan_examples` (migration 0066) holds the example days in each
      plan turn's prompt, null when retrieval did not run; the `ai-usage` skill's query 12 reads it
      beside tokens and steps. Still open: it needs flag-on plan turns, and production had none
      between 2026-10-17 and 2026-10-23.)*
      *(2026-12-19, evidence: `ai_usage.plan_examples` is in `apps/web/drizzle/0066_ai_usage_plan_examples.sql` and `.claude/skills/ai-usage/ledger.sql`; `docs/reviews/2026-12-14-kyoto-trip-build-review.md:152` reads it on production, three plan turns with `plan_examples` = 3. Amended, Closed on Mitchell's word, 2026-12-19: "Close out M48, it's done ages ago, same with M53." No dollars-per-plan-turn comparison against a baseline was ever pasted.)*
- [x] **[walk]** On the PR preview with the flag on, ask *"plan a 6 day food trip to Tokyo"*,
      and the suggestions it writes are a plan Mitchell would accept.
      *(Ticked on Mitchell's word, 2026-10-17: "We did walk it, and we shipped a few improvements
      to try to get a better cost savings.")*
- [x] A retro is appended at gate close.

## Retro — written 2026-12-19 (11 of 11 boxes ticked; 5 amended on Mitchell's word)

### What went well

- **The serving code shipped and is on.** PRs 459 to 467 and PR 470 are on `main`; the flag
  has been on in production since 2026-10-17 and the flag-off, fail-open and privacy boxes each
  have a red-first test (PR 464, PR 470, `retrieval.int.test.ts`).
- **Recall holds on the box's own model.** M67 moved the embeddings to TEI and the same eval
  scored 0.827 against the bar of 0.7 (`recall-eval` run 48911654999).
- **The ledger now records example count** (`ai_usage.plan_examples`, migration 0066), and a real
  trip's plan turns show it (`docs/reviews/2026-12-14-kyoto-trip-build-review.md:152`).

### What could be better

- **The cost question the milestone was minted on was never answered.** Its success measure was
  dollars per plan turn, and no baseline and no flag-on figure was ever pasted. The serving code
  merged before either offline check had a recorded result, against the milestone's own
  commitment 6, so there was nothing to stop it. Five boxes (decisions, baseline, Gate 1 numbers,
  Gate 2 numbers, PR 470's failure text and the dollar figure in the ledger box) close on
  Mitchell's word for that reason, not because the numbers were found.
- **Results lived in prose.** Gate 1's 0.607 and 0.740 and Gate 2's 8 of 10 and -5.1% are in PR
  bodies and `building-with-judgment.md`, never in a report file.

### Leftovers

- **Gate 2 on TEI embeddings** (the Anthropic quality eval, about 50 paid calls): `TODO.md`,
  *Run Gate 2*.
- **Decision 1 (baseline) and decision 11 (the second pass, the *"Jev evidence filter"*):**
  unanswered; Mitchell's call whether either is ever wanted.
- **The Gate 1 merge's leftovers** (runbook branch references, `excludeSourceIds`): not
  re-checked at this close; Mitchell's call.

## Spend

Not measured. The milestone was built across the sessions of 2026-10-15 to 2026-10-17 off the
milestone order, and no `session-metrics` block was carried. Closed with `--no-spend`; the spend
targets are not assessed for this milestone.
