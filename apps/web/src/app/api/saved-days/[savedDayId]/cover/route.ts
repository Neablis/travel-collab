import { SetCoverPositionBody, TripCoverResponse } from "@tc/contracts";
import { requireSavedDayAuthor } from "@/server/access/saved-day-access";
import { coverPick } from "@/server/public-api/coverRoutes";
import { writeOnce } from "@/server/public-api/repeatedWrite";
import { getCoverPhotos } from "@/server/external/unsplash";
import { publicLibraryReader } from "@/server/library/publicLibraryLimit";
import { readBody } from "@/server/platform/readBody";
import { clearSavedDayCover, getSavedDayCover, setSavedDayCover, setSavedDayCoverFromUrl, setSavedDayCoverPosition } from "@/server/library/savedDayCovers";
import { readableSavedDay } from "@/server/library/savedDays";

// A playbook day's cover photo (M37 part 5): Community CRUD on
// `saved_day_covers`, `trips/[tripId]/cover`'s shape with the author in the
// editor's place. A cover changes how the day looks in Discover and to every
// reader of its page, so only the person who wrote the day sets or clears it.
//
// A published day's page and every list that shows its card are cached for a
// day (ADR-063), so a write clears them, the way a publish does: a reader sees
// the new cover on their next page, not tomorrow. `setSavedDayCover` and
// `clearSavedDayCover` decide that from the day after the write.

/** Answers `{ cover }` for a day the caller may open: their own, or a published one. Asks Unsplash nothing. */
export async function GET(request: Request, { params }: { params: Promise<{ savedDayId: string }> }) {
  const { savedDayId } = await params;
  const reader = await publicLibraryReader(request);
  if ("refused" in reader) return reader.refused;
  if ((await readableSavedDay(savedDayId, reader.readerId)) === null) {
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  return Response.json(TripCoverResponse.parse({ cover: await getSavedDayCover(savedDayId) }));
}

/** Makes the picked candidate, or the image at a link, the day's cover and answers `{ cover }`, with one download ping per pick. */
export async function PUT(request: Request, { params }: { params: Promise<{ savedDayId: string }> }) {
  const { savedDayId } = await params;
  const author = await requireSavedDayAuthor(savedDayId);
  if ("error" in author) return author.error;
  return coverPick(request, author.readerId, getCoverPhotos(), (candidate) =>
    setSavedDayCover(savedDayId, candidate, author.readerId),
  (link) => setSavedDayCoverFromUrl(savedDayId, link, author.readerId),
  );
}

/**
 * Moves the day's cover to `{ position }` (0-100) and answers `{ cover }`; a
 * 404 `no-cover` when there is none to move. The author's call, like a pick.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ savedDayId: string }> }) {
  const { savedDayId } = await params;
  const author = await requireSavedDayAuthor(savedDayId);
  if ("error" in author) return author.error;
  const body = await readBody(request, SetCoverPositionBody, "position is a whole number from 0 to 100");
  if ("error" in body) return body.error;
  return writeOnce(request, author.readerId, body.data, async () => {
    const cover = await setSavedDayCoverPosition(savedDayId, body.data.position);
    if (cover === null) return Response.json({ error: "no-cover" }, { status: 404 });
    return Response.json(TripCoverResponse.parse({ cover }));
  });
}

/** Removes the day's cover; answers `{ cover: null }`. */
export async function DELETE(request: Request, { params }: { params: Promise<{ savedDayId: string }> }) {
  const { savedDayId } = await params;
  const author = await requireSavedDayAuthor(savedDayId);
  if ("error" in author) return author.error;
  return writeOnce(request, author.readerId, null, async () => {
    await clearSavedDayCover(savedDayId);
    return Response.json(TripCoverResponse.parse({ cover: null }));
  });
}
