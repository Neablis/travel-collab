### KI-2026-12-13-k — the code has no explicit deprecated status for a model; Opus is "deprecated" only by not being selected
- **Severity:** cleanup (nothing is wrong today; the rule is held by convention, not by a type).
- **Area:** `apps/web/src/server/entitlements/modelRates.ts` (the rate rows), `apps/web/src/server/ai/eval/models.json` (the tier list).
- **Symptom / What happens:** Mitchell's rule of 2026-12-13 is that models are never removed, only deprecated, with their historic costs and usage kept. Read on 2026-12-13: neither `modelRates.ts` nor `models.json` has a `deprecated` field, status or date (a grep for "deprecat" finds nothing in either). A rate row is just `model`, `effectiveFrom` and the per-MTok rates. The Opus 5.5 row is kept, and Opus is deprecated only because no tier maps to it.
- **Why not fixed here:** M68 part 0 is prose only, and the shape of a deprecated marker (a field on the row, a separate list, a date) is Mitchell's call.
- **Suggested fix:** add an optional `deprecatedFrom` date to a rate row, set it on Opus 5.5, and a test that no tier, task class or fallback resolves to a deprecated model while `priceFor` still prices its history. Until then, never delete a rate row.
- **Cross-reference:** ADR-096 (amendment, 2026-12-13); M68 decision 13 and the "No tier can select a deprecated model" gate box.
- **First noted:** 2026-12-13, M68 part 0 follow-up.
