import { z } from "zod";
import { TripMember } from "@tc/contracts";
import { route } from "@/server/public-api/route";

// **Endpoint N+1, added to measure what it costs.** Nothing else was touched.
export const { GET } = route({
  GET: {
    summary: "List the people on a trip and their roles",
    scope: "trips:read",
    trip: "path",
    role: "viewer",
    collection: { item: TripMember, cursorOf: (m: z.infer<typeof TripMember>) => m.userId },
    handle: ({ trip, page }) => {
      // **The cursor names a member, and the page is what follows them in
      // join order** — the order `trip.members` is served in everywhere
      // else. Filtering `userId > cursor` instead assumed the list was
      // sorted by userId; it is owner-first, then grant order, so a small
      // `limit` silently skipped every member whose id sorted before the
      // cursor's. A cursor naming nobody on the trip restarts at page one,
      // matching `decodeKeyedCursor`'s bargain for unminted cursors.
      const all = trip!.members;
      const at = page.after === null ? -1 : all.findIndex((m) => m.userId === page.after);
      return all.slice(at + 1, at + 1 + page.limit);
    },
  },
});
