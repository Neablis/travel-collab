### KI-2026-12-13-j — `modelRates.ts` prices Sonnet 5.5 cache reads at $0.20 per million tokens, OpenRouter lists $0.10
- **Severity:** cleanup (the ledger overstates cached-read cost on Sonnet turns; no user impact).
- **Area:** `apps/web/src/server/entitlements/modelRates.ts`, the `anthropic/claude-sonnet-5.5` row (`cacheReadInputMicroUsdPerMTok: 200_000`).
- **Symptom / What happens:** the Sonnet row carries 200,000 micro-USD per million cache-read tokens. OpenRouter's listing, as relayed to the session, is $0.10 per million. Cost per turn on the mid tier is recorded higher than that listing would give.
- **Why not fixed here:** which rate is right depends on whether the turn goes direct to Anthropic or through OpenRouter, and the rate table is Mitchell's call. Relayed, not verified: openrouter.ai was unreachable from the container.
- **Suggested fix:** Mitchell decides; if OpenRouter is the route, change the row (or add an OpenRouter-keyed row) to 100_000 and note the date.
- **Cross-reference:** M68 part 12 (PR 860); ADR-096; `KI-20261213-h-openrouter-assumptions-never-verified-live.md`.
- **First noted:** 2026-12-13, M68 part 0 close-prep.
