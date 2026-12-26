### KI-2026-12-24-a — the offline "straight onto the trip" e2e fails about 1 run in 15 — RESOLVED
- **Resolved (M70 part 5):** The offline router and the spec that flaked are deleted.
- **Severity:** test reliability.
- **Area:** `apps/web/e2e/m69-offline-read.spec.ts`, *offline, Home and the trip read and swap without loading a document, entered straight onto the trip, Home never loaded*.
- **Symptom / What happens:** fails intermittently, about 1 in 15 runs on M70 part 2 (PR 912) and 2 of 30 on its base, so the service worker's fetch listener is not the cause.
- **Seen once more (2026-12-24, one failure in a run of five offline specs):** it stops at line 295. The address is `/home` and the trip is still on screen, so `OfflineRouter` pushed the address and its drawn screen was lost or never shown. On a phone that is a tab that does not load. It did not fail in 190 repeats of the case alone, with and without load, and a signal that comes back falsely or for 30 to 150 ms recovers by itself, so that is not it.
- **Why not fixed here:** not diagnosed; it predates PR 912.
- **Suggested fix:** run it repeated on the ci-like lane, keep the trace of a failure, and see which assertion it stops on.
- **First noted:** 2026-12-24, building M70 part 2.
