### KI-2026-12-25-d — The phone tab bar spacing spec sometimes reads a link with no box
- **Severity:** reliability (passed on retry).
- **Area:** `apps/web/e2e/m16-mobile-assistant.spec.ts:517`, `boxOf` over the bar's links.
- **Symptom / What happens:** `expected an on-screen element, got one with no box`, just after the bar was asserted visible. Seen once, on the first attempt of CI run 51728923573 (PR 918). It passed locally ci-like. KI-2026-10-13-a is about the same bar at hydration and describes a different symptom.
- **Why not fixed here:** not reproduced, so whether PR 918 causes it is not established.
- **Suggested fix:** check for a re-render of the bar between `toBeVisible` and the `links` list being read.
- **First noted:** 2026-12-25.
