import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setupServer } from "msw/node";
import { HttpResponse, http } from "msw";
import * as apiClientModule from "@/lib/apiClient";
import { apiUrl } from "@/lib/net";
import {
  acceptInvite,
  applyAssistantProposal,
  postTurnOutcome,
  stopAsk,
  askAssistant,
  cloneSharedTrip,
  createSavedDay,
  createTrip,
  createTripInvite,
  createTripSuggestion,
  createGuest,
  fetchTripSuggestions,
  fetchChat,
  postChatMessage,
  editChatMessage,
  deleteChatMessage,
  markChatRead,
  fetchPoll,
  votePoll,
  closePoll,
  reopenPoll,
  resolveSuggestionChange,
  fetchTripSnapshots,
  saveTripSnapshot,
  renameTripSnapshot,
  deleteTripSnapshot,
  restoreTripSnapshot,
  acceptSuggestionChanges,
  createTripShare,
  deleteSavedDay,
  duplicateTrip,
  leaveTrip,
  linkGuest,
  removeGuest,
  removeMember,
  setTravelling,
  changeMemberRole,
  clearSavedDayCover,
  clearTripCover,
  fetchGuests,
  fetchInviteLanding,
  fetchInvitePreview,
  fetchPreferences,
  fetchSavedDay,
  fetchSavedDayCover,
  fetchSavedDays,
  fetchSharedTrip,
  fetchTripAccess,
  fetchTripCover,
  fetchTripDetail,
  fetchTripGlobals,
  fetchTripWeather,
  fetchPersonaGraph,
  fetchTurnTrace,
  fetchNearbyStops,
  fetchTrips,
  fetchTripDetailAt,
  fetchTripEvents,
  fetchTripHistory,
  fetchTripShares,
  insertSavedDay,
  publishSavedDay,
  resetDemoData,
  revokeTripInvite,
  revokeTripShare,
  searchCities,
  searchPlaces,
  searchPlacesWithWorld,
  searchPlaybooks,
  searchSavedDayCovers,
  searchTripCovers,
  setSavedDayCover,
  setSavedDayCoverFromUrl,
  setSavedDayCoverPosition,
  setTripCover,
  setTripCoverFromUrl,
  setTripCoverPosition,
  unlinkGuest,
  updateGuest,
  fetchReviews,
  putReview,
  deleteReview,
  createReport,
  fetchAdminReports,
  actOnReport,
  fetchLeaderboard,
  fetchPublicProfile,
  sendTripCommand,
  sendTripCommandBatch,
  sendTripUnits,
  unpublishSavedDay,
  updatePreferences,
  type ApiResult,
} from "@/lib/apiClient";
import { cachedRead, clearQueryCache, peekCached, primeCached, writesOpen } from "@/lib/queryCache";
import { clearSendFailures } from "@/lib/net";
import { coverKeys, tripKeys } from "@/lib/queryKeys";
import { ASK_FAILED_MESSAGE, ASK_PROPOSAL_FAILED_MESSAGE, CURRENT_PAGE_DOC_VERSION } from "@tc/contracts";
import { historyFixture, tripDetailFixture, tripSummaryFactory } from "@tc/factories";
import { makeTripHandlers } from "@/mocks/handlers";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("apiClient", () => {
  it("fetches and schema-validates a trip detail", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const result = await fetchTripDetail(fixture.tripId);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.name).toBe("Rome 2027");
  });

  it("sends a command and the mock applies it", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const sent = await sendTripCommand({
      type: "AddDay",
      tripId: fixture.tripId,
      dayId: "44444444-4444-4444-8444-444444444444",
    });
    expect(sent.ok).toBe(true);
    const detail = await fetchTripDetail(fixture.tripId);
    if (!detail.ok) throw new Error("expected ok");
    expect(detail.value.days).toHaveLength(1);
  });

  it("sendTripCommand returns the authoritative detail + history", async () => {
    const fixture = tripDetailFixture();
    const history = historyFixture(fixture.tripId);
    server.use(...makeTripHandlers(fixture, { history }));
    const r = await sendTripCommand({
      type: "AddDay",
      tripId: fixture.tripId,
      dayId: "44444444-4444-4444-8444-444444444444",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.detail.tripId).toBe(fixture.tripId);
    expect(r.value.detail.days).toHaveLength(1);
    expect(r.value.history.entries).toEqual(history.entries);
  });

  it("sendTripCommandBatch posts to the batch endpoint and applies every command", async () => {
    const fixture = tripDetailFixture();
    let batchRequestSeen = false;
    server.use(
      http.post("/api/trips/:tripId/commands/batch", async ({ request }) => {
        batchRequestSeen = true;
        const body = (await request.json()) as { commands: unknown[] };
        expect(body.commands).toHaveLength(2);
        return HttpResponse.json({
          ok: true,
          tripId: fixture.tripId,
          detail: {
            ...fixture,
            days: [
              {
                dayId: "44444444-4444-4444-8444-444444444444",
                activityIds: [],
                date: null,
                costSubtotal: 0,
              },
            ],
          },
          history: historyFixture(fixture.tripId),
        });
      }),
    );
    const r = await sendTripCommandBatch(fixture.tripId, [
      { type: "AddDay", tripId: fixture.tripId, dayId: "44444444-4444-4444-8444-444444444444" },
      { type: "AddDay", tripId: fixture.tripId, dayId: "55555555-5555-4555-8555-555555555555" },
    ]);
    expect(batchRequestSeen).toBe(true);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.detail.days).toHaveLength(1);
  });

  // ADR-066: the unit's key goes where each route reads it.
  it("sendTripCommand sends its unit's key as Idempotency-Key, and no header without one", async () => {
    const fixture = tripDetailFixture();
    const seen: (string | null)[] = [];
    server.use(
      http.post("/api/trips/:tripId/commands", ({ request }) => {
        seen.push(request.headers.get("Idempotency-Key"));
        return HttpResponse.json({ ok: true, tripId: fixture.tripId, detail: fixture, history: historyFixture(fixture.tripId) });
      }),
    );
    const command = { type: "AddDay", tripId: fixture.tripId, dayId: "44444444-4444-4444-8444-444444444444" } as const;
    await sendTripCommand(command, { idempotencyKey: "unit-1" });
    await sendTripCommand(command);
    expect(seen).toEqual(["unit-1", null]);
  });

  it("sendTripUnits posts each unit with its key to the batch endpoint", async () => {
    const fixture = tripDetailFixture();
    let body: unknown = null;
    server.use(
      http.post("/api/trips/:tripId/commands/batch", async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ok: true, tripId: fixture.tripId, detail: fixture, history: historyFixture(fixture.tripId) });
      }),
    );
    const commands = [{ type: "AddDay", tripId: fixture.tripId, dayId: "44444444-4444-4444-8444-444444444444" }] as const;
    const r = await sendTripUnits(fixture.tripId, [{ key: "unit-1", commands: [...commands] }]);
    expect(r.ok).toBe(true);
    expect(body).toEqual({ units: [{ key: "unit-1", commands }] });
  });

  // The unload flush rides `send()` with `keepalive`, never an outbox (ADR-099).
  it("sendTripUnits sends with keepalive only when asked", async () => {
    const fixture = tripDetailFixture();
    const seen: boolean[] = [];
    server.use(
      http.post("/api/trips/:tripId/commands/batch", ({ request }) => {
        seen.push(request.keepalive);
        return HttpResponse.json({ ok: true, tripId: fixture.tripId, detail: fixture, history: historyFixture(fixture.tripId) });
      }),
    );
    const units = [{ key: "unit-1", commands: [{ type: "AddDay", tripId: fixture.tripId, dayId: "44444444-4444-4444-8444-444444444444" } as const] }];
    await sendTripUnits(fixture.tripId, units, { keepalive: true });
    await sendTripUnits(fixture.tripId, units);
    expect(seen).toEqual([true, false]);
  });

  it("surfaces HTTP errors as typed results", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const result = await fetchTripDetail("00000000-0000-4000-8000-000000000000");
    if (result.ok) throw new Error("expected error");
    expect(result.error.status).toBe(404);
  });

  it("fetches and schema-validates trip history", async () => {
    const fixture = tripDetailFixture();
    const history = historyFixture(fixture.tripId);
    server.use(...makeTripHandlers(fixture, { history }));
    const result = await fetchTripHistory(fixture.tripId);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value).toEqual(history);
  });

  it("fetches a past detail by seq, and 404s for an unknown seq", async () => {
    const fixture = tripDetailFixture();
    const past = tripDetailFixture({ name: "Rome 2027 (earlier)" });
    server.use(...makeTripHandlers(fixture, { detailAt: { 1: past } }));
    const known = await fetchTripDetailAt(fixture.tripId, 1);
    if (!known.ok) throw new Error("expected ok");
    expect(known.value.name).toBe("Rome 2027 (earlier)");
    const unknown = await fetchTripDetailAt(fixture.tripId, 99);
    if (unknown.ok) throw new Error("expected error");
    expect(unknown.error.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// The module invariant: EVERY helper resolves an ApiResult and none of them
// rejects.
//
// Nine helpers used to have no try/catch at all, and TripProvider's sequential
// sender awaits one without a try/catch of its own — so a rejected fetch
// (offline, DNS) skipped `inFlight.current = false` and gated the send queue
// permanently: "Saving…" forever, no failure recorded, no retry offered, every
// queued edit lost on navigation (docs/reviews/2026-08-28-project-review.md
// §1.1, docs/reviews/2026-08-28-m11-pr71-review.md §3). A `.parse` throw on a
// 200 reached the same place by a different door.
//
// Table-driven over the whole module rather than the two helpers the queue
// happens to use today: the totality claim is about the module, and the
// coverage test below is what stops a new helper from being added without it.
// ---------------------------------------------------------------------------

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const UUID = "22222222-2222-4222-8222-222222222222";

// Every exported helper that performs a request, and how to call it. Arguments
// only have to be well-typed — no call in this suite ever reaches a server.
const FETCHING_HELPERS: Record<string, () => Promise<ApiResult<unknown>>> = {
  createTrip: () => createTrip({ name: "Rome" }),
  fetchTripDetail: () => fetchTripDetail(TRIP_ID),
  fetchTripGlobals: () => fetchTripGlobals(TRIP_ID),
  fetchTripWeather: () => fetchTripWeather(TRIP_ID),
  fetchPersonaGraph: () => fetchPersonaGraph("trip", TRIP_ID),
  fetchTurnTrace: () => fetchTurnTrace(UUID),
  fetchTrips: () => fetchTrips(),
  fetchTripHistory: () => fetchTripHistory(TRIP_ID),
  fetchTripEvents: () => fetchTripEvents(TRIP_ID, 0),
  fetchTripDetailAt: () => fetchTripDetailAt(TRIP_ID, 1),
  sendTripCommand: () => sendTripCommand({ type: "AddDay", tripId: TRIP_ID, dayId: UUID }),
  sendTripCommandBatch: () =>
    sendTripCommandBatch(TRIP_ID, [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }]),
  sendTripUnits: () => sendTripUnits(TRIP_ID, [{ key: UUID, commands: [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }] }]),
  duplicateTrip: () => duplicateTrip(TRIP_ID),
  // M26 link 6b. Not `sendTripCommand` — leaving is Access CRUD, not a
  // planning command — so it needs its own row in this table.
  leaveTrip: () => leaveTrip(TRIP_ID),
  resetDemoData: () => resetDemoData(),
  fetchTripAccess: () => fetchTripAccess(TRIP_ID),
  createTripInvite: () => createTripInvite(TRIP_ID, { email: "a@b.com", role: "editor" }),
  revokeTripInvite: () => revokeTripInvite(TRIP_ID, UUID),
  setTravelling: () => setTravelling(TRIP_ID, "u-2", false),
  changeMemberRole: () => changeMemberRole(TRIP_ID, "u-2", "viewer"),
  removeMember: () => removeMember(TRIP_ID, "u-2"),
  fetchGuests: () => fetchGuests(TRIP_ID),
  createGuest: () => createGuest(TRIP_ID, "Grandma"),
  updateGuest: () => updateGuest(TRIP_ID, "guest_1", { travelling: false }),
  removeGuest: () => removeGuest(TRIP_ID, "guest_1"),
  linkGuest: () => linkGuest(TRIP_ID, "guest_1", "u-2"),
  unlinkGuest: () => unlinkGuest(TRIP_ID, "guest_1"),
  createTripSuggestion: () =>
    createTripSuggestion(TRIP_ID, { units: [{ commands: [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }] }] }),
  fetchTripSuggestions: () => fetchTripSuggestions(TRIP_ID),
  fetchChat: () => fetchChat(TRIP_ID),
  postChatMessage: () => postChatMessage(TRIP_ID, { body: "hi" }),
  editChatMessage: () => editChatMessage(TRIP_ID, UUID, { body: "hi" }),
  deleteChatMessage: () => deleteChatMessage(TRIP_ID, UUID),
  markChatRead: () => markChatRead(TRIP_ID, UUID),
  fetchPoll: () => fetchPoll(TRIP_ID, UUID),
  votePoll: () => votePoll(TRIP_ID, UUID, ["Ramen"]),
  closePoll: () => closePoll(TRIP_ID, UUID),
  reopenPoll: () => reopenPoll(TRIP_ID, UUID),
  resolveSuggestionChange: () => resolveSuggestionChange(TRIP_ID, UUID, "accept"),
  fetchTripSnapshots: () => fetchTripSnapshots(TRIP_ID),
  saveTripSnapshot: () => saveTripSnapshot(TRIP_ID, { name: "Before" }),
  renameTripSnapshot: () => renameTripSnapshot(TRIP_ID, UUID, { name: "After" }),
  deleteTripSnapshot: () => deleteTripSnapshot(TRIP_ID, UUID),
  restoreTripSnapshot: () => restoreTripSnapshot(TRIP_ID, UUID),
  acceptSuggestionChanges: () => acceptSuggestionChanges(TRIP_ID, [UUID]),
  fetchInviteLanding: () => fetchInviteLanding("tok"),
  fetchInvitePreview: () => fetchInvitePreview("tok"),
  acceptInvite: () => acceptInvite("tok"),
  fetchTripShares: () => fetchTripShares(TRIP_ID),
  createTripShare: () => createTripShare(TRIP_ID),
  revokeTripShare: () => revokeTripShare(TRIP_ID, UUID),
  fetchTripCover: () => fetchTripCover(TRIP_ID),
  searchTripCovers: () => searchTripCovers(TRIP_ID, "kyoto", 2),
  setTripCover: () =>
    setTripCover(TRIP_ID, {
      id: "p1",
      urls: { raw: "r", regular: "g", small: "s" },
      alt: null,
      photographerName: "Ada",
      photographerUrl: "https://unsplash.com/@ada",
      photoPageUrl: "https://unsplash.com/photos/p1",
      downloadLocation: "https://api.unsplash.com/photos/p1/download",
    }),
  setTripCoverFromUrl: () => setTripCoverFromUrl(TRIP_ID, { url: "https://example.com/a.jpg" }),
  setTripCoverPosition: () => setTripCoverPosition(TRIP_ID, 40),
  clearTripCover: () => clearTripCover(TRIP_ID),
  fetchSavedDayCover: () => fetchSavedDayCover(UUID),
  searchSavedDayCovers: () => searchSavedDayCovers(UUID, "kyoto", 2),
  setSavedDayCover: () =>
    setSavedDayCover(UUID, {
      id: "p1",
      urls: { raw: "r", regular: "g", small: "s" },
      alt: null,
      photographerName: "Ada",
      photographerUrl: "https://unsplash.com/@ada",
      photoPageUrl: "https://unsplash.com/photos/p1",
      downloadLocation: "https://api.unsplash.com/photos/p1/download",
    }),
  setSavedDayCoverFromUrl: () => setSavedDayCoverFromUrl(UUID, { url: "https://example.com/a.jpg" }),
  setSavedDayCoverPosition: () => setSavedDayCoverPosition(UUID, 40),
  clearSavedDayCover: () => clearSavedDayCover(UUID),
  fetchSharedTrip: () => fetchSharedTrip("tok"),
  cloneSharedTrip: () => cloneSharedTrip("tok"),
  fetchPreferences: () => fetchPreferences(),
  updatePreferences: () => updatePreferences({ distanceUnit: "mi" }),
  fetchSavedDays: () => fetchSavedDays(),
  createSavedDay: () => createSavedDay({ name: "Day", tripId: TRIP_ID, dayIds: [UUID] }),
  deleteSavedDay: () => deleteSavedDay(UUID),
  insertSavedDay: () => insertSavedDay(TRIP_ID, UUID),
  fetchSavedDay: () => fetchSavedDay(UUID),
  publishSavedDay: () => publishSavedDay(UUID),
  unpublishSavedDay: () => unpublishSavedDay(UUID),
  searchCities: () => searchCities("Kyo"),
  searchPlaces: () => searchPlaces("Mexic"),
  searchPlacesWithWorld: () => searchPlacesWithWorld("Mexic"),
  fetchNearbyStops: () => fetchNearbyStops(TRIP_ID, { dayId: UUID }),
  searchPlaybooks: () => searchPlaybooks({ cities: ["Kyoto"] }),
  fetchLeaderboard: () => fetchLeaderboard(),
  fetchPublicProfile: () => fetchPublicProfile("dev-alice"),
  fetchReviews: () => fetchReviews(UUID),
  putReview: () => putReview(UUID, { stars: 4, note: null }),
  deleteReview: () => deleteReview(UUID),
  createReport: () =>
    createReport({ target: { kind: "saved_day", savedDayId: UUID }, reason: "spam", note: null }),
  fetchAdminReports: () => fetchAdminReports(),
  actOnReport: () => actOnReport(UUID, { action: "dismiss" }),
  askAssistant: () =>
    askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }]),
  applyAssistantProposal: () =>
    applyAssistantProposal(TRIP_ID, {
      proposalId: "p1",
      changes: [],
      commands: [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }],
      inserts: [],
      skipped: [],
    }),
  postTurnOutcome: () => postTurnOutcome(UUID, "hand_off_pressed"),
  stopAsk: () => stopAsk(TRIP_ID, UUID),
};

