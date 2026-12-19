### KI-2026-10-24-p — e2e command-palette keyboard walk flakes on palette focus

- **Severity:** reliability. A timing flake in shard `test / e2e (2/2)`: when it flakes it
  fails the run, and it passes on a later head with no related change.
- **Area:** `apps/web/e2e/m41-command-palette.spec.ts` (the "a trip walked from the
  keyboard alone" test), `apps/web/e2e/helpers.ts` (palette dialog assertions).
- **Symptom / What happens:** the keyboard-walk test fails on palette focus
  assertions. On the observed occurrence, Retry #1 also failed:
  - `expect(locator).toBeVisible()` failed for
    `getByRole('dialog', { name: 'Go to or do' }).getByRole('option', { name: /PaletteOther/ })`
    (strict-mode violation reported on the option locator).
  - `expect(locator).toBeFocused()` failed for
    `getByTestId('day-column').nth(1).getByRole('button', { name: /^Day 2/ })`
    (5s timeout, received inactive).
  The test drives the whole trip from the keyboard, so a focus assertion that fires
  before the dialog option renders, or before focus lands on the day column, fails
  the test even though nothing about the feature changed.
- **Evidence (the occurrence):** PR #548, CI run 40146841543, job 121029932539,
  `test / e2e (2/2)`, head `20519705` (a main-merge commit): 1 failed, 1 flaky,
  177 passed. The failed test is `[desktop] e2e/m41-command-palette.spec.ts:48:1`.
  The flaky companion in the same run, `e2e/m4-money-and-lenses.spec.ts:5:1`
  (click timeout waiting for a "create an empty one" button), passed on retry and
  did not fail the run.
- **Why it is a flake, not a regression:** both e2e shards passed on the
  pre-merge head `fcd851ba` (run 40140715678) and on the fix head `e44db129`
  (all CI green, `ci-ok` success). The only commit between `20519705` and
  `e44db129` touched a unit-test mock and two generated JSON snapshots — no e2e
  code, no palette code, no board code. The failure is unrelated to the PR under
  test and did not reproduce on either adjacent head.
- **Why not fixed here:** one occurrence does not distinguish a slow runner from
  a real race in palette focus timing, and there is nothing to act on yet.
- **Fix path / Tripwire:** on the next occurrence, capture the run's Playwright
  report artifact and record the failing assertion here. If it recurs on
  unrelated PRs, investigate the palette dialog's option-render vs focus-assertion
  race (or the day-column focus handoff) rather than re-running blindly; if it
  keeps passing on re-run, leave this entry as the record of a one-off.
- **Cross-reference:** KI-20261024-c (CI's e2e went red once, cause unknown).
  This is the first NAMED occurrence of that phenomenon: the `-c` entry's
  "naming the next one" note predicted the github reporter would name the spec,
  test and message, and it did. The `-c` entry stays open, since the cause here
  is still suspected timing, not found.
- **First noted:** 2026-10-24, on PR #548's CI.
- **The retry's failure, reproduced and fixed (2026-10-28, KI sweep).** The test chose the other
  trip by `/PaletteOther/`, and alice is shared: any second *PaletteOther* in her list (the
  first attempt's own trip, on a retry; a parallel worker; a repeat) matches it twice. So once the
  first attempt failed, Retry #1 was certain to fail too, as it did on PR 548. Against a
  production build, `-g "keyboard alone" --repeat-each=20 --retries=0`: **20 failed of 20**,
  each at :31, `strict mode violation … resolved to 2 elements` (`[e2e] PaletteOther
  1793229070082-…` and `…070071-…`). Fixed in `e2e/m41-command-palette.spec.ts`: the step types
  `go paletteother` and arrows to the option ending in this run's whole trip name. After:
  30 of 30, then the whole file `--repeat-each=15` 60 of 60, and `--repeat-each=20 --workers=8`
  80 of 80.
- **The first attempt's failure, not reproduced:** the Day 2 header's `toBeFocused` after *go
  day 2*, 0 failures in those 65 walks. Read, not proven: the focus waits on Plan having drawn
  (`TripBoardScreen`'s reveal, which follows the URL's round trip and the `next/dynamic` board),
  and CI's 5 s `expect` budget is all it gets. **Stays open** for that half; a first-attempt
  failure now gets a fair retry instead of a certain second red.
- **Recurrence, a sibling test (2026-12-13).** `Add › Trip from Home is Home's own
  button` (:106) failed on PR 866's restacked head `a7d446b5`, `test / e2e (1/2)`
  run 49143495452, and again on the failed-jobs re-run: `command(page, "add trip")`
  closed the palette and no `New trip` dialog appeared, on the first attempt and
  Retry #1 both times. The same shard passed on the heads directly below (#865)
  and above (#862) it in the stack, whose diffs do not touch the palette, Home,
  or this spec. The step typed and pressed Enter without waiting for the
  *Add › Trip* row, so Enter could land while Home's commands were still
  registering. Fixed the same way `command()`'s `waitFor` already exists for:
  wait for the row before Enter. Whether that was the whole race is unproven;
  this entry stays open.
