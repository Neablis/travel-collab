### KI-2026-12-22 — on a phone, Reposition on a playbook day's cover usually moves no pixels — RESOLVED
- **Severity:** cosmetic (a control that looks broken; the saved position is real and shows on wider screens)
- **Area:** `apps/web/src/components/playbooks/SharedDayScreen.tsx` (the `h-90` cover band), `apps/web/src/components/cover/RepositionCover.tsx` (`travelIn`)
- **Symptom / What happens:** a landscape photo (1080x720) scaled to cover a band of about 390x360 is 540x360: it overflows sideways only, so dragging or arrowing the vertical position changes the stored number and nothing on screen.
- **Why not fixed here:** a product call. Either the phone band takes a wider ratio than the photo's, or Reposition is hidden or explained when there is no vertical overflow. Read from the code and the arithmetic, not watched on a device.
- **Cross-reference:** M69 D8; PR 892 review thread; `apps/web/e2e/m69-day-cover-reposition.spec.ts` asserts the CSS value on a phone, not moved pixels.
- **First noted:** 2026-12-22, Copilot on PR 892.
- **Resolved:** 2026-12-22, on PR 892. Mitchell decided to hide it: a playbook day's cover menu offers no Reposition below 768px (`useIsPhone`); a position set on a wider screen still applies on a phone. Proof: `SharedDayScreen.test.tsx` "offers no Reposition on a phone" failed with the item listed before the fix and passes after; `e2e/m69-day-cover-reposition.spec.ts` on ci-like.
