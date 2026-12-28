import { randomUUID } from "node:crypto";
import { z } from "zod";
import { auth } from "@/server/identity/auth";
import { readBody } from "@/server/platform/readBody";
import { executeTripCommand } from "@/server/planning/commands";
import { listedTripsFor } from "@/server/planning/listedTrips";
import { sendEventForAccount } from "@/server/analytics/sendForAccount";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthenticated" }, { status: 401 });
  }
  return Response.json({ trips: await listedTripsFor(session.user.id) });
}

// **The client may mint the id** (KI-2026-09-12-e). `CreateTrip` in
// `packages/contracts/src/trip.ts` has always carried `tripId`; what forbade a
// caller from supplying one was this route-local schema, and what minted it was
// `randomUUID()` below. Optional, so every existing caller is unaffected.
//
// Why it matters: if the command commits and the browser then loses the
// response, `createTrip` returns `ok: false` and a retry used to mint a SECOND
// trip. With the id supplied by the caller the retry is the same command, and
// `decideCreateTrip` answers `trip-already-exists` — which the client reads as
// "it landed" rather than as a failure.
//
// A uuid, not any string: the id reaches the database as a key, and accepting
// an arbitrary caller-supplied string here would be a wider door than the
// defect needs.
const CreateTripBody = z.object({
  name: z.string().min(1).max(200),
  tripId: z.string().guid().optional(),
  // Where in the product the trip was started, for `trip-created` (M65
  // decision 7). Only what the browser can honestly claim: `import` and `api`
  // are the `/api/v1` routes' own, so they are not accepted here. Optional so a
  // client from before it was added still works; it reads as `blank`.
  source: z.enum(["blank", "picker", "playbook", "assistant"]).optional(),
});

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthenticated" }, { status: 401 });
  }
  const body = await readBody(request, CreateTripBody, "name is required (1-200 chars)");
  if ("error" in body) return body.error;
  const result = await executeTripCommand(
    { type: "CreateTrip", tripId: body.data.tripId ?? randomUUID(), name: body.data.name },
    session.user.id,
  );
  if (!result.ok) {
    // **`code` on the wire, the way `POST /api/trips/:id/commands` already does
    // it.** That asymmetry was the whole gap on the create half: the server has
    // always distinguished `trip-already-exists` from a real failure, and this
    // route threw the distinction away before the client could read it.
    return Response.json({ error: result.error.message, code: result.error.code }, { status: 400 });
  }
  sendEventForAccount({ name: "trip-created", data: { source: body.data.source ?? "blank" } }, session.user.id);
  return Response.json({ tripId: result.tripId }, { status: 201 });
}
