import { z } from "zod";
import { MoneyInput, TripDetail } from "@tc/contracts";
import {
  orThrow,
  runBatch,
  runCommand,
  tripDatesCommand,
  type CommandInput,
} from "@/server/public-api/commands";
import { route } from "@/server/public-api/route";
import { requireCurrentTrip } from "@/server/public-api/current";

// **Pilot endpoint 2 of 2** (M22 Phase 2) — a single resource on one trip, so it
// is the one that exercises both gates: the token's trip confinement, then the
// unchanged member role check.
//
// `trip: "path"` is what buys all of that. The handler receives a `TripDetail`
// that is already loaded, already member-overlaid and already parsed, and the
// body of this endpoint is the word `trip`.
//
// **A deleted trip is 200 with `status: "deleted"`, not 404** — the same answer
// the BFF gives, and for the same reason: a caller can tell "gone" from "never
// existed", which is what makes a restore offerable. Only a genuinely unknown id
// 404s, and `tripAccessFor` is what encodes that.
export const { GET, PATCH, DELETE } = route({
  GET: {
    summary: "Get a trip with its days, stops, members and conflicts",
    scope: "trips:read",
    orScope: "current:read",
    trip: "path",
    role: "viewer",
    response: TripDetail,
    // Non-null because `trip: "path"` is declared: the wrapper refuses the
    // request before reaching a handler whose trip it could not load.
    handle: ({ actor, trip }) => {
      requireCurrentTrip(actor, trip!, "trips:read", "current:read", Date.now());
      return trip!;
    },
  },
  // **A PATCH is a PATCH** (Decision 14). Name, dates, currency and budget in
  // any combination — five commands behind one resource, and the caller never
  // learns there were five.
  //
  // **When more than one field moves, this composes a batch**, which is
  // all-or-nothing already and is what the browser uses when a drag both moves
  // a stop and retimes it. So the atomicity a public PATCH promises is free
  // rather than engineered.
  //
  // `startDate` alone is `SetTripStartDate`; `startDate` WITH `endDate` is
  // `SetTripDates`, which also adds or drops days to match. That is not the
  // caller's business to know — it is why this mapping exists, and it lives in
  // `tripDatesCommand` so `POST /v1/trips` means the same thing by a date.
  PATCH: {
    summary: "Change a trip's name, dates, currency or budget, in any combination, as one change",
    errors: [409],
    scope: "trips:write",
    trip: "path",
    role: "editor",
    body: z
      .object({
        name: z.string().min(1).max(200).optional(),
        startDate: z.string().nullable().optional(),
        endDate: z.string().nullable().optional(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
        budget: MoneyInput.nullable().optional(),
      })
      .strict(),
    response: TripDetail,
    handle: async ({ actor, params, body, trip }) => {
      const patch = body as {
        name?: string;
        startDate?: string | null;
        endDate?: string | null;
        currency?: string;
        budget?: z.infer<typeof MoneyInput> | null;
      };
      const tripId = params["tripId"]!;
      const commands: CommandInput[] = [];
      if (patch.name !== undefined) commands.push({ type: "SetTripName", tripId, name: patch.name });
      const dates = tripDatesCommand(tripId, patch, {
        startDate: trip!.startDate,
        dayCount: trip!.days.length,
      });
      if (dates !== undefined) commands.push(dates);
      if (patch.currency !== undefined) {
        commands.push({ type: "SetTripCurrency", tripId, currency: patch.currency });
      }
      if (patch.budget !== undefined) {
        commands.push({ type: "SetTripBudget", tripId, budget: patch.budget });
      }
      return orThrow(await runBatch(actor, commands));
    },
  },
  // **A deleted trip is not gone.** `DELETE` is a soft delete the owner can undo
  // with `POST /restore`, which is why this answers with the trip rather than a
  // 204 — its `status` is now `"deleted"` and a caller can see that.
  DELETE: {
    summary: "Delete a trip (a soft delete; the owner can undo it with restore)",
    errors: [409],
    scope: "trips:write",
    trip: "path",
    role: "owner",
    response: TripDetail,
    handle: async ({ actor, params }) =>
      orThrow(await runCommand(actor, { type: "DeleteTrip", tripId: params["tripId"]! })),
  },
});
