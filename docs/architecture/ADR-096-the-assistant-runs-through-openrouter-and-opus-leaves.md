# ADR-096: The assistant runs through OpenRouter, and Opus leaves

**Status:** **Accepted 2026-12-12.** Mitchell added cost to M68's scope on 2026-12-12
(`docs/milestones/M68-the-assistant-plans-a-whole-trip.md`, decisions 11, 12, 13, 14, 15, 16 and
18, his own answers).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Amends:** ADR-062 (the assistant runs on Eve and we measure it ourselves) and ADR-085 (a graph
of personas) in which model serves which task class: `plan` moves from the strong tier to the
mid tier. ADR-043 stands: the assistant still proposes and a human applies.

## Context

A 14-day plan turn on Opus costs about $0.60 to $0.90, against about $0.15 to $0.20 before M68.
About 65% of it is output (roughly 200 tokens per `AddActivity`), and the turn re-sends about
180k to 190k input tokens, over `ASK_INPUT_TOKEN_CEILING` (150k). The model code is Anthropic
only: `aiModel` in `apps/web/src/server/ai/gateway.ts` calls `createAnthropic` with
`serverConfig.anthropicApiKey`, `resolveChatModel` returns `provider: "anthropic"`, and
`TIER_FOR` in `server/assistant/taskClass.ts` sends `plan` to `strong`, which is Opus. M68's
other parts cut tokens (the scheduling tool, a step budget, a cacheable prefix). This record is
about the price per token.

## Decision

1. **An OpenRouter gateway sits behind the existing per-tier config** (D11). The tiers
   (`AI_MODEL_CHEAP`, `AI_MODEL_MID`, `AI_MODEL_STRONG`) stay; a model id can now name an
   OpenRouter model. `gateway.ts` gains a provider next to Anthropic, `modelId.ts` resolves it,
   and one new key, `OPENROUTER_API_KEY`, is read in `config.ts`. Nothing else about how a turn
   runs changes.
2. **Cheapest model for the value, on any host** (D12). The goal is cost, not privacy. Any host
   is allowed, Chinese first-party APIs included. The consequence is a duty: the public
   statement must say truthfully where inference runs (M68 part 13, on `/security`).
3. **Opus is removed from the assistant entirely** (D13). Plan turns go to the mid tier, or to
   whichever model wins the bake-off. Every Opus reference goes: the `TIER_FOR` mapping, the
   `modelRates` entry, `eval/models.json` and `spend.test`.
4. **A bake-off sets each tier** (D14, D15). Candidates: DeepSeek V3.x, Qwen3 (largest
   instruct), Kimi K2 and GLM-4.6, against today's Sonnet and Haiku as the baseline. A model
   passes a tier when its eval score is within 5% of today's model for that tier **and** at
   least 98% of its tool calls are valid. The cheapest that passes takes the tier. The eval
   grades tool-call validity and cost per turn for this.
5. **The fallback ends on Anthropic** (D16). OpenRouter's fallback list for a tier ends with
   today's Anthropic model for that tier (Haiku or Sonnet), so an outage or a refusal from a
   cheaper host degrades to the model we know. One key, one bill.
6. **Paid runs and the config are Mitchell's** (D18). Every paid eval run, the bake-off
   included, is asked of him first. The winning models are written into the config only after he
   approves the run and its result. The builder writes the candidates, the grading and the
   offline tests; it does not run the bake-off. `OPENROUTER_API_KEY` must be added in Coolify
   before production uses it.

## Alternatives considered

- **Keep Opus for plan turns and cut tokens only.** Output and re-sent input fall, but every
  token stays at Opus's price. The mid tier is the lever Mitchell chose.
- **Call each provider directly** (DeepSeek, Moonshot, Zhipu, Alibaba). Four keys, four bills
  and four SDKs against one, and no shared fallback list.
- **Privacy as a constraint** (host only in the US or EU). Rejected by Mitchell: it narrows the
  field to models that cost more, for a benefit he does not want to pay for. Honesty about the
  hosts replaces it.
- **Pick the winners by reading benchmarks.** The bar is our own tool-calling and plan eval; a
  public leaderboard does not measure valid `AddActivity` calls.
- **Drop the Anthropic fallback.** Saves nothing and leaves a turn with no answer when a cheap
  host is down.

## Consequences

- **A new sub-processor per winning host.** Trip content (places, dates, the brief) goes to
  whichever host wins a tier, outside our box and possibly outside the US or EU. The statement
  (part 13) must name the hosts and relate to KI-20260924-o, the existing gap in what we say
  about data sent to providers.
- **OpenRouter prompt caching differs by model.** Some hosts cache and some do not, so the
  cacheable prefix M68 builds (part 10) pays off unevenly, and cost per turn must be measured
  per candidate, not assumed. `modelRates` gains OpenRouter rates for the same reason.
- **Tool-calling quality is the risk.** The 98% valid-call bar exists because a cheap model that
  emits malformed calls costs more in retries than it saves.
- **A fallback can raise a turn's cost** when it fires; the ledger records the model that
  served the turn, as today.
- **No contract change.** The ask body, the proposal and the commands are unchanged, so the
  contracts changelog gets no entry.
- Production needs `OPENROUTER_API_KEY` before the tier map ships; the milestone gate records it.

## Amendment, 2026-12-13: models are deprecated, never removed

Mitchell's rule, 2026-12-13: *"We should never remove models, we should deprecate them so they
are no longer used, but we keep the historic costs and usages with them."* It amends point 3
above, which says the Opus `modelRates` entry goes. **The Opus 5.5 rate row is kept.** Opus is
deprecated: no tier, class or fallback selects it, and every step already ledgered on it stays
priceable. The `TIER_FOR` mapping, `eval/models.json` and `spend.test` stop naming Opus as
before; only the rate row stays. The text above is left as written.