// Pure link and frame builders — they touch no network, so totality is not a
// claim about them.
// Anything else exported as a function has to be in the table above.
const NON_FETCHING_EXPORTS = new Set([
  "inviteLink", "shareLink", "askEventsFromFrame", "withoutRetracted",
]);

// **The screen→client seam was covered; the client→URL seam was not.**
// `DiscoverScreen.test.tsx` mocks `searchPlaybooks` outright, so it proves the
// screen passes `length` along and can say nothing about whether the request
// carries it. Deleting the `params.set("length", …)` line left every test in
// the suite green — found while proving those screen tests could fail, not by
// review. These are the filters Discover is built out of, so the query string
// is worth one assertion of its own.
describe("searchPlaybooks puts its filters on the wire", () => {
  it("sends every filter it was given, repeating city rather than joining", async () => {
    let seen: URL | null = null;
    server.use(
      http.get("*/api/playbooks", ({ request }) => {
        seen = new URL(request.url);
        return HttpResponse.json({
          days: [],
          siblings: [],
          budgetCurrency: null,
          truncated: false,
          matchCount: 0,
          matchCountExact: true,
          sharedPlaybookCount: 0,
        });
      }),
    );

    // Two cities, because a city name may contain a comma and joining on one
    // would invent a city called " Japan".
    const result = await searchPlaybooks({
      cities: ["Kyoto", "Osaka, Japan"],
      countries: ["JP", "MX"],
      scope: "everyone",
      sort: "newest",
      budget: "under200",
      length: "two-three",
      rating: "4.5",
      visibility: "private",
    });
    expect(result.ok).toBe(true);
    expect(seen).not.toBeNull();
    expect(seen!.searchParams.getAll("city")).toEqual(["Kyoto", "Osaka, Japan"]);
    expect(seen!.searchParams.getAll("country")).toEqual(["JP", "MX"]);
    expect(seen!.searchParams.get("scope")).toBe("everyone");
    expect(seen!.searchParams.get("sort")).toBe("newest");
    expect(seen!.searchParams.get("budget")).toBe("under200");
    expect(seen!.searchParams.get("length")).toBe("two-three");
    expect(seen!.searchParams.get("rating")).toBe("4.5");
    expect(seen!.searchParams.get("visibility")).toBe("private");
    // **No `season`.** M26 link 2 cut it (SPEC §33.2) — it filtered on the
    // month a day was run and nobody used it. Asserted as absent rather than
    // merely deleted from the call above, so a `season` that crept back into
    // the query builder fails here.
    expect(seen!.searchParams.has("season")).toBe(false);
  });

  // An omitted filter is absent rather than sent as a word the route would
  // have to interpret — `?length=` or `?length=undefined` are both worse than
  // no parameter, and the route's `.catch("any")` should never be load-bearing.
  it("omits a filter it was not given", async () => {
    let seen: URL | null = null;
    server.use(
      http.get("*/api/playbooks", ({ request }) => {
        seen = new URL(request.url);
        return HttpResponse.json({
          days: [],
          siblings: [],
          budgetCurrency: null,
          truncated: false,
          matchCount: 0,
          matchCountExact: true,
          sharedPlaybookCount: 0,
        });
      }),
    );

    await searchPlaybooks({ cities: ["Kyoto"], rating: "any", visibility: "all" });
    expect(seen!.searchParams.has("rating")).toBe(false);
    expect(seen!.searchParams.has("visibility")).toBe(false);
    expect(seen!.searchParams.has("length")).toBe(false);
    expect(seen!.searchParams.has("budget")).toBe(false);
    expect(seen!.searchParams.has("season")).toBe(false);
  });
});

