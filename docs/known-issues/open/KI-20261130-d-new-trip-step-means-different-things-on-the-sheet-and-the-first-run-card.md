### KI-2026-11-30-d — `new-trip-step` ratios mix two surfaces, and `FirstTripStart`'s own links report nothing

- **Severity:** cosmetic (the funnel reads approximately; nothing breaks).
- **Area:** `apps/web/src/lib/analyticsEvents.ts` (`NewTripStep`, the caveat comment at lines 40-45), `apps/web/src/components/home/NewTripWizard.tsx` (the `track` calls, lines 423-699), `apps/web/src/components/home/HomeScreen.tsx` (the first-run card).
- **Symptom / What happens:** `opened` is a click on the New-trip sheet but an impression on Home's first-run card, and the payload does not say which. `chose-conversation` covers both *Just create it* and *Plan with AI*. A `chose-*` fires before the run's guard, so a retry after an error counts the choice again. `FirstTripStart`'s own demo and import links report no step at all.
- **Why not fixed here:** M65 part 2's review found these and left them with the caveat written in the type's comment. A fix adds a `surface` key to the payload, and the payload list is closed on purpose (decision 2's rule), so it is a deliberate change to the union and its test.
- **Cross-reference:** M65 decision 7; part 2 (PR 809).
- **First noted:** 2026-11-30, closing M65.
