### KI-2026-11-09-b — leftover env vars on the Coolify application

- **Severity:** cleanup.
- **Area:** Coolify `caesura-web` env.
- **Update 2026-12-27:** the original three (`LOCATION_API_KEY`,
  `UNSPLASHED_ACCESS_KEY`, `NEXT_PUBLIC_VERCEL_ENV`) are gone — verified
  absent by reading env key names through the Coolify API. The same check
  found the next layer of leftovers, which is what keeps this open:
  `NEXT_PUBLIC_PLAUSIBLE_DOMAIN` and `NEXT_PUBLIC_PLAUSIBLE_SRC` (Umami
  replaced Plausible; nothing should read them), and seven preview-scope
  duplicate entries on `caesura-web` itself, inert since previews are a
  separate application (`caesura-preview`, whose own keys are duplicated
  across scopes the same way). It also found `UMAMI_ID_SECRET` absent —
  documented in `docs/ops/coolify-vps.md` as the identity feature being
  off until Mitchell sets it; that one is a decision, not a deletion.
- **Symptom / What happens:** the application carries variables nothing
  reads, and duplicate-scope entries that look authoritative. The
  preview-scope copies are the risk: someone edits the preview copy on
  `caesura-web` expecting the preview to change, and nothing happens —
  the KI-2026-09-06-h class of confusion.
- **Why not fixed here:** they are Mitchell's to delete in Coolify; an
  agent does not change production env.
- **Fix path:** delete the Plausible pair and the preview-scope duplicates
  in Coolify → `caesura-web` → Environment Variables (and the scope
  duplicates on `caesura-preview`), then redeploy and check `/api/health`.
- **Tripwire:** someone sets a value on a dead name, or on the wrong
  scope, and wonders why nothing changed.
- **Cross-reference:** M59, `docs/ops/coolify-vps.md` (env table, verified
  2026-12-27).
- **First noted:** 2026-11-09, M59 cutover. Original three deleted by
  2026-12-27; leftovers above found that day.
