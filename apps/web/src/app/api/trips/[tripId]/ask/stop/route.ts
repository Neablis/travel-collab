// Stop route (M68 decision 2): POST /api/trips/:id/ask/stop { turnId } ends the
// caller's own turn in flight, which then answers on its own open stream with a
// proposal from what it had built. The logic is in @/server/ai/handleAskRequest
// beside the turn it stops, for the reason every route file in this tree gives.
import { handleStopTurnRequest } from "@/server/ai/handleAskRequest";

/** Ends the caller's own assistant turn in flight; the turn answers on its open stream. */
export async function POST(request: Request, { params }: { params: Promise<{ tripId: string }> }) {
  const { tripId } = await params;
  return handleStopTurnRequest(request, tripId);
}
