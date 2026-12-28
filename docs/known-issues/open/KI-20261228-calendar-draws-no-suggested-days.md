### KI-2026-12-28 — the Calendar view draws no suggested days
- **Severity:** minor. Nothing is lost; the suggestion is in the header's list.
- **Area:** `apps/web/src/lib/suggestionOverlay.ts`, `apps/web/src/components/lenses/CalendarLens.tsx`.
- **Symptom / What happens:** a day somebody suggests is drawn on the board, but the Calendar shows nothing for it. New dates that make the trip longer draw no suggested days on either.
- **Why not fixed here:** split from KI-2026-10-10-a, whose fix was the board's day header.
- **First noted:** 2026-10-10 (in KI-2026-10-10-a).
