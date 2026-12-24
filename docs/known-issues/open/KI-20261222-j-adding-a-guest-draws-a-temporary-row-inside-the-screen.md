### KI-2026-12-22-j — Adding a guest draws a temporary row with code written inside the People screen
- **Severity:** cleanup (the row behaves; the optimistic code lives in the wrong place)
- **Area:** `apps/web/src/components/trip/people/PeopleSection.tsx` (`submitGuest`, and the
  `guest_temp-` handling in `adopt`)
- **Symptom / What happens:** adding a guest shows a row at once under a client-made
  `guest_temp-…` id. The screen itself adds it, swaps in the server's guest, removes it on failure
  and carries it across re-reads. This goes against the rule that no screen carries its own
  optimistic code: that belongs to the shared write path (ADR-099).
- **Why not fixed here:** it predates M69. The shared hook cannot be used as it is, because a new
  guest needs an id only the server can give, and a create that needs a server id is not optimistic
  there (M69 decision D15). A fix needs the shared path to support a provisional id, or the row to
  wait for the server's answer.
- **Cross-reference:** ADR-099, M69 D15.
- **First noted:** 2026-12-22, during M69 part 6.
