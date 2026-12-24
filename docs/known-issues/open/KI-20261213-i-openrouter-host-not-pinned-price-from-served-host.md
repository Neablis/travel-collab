### KI-2026-12-13-i — an OpenRouter tier is priced at a rate typed in advance, but the host that serves it is not pinned
- **Severity:** correctness (the ledger's cost can differ from the bill), but nothing routes to OpenRouter in production yet.
- **Area:** `apps/web/src/server/entitlements/modelRates.ts` (the rate table); the OpenRouter provider setup from M68 part 12 (`AI_MODEL_CHEAP`, `AI_MODEL_MID`, `AI_MODEL_STRONG`, `OPENROUTER_API_KEY`); the ai-usage ledger writer.
- **Symptom / What happens:** OpenRouter can serve one model id from several hosts at different prices. The ledger prices a turn from the static rate row for the model id, so a turn served by a dearer host is recorded cheaper than it was billed.
- **Why not fixed here:** no tier routes to OpenRouter in production until Mitchell adds the key and approves the bake-off. Either fix needs the live API to confirm the field, and openrouter.ai was unreachable from the build container.
- **Suggested fix:** before any tier routes to OpenRouter in production, either read the price from the response's `providerMetadata.openrouter.usage.cost` and write that to the ledger, or pin the host (provider `order` with `allow_fallbacks: false`) so the typed rate is the rate paid.
- **Cross-reference:** M68 part 12 (PR 860); ADR-096; `KI-20261213-h-openrouter-assumptions-never-verified-live.md`.
- **First noted:** 2026-12-13, M68 part 0 close-prep.
