### KI-2026-12-24-b — React error 418 (hydration mismatch) opening a trip just after a sign-in
- **Severity:** reliability (React redraws; nothing seen to be lost).
- **Area:** not located: `/home` or `/trips/:tripId` on a fresh browser context.
- **Symptom / What happens:** on the production build, `Minified React error #418 … args[]=HTML` about 1 run in 10: sign in as a second dev user, create a trip, open `/home`, tap the trip. Reproduced with service workers blocked, so the offline worker is not the cause. Not checked on `main`.
- **Why not fixed here:** found by M70 part 2's cold-start spec (PR 912), which watches page errors only once the phone is offline for this reason.
- **Suggested fix:** repeat the steps against `next dev`, which prints the mismatching node.
- **First noted:** 2026-12-24.