// §15's conflict banner needs WHO changed the day and WHEN. Folded into
// `ApiError` those would be a message string the banner could not word, so the
// 409 is its own arm of the outcome — and a 409 whose body is not the contract's
// shape is still an error, never a banner naming nobody.
describe("putReview reads a 409 as the day having changed", () => {
  it("returns the day-changed arm with the author and the time", async () => {
    server.use(
      http.put("*/api/saved-days/:id/reviews", () =>
        HttpResponse.json(
          { error: "day-changed", changedAt: "2026-09-21T10:00:00.000Z", authorDisplayName: "Mei Tanaka" },
          { status: 409 },
        ),
      ),
    );
    const result = await putReview(UUID, { stars: 5, note: null, seenPublishedAt: "2026-09-01T00:00:00.000Z" });
    expect(result).toEqual({
      ok: true,
      value: {
        kind: "day-changed",
        changed: { error: "day-changed", changedAt: "2026-09-21T10:00:00.000Z", authorDisplayName: "Mei Tanaka" },
      },
    });
  });

  it("treats a 409 without the contract's body as an error", async () => {
    server.use(http.put("*/api/saved-days/:id/reviews", () => HttpResponse.json({}, { status: 409 })));
    const result = await putReview(UUID, { stars: 5, note: null });
    expect(result.ok).toBe(false);
  });
});

// A held review's `seenPublishedAt` comes from here, and the three answers mean
// three different things to the server: a time (check against it), `null` ("I
// saw it unpublished" — always a 409 on a public day) and absent ("do not
// check"). Collapsing absent into `null` would turn every flush into a conflict.
describe("fetchSavedDay carries publishedAt without inventing one", () => {
  const day = {
    savedDayId: UUID,
    ownerId: "dev-alice",
    name: "Kyoto temples",
    stops: [],
    dayCount: 1,
    cities: [],
    visibility: "public",
    authorKind: "human",
    adds: 0,
    sourceTripId: TRIP_ID,
    sourceTripName: "Japan",
    createdAt: "2026-08-04T00:00:00.000Z",
  };
  const answer = (extra: Record<string, unknown>) =>
    server.use(
      http.get("*/api/saved-days/:id", () =>
        HttpResponse.json({ savedDay: day, isAuthor: false, pinning: false, ...extra }),
      ),
    );

  it("reads a time, a null and an absence as three different answers", async () => {
    answer({ publishedAt: "2026-09-01T09:00:00.000Z" });
    const at = await fetchSavedDay(UUID);
    expect(at.ok && at.value.publishedAt).toBe("2026-09-01T09:00:00.000Z");

    answer({ publishedAt: null });
    const unpublished = await fetchSavedDay(UUID);
    expect(unpublished.ok && unpublished.value.publishedAt).toBeNull();

    answer({});
    const unknown = await fetchSavedDay(UUID);
    expect(unknown.ok).toBe(true);
    expect(unknown.ok && unknown.value.publishedAt).toBeUndefined();
  });

  // KI-2026-09-23-i. An older server sends no `moderation`; that is "not hidden".
  it("reads the author's moderation, and its absence as not hidden", async () => {
    answer({ moderation: { moderatedAt: "2026-09-23T10:00:00.000Z", moderationNote: "Spam links." } });
    const hidden = await fetchSavedDay(UUID);
    expect(hidden.ok && hidden.value.moderation).toEqual({
      moderatedAt: "2026-09-23T10:00:00.000Z",
      moderationNote: "Spam links.",
    });

    answer({});
    const older = await fetchSavedDay(UUID);
    expect(older.ok && older.value.moderation).toBeNull();
  });
});

// M46 D5. Parsed as a bare `TripSummary`, Zod would strip the count and every
// card would read as read.
describe("fetchTrips keeps the unread chat count", () => {
  const answer = (extra: Record<string, unknown>) =>
    server.use(
      http.get("*/api/trips", () => HttpResponse.json({ trips: [{ ...tripSummaryFactory.build(), ...extra }] })),
    );

  it("reads the count, and its absence from an older server as none", async () => {
    answer({ unreadChat: 3 });
    const counted = await fetchTrips();
    expect(counted.ok && counted.value[0]!.unreadChat).toBe(3);

    answer({});
    const older = await fetchTrips();
    expect(older.ok && older.value[0]!.unreadChat).toBe(0);
  });
});

// M46 part 5. Edit and delete share one route and differ only by method; the
// hook reads a 409 as "that message has been removed".
describe("chat message edit and delete on the wire", () => {
  const meta = { messageId: UUID, authorId: "u-1", createdAt: "2026-10-13T09:00:00.000Z" };

  it("edit PATCHes the new text, delete DELETEs, and each reads back the stored message", async () => {
    const seen: string[] = [];
    server.use(
      http.patch("*/api/trips/:tripId/chat/:messageId", async ({ request, params }) => {
        seen.push(`PATCH ${params.messageId} ${JSON.stringify(await request.json())}`);
        return HttpResponse.json({ message: { ...meta, editedAt: meta.createdAt, removed: false, body: "later" } });
      }),
      http.delete("*/api/trips/:tripId/chat/:messageId", ({ params }) => {
        seen.push(`DELETE ${params.messageId}`);
        return HttpResponse.json({ message: { ...meta, editedAt: null, removed: true } });
      }),
    );

    const edited = await editChatMessage(TRIP_ID, UUID, { body: "later" });
    expect(edited.ok && edited.value).toMatchObject({ removed: false, body: "later" });
    const deleted = await deleteChatMessage(TRIP_ID, UUID);
    expect(deleted.ok && deleted.value.removed).toBe(true);
    expect(seen).toEqual([`PATCH ${UUID} {"body":"later"}`, `DELETE ${UUID}`]);
  });

  it("reads a 409 as a refusal carrying its status", async () => {
    server.use(
      http.patch("*/api/trips/:tripId/chat/:messageId", () =>
        HttpResponse.json({ error: "That message has been removed." }, { status: 409 }),
      ),
    );
    const result = await editChatMessage(TRIP_ID, UUID, { body: "later" });
    expect(!result.ok && result.error.status).toBe(409);
  });
});

