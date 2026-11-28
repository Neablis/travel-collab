### KI-2026-11-28-b — CI's e2e report upload runs `actions/upload-artifact@v5`, a Node 20 action GitHub forces onto Node 24 — RESOLVED

- **Severity:** cleanup / config drift. No failure yet: every e2e shard's annotations carried *"Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/upload-artifact@v5"*. Once Node 20 is removed from runners, the step that keeps a failed shard's trace breaks, which is the one artifact a remote e2e failure is diagnosed from.
- **Area:** `.github/workflows/ci.yml` (the e2e job's `if: failure()` upload step), `.github/dependabot.yml` (the `github-actions` ecosystem ignores `version-update:semver-major`, so this bump never arrives on its own).
- **Symptom / What happens:** the warning annotation on `test / e2e (1/2)` and `(2/2)` of every run, e.g. PR 802's check runs on 2026-11-28.
- **Cross-reference:** KI-2026-10-13-f (why the report artifact matters: job logs are unreadable from a cloud session).
- **First noted:** 2026-11-28, reading PR 802's e2e annotations.
- **Resolved:** 2026-11-28. **Fix:** `actions/upload-artifact@v7`. Read from the tags: `v5`'s `action.yml` says `using: 'node20'`, while `v6` and `v7` say `using: 'node24'`. The four inputs the step passes (`name`, `path`, `retention-days`, `if-no-files-found`) are unchanged in v7's `action.yml`. **Proof:** the warning is gone from the e2e annotations of this PR's CI run. The step runs only on failure, so a green run proves the workflow parses and not the upload itself. The first red e2e shard after merge is that proof.
