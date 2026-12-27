import { TripShare } from "@tc/contracts";
import { createShare, listShares } from "@/server/access/shares";
import { PublicApiError } from "@/server/public-api/commands";
import { requireCurrentTrip } from "@/server/public-api/current";
import { decodeKeyedCursor, keyedCursor, route } from "@/server/public-api/route";

// Read-only share links for a trip.
//
// **Reading them is `trips:read`; creating one is `sharing:write`** — and that
// asymmetry is Decision 4's whole point. Listing your own trip's links is not
// more sensitive than reading the trip; handing someone a link is Access &
// Membership, which is a materially different power from "add a day".
export const { GET, POST } = route({
  GET: {
    summary: "List the read-only share links created for a trip",
    scope: "trips:read",
    orScope: "current:read",
    trip: "path",
    role: "owner",
    collection: {
      item: TripShare,
      cursorOf: (share: TripShare) => keyedCursor(share.createdAt, share.shareId),
    },
    handle: async ({ actor, params, page, trip }) => {
      requireCurrentTrip(actor, trip!, "trips:read", "current:read", Date.now());
      const all = await listShares(params["tripId"]!);
      // Newest first with the id as tie-break, as the page-shares sibling
      // does: a bare `createdAt` cursor steps past a second share created
      // in the same millisecond, and it is never returned on any page.
      const after = decodeKeyedCursor(page.after);
      const rest =
        after === null
          ? all
          : all.filter((s) => s.createdAt < after.sortKey || (s.createdAt === after.sortKey && s.shareId < after.id));
      return rest.slice(0, page.limit);
    },
  },
  POST: {
    summary: "Create a read-only share link showing the trip as it stands right now",
    scope: "sharing:write",
    trip: "path",
    role: "owner",
    response: TripShare,
    handle: async ({ actor, params }) => {
      const created = await createShare(params["tripId"]!, actor.userId);
      if (!created.ok) throw new PublicApiError(400, created.error.message);
      return created.value;
    },
  },
});