// The People panel's three member writes (travellers spec D4, D8; KI-65's
// DELETE had no client). Each answers with the trip's `TripAccess`, which the
// panel re-renders from.
describe("member writes on the wire", () => {
  const access = {
    tripId: TRIP_ID,
    myRole: "owner",
    members: [
      {
        userId: "u-1",
        role: "owner",
        name: null,
        email: null,
        image: null,
        travelling: true,
        displayName: null,
        avatar: null,
        color: null,
        colorShifted: false,
      },
    ],
    invites: [],
    guests: [],
    collaboratorsEntitled: true,
  };

  it.each([
    ["setTravelling", () => setTravelling(TRIP_ID, "u-2", false), "PATCH", { travelling: false }],
    ["changeMemberRole", () => changeMemberRole(TRIP_ID, "u-2", "viewer"), "PATCH", { role: "viewer" }],
    ["removeMember", () => removeMember(TRIP_ID, "u-2"), "DELETE", null],
  ] as const)("%s sends its body to the member and reads back the access view", async (_name, call, method, body) => {
    const seen: { method: string; path: string; body: unknown }[] = [];
    server.use(
      http.all("*/api/trips/:tripId/members/:userId", async ({ request }) => {
        const text = await request.text();
        seen.push({ method: request.method, path: new URL(request.url).pathname, body: text ? JSON.parse(text) : null });
        return HttpResponse.json({ access });
      }),
    );

    const result = await call();

    expect(seen).toEqual([{ method, path: `/api/trips/${TRIP_ID}/members/u-2`, body }]);
    expect(result).toEqual({ ok: true, value: access });
  });

  it("passes a refusal's status and message through", async () => {
    server.use(
      http.patch("*/api/trips/:tripId/members/:userId", () =>
        HttpResponse.json({ error: "The trip's owner cannot be given another role.", code: "invalid" }, { status: 409 }),
      ),
    );
    const result = await changeMemberRole(TRIP_ID, "u-1", "viewer");
    expect(result).toEqual({
      ok: false,
      error: { status: 409, message: "The trip's owner cannot be given another role.", code: "invalid" },
    });
  });
});

describe("setSavedDayCoverPosition", () => {
  it("PATCHes the day's cover route with the position and answers the stored cover", async () => {
    const stored = {
      source: "unsplash",
      unsplashId: "p1",
      urls: { raw: "https://images.unsplash.com/r", regular: "https://images.unsplash.com/g", small: "https://images.unsplash.com/s" },
      alt: null,
      photographerName: "Ada",
      photographerUrl: "https://unsplash.com/@ada",
      photoPageUrl: "https://unsplash.com/photos/p1",
      position: 40,
    };
    let sent: unknown = null;
    server.use(
      http.patch("*/api/saved-days/:id/cover", async ({ request, params }) => {
        sent = { id: params["id"], body: await request.json() };
        return HttpResponse.json({ cover: stored });
      }),
    );
    const result = await setSavedDayCoverPosition(UUID, 40);
    expect(sent).toEqual({ id: UUID, body: { position: 40 } });
    expect(result).toMatchObject({ ok: true, value: { position: 40 } });
  });
});

describe("setTripCoverFromUrl and setSavedDayCoverFromUrl", () => {
  const input = { url: "https://example.com/a.jpg", alt: "A harbour", credit: { name: "Ana", url: null } };
  const stored = { source: "url", url: input.url, alt: "A harbour", credit: input.credit, position: 50 };

  it.each([
    ["trip", "*/api/trips/:id/cover", (id: string) => setTripCoverFromUrl(id, input)],
    ["saved day", "*/api/saved-days/:id/cover", (id: string) => setSavedDayCoverFromUrl(id, input)],
  ] as const)("PUTs the %s's cover route the link and answers the stored cover", async (_what, path, call) => {
    let sent: unknown = null;
    server.use(
      http.put(path, async ({ request, params }) => {
        sent = { id: params["id"], body: await request.json() };
        return HttpResponse.json({ cover: stored });
      }),
    );
    const result = await call(UUID);
    expect(sent).toEqual({ id: UUID, body: input });
    expect(result).toMatchObject({ ok: true, value: { source: "url", url: input.url } });
  });

  it("surfaces a refused link's reason, and a quota's retry hint", async () => {
    server.use(
      http.put("*/api/trips/:id/cover", () =>
        HttpResponse.json({ error: "cover-url-rejected", reason: "not-an-image" }, { status: 422 }),
      ),
    );
    expect(await setTripCoverFromUrl(UUID, input)).toEqual({
      ok: false,
      error: { status: 422, message: "cover-url-rejected", reason: "not-an-image" },
    });
    server.use(
      http.put("*/api/saved-days/:id/cover", () =>
        HttpResponse.json({ error: "slow down", reason: "user", retryAfterSeconds: 90 }, { status: 429 }),
      ),
    );
    expect(await setSavedDayCoverFromUrl(UUID, input)).toMatchObject({
      ok: false,
      error: { status: 429, retryAfterSeconds: 90 },
    });
  });
});

