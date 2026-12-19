### KI-2026-12-13-a — the funnel tests' `new-trip-step` "opened" assertion sometimes runs before the mount effect fires

- **Severity:** reliability (flaky unit test). It turned `test / unit` and
  `ci-ok` red on PR #865's first CI run even though the branch did not touch
  the files involved.
- **Area:** `apps/web/src/components/home/HomeScreen.test.tsx` (the two funnel
  tests asserting `trackMock.mock.calls` equals
  `[["new-trip-step", { step: "opened" }]]`, lines 330 and 395 on main
  `6fd3f282`) and the mount effect in
  `apps/web/src/components/home/NewTripWizard.tsx` that emits the event.
- **Symptom / What happens:** the assertion reads the tracking mock
  synchronously after opening the wizard, but the "opened" event is emitted
  from a mount effect, so under CI load the assertion can run before the
  effect flushes and see zero calls. Evidence it is pre-existing on main,
  not branch-caused: the test and component files were byte-identical
  between main and PR #865's head; the failure reproduced cold locally with
  the identical assertion, while warm runs passed 5 of 5.
- **Why not fixed here:** mitigated in PR #865 by wrapping the assertion in
  `waitFor` in both funnel tests, at the same assertion strength, which
  stops the red CI. That is a mitigation, not the root fix: the test still
  depends on effect timing. A real fix later would synchronize
  deterministically with the mount effect (for example flushing effects
  explicitly in the test setup, or emitting "opened" from the open action
  rather than a mount effect) so the assertion needs no waiting at all.
- **Cross-reference:** PR #865 (close account) first CI run, 2026-12-13;
  mitigation rides in that PR, this entry tracks the deterministic fix.
- **First noted:** 2026-12-13, connector-submission PR stack CI audit.
