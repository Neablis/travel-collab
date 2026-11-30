### KI-2026-11-30-c — a tab that mounted signed-out stays anonymous in Umami until a full reload after sign-in

- **Severity:** cosmetic (analytics only: that tab's pageviews before the reload are not stitched to the account).
- **Area:** `apps/web/src/components/analytics/AnalyticsScript.tsx` (the mount decision in the `useEffect`, and its docstring, which already says this).
- **Symptom / What happens:** `AnalyticsScript` decides once, after mount, whether to identify. A tab that mounted without the signed-in hint loads Umami anonymously, and nothing calls `umami.identify` when the visitor signs in on the same tab by client navigation. The next full page load identifies. Whether the first load after sign-in already has the hint depends on hydration order and was not verified.
- **Why not fixed here:** the fix is a re-identify on the sign-in transition, which means the auth flow telling the script, a coupling part 2 did not want in the layout's one tag. How often it happens is unmeasured, since sign-in usually ends in a full load.
- **Cross-reference:** ADR-094 decision 1; M65 part 2 (PR 809).
- **First noted:** 2026-11-30, closing M65.
