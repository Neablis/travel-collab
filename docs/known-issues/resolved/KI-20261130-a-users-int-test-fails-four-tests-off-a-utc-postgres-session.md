### KI-2026-11-30-a — `users.int.test.ts` fails four tests when the Postgres session time zone is not UTC — RESOLVED

- **Severity:** reliability (a local or container run goes red where CI is green; nothing in production reads these strings).
- **Area:** `apps/web/src/server/users.int.test.ts` (`readUser`, and the `createdAt` / `updatedAt` expectations at lines 135, 149 and 269).
- **Symptom / What happens:** with the database's session `TimeZone` set to anything but UTC, four tests in the file fail. They compare `createdAt` and `updatedAt` as the strings the driver returns (`"2026-08-27 10:00:00+00"`), and Postgres formats a `timestamptz` in the session's zone, so the offset and hour differ. CI's database is UTC, so CI passes.
- **Why not fixed here:** found during M65's work, not caused by it. The fix is a choice: pin the session to UTC in the test database's setup (`apps/web/scripts/with-test-db.mjs`), or compare instants rather than strings in this file. The second is the smaller change and keeps the tests honest about what they assert.
- **Cross-reference:** none.
- **First noted:** 2026-11-30, closing M65.
- **Resolved:** 2026-12-27. `readUser` compares instants, not the string Postgres wrote in the session's zone. With the session set to Asia/Tokyo three tests failed before (the entry says four) and all 34 pass after; UTC passes too.
