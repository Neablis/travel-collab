### KI-2026-12-13-b — dragging a stop off the rack onto the river in m29 sometimes misses its slot on CI and passes on retry

- **Severity:** reliability (flaky e2e). It did not turn CI red by itself
  (the retry passed), but it is the same failure shape as
  KI-2026-11-28-d in a spec that entry does not cover, so a future hard
  failure here would otherwise look new.
- **Area:** `apps/web/e2e/m29-time-river.spec.ts:194` ("dragging a stop off
  the rack onto a day's river lands it at that time with its own length, and
  one undo parks it again"), the `dragCardTo` helper, and the river's
  pixel → time mapping.
- **Symptom / What happens:** in PR #867's `test / e2e (1/2)` run on
  2026-12-13 (job 151125611289), m29 was one of 2 flaky tests: the
  post-drop `expect(locator).toBeVisible()` failed with "element(s) not
  found" on the first attempt and passed on retry. The other flaky test in
  that shard was `m26-phone-plan.spec.ts:248`, already covered by
  KI-2026-11-28-d; the shard's one hard failure was an unrelated spec
  assertion since fixed in PR #867. As with KI-2026-11-28-d, the failure
  text never says where the stop actually landed.
- **Why not fixed here:** not reproduced locally, and fixing it well means
  first capturing where the stop lands on failure, which is the same next
  step KI-2026-11-28-d already prescribes for m10/m26: assert on the moved
  stop's landed label rather than one expected name, then decide from the
  next CI failure whether it is a slot-early/slot-late offset (drop at the
  slot's middle rather than its edge) or something else. Whoever does that
  work should cover m29 in the same pass; this entry exists so m29 is not
  missed when they do.
- **Cross-reference:** KI-2026-11-28-d (same rack → river drag flake in
  m10 and m26, with the prescribed next step); PR #867 CI job 151125611289.
- **First noted:** 2026-12-13, connector-submission PR stack CI audit.
