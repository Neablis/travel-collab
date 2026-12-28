import { requireTripAccess } from "@/server/access/trip-access";
import { tripHistoryView } from "@/server/planning/tripViews";

export async function GET(_request: Request, { params }: { params: Promise<{ tripId: string }> }) {
  const { tripId } = await params;
  const access = await requireTripAccess(tripId, "viewer", { allowDemo: true });
  if ("error" in access) return access.error;
  const view = await tripHistoryView(tripId);
  if (view === null) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json(view);
}