describe("apiClient totality — no helper ever rejects", () => {
  // The witness for the suite below: it asserts nothing about behaviour, only
  // that the table is the whole module. Without it a helper added tomorrow
  // (M11 added fourteen at once) is simply absent from the table and the
  // it.each below stays green while covering less.
  it("covers every fetching helper the module exports", () => {
    const exported = Object.entries(apiClientModule)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name);
    const uncovered = exported.filter(
      (name) => !NON_FETCHING_EXPORTS.has(name) && !(name in FETCHING_HELPERS),
    );
    expect(uncovered).toEqual([]);
    // Guards the other direction too: an import that resolved to an empty
    // module would make `uncovered` trivially empty.
    expect(exported.length).toBe(NON_FETCHING_EXPORTS.size + Object.keys(FETCHING_HELPERS).length);
  });

  // Pins the mechanism the suite below depends on. `HttpResponse.error()` has
  // to make `fetch` REJECT; if it ever degraded to a plain non-ok response,
  // every assertion below would still be green while testing the ordinary
  // HTTP-error path this file already covered — the wedge would be back and
  // nothing would say so.
  it("HttpResponse.error() makes a bare fetch reject, not resolve", async () => {
    server.use(http.all("*", () => HttpResponse.error()));
    await expect(fetch(apiUrl("/api/trips"))).rejects.toThrow();
  });

  it.each(Object.keys(FETCHING_HELPERS))(
    "%s resolves { ok: false, status: 0 } when the fetch rejects",
    async (name) => {
      server.use(http.all("*", () => HttpResponse.error()));
      const result = await FETCHING_HELPERS[name]!();
      expect(result.ok).toBe(false);
      if (result.ok) return;
      // status 0 is this file's shape for "no response at all" — distinct from
      // any HTTP status, so callers can tell a refusal from a network failure.
      expect(result.error.status).toBe(0);
      expect(typeof result.error.message).toBe("string");
    },
  );

  // The second door into the same wedge: the response is a perfectly good 200,
  // and the schema parse is what throws.
  it("returns an error result when a 200 body fails schema validation", async () => {
    server.use(
      http.get("*/api/trips/:tripId", () => HttpResponse.json({ trip: { nonsense: true } })),
    );
    const result = await fetchTripDetail(TRIP_ID);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// askAssistant — the streaming half.
//
// Everything here is written against the wire format `handleAskRequest`
// actually emits (task 3's report §3, itself quoted verbatim from an
// integration run), not against a guess: `data: <json>\n\n` frames terminated
// by `data: [DONE]`, tool calls before the answer, and a mid-turn failure as an
// `error` frame on a 200 rather than a non-200.
// ---------------------------------------------------------------------------

function sseResponse(
  frames: string[],
  { split = false, simulated }: { split?: boolean; simulated?: boolean } = {},
) {
  const body = frames.map((f) => `data: ${f}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(body);
      if (!split) {
        controller.enqueue(bytes);
      } else {
        // Deliberately mid-frame: a real connection splits wherever it likes,
        // and a client that parses per read() drops deltas exactly here.
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      }
      controller.close();
    },
  });
  return new HttpResponse(stream, {
    headers: {
      "content-type": "text/event-stream",
      "x-vercel-ai-ui-message-stream": "v1",
      ...(simulated === undefined ? {} : { "x-tc-ai-simulated": String(simulated) }),
    },
  });
}

const ANSWER_FRAMES = [
  '{"type":"start"}',
  '{"type":"start-step"}',
  '{"type":"tool-input-available","toolCallId":"t1","toolName":"read_trip","input":{}}',
  '{"type":"tool-input-available","toolCallId":"t2","toolName":"read_day","input":{"day":3}}',
  '{"type":"tool-output-available","toolCallId":"t1","output":{"name":"Japan"}}',
  '{"type":"finish-step"}',
  '{"type":"text-start","id":"0"}',
  '{"type":"text-delta","id":"0","delta":"Day 3 has 5 stops. "}',
  '{"type":"text-delta","id":"0","delta":"The biggest open stretch is 17:30 to 19:30."}',
  '{"type":"text-end","id":"0"}',
  '{"type":"finish","finishReason":"stop"}',
  "[DONE]",
];

// ---------------------------------------------------------------------------
// The second module invariant (ADR-046): a helper that writes to a trip clears
// that trip's cached reads, in a `finally`, whatever the outcome.
//
// This is the half of a cache that is easy to get right once and then lose. A
// write helper added next year without an `invalidate` does not fail anything
// — it makes the board show a stale trip for five seconds after an edit, which
// nobody reproduces on purpose. So the rule is asserted per helper, and the
// table is the list of helpers that write to a trip.
//
// Asserted against a FAILING write on purpose: "whatever the outcome" is the
// part that is load-bearing and the part a `finally` is for. A response that
// never arrived may still have been applied, so a cache that believes a failed
// write changed nothing is exactly how an edit goes missing.
// ---------------------------------------------------------------------------

const TRIP_WRITERS: Record<string, () => Promise<ApiResult<unknown>>> = {
  sendTripCommand: () => sendTripCommand({ type: "AddDay", tripId: TRIP_ID, dayId: UUID }),
  sendTripCommandBatch: () =>
    sendTripCommandBatch(TRIP_ID, [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }]),
  insertSavedDay: () => insertSavedDay(TRIP_ID, UUID),
  createTripInvite: () => createTripInvite(TRIP_ID, { email: "a@b.com", role: "editor" }),
  revokeTripInvite: () => revokeTripInvite(TRIP_ID, UUID),
  // Who is on the trip and who travels both move its costed detail.
  setTravelling: () => setTravelling(TRIP_ID, "u-2", false),
  changeMemberRole: () => changeMemberRole(TRIP_ID, "u-2", "viewer"),
  removeMember: () => removeMember(TRIP_ID, "u-2"),
  // Guests count toward the trip's per-person totals (part 2), so a guest
  // write moves the same costed detail a member write does.
  createGuest: () => createGuest(TRIP_ID, "Grandma"),
  updateGuest: () => updateGuest(TRIP_ID, "guest_1", { travelling: false }),
  removeGuest: () => removeGuest(TRIP_ID, "guest_1"),
  linkGuest: () => linkGuest(TRIP_ID, "guest_1", "u-2"),
  unlinkGuest: () => unlinkGuest(TRIP_ID, "guest_1"),
  // An accept appends a batch; see the helper for why every action clears.
  resolveSuggestionChange: () => resolveSuggestionChange(TRIP_ID, UUID, "accept"),
  // A restore appends a revert batch.
  restoreTripSnapshot: () => restoreTripSnapshot(TRIP_ID, UUID),
  // M40: one batch for every change it names.
  acceptSuggestionChanges: () => acceptSuggestionChanges(TRIP_ID, [UUID]),
  applyAssistantProposal: () =>
    applyAssistantProposal(TRIP_ID, {
      proposalId: "p1",
      changes: [],
      commands: [{ type: "AddDay", tripId: TRIP_ID, dayId: UUID }],
      inserts: [],
      skipped: [],
    }),
};

describe("trip writes invalidate the trip's cached reads", () => {
  beforeEach(() => clearQueryCache());
  afterEach(() => clearQueryCache());

  /** Put a known answer in the cache under one of the trip's keys. */
  async function seed(): Promise<void> {
    await cachedRead(tripKeys.detail(TRIP_ID), async () => ({ ok: true, value: "stale" }));
  }

  /** What the cache would serve now, without going near the network. */
  async function cached(): Promise<unknown> {
    const result = await cachedRead(tripKeys.detail(TRIP_ID), async () => ({ ok: true, value: "fresh" }));
    return result.ok ? result.value : null;
  }

  it("the seed really is served from cache — otherwise every case below is vacuous", async () => {
    await seed();
    expect(await cached()).toBe("stale");
  });

  it.each(Object.keys(TRIP_WRITERS))("%s clears the trip's cache even when it fails", async (name) => {
    server.use(http.all("*", () => HttpResponse.error()));
    await seed();

    const result = await TRIP_WRITERS[name]!();

    expect(result.ok).toBe(false);
    expect(await cached()).toBe("fresh");
  });

  // THE RACE THE BROWSER WALK FOUND (PR #175), and the one neither the unit
  // suite nor the review caught — because every case here mocks the transport
  // and none of them put a read BETWEEN a write being sent and its response.
  //
  // Reproduced in a real browser on the preview: add a day, navigate away and
  // back inside the window, and the board comes back missing the day and never
  // self-corrects short of a document reload. `TripProvider` reads once on
  // mount, so a stale answer at that moment is permanent — the `finally`
  // invalidation lands after the consumer has already set its state.
  it("does not serve a pre-write entry to a read that arrives while the write is in flight", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post("*/commands", async () => {
        await held;
        return HttpResponse.error();
      }),
    );
    await cachedRead(tripKeys.detail(TRIP_ID), async () => ({ ok: true, value: "before the command" }));

    const write = sendTripCommand({ type: "AddDay", tripId: TRIP_ID, dayId: UUID });
    // The remount, landing while the POST is still open.
    const duringWrite = await cachedRead(tripKeys.detail(TRIP_ID), async () => ({
      ok: true,
      value: "asked the server",
    }));
    release();
    await write;

    expect(duringWrite).toEqual({ ok: true, value: "asked the server" });
  });

  // The other half: a read taken while the write was outstanding must not be
  // STORED either, or the next mount inherits an answer the write has since
  // falsified.
  it("does not store what a read taken during the write came back with", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post("*/commands", async () => {
        await held;
        return HttpResponse.error();
      }),
    );

    const write = sendTripCommand({ type: "AddDay", tripId: TRIP_ID, dayId: UUID });
    await cachedRead(tripKeys.detail(TRIP_ID), async () => ({ ok: true, value: "mid-write answer" }));
    release();
    await write;

    const after = await cachedRead(tripKeys.detail(TRIP_ID), async () => ({ ok: true, value: "settled truth" }));
    expect(after).toEqual({ ok: true, value: "settled truth" });
  });

  it("leaves another trip's cache alone", async () => {
    server.use(http.all("*", () => HttpResponse.error()));
    const other = "33333333-3333-4333-8333-333333333333";
    await cachedRead(tripKeys.detail(other), async () => ({ ok: true, value: "theirs" }));

    await sendTripCommand({ type: "AddDay", tripId: TRIP_ID, dayId: UUID });

    const still = await cachedRead(tripKeys.detail(other), async () => ({ ok: true, value: "refetched" }));
    expect(still.ok && still.value).toBe("theirs");
  });

  // The reset deletes every trip the account has, so its write scope is the whole cache, not one
  // trip's keys: while it is in flight a read of ANY trip must not be stored (PR 175). The
  // `clearQueryCache()` after it covers only what was cached before.
  it("resetDemoData holds a write scope open over every trip while it is in flight", async () => {
    const other = "33333333-3333-4333-8333-333333333333";
    let during: boolean | null = null;
    server.use(
      http.post(apiUrl("/api/dev/reset-demo-data"), () => {
        during = writesOpen(tripKeys.all(other));
        return HttpResponse.json({ tripId: TRIP_ID });
      }),
    );
    await resetDemoData();
    expect(during).toBe(true);
    expect(writesOpen(tripKeys.all(other))).toBe(false);
  });
});

describe("askAssistant", () => {
  it("posts the whole thread, the scope and the device's zone to /ask", async () => {
    let seen: unknown;
    server.use(
      http.post("*/api/trips/:tripId/ask", async ({ request }) => {
        seen = await request.json();
        return sseResponse(ANSWER_FRAMES);
      }),
    );
    const thread: apiClientModule.AskWireMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "what's planned?" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Five stops." }] },
      { id: "u2", role: "user", parts: [{ type: "text", text: "what about the next day?" }] },
    ];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "day", dayIndex: 2 } }, thread);
    expect(seen).toEqual({ messages: thread, scope: { kind: "day", dayIndex: 2 }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  // M45 D7: Home's rail is no trip's, so its turn goes to the account door.
  it("posts an account turn to /api/ask, not to a trip's door", async () => {
    let seen: unknown;
    server.use(
      http.post("*/api/ask", async ({ request }) => {
        seen = await request.json();
        return sseResponse(ANSWER_FRAMES);
      }),
    );
    const thread: apiClientModule.AskWireMessage[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "which city have I been to most?" }] }];
    const result = await askAssistant({ scope: { kind: "account" } }, thread);
    expect(result.ok).toBe(true);
    expect(seen).toEqual({ messages: thread, scope: { kind: "account" }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  // PR 426 review, finding 4: the door is chosen from a pair, so a trip scope
  // cannot travel without its trip (the old `/api/trips/null/ask`), nor a
  // scope about no one trip with one. Checked by the typecheck, not the run.
  it("takes a trip scope only with its trip, and the account's only without one", () => {
    const pairs: apiClientModule.AskWhere[] = [
      // @ts-expect-error -- a trip scope needs its trip's id
      { scope: { kind: "trip" } },
      // @ts-expect-error -- the account's door is its own
      { tripId: TRIP_ID, scope: { kind: "account" } },
    ];
    expect(pairs).toHaveLength(2);
  });

  it("streams text deltas in order and concatenates them into one answer", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES)));
    const events: apiClientModule.AskEvent[] = [];
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
    expect(result.value.text).toBe("Day 3 has 5 stops. The biggest open stretch is 17:30 to 19:30.");
    expect(events.filter((e) => e.type === "text").map((e) => e.delta)).toEqual([
      "Day 3 has 5 stops. ",
      "The biggest open stretch is 17:30 to 19:30.",
    ]);
  });

  it("surfaces tool calls, in order, before any answer text", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES)));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf("tool")).toBeLessThan(kinds.indexOf("text"));
    expect(events.filter((e) => e.type === "tool").map((e) => e.toolName)).toEqual(["read_trip", "read_day"]);
  });

  // The property the buffering exists for. Without it this test loses deltas
  // and the answer comes back truncated.
  it("reassembles frames split across network reads", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES, { split: true })));
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, []);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.text).toBe("Day 3 has 5 stops. The biggest open stretch is 17:30 to 19:30.");
  });

  // The channel a `res.ok` check cannot see: HTTP 200, and the failure inside.
  it("reports a mid-stream error frame as a failure, carrying the server's own message", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([
          '{"type":"start"}',
          '{"type":"text-delta","id":"0","delta":"Day 3 "}',
          JSON.stringify({ type: "error", errorText: ASK_FAILED_MESSAGE }),
        ]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(200);
    expect(result.error.code).toBe(apiClientModule.ASK_STREAM_ERROR_CODE);
    expect(result.error.message).toBe(ASK_FAILED_MESSAGE);
    // The partial answer still reached the caller — it is on screen already.
    expect(events.filter((e) => e.type === "text").map((e) => e.delta)).toEqual(["Day 3 "]);
  });

  it("passes a pre-stream refusal's status, message and code straight through", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        HttpResponse.json(
          { error: "The assistant isn't available on the demo trip.", code: "demo-trip-unsupported" },
          { status: 403 },
        ),
      ),
    );
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(403);
    expect(result.error.code).toBe(apiClientModule.DEMO_TRIP_UNSUPPORTED_CODE);
    expect(result.error.message).toBe("The assistant isn't available on the demo trip.");
  });

  it("reports an aborted turn with its own code, not as a network failure", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES)));
    const controller = new AbortController();
    controller.abort();
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], () => {}, controller.signal);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(apiClientModule.ASK_ABORTED_CODE);
  });
});

describe("askEventsFromFrame", () => {
  // The frames it must IGNORE are the contract too: the stream is a superset
  // the server may grow, and an unknown part type must never break a
  // conversation (nor render as raw JSON in the transcript).
  it.each([
    '{"type":"start"}',
    '{"type":"start-step"}',
    '{"type":"finish-step"}',
    '{"type":"text-start","id":"0"}',
    '{"type":"text-end","id":"0"}',
    '{"type":"tool-output-available","toolCallId":"t1","output":{"name":"Japan"}}',
    '{"type":"finish","finishReason":"stop"}',
    '{"type":"something-invented-next-quarter"}',
    "[DONE]",
    "",
    "not json at all",
  ])("ignores %s", (payload) => {
    expect(apiClientModule.askEventsFromFrame(`data: ${payload}`)).toEqual([]);
  });

  // M68 decision 2: Stop names the turn, so the id has to arrive before the end.
  it("reads the turn's id off the start chunk", () => {
    const turnId = "0b9f1c2e-6d3a-4e1f-8a57-3c2d9e4f5a60";
    expect(apiClientModule.askEventsFromFrame(`data: {"type":"start","messageMetadata":{"turnId":"${turnId}"}}`)).toEqual([
      { type: "turn", turnId },
    ]);
  });

  it("reads a multi-line data frame as one payload, per the SSE spec", () => {
    expect(apiClientModule.askEventsFromFrame('data: {"type":"text-delta",\ndata: "delta":"hi"}')).toEqual([
      { type: "text", delta: "hi" },
    ]);
  });

  it("falls back to a readable message when an error frame carries no errorText", () => {
    const events = apiClientModule.askEventsFromFrame('data: {"type":"error"}');
    expect(events).toEqual([{ type: "error", message: "The assistant stopped mid-answer." }]);
  });
});

// Ruling B: `simulated` comes from a response HEADER, not from a phrase in the
// model's own answer. The three tests below are what the deleted prose sniff
// could not do.
describe("the simulated verdict", () => {
  it("is read from the header, before the first delta", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES, { simulated: true })));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events[0]).toEqual({ type: "meta", simulated: true });
  });

  it("is false when the header says so, whatever the answer's words are", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse(
          [
            '{"type":"start"}',
            // The exact sentence the deleted `answerIsSimulated` matched. A
            // live model quoting it must not badge the answer.
            '{"type":"text-delta","id":"0","delta":"AI is switched off on this deployment, they say."}',
          ],
          { simulated: false },
        ),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "meta")).toEqual([{ type: "meta", simulated: false }]);
  });

  it("still badges a turn that dies before it says anything", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse(['{"type":"start"}', '{"type":"error","errorText":"upstream 500"}'], { simulated: true }),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    const result = await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(result.ok).toBe(false);
    expect(events.filter((e) => e.type === "meta")).toEqual([{ type: "meta", simulated: true }]);
  });

  it("reads a missing header as not simulated", async () => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(ANSWER_FRAMES)));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events[0]).toEqual({ type: "meta", simulated: false });
  });
});

const DETAIL = tripDetailFixture();
const HISTORY = historyFixture(DETAIL.tripId);

const PROPOSAL = {
  proposalId: "p1",
  changes: [{ type: "AddActivity", text: "Add “Coffee” to day 2" }],
  commands: [
    { type: "AddActivity", tripId: TRIP_ID, activityId: UUID, dayId: UUID, title: "Coffee" },
  ],
  inserts: [],
  skipped: [],
};

const FINISH_WITH_PROPOSAL = `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ proposal: PROPOSAL })}}`;

// ADR-067: a turn of several changes ends with them stored on the board.
describe("a stored suggestion on the wire", () => {
  it("arrives as one `suggested` event, in place of a proposal", async () => {
    const suggested = {
      suggestionId: "7d9a1f8e-0000-4000-8000-000000000001",
      changeCount: 3,
      snapshotId: "7d9a1f8e-0000-4000-8000-000000000002",
      snapshotName: "Before: add a day in Kyoto",
      skipped: [],
    };
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([...ANSWER_FRAMES, `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ suggested })}}`]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.at(-1)).toEqual({ type: "suggested", suggested });
    expect(events.some((e) => e.type === "proposal")).toBe(false);
  });
});

// A turn whose every write the trip refused: nothing to review, and the why.
describe("a turn that changed nothing, on the wire", () => {
  it("arrives as one `not-applied` event carrying the server's reasons", async () => {
    const skipped = ["This trip has been deleted."];
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([...ANSWER_FRAMES, `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ notApplied: { skipped } })}}`]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.at(-1)).toEqual({ type: "not-applied", skipped });
  });
});

describe("a turn whose proposal could not be built, on the wire (KI-2026-09-24-w)", () => {
  it("arrives as one `proposal-failed` event carrying the server's note", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([
          ...ANSWER_FRAMES,
          `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ proposalFailed: { message: ASK_PROPOSAL_FAILED_MESSAGE } })}}`,
        ]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.at(-1)).toEqual({ type: "proposal-failed", message: ASK_PROPOSAL_FAILED_MESSAGE });
  });
});

// ADR-072 §1 and §3, and M45's gate box: "a URL in a reply does not
// navigate". The reply names palette commands, and the reader keeps only the
// ids the assistant may name, so a URL or a palette sibling never reaches the
// page's runner, even beside a proposal it does keep.
describe("the palette commands on the wire", () => {
  const MAP = { id: "view:Map", needsApproval: false };

  it("arrive as one `palette` event after the outcome, with every id it may not name dropped", async () => {
    const paletteCommands = [
      { id: "https://example.com/phish", needsApproval: false },
      MAP,
      { id: `/trips/${TRIP_ID}?view=Map`, needsApproval: false },
      { id: "settings", needsApproval: false },
      { id: `go:trip:${TRIP_ID}:view:Map`, needsApproval: false },
    ];
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([
          ...ANSWER_FRAMES,
          `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ proposal: PROPOSAL, paletteCommands })}}`,
        ]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "palette", commands: [MAP, { id: `go:trip:${TRIP_ID}:view:Map`, needsApproval: false }] });
  });

  it("sends no `palette` event when nothing it may name is left", async () => {
    const paletteCommands = [{ id: "https://example.com/", needsApproval: false }];
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([...ANSWER_FRAMES, `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify({ paletteCommands })}}`]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.some((e) => e.type === "palette")).toBe(false);
  });
});

describe("the proposal on the wire", () => {
  it("arrives as one event, on the stream's final chunk", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () => sseResponse([...ANSWER_FRAMES, FINISH_WITH_PROPOSAL])),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    const proposals = events.filter((e) => e.type === "proposal");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.proposal.proposalId).toBe("p1");
    expect(proposals[0]!.proposal.commands).toEqual(PROPOSAL.commands);
    // It is the LAST thing the caller hears about, after the whole answer.
    expect(events.at(-1)).toBe(proposals[0]);
  });

  // The commands are posted straight back to /ask/apply, so a malformed
  // proposal has to be dropped here rather than forwarded.
  it.each([
    ['{"type":"finish","finishReason":"stop"}', "no metadata at all"],
    ['{"type":"finish","finishReason":"stop","messageMetadata":{}}', "metadata with no proposal"],
    [
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p1","commands":[]}}}',
      "an empty command list",
    ],
    [
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p1","commands":[{"type":"Nope"}]}}}',
      "a command that is not batchable",
    ],
    [
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"commands":[{"type":"AddDay","tripId":"' +
        TRIP_ID +
        '","dayId":"' +
        UUID +
        '"}]}}}',
      "no proposalId",
    ],
  ])("drops %s (%s)", async (frame) => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toEqual([]);
  });

  // ADR-042 Decision 1: a turn whose only write call was `insert_playbook_day`
  // resolves to zero commands, so "no commands" stopped being the same question
  // as "nothing to review".
  it("keeps a proposal that carries only an insert", async () => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p2","commands":[],' +
      '"inserts":[{"savedDayId":"' +
      UUID +
      '","name":"A day in Kyoto"}],"changes":[],"skipped":[]}}}';
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    const proposals = events.filter((e) => e.type === "proposal");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.proposal.inserts).toEqual([{ savedDayId: UUID, name: "A day in Kyoto" }]);
  });

  // Parsed all-or-nothing, the same rule `commands` is under. These go straight
  // back to /ask/apply.
  it.each([
    ['"inserts":[{"name":"nameless"}]', "an entry with no savedDayId"],
    ['"inserts":[{"savedDayId":"","name":"empty"}]', "an empty savedDayId"],
    ['"inserts":["' + UUID + '"]', "a bare string instead of an entry"],
    ['"inserts":"not-a-list"', "inserts that is not a list at all"],
  ])("drops %s (%s), and with it the whole proposal", async (insertsJson) => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p3","commands":[],' +
      insertsJson +
      ',"changes":[],"skipped":[]}}}';
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toEqual([]);
  });

  // The mixed case is the one that made this all-or-nothing rather than a
  // filter. `changes` is a separate server-provided array, so a proposal that
  // kept its good insert and silently dropped the malformed one would still
  // RENDER both sentences: the user approves two library days and commits one.
  it("drops the whole proposal when ONE insert of several is malformed", async () => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p4",' +
      '"commands":[{"type":"AddDay","tripId":"' +
      TRIP_ID +
      '","dayId":"' +
      UUID +
      '"}],"inserts":[{"savedDayId":"' +
      UUID +
      '","name":"A day in Kyoto"},{"name":"nameless"}],' +
      '"changes":[{"type":"AddDay","text":"Add a day"},' +
      '{"type":"AddDay","text":"Add “A day in Kyoto” from the library"},' +
      '{"type":"AddDay","text":"Add “nameless” from the library"}],"skipped":[]}}}';
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toEqual([]);
  });

  // **The cases the `typeof` guards waved through** (P6, KI-22). `changes` and
  // `skipped` were read with a `flatMap`/`filter` that dropped a bad entry and
  // kept the rest, so a proposal reached the card describing FEWER changes than
  // Approve would commit — the same desync the insert rule above exists to
  // prevent, pointed the other way. The envelope is a `@tc/contracts` schema
  // now and the whole payload fails to parse.
  //
  // The "nothing in it at all" row is the `AssistantProposal` refine, reached
  // deliberately: the "an empty command list" row further up omits `changes`
  // entirely, so it is now dropped for a missing field rather than for being
  // empty, and would not exercise this rule.
  it.each([
    [
      '"changes":[{"type":"AddDay","text":"Add a day"},{"type":"AddDay"}]',
      "one change of two missing its sentence",
    ],
    ['"changes":[{"type":"activity.move","text":"Move “Dinner” to day 2"}]', "a change typed as no command"],
    ['"changes":[],"skipped":["could not find “Fuglen”",7]', "a skipped reason that is not a sentence"],
  ])("drops a proposal carrying %s (%s)", async (fieldsJson) => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p5",' +
      '"commands":[{"type":"AddDay","tripId":"' +
      TRIP_ID +
      '","dayId":"' +
      UUID +
      '"}],"inserts":[],"skipped":[],' +
      fieldsJson +
      "}}}";
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toEqual([]);
  });

  it("drops a well-formed proposal with nothing in it to review", async () => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":{"proposal":{"proposalId":"p6",' +
      '"commands":[],"inserts":[],"changes":[],"skipped":[]}}}';
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toEqual([]);
  });

  // Forward compatibility, and it is not free-floating politeness: the same
  // reader ignores stream part types it does not know for exactly this reason.
  // A key a newer deployment adds beside the proposal must cost the user
  // nothing, so the envelope's payload branches strip rather than refuse.
  it("keeps the proposal when a newer server sends a key beside it", async () => {
    const frame =
      '{"type":"finish","finishReason":"stop","messageMetadata":' +
      JSON.stringify({ proposal: PROPOSAL, warning: "from the future" }) +
      "}";
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', frame])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "trip" } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "proposal")).toHaveLength(1);
  });
});

// The composed page rides the SAME final chunk as a proposal, and never beside
// one: the server's tool sets are disjoint (the surface table in
// `assistant/grants.ts`), so the scope that asked decides which arrives.
describe("a page turn's inserts on the wire", () => {
  const INSERTS = { content: { type: "doc", content: [{ type: "paragraph", content: [] }] } };
  const finishWith = (metadata: unknown) =>
    `{"type":"finish","finishReason":"stop","messageMetadata":${JSON.stringify(metadata)}}`;

  it("arrives as one event, on the stream's final chunk", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([...ANSWER_FRAMES, finishWith({ pageInserts: INSERTS })]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "page", pageId: UUID } }, [], (e) => events.push(e));
    const pages = events.filter((e) => e.type === "page-inserts");
    expect(pages).toHaveLength(1);
    // `PAGE.content` goes over the wire with no `v` — the shape every document
    // written before ADR-038 has — and arrives carrying one, because the client
    // parses it as a `PageDoc` now. That default is decision 2's single
    // permitted inference: v1 is the only version that has ever existed.
    expect(pages[0]).toEqual({
      type: "page-inserts",
      content: { ...INSERTS.content, v: CURRENT_PAGE_DOC_VERSION },
      dropped: [],
    });
    expect(events.at(-1)).toBe(pages[0]);
  });

  // **KI-2026-09-26-s.** A turn the server stops at its deadline has no
  // `finish` part: what it had drafted rides a `message-metadata` chunk, and
  // is the turn's outcome exactly as much — with what did not land beside it.
  it("reads a page turn's inserts off a message-metadata chunk, dropped ones included", async () => {
    const dropped = [{ name: "stop.rows", reason: "tag takes ONE value" }];
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse([
          '{"type":"start"}',
          '{"type":"abort"}',
          `{"type":"message-metadata","messageMetadata":${JSON.stringify({ pageInserts: { ...INSERTS, dropped } })}}`,
        ]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "page", pageId: UUID } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "page-inserts")).toEqual([
      { type: "page-inserts", content: { ...INSERTS.content, v: CURRENT_PAGE_DOC_VERSION }, dropped },
    ]);
    // The abort part itself is the server saying it stopped the turn.
    expect(events.filter((e) => e.type === "stopped")).toEqual([{ type: "stopped" }]);
  });

  // The server's own refusal reason — a macro whose params its registry schema
  // rejects, or a turn that never composed. It has to reach the panel: silently
  // doing nothing after "Generate" is a dead end.
  it("passes the server's compose refusal through as page-error", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask", () =>
        sseResponse(['{"type":"start"}', finishWith({ composeError: 'Macro "cost.day" params failed validation.' })]),
      ),
    );
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "page", pageId: UUID } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "page-error")).toEqual([
      { type: "page-error", message: 'Macro "cost.day" params failed validation.' },
    ]);
  });

  // The content goes straight into the editor and then into `updatePage`, so a
  // doc that would not survive a save must not reach the editor either.
  const MALFORMED: [unknown, string][] = [
    [{ composedPage: { title: "T" } }, "no content"],
    [{ composedPage: { title: "T", content: { type: "not-a-doc" } } }, "content that is not a doc"],
    [{ pageInserts: { content: { type: "notADoc" } } }, "content that is not a doc"],
    [{ pageInserts: {} }, "no content at all"],
    [{ composeError: "" }, "an empty refusal"],
    [{}, "metadata with neither"],
  ];

  it.each(MALFORMED)("drops %j (%s)", async (metadata) => {
    server.use(http.post("*/api/trips/:tripId/ask", () => sseResponse(['{"type":"start"}', finishWith(metadata)])));
    const events: apiClientModule.AskEvent[] = [];
    await askAssistant({ tripId: TRIP_ID, scope: { kind: "page", pageId: UUID } }, [], (e) => events.push(e));
    expect(events.filter((e) => e.type === "page-inserts" || e.type === "page-error")).toEqual([]);
  });
});

describe("applyAssistantProposal", () => {
  it("posts the reviewed commands to /ask/apply and returns the server's receipt", async () => {
    let seen: unknown;
    server.use(
      http.post("*/api/trips/:tripId/ask/apply", async ({ request }) => {
        seen = await request.json();
        return HttpResponse.json({ detail: DETAIL, history: HISTORY, message: "Done — added “Coffee” to day 2." });
      }),
    );
    const result = await applyAssistantProposal(TRIP_ID, PROPOSAL as never);
    // `inserts` rides along even when empty: the server reads it as the other
    // half of "at least one change", so omitting it would be a different body.
    expect(seen).toEqual({ proposalId: "p1", commands: PROPOSAL.commands, inserts: [] });
    if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
    expect(result.value.message).toBe("Done — added “Coffee” to day 2.");
    expect(result.value.detail.tripId).toBe(DETAIL.tripId);
    // Approving calls no model, so it claims no authorship of its own.
    expect(result.value.simulated).toBe(false);
  });

  it("passes a refusal's status and code through, so the card can say why", async () => {
    server.use(
      http.post("*/api/trips/:tripId/ask/apply", () =>
        HttpResponse.json({ error: "someone else changed this trip", code: "concurrency-conflict" }, { status: 409 }),
      ),
    );
    const result = await applyAssistantProposal(TRIP_ID, PROPOSAL as never);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.status).toBe(409);
    expect(result.error.code).toBe("concurrency-conflict");
  });
});

// Suggestions (spec 2026-10-03). The reviewer's next step depends on which
// refusal it was — "accept the parent first" and "already resolved" are both
// 409 — so the route's code must reach the caller.
describe("resolveSuggestionChange", () => {
  it("passes a refusal's status and code through", async () => {
    server.use(
      http.post("*/api/trips/:tripId/suggestions/changes/:changeId", () =>
        HttpResponse.json({ error: "Accept the change it builds on first.", code: "dependency-pending" }, { status: 409 }),
      ),
    );
    const result = await resolveSuggestionChange(TRIP_ID, UUID, "accept");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ status: 409, code: "dependency-pending" });
  });
});

// M40 D1: an accept-all refusal accepted nothing, and names which change.
describe("acceptSuggestionChanges", () => {
  it("passes a refusal's code and the change it names through", async () => {
    server.use(
      http.post("*/api/trips/:tripId/suggestions/changes/accept", () =>
        HttpResponse.json({ error: "No longer applies.", code: "no-longer-applies", changeId: UUID }, { status: 409 }),
      ),
    );
    const result = await acceptSuggestionChanges(TRIP_ID, [UUID]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ status: 409, code: "no-longer-applies", changeId: UUID });
  });
});

// Review of #311, finding 3.9: create read its refusal body by hand, a second
// copy of `refusal` that let any `code` through. It now reads it through
// `refusal`, plus the `index` only this route sends.
describe("createTripSuggestion", () => {
  const draft = { units: [{ commands: [{ type: "AddDay" as const, tripId: TRIP_ID, dayId: UUID }] }] };

  it("passes a refused draft's code and failing index through", async () => {
    server.use(
      http.post("*/api/trips/:tripId/suggestions", () =>
        HttpResponse.json({ error: "Change 3 no longer applies.", code: "does-not-apply", index: 2 }, { status: 422 }),
      ),
    );
    const result = await createTripSuggestion(TRIP_ID, draft);
    expect(result).toEqual({
      ok: false,
      error: { status: 422, message: "Change 3 no longer applies.", code: "does-not-apply", index: 2 },
    });
  });

  it("reads a refusal the way every other helper does: a code that is not a string is no code", async () => {
    server.use(
      http.post("*/api/trips/:tripId/suggestions", () => HttpResponse.json({ error: "nope", code: 7, index: "2" }, { status: 409 })),
    );
    const result = await createTripSuggestion(TRIP_ID, draft);
    expect(result).toEqual({ ok: false, error: { status: 409, message: "nope" } });
  });
});

// M69 part 6 (ADR-099): the cover and trip writes the plan names show on the cached read
// before the server answers, and take it back if the server refuses.
describe("optimistic cover and member writes", () => {
  const cover = {
    source: "unsplash",
    unsplashId: "p1",
    urls: { raw: "https://images.unsplash.com/r", regular: "https://images.unsplash.com/g", small: "https://images.unsplash.com/s" },
    alt: null,
    photographerName: "Ada",
    photographerUrl: "https://unsplash.com/@ada",
    photoPageUrl: "https://unsplash.com/photos/p1",
    position: 50,
  } as const;
  const member = (userId: string, extra: object = {}) => ({
    userId,
    role: "editor",
    name: null,
    email: null,
    image: null,
    travelling: true,
    displayName: null,
    avatar: null,
    color: null,
    colorShifted: false,
    ...extra,
  });
  const access = {
    tripId: TRIP_ID,
    myRole: "owner",
    members: [member("u-1", { role: "owner" }), member("u-2")],
    invites: [{ inviteId: "i-1", status: "pending" }],
    guests: [],
    collaboratorsEntitled: true,
  };

  afterEach(() => {
    clearQueryCache();
    clearSendFailures();
  });

  /** A server that holds its answer until `release`, so the screen's state in between can be read. */
  function gate(handler: (request: Request) => Response) {
    let release!: () => void;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, respond: async ({ request }: { request: Request }) => (await open, handler(request)) };
  }

  it("moves the cached cover to the new position before the server answers, and keeps it once it does", async () => {
    primeCached(coverKeys.trip(TRIP_ID), cover);
    const server_ = gate(() => HttpResponse.json({ cover: { ...cover, position: 80 } }));
    server.use(http.patch("*/api/trips/:tripId/cover", server_.respond));
    const sending = setTripCoverPosition(TRIP_ID, 80);
    expect(peekCached(coverKeys.trip(TRIP_ID))).toEqual({ ...cover, position: 80 });
    server_.release();
    expect(await sending).toMatchObject({ ok: true, value: { position: 80 } });
    expect(peekCached(coverKeys.trip(TRIP_ID))).toEqual({ ...cover, position: 80 });
  });

  it("puts the cover back when the server refuses the position", async () => {
    primeCached(coverKeys.trip(TRIP_ID), cover);
    server.use(http.patch("*/api/trips/:tripId/cover", () => HttpResponse.json({ error: "no-cover" }, { status: 404 })));
    expect(await setTripCoverPosition(TRIP_ID, 80)).toMatchObject({ ok: false });
    expect(peekCached(coverKeys.trip(TRIP_ID))).toEqual(cover);
  });

  it("shows a picked photo at the centre, and no cover at all for a removal, before the server answers", async () => {
    primeCached(coverKeys.trip(TRIP_ID), { ...cover, unsplashId: "old", position: 10 });
    const picked = gate(() => HttpResponse.json({ cover }));
    server.use(http.put("*/api/trips/:tripId/cover", picked.respond));
    const candidate = { id: "p1", urls: cover.urls, alt: null, photographerName: "Ada", photographerUrl: cover.photographerUrl, photoPageUrl: cover.photoPageUrl, downloadLocation: "https://api.unsplash.com/photos/p1/download" };
    const pick = setTripCover(TRIP_ID, candidate);
    expect(peekCached(coverKeys.trip(TRIP_ID))).toEqual(cover);
    picked.release();
    await pick;

    const removed = gate(() => HttpResponse.json({}));
    server.use(http.delete("*/api/trips/:tripId/cover", removed.respond));
    const removal = clearTripCover(TRIP_ID);
    expect(peekCached(coverKeys.trip(TRIP_ID))).toBeNull();
    removed.release();
    await removal;
  });

  it("does not touch a playbook day's cover, which the screen holds itself", async () => {
    primeCached(coverKeys.trip(TRIP_ID), cover);
    server.use(http.patch("*/api/saved-days/:id/cover", () => HttpResponse.json({ cover })));
    await setSavedDayCoverPosition(UUID, 80);
    expect(peekCached(coverKeys.trip(TRIP_ID))).toEqual(cover);
  });

  it.each([
    ["setTravelling", () => setTravelling(TRIP_ID, "u-2", false), (m: { userId: string; travelling?: boolean }[]) => m.find((x) => x.userId === "u-2")?.travelling, false],
    ["changeMemberRole", () => changeMemberRole(TRIP_ID, "u-2", "viewer"), (m: { userId: string; role?: string }[]) => m.find((x) => x.userId === "u-2")?.role, "viewer"],
  ] as const)("%s shows on the cached People list before the server answers, and is taken back if refused", async (_name, call, read, expected) => {
    primeCached(tripKeys.access(TRIP_ID), access);
    const held = gate(() => HttpResponse.json({ error: "nope" }, { status: 403 }));
    server.use(http.patch("*/api/trips/:tripId/members/:userId", held.respond));
    const sending = call();
    const during = peekCached<typeof access>(tripKeys.access(TRIP_ID));
    expect(read(during!.members as never)).toBe(expected);
    held.release();
    expect(await sending).toMatchObject({ ok: false });
    // The write scope clears the trip's reads on the way out, so the entry is gone, not stale.
    expect(peekCached(tripKeys.access(TRIP_ID))).toBeUndefined();
  });

  it("removes a member from the cached list at once, and an invite is marked revoked at once", async () => {
    primeCached(tripKeys.access(TRIP_ID), access);
    const removing = gate(() => HttpResponse.json({ access }));
    server.use(http.delete("*/api/trips/:tripId/members/:userId", removing.respond));
    const removal = removeMember(TRIP_ID, "u-2");
    expect(peekCached<typeof access>(tripKeys.access(TRIP_ID))?.members.map((m) => m.userId)).toEqual(["u-1"]);
    removing.release();
    await removal;

    primeCached(tripKeys.access(TRIP_ID), access);
    const revoking = gate(() => HttpResponse.json({ error: "x" }, { status: 500 }));
    server.use(http.delete("*/api/trips/:tripId/invites/:inviteId", revoking.respond));
    const revoke = revokeTripInvite(TRIP_ID, "i-1");
    expect(peekCached<typeof access>(tripKeys.access(TRIP_ID))?.invites[0]).toMatchObject({ inviteId: "i-1", status: "revoked" });
    revoking.release();
    await revoke;
  });
});
