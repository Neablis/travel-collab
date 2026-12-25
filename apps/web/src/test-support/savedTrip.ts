import type { TripAccess, TripGlobals } from "@tc/contracts";
import { newPageDoc, type Page, type PageDoc } from "@tc/contracts";
import { scenarios, tripMemberProfileFactory, uuidFrom } from "@tc/factories";
import type { SavedTrip } from "@/lib/offline/savedTrip";

/** A three-day trip as the device keeps it, with one notebook per `docs` entry. */
export function savedTripFixture(
  docs: { title: string; content?: PageDoc; kind?: Page["kind"] }[] = [{ title: "Packing" }],
  overrides: Partial<SavedTrip> = {},
): SavedTrip {
  // The factory gives every day the start date; this trip runs over three of them.
  const built = scenarios.threeDayTrip({ startDate: "2027-06-01" });
  const detail = { ...built, days: built.days.map((day, i) => ({ ...day, date: `2027-06-0${i + 1}` })) };
  const globals: TripGlobals = {
    days: detail.days.map((day, index) => ({
      index, date: day.date, cities: [index === 0 ? "Lisbon" : "Porto"], activityCount: day.activityIds.length,
      costSubtotal: day.costSubtotal, place: null, timeZone: null, weatherPlace: null,
    })),
    cities: [{ name: "Lisbon", dayIndexes: [0], activityCount: 2 }],
    tags: [], description: null, homeTimeZone: null,
  };
  const members = [tripMemberProfileFactory.build({ userId: "dev-alice" }), tripMemberProfileFactory.build({ userId: "dev-bob" })];
  const access: TripAccess = { tripId: detail.tripId, myRole: "owner", members, invites: [], guests: [], accessRev: "1", collaboratorsEntitled: true };
  const views = new Map<string, Page>();
  docs.forEach((doc, i) => {
    const id = uuidFrom(i + 1, 9000);
    views.set(id, {
      id, tripId: detail.tripId, title: doc.title, kind: doc.kind, context: { tripId: detail.tripId },
      content: doc.content ?? newPageDoc([]), createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z", actorId: "dev-alice",
    } as Page);
  });
  return {
    tripId: detail.tripId, userId: "dev-alice", detail, globals, access, weather: null, weatherToday: null,
    pages: [...views.values()].map(({ id, tripId, title, kind, context, createdAt, updatedAt }) =>
      ({ id, tripId, title, kind, context, createdAt, updatedAt }) as SavedTrip["pages"][number]),
    pagesKept: true, views, incomplete: false, savedAt: Date.parse("2027-05-30T06:17:00"), ...overrides,
  };
}
