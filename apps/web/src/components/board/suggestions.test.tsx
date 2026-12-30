import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse, type RequestHandler } from "msw";
import { setupServer } from "msw/node";
import { useState, type ReactNode } from "react";
import type { AssistantProposal, BatchableCommand, SuggestionChange, TripDetail, TripRole } from "@tc/contracts";
import { activityFactory, tripAccessFixture, tripDetailFixture, tripMemberProfileFactory, uuidFrom } from "@tc/factories";
import { preloadTripBoardModules, TripBoardScreen } from "@/components/board/TripBoardScreen";
import { SessionUserProvider } from "@/components/account/useSessionUser";
import { TripProvider } from "@/components/trip/context/TripProvider";
import { EditorHost } from "@/components/trip/context/EditorHost";
import { FocusProvider } from "@/components/trip/context/FocusProvider";
import { LensRouter } from "@/components/trip/context/LensRouter";
import { ProposalCard, type ProposalState } from "@/components/assistant/ProposalCard";
import { makeAccountPlanHandler, makeNearbyStopsHandler, makeTripHandlers } from "@/mocks/handlers";

// Ghosts, the chip and resolving (spec §2.4), through the whole board screen
// and MSW: who sees which control is decided by the provider's role and the
// session, and an accept is only done once the trip has been read again. The
// overlay's own classification is `suggestionOverlay.test.ts`'s; these trips
// are chosen so each change lands in one obvious place.

const search = new URLSearchParams("view=Plan");
vi.mock("next/navigation", () => ({
  useSearchParams: () => search,
  usePathname: () => "/trips/x",
  useRouter: () => ({ replace: () => {} }),
}));

let sessionUserId = "dev-alice";
const server = setupServer(
  makeAccountPlanHandler(),
  // A suggester's add-stop sheet asks for nearby stops (M34); none here.
  makeNearbyStopsHandler([]),
  http.get("/api/auth/session", () => HttpResponse.json({ user: { id: sessionUserId } })),
);
// Plan and the editor load on demand; warm them so the first test does not
// pay a cold transform inside its `findBy`.
beforeAll(() => preloadTripBoardModules());
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  cleanup();
  sessionUserId = "dev-alice";
});
afterAll(() => server.close());

const DAY_1 = uuidFrom(9101, 7);
const DAY_2 = uuidFrom(9102, 7);
const COLOSSEUM = uuidFrom(9103, 7);
const GELATO = uuidFrom(9104, 7);

function trip(): TripDetail {
  const tripId = uuidFrom(9100, 7);
  return tripDetailFixture({
    tripId,
    members: [
      { userId: "dev-alice", role: "owner" },
      { userId: "dev-sam", role: "suggester" },
    ],
    days: [
      { dayId: DAY_1, activityIds: [COLOSSEUM], date: null, costSubtotal: 0 },
      { dayId: DAY_2, activityIds: [], date: null, costSubtotal: 0 },
    ],
    activities: {
      [COLOSSEUM]: activityFactory.build({ activityId: COLOSSEUM, title: "Colosseum tour", timeWindow: { start: "09:00", end: "11:00" }, cost: null }),
    },
  });
}

let seq = 0;
function change(tripId: string, description: string, commands: BatchableCommand[], extra: Partial<SuggestionChange> = {}): SuggestionChange {
  seq += 1;
  return {
    id: uuidFrom(9200 + seq, 7),
    suggestionId: uuidFrom(9300, 7),
    tripId,
    authorId: "dev-sam",
    note: null,
    createdAt: "2026-10-03T10:00:00.000Z",
    commands,
    description,
    status: "pending",
    dependsOn: [],
    resolvedBy: null,
    resolvedAt: null,
    ...extra,
  };
}

const addGelato = (tripId: string) =>
  change(tripId, "Added Gelato to Day 2", [
    { type: "AddActivity", tripId, activityId: GELATO, dayId: DAY_2, title: "Gelato", timeWindow: { start: "14:00", end: "15:00" } },
  ]);

/**
 * How long the board may take to draw the trip. Measured 2026-10-24 on a 4-CPU
 * container already at load 11 (KI-2026-10-11-c), the first mount of a run
 * took 0.55 to 0.6s with one copy of this file running and 1.7 to 3.7s with
 * eight. That was the failure: each test's first wait covered the board's
 * whole mount AND the suggestions read behind it on Testing Library's default
 * 1s, and the first test, which pays the cold mount, went red at its first
 * `findByRole` in seven runs of eight with four copies running. The board gets
 * its own budget here; each test's wait for a suggestion keeps the default, so
 * it still bounds the read itself.
 */
const BOARD_DRAWN_BUDGET_MS = 10_000;

/**
 * `before` is matched ahead of the trip's own handlers, to answer one route
 * differently. `reader` mounts the session provider the `(app)` board sits
 * under, which is the only identity Accept all reads. Resolves once the board
 * has drawn the trip (every fixture's day 1 holds the Colosseum tour).
 */
async function mount(
  myRole: TripRole,
  changes: (tripId: string) => SuggestionChange[],
  before: RequestHandler[] = [],
  reader?: string,
  beside?: (tripId: string) => ReactNode,
) {
  const fixture = trip();
  const seeded = changes(fixture.tripId);
  const resolved: { changeId: string; action: string }[] = [];
  // Each accept-all call's body: M40 D1 makes it one call, not one per change.
  const acceptedAll: string[][] = [];
  server.use(...before, ...makeTripHandlers(fixture, { myRole, suggestions: seeded }));
  server.events.on("request:start", ({ request }) => {
    const match = /\/suggestions\/changes\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (match && request.method === "POST") {
      if (match[1] === "accept") {
        void request.clone().json().then((body: { changeIds: string[] }) => acceptedAll.push(body.changeIds));
        return;
      }
      void request.clone().json().then((body: { action: string }) => resolved.push({ changeId: match[1]!, action: body.action }));
    }
  });
  const board = (
    <TripProvider tripId={fixture.tripId}>
      <FocusProvider>
        <EditorHost>
          <LensRouter>
            <TripBoardScreen tripId={fixture.tripId} />
            {beside?.(fixture.tripId)}
          </LensRouter>
        </EditorHost>
      </FocusProvider>
    </TripProvider>
  );
  render(reader === undefined ? board : <SessionUserProvider initialUser={{ id: reader }}>{board}</SessionUserProvider>);
  await screen.findAllByText("Colosseum tour", undefined, { timeout: BOARD_DRAWN_BUDGET_MS });
  return { fixture, seeded, resolved, acceptedAll };
}

afterEach(() => server.events.removeAllListeners());

describe("suggestions on the board", () => {
  it("shows an owner a suggested stop whose Accept makes it real", async () => {
    const { seeded, resolved } = await mount("owner", (tripId) => [addGelato(tripId)]);

    const ghost = await screen.findByRole("button", { name: "Suggested: Added Gelato to Day 2" });
    // A ghost is reviewed, never edited: no editable block exists for it yet.
    expect(screen.queryByRole("button", { name: /^Edit Gelato/ })).toBeNull();
    fireEvent.click(ghost);
    fireEvent.click(await screen.findByRole("button", { name: "Accept: Added Gelato to Day 2" }));

    await waitFor(() => expect(resolved).toEqual([{ changeId: seeded[0]!.id, action: "accept" }]));
    expect(await screen.findByRole("button", { name: /^Edit Gelato/ })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Suggested: Added Gelato to Day 2" })).toBeNull());
  });

  it("marks a moved stop where it is and draws where it would land", async () => {
    await mount("owner", (tripId) => [
      change(tripId, "Moved Colosseum tour to Day 2", [{ type: "MoveActivity", tripId, activityId: COLOSSEUM, toDayId: DAY_2, position: 0 }]),
    ]);

    const marker = await screen.findByRole("button", { name: "Suggested change to Colosseum tour" });
    expect(within(screen.getByRole("list", { name: "Day 2 timeline" })).getByRole("button", { name: "Suggested: Moved Colosseum tour to Day 2" })).toBeTruthy();
    fireEvent.click(marker);
    const review = await screen.findByRole("list", { name: "Suggested changes" });
    expect(within(review).getByRole("button", { name: "Accept: Moved Colosseum tour to Day 2" })).toBeTruthy();
    expect(within(review).getByRole("button", { name: "Dismiss: Moved Colosseum tour to Day 2" })).toBeTruthy();
  });

  // W79: a retime from the same suggestion is shown on the move, and decided there.
  it("draws a moved stop at the time a later change from its suggestion gives it, and offers that change on it", async () => {
    await mount("owner", (tripId) => [
      change(tripId, "Moved Colosseum tour to Day 2", [{ type: "MoveActivity", tripId, activityId: COLOSSEUM, toDayId: DAY_2, position: 0 }]),
      change(tripId, "Changed the time of Colosseum tour", [
        { type: "UpdateActivity", tripId, activityId: COLOSSEUM, timeWindow: { start: "16:00", end: "17:00" } },
      ]),
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Suggested: Moved Colosseum tour to Day 2" }));
    const review = await screen.findByRole("list", { name: "Suggested changes" });
    expect(within(review).getByRole("button", { name: "Accept: Changed the time of Colosseum tour" })).toBeTruthy();
    expect(within(review).getByRole("button", { name: "Dismiss: Changed the time of Colosseum tour" })).toBeTruthy();
  });

  it("shows a suggester Withdraw on their own change, and no Accept or Dismiss", async () => {
    sessionUserId = "dev-sam";
    const { seeded, resolved } = await mount("suggester", (tripId) => [addGelato(tripId)]);

    fireEvent.click(await screen.findByRole("button", { name: "Suggested: Added Gelato to Day 2" }));
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw: Added Gelato to Day 2" }));
    expect(screen.queryByRole("button", { name: /^Accept:/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Dismiss:/ })).toBeNull();
    await waitFor(() => expect(resolved).toEqual([{ changeId: seeded[0]!.id, action: "withdraw" }]));
  });

  // Mitchell's walk, 2026-10-09: a suggested new day was never drawn, so
  // nothing added to it or moved onto it had anywhere to appear.
  it("draws a suggested new day after the trip's days, holding its stops, with the day's Accept and Dismiss", async () => {
    const DAY_3 = uuidFrom(9105, 7);
    const { seeded, resolved } = await mount("owner", (tripId) => {
      const addDay = change(tripId, "Added Day 3", [{ type: "AddDay", tripId, dayId: DAY_3 }]);
      const after = { dependsOn: [addDay.id] };
      return [
        addDay,
        change(tripId, "Added Gelato to Day 3", [
          { type: "AddActivity", tripId, activityId: GELATO, dayId: DAY_3, title: "Gelato", timeWindow: { start: "14:00", end: "15:00" } },
        ], after),
        change(tripId, "Moved Colosseum tour to Day 3", [{ type: "MoveActivity", tripId, activityId: COLOSSEUM, toDayId: DAY_3, position: 1 }], after),
      ];
    });

    const day = await screen.findByRole("region", { name: /^Day 3\b.* · suggested$/ });
    const river = within(day).getByRole("list", { name: /^Day 3\b.* timeline$/ });
    expect(within(river).getByRole("button", { name: "Suggested: Added Gelato to Day 3" })).toBeTruthy();
    expect(within(river).getByRole("button", { name: "Suggested: Moved Colosseum tour to Day 3" })).toBeTruthy();
    // Read-only: nothing on it can be edited.
    expect(within(day).queryByRole("button", { name: /^Edit / })).toBeNull();

    expect(within(day).getByRole("button", { name: "Dismiss: Added Day 3" })).toBeTruthy();
    fireEvent.click(within(day).getByRole("button", { name: "Accept: Added Day 3" }));
    await waitFor(() => expect(resolved).toEqual([{ changeId: seeded[0]!.id, action: "accept" }]));
  });

  // KI-2026-10-10-a: a river draws stops by time, so the day looked empty of these.
  it("counts a suggested day's untimed stops on its header, and opens the list they are in", async () => {
    const DAY_3 = uuidFrom(9105, 7);
    const add = (tripId: string, n: number, title: string, timeWindow: { start: string; end: string } | null) =>
      ({ type: "AddActivity", tripId, activityId: uuidFrom(n, 7), dayId: DAY_3, title, ...(timeWindow ? { timeWindow } : {}) }) as const;
    await mount("owner", (tripId) => {
      const addDay = change(tripId, "Added Day 3", [{ type: "AddDay", tripId, dayId: DAY_3 }]);
      const after = { dependsOn: [addDay.id] };
      return [
        addDay,
        change(tripId, "Added Gelato to Day 3", [add(tripId, 9110, "Gelato", { start: "14:00", end: "15:00" })], after),
        change(tripId, "Added Souvenirs to Day 3", [add(tripId, 9111, "Souvenirs", null)], after),
        change(tripId, "Added Museum to Day 3", [add(tripId, 9112, "Museum", null)], after),
      ];
    });

    const day = await screen.findByRole("region", { name: /^Day 3\b.* · suggested$/ });
    await userEvent.click(within(day).getByRole("button", { name: /^2 Unscheduled on Day 3/ }));

    const list = await screen.findByRole("list", { name: "Suggestions not on the board" });
    expect(within(list).getByText("Added Souvenirs to Day 3")).toBeTruthy();
    expect(within(list).getByText("Added Museum to Day 3")).toBeTruthy();
  });

  it("puts no such count on a suggested day whose stops all have times", async () => {
    const DAY_3 = uuidFrom(9105, 7);
    await mount("owner", (tripId) => [change(tripId, "Added Day 3", [{ type: "AddDay", tripId, dayId: DAY_3 }])]);
    const day = await screen.findByRole("region", { name: /^Day 3\b.* · suggested$/ });
    expect(within(day).queryByRole("button", { name: /Unscheduled/ })).toBeNull();
  });

  it("shows a viewer neither ghosts nor the chip", async () => {
    await mount("viewer", (tripId) => [addGelato(tripId), change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }])]);

    expect(await screen.findByText("Viewer")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Day 1 timeline" })).getByText(/^Colosseum tour,/)).toBeTruthy();
    // An absence means nothing until any read the board was going to make has
    // landed: without this, opening the gate to a viewer still passed.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("button", { name: /^Suggested/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /suggestions?$/ })).toBeNull();
  });
});

// Mitchell's preview comment, 2026-10-04 (W76): "A suggested activity should
// stand out more and look more obviously placeholder till approved." Anything
// not yet on the confirmed trip says so in words, on the block, and in its
// name — never by colour alone.
describe("what is not on the trip yet reads as a placeholder", () => {
  const cardFor = (title: RegExp) =>
    screen.getAllByTestId(/^activity-card-/).find((card) => within(card).queryByRole("button", { name: title }) !== null)!;

  it("marks a suggestion Suggested, as a ghost and on the stop it would change", async () => {
    await mount("owner", (tripId) => [
      addGelato(tripId),
      change(tripId, "Renamed Colosseum tour", [{ type: "UpdateActivity", tripId, activityId: COLOSSEUM, title: "Colosseum at dawn" }]),
    ]);

    const ghost = await screen.findByRole("button", { name: "Suggested: Added Gelato to Day 2" });
    expect(ghost.getAttribute("data-provisional")).toBe("suggested");
    expect(within(ghost).getByText("Suggested")).toBeTruthy();

    expect(await screen.findByRole("button", { name: "Suggested change to Colosseum tour" })).toBeTruthy();
    const colosseum = cardFor(/^Edit Colosseum tour,.*, has a suggested change$/);
    expect(colosseum.getAttribute("data-provisional")).toBe("suggested");
    expect(within(colosseum).getByText("Suggested")).toBeTruthy();
  });

  // Mitchell's preview comment, 2026-10-10: a stop moved to another day read
  // "Suggested" where it is, as though it were the suggestion. It stays solid
  // there — it is still planned — and says where it is going; the dashed
  // block on the day it goes to is the suggestion.
  it("says where a moved stop is going, on the solid stop it leaves, and Suggested only on the block where it lands", async () => {
    const DAY_3 = uuidFrom(9105, 7);
    await mount("owner", (tripId) => {
      const addDay = change(tripId, "Added Day 3", [{ type: "AddDay", tripId, dayId: DAY_3 }]);
      return [
        addDay,
        change(tripId, "Moved Colosseum tour to Day 3", [{ type: "MoveActivity", tripId, activityId: COLOSSEUM, toDayId: DAY_3, position: 0 }], {
          dependsOn: [addDay.id],
        }),
      ];
    });

    const landed = await screen.findByRole("button", { name: "Suggested: Moved Colosseum tour to Day 3" });
    expect(within(landed).getByText("Suggested")).toBeTruthy();
    const leaving = cardFor(/^Edit Colosseum tour,.*, suggested to move to Day 3$/);
    expect(leaving.getAttribute("data-provisional")).toBe("suggested");
    expect(within(leaving).getByText("Moving to Day 3")).toBeTruthy();
    expect(within(leaving).queryByText("Suggested")).toBeNull();
  });

  it("marks a suggester's unsent stop Not sent, and an unsent edit to an existing stop too", async () => {
    sessionUserId = "dev-sam";
    await mount("suggester", () => []);
    expect(await screen.findByText("Suggester")).toBeTruthy();

    fireEvent.doubleClick(screen.getAllByTestId("day-river")[0]!, { clientY: 44 });
    const sheet = await screen.findByRole("dialog");
    fireEvent.change(within(sheet).getByLabelText("What or where"), { target: { value: "Gelato" } });
    fireEvent.change(within(sheet).getByLabelText("Start", { exact: true }), { target: { value: "14:00" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add stop" }));

    await screen.findByRole("button", { name: /^Edit Gelato,.*, not sent$/ });

    // KI-2026-10-03-d: History is the trip's record, which a draft is no part of, and nothing in it
    // opens over one. It says so, where a press used to do nothing at all.
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("Send or discard your suggestion to look back at an earlier version.")).toBeTruthy();
    expect(screen.queryByTestId("history-entry")).toBeNull();

    // KI-2026-10-05-h: removed now, the board stays up while it holds a draft that is saved nowhere.
    const polled = (answer: () => Response) => {
      server.use(http.get("/api/trips/:tripId/events", answer));
      document.dispatchEvent(new Event("visibilitychange"));
    };
    polled(() => HttpResponse.json({ error: "forbidden" }, { status: 403 }));
    expect(await screen.findByText(/You no longer have access to this trip, so nothing you change here will be saved/)).toBeTruthy();
    polled(() => HttpResponse.json({ headSeq: 0, events: [], resync: false }));
    await waitFor(() => expect(screen.queryByText(/You no longer have access/)).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "History", hidden: true }));
    const gelato = cardFor(/^Edit Gelato/);
    expect(gelato.getAttribute("data-provisional")).toBe("draft");
    expect(within(gelato).getByText("Not sent")).toBeTruthy();

    // An existing stop the draft changes keeps its look, and carries the pill.
    const colosseum = cardFor(/^Edit Colosseum tour/);
    expect(colosseum.getAttribute("data-provisional")).toBeNull();
    fireEvent.click(within(colosseum).getByRole("button", { name: /^Edit Colosseum tour/ }));
    const editor = await screen.findByRole("dialog");
    fireEvent.change(within(editor).getByLabelText("What or where"), { target: { value: "Colosseum at dawn" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    await screen.findByRole("button", { name: /^Edit Colosseum at dawn,.*, not sent$/ });
    const edited = cardFor(/^Edit Colosseum at dawn/);
    expect(edited.getAttribute("data-provisional")).toBe("draft-change");
    expect(within(edited).getByText("Not sent")).toBeTruthy();
  });
});

// KI-2026-10-05-h. Save would only close the form on a refusal, and take the words with it.
it("keeps an open stop form up for somebody removed, saying so in it with Save held, until it is closed", async () => {
  await mount("owner", () => []);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit Colosseum tour/ }));
  const sheet = await screen.findByRole("dialog");
  fireEvent.change(await within(sheet).findByLabelText("What or where"), { target: { value: "My words" } });

  server.use(http.get("/api/trips/:tripId/events", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
  // On every retry: the listener attaches a tick after the board renders (KI-2026-09-22-e).
  await waitFor(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    expect(within(sheet).getByText(/nothing you change here will be saved/)).toBeTruthy();
  });
  expect((within(sheet).getByLabelText("What or where") as HTMLInputElement).value).toBe("My words");
  expect(within(sheet).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("heading", { name: "You no longer have access to this trip" })).toBeTruthy();
});

describe("the suggestions chip", () => {
  // Both forms are in the DOM and CSS picks one at 768px (M39 D9): the phone's
  // bulb and count, the desktop's words. jsdom applies neither, so what is
  // held here is that both exist and the name is the phrase either way.
  it("is named for its phrase, and carries the phone's count and the desktop's words", async () => {
    await mount("owner", (tripId) => [
      change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
      change(tripId, "Removed Pantheon", [{ type: "RemoveActivity", tripId, activityId: uuidFrom(9999, 7) }]),
    ]);

    const chip = await screen.findByRole("button", { name: "2 suggestions" });
    expect(within(chip).getByText("2", { exact: true })).toBeTruthy();
    expect(within(chip).getByText("2 suggestions", { exact: true })).toBeTruthy();
  });

  it("counts every pending change and lists the ones the board cannot draw", async () => {
    await mount("owner", (tripId) => {
      const add = addGelato(tripId);
      return [
        add,
        // An edit to a stop that is itself only suggested has nowhere to sit (W42).
        change(tripId, "Renamed Gelato to Gelateria", [{ type: "UpdateActivity", tripId, activityId: GELATO, title: "Gelateria" }], {
          dependsOn: [add.id],
        }),
        change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }], { note: "Shorter, please" }),
        change(tripId, "Removed Pantheon", [{ type: "RemoveActivity", tripId, activityId: uuidFrom(9999, 7) }]),
      ];
    });

    fireEvent.click(await screen.findByRole("button", { name: "4 suggestions" }));
    const list = await screen.findByRole("list", { name: "Suggestions not on the board" });

    // The dependent waits for its parent, and says which.
    expect(
      within(list).getByRole("button", { name: "Accept: Renamed Gelato to Gelateria", description: "Accept “Added Gelato to Day 2” first" }),
    ).toHaveProperty("disabled", true);
    expect(within(list).getByRole("button", { name: 'Accept: Renamed the trip to "Roma"' })).toHaveProperty("disabled", false);
    expect(screen.getByText(/Shorter, please/)).toBeTruthy();

    // Stale: nothing to accept, only to clear away.
    const stale = within(list)
      .getAllByRole("listitem")
      .find((item) => within(item).queryByText("Removed Pantheon"))!;
    expect(within(stale).getByText("No longer applies")).toBeTruthy();
    expect(within(stale).queryByRole("button", { name: /^Accept/ })).toBeNull();
    expect(within(stale).getByRole("button", { name: "Dismiss: Removed Pantheon" })).toBeTruthy();

    // The suggested stop is on the board, so it is not in this list, but the
    // chip still lists it (W74), under the day it is drawn on.
    expect(within(list).queryByText("Added Gelato to Day 2")).toBeNull();
    const onBoard = screen.getByRole("list", { name: "Suggestions on the board" });
    const gelato = within(onBoard).getByRole("listitem");
    expect(within(gelato).getByText("Added Gelato to Day 2")).toBeTruthy();
    expect(within(gelato).getByText(/^Day 2/)).toBeTruthy();
    expect(within(gelato).getByRole("button", { name: "Accept: Added Gelato to Day 2" })).toHaveProperty("disabled", false);
  });

  // Mitchell's production test, 2026-10-04 (W74): with every change on the
  // board the chip said "Every suggestion is on the board." and offered
  // nothing, so an owner who opened it never found Accept or Dismiss.
  it("reads 1 suggestion, singular, accepts it from the list, and is gone once nothing is pending", async () => {
    const { resolved, seeded } = await mount("owner", (tripId) => [addGelato(tripId)]);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));
    const onBoard = await screen.findByRole("list", { name: "Suggestions on the board" });
    expect(screen.queryByRole("list", { name: "Suggestions not on the board" })).toBeNull();

    fireEvent.click(within(onBoard).getByRole("button", { name: "Accept: Added Gelato to Day 2" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /suggestion/ })).toBeNull());
    expect(resolved).toEqual([{ changeId: seeded[0]!.id, action: "accept" }]);
  });

  // ADR-067's 2026-10-23 amendment: only the asker accepts a chat
  // `@assistant`'s change; the owner may still dismiss it, another editor neither.
  const asked = (tripId: string) => [
    change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }], { requestedBy: "dev-bea" }),
  ];
  it("offers the owner Dismiss and no Accept on a change another member asked the assistant for", async () => {
    await mount("owner", asked);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));
    expect(await screen.findByRole("button", { name: 'Dismiss: Renamed the trip to "Roma"' })).toBeTruthy();
    expect(screen.queryByRole("button", { name: 'Accept: Renamed the trip to "Roma"' })).toBeNull();
  });

  it("offers another editor neither Accept nor Dismiss on a change someone else asked the assistant for", async () => {
    sessionUserId = "dev-cal";
    await mount("editor", asked);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));
    expect(await screen.findByText(/^Suggested by /)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Accept|Dismiss): / })).toBeNull();
  });

  it("lets the author withdraw an on-board change from the list", async () => {
    sessionUserId = "dev-sam";
    const { resolved, seeded } = await mount("suggester", (tripId) => [addGelato(tripId)]);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));
    const onBoard = await screen.findByRole("list", { name: "Suggestions on the board" });
    expect(within(onBoard).queryByRole("button", { name: /^Accept/ })).toBeNull();

    fireEvent.click(await within(onBoard).findByRole("button", { name: "Withdraw: Added Gelato to Day 2" }));
    await waitFor(() => expect(resolved).toEqual([{ changeId: seeded[0]!.id, action: "withdraw" }]));
  });

  // Mitchell's preview comment, 2026-10-04 (W77): "the note from the
  // suggester ... looks like text from the website atm".
  it("shows a suggester's note as a message from them", async () => {
    await mount("owner", (tripId) => [change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }], { note: "Shorter, please" })]);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));

    const note = await screen.findByRole("figure", { name: /^Note from / });
    expect(within(note).getByText("Shorter, please")).toBeTruthy();
  });

  // ADR-067 decision 2: the author is the person who asked; the line says the
  // assistant acted for them.
  it("says a change came via the assistant, and says nothing of it for a person's own", async () => {
    await mount("owner", (id) => [addGelato(id), change(id, "Renamed the trip to Kyoto", [{ type: "SetTripName", tripId: id, name: "Kyoto" }], { via: "assistant", suggestionId: uuidFrom(9301, 7) })]);
    fireEvent.click(await screen.findByRole("button", { name: "2 suggestions" }));
    expect(await screen.findByText(/^Suggested by .+, via the assistant$/)).toBeTruthy();
    expect(screen.getAllByText(/^Suggested by /)).toHaveLength(2);
  });

  // M38: an author's line leads with their chip — the glyph they picked —
  // beside the name they chose.
  it("draws the author's chip beside the name they chose", async () => {
    const tripId = trip().tripId;
    const access = http.get("/api/trips/:tripId/access", () =>
      HttpResponse.json({
        access: tripAccessFixture({
          tripId,
          viewerId: "dev-alice",
          members: [
            tripMemberProfileFactory.build({ userId: "dev-alice", role: "owner", name: "Alice" }),
            tripMemberProfileFactory.build({ userId: "dev-sam", role: "suggester", name: "Sam", displayName: "Sammy", avatar: "sailboat", color: "rose" }),
          ],
        }),
      }),
    );
    await mount("owner", (id) => [addGelato(id)], [access]);
    fireEvent.click(await screen.findByRole("button", { name: "1 suggestion" }));

    const onBoard = await screen.findByRole("list", { name: "Suggestions on the board" });
    expect((await within(onBoard).findByText(/Suggested by Sammy/)).innerHTML).toContain("lucide-sailboat");
    // Immediately before the by-line, not before the day ahead of it: the
    // element holding exactly "Suggested by Sammy" is the one the chip is in.
    expect(within(onBoard).getByText("Suggested by Sammy").innerHTML).toContain("lucide-sailboat");
  });
});

// Mitchell's preview comment, 2026-10-04 (W77): a bulk accept at the top of the
// chip. M40 D1 makes it one call for every change that applies, so one History
// entry and one undo, and a refusal lands nothing.
describe("Accept all", () => {
  it("accepts every change that applies in one call, parents first, and skips one that no longer applies", async () => {
    const { resolved, acceptedAll, seeded } = await mount("owner", (tripId) => {
      // In creation order, as the list always is; that a parent goes first
      // whatever the order is `acceptAll.test.ts`'s.
      const add = addGelato(tripId);
      const rename = change(tripId, "Renamed Gelato to Gelateria", [{ type: "UpdateActivity", tripId, activityId: GELATO, title: "Gelateria" }], {
        dependsOn: [add.id],
      });
      return [
        add,
        rename,
        change(tripId, "Removed Pantheon", [{ type: "RemoveActivity", tripId, activityId: uuidFrom(9999, 7) }]),
        change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
      ];
    });
    fireEvent.click(await screen.findByRole("button", { name: "4 suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));

    const [add, rename, , roma] = seeded;
    // The stale one is still there for the reviewer to dismiss.
    expect(await screen.findByRole("button", { name: "1 suggestion" })).toBeTruthy();
    expect(acceptedAll).toEqual([[add!.id, rename!.id, roma!.id]]);
    expect(resolved).toEqual([]);
  });

  // ADR-067's 2026-10-23 amendment: a chat `@assistant`'s suggestion is its
  // asker's to accept, and the server refuses the whole batch if it is in it.
  const askedByBea = (tripId: string) => [
    change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
    change(tripId, "Set the currency to EUR", [{ type: "SetTripCurrency", tripId, currency: "EUR" }], {
      suggestionId: uuidFrom(9302, 7),
      requestedBy: "dev-bea",
    }),
    change(tripId, "Set the start date", [{ type: "SetTripStartDate", tripId, startDate: "2027-05-01" }]),
  ];
  it("leaves out a change another member asked the assistant for", async () => {
    const { acceptedAll, seeded } = await mount("owner", askedByBea, [], "dev-alice");
    fireEvent.click(await screen.findByRole("button", { name: "3 suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));

    const [roma, , start] = seeded;
    await waitFor(() => expect(acceptedAll).toEqual([[roma!.id, start!.id]]));
  });

  it("takes in the change the reader asked the assistant for", async () => {
    const { acceptedAll, seeded } = await mount("editor", askedByBea, [], "dev-bea");
    fireEvent.click(await screen.findByRole("button", { name: "3 suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));

    const [roma, currency, start] = seeded;
    await waitFor(() => expect(acceptedAll).toEqual([[roma!.id, currency!.id, start!.id]]));
  });

  it("is a reviewer's: the author is not offered it", async () => {
    sessionUserId = "dev-sam";
    await mount("suggester", (tripId) => [
      addGelato(tripId),
      change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "2 suggestions" }));
    expect(await screen.findByRole("button", { name: "Withdraw: Added Gelato to Day 2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept all" })).toBeNull();
  });

  it("shows the server's refusal, which names the change, and leaves every change pending", async () => {
    const { acceptedAll } = await mount("owner", (tripId) => [
      change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
      change(tripId, "Set the currency to EUR", [{ type: "SetTripCurrency", tripId, currency: "EUR" }]),
      change(tripId, "Set the start date", [{ type: "SetTripStartDate", tripId, startDate: "2027-05-01" }]),
    ]);
    const message = "“Set the currency to EUR” no longer applies: This change would have no effect. Nothing was accepted.";
    server.use(
      http.post("/api/trips/:tripId/suggestions/changes/accept", () =>
        HttpResponse.json({ error: message, code: "no-longer-applies" }, { status: 409 }),
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "3 suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));

    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(acceptedAll).toHaveLength(1);
    expect(screen.getByRole("button", { name: "3 suggestions" })).toBeTruthy();
  });

  // One call, so one pending state rather than "N of M": the button stays,
  // busy, until the answer arrives; "Accepting…" is its name, not new words.
  it("reads Accepting… while the call is in flight", async () => {
    await mount("owner", (tripId) => [
      change(tripId, 'Renamed the trip to "Roma"', [{ type: "SetTripName", tripId, name: "Roma" }]),
      change(tripId, "Set the currency to EUR", [{ type: "SetTripCurrency", tripId, currency: "EUR" }]),
    ]);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    server.use(
      http.post("/api/trips/:tripId/suggestions/changes/accept", async () => {
        await held;
        return undefined;
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "2 suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));

    const pending = await screen.findByRole("button", { name: "Accepting…" });
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(pending.textContent).toBe("Accept all");
    release();
  });
});

// #314's preview walk: the chip took two clicks to open straight after a
// suggestion arrived by the poll. Not reproduced here (2026-10-04); this holds
// the open state across what the arrival sets off — the list read, and the
// names re-read for an author who joined after they were taken (W67).
describe("a suggestion arriving by the poll", () => {
  it("opens the chip on the first click, and it stays open while the author's name is read", async () => {
    const { fixture } = await mount("owner", () => []);
    const tripId = fixture.tripId;
    expect(await screen.findByRole("button", { name: /^Edit Colosseum tour/ })).toBeTruthy();
    const arrived = [
      change(tripId, "Moved Colosseum tour to Day 2", [{ type: "MoveActivity", tripId, activityId: COLOSSEUM, toDayId: DAY_2, position: 0 }], {
        authorId: "dev-newcomer",
      }),
      { ...addGelato(tripId), authorId: "dev-newcomer" },
    ];
    // The names' re-read is held until after the click, so the click lands
    // while it is still out, as it would on a real network; answered at once,
    // it landed before the chip could be found.
    let answerRecheck = () => {};
    const recheckAnswered = new Promise<void>((resolve) => (answerRecheck = resolve));
    server.use(
      http.get("/api/trips/:tripId/suggestions", () => HttpResponse.json({ changes: arrived, rev: "r-arrived" })),
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, suggestionsRev: "r-arrived" })),
      http.get("/api/trips/:tripId/access", async () => {
        await recheckAnswered;
        return undefined;
      }),
    );
    fireEvent.focus(window);

    const chip = await screen.findByRole("button", { name: "2 suggestions" });
    await userEvent.setup().click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText(/Suggested by a former traveler/)).toBeNull();
    answerRecheck();
    // The witness that the re-read landed: the access mock does not list the
    // newcomer, so their by-line turns to "a former traveler" only then.
    expect(await screen.findAllByText(/Suggested by a former traveler/)).toHaveLength(2);
    expect(screen.getByRole("button", { name: "2 suggestions" }).getAttribute("aria-expanded")).toBe("true");
  });
});

// M68 decision 4 (ADR-095 §3): a proposal waiting on its card is drawn on the
// board by the suggestions' own overlay. The card is mounted beside the board,
// as the rail has it under the same provider.
describe("a waiting proposal on the board", () => {
  const PROPOSAL_ID = "p-waiting";
  const proposalFor = (commands: BatchableCommand[], texts: string[]): AssistantProposal => ({
    proposalId: PROPOSAL_ID,
    changes: commands.map((c, i) => ({ type: c.type, text: texts[i]! })),
    commands,
    inserts: [],
    skipped: [],
  });

  // The card as the thread holds it: its status is the thread's, so Not now
  // here is what the real one does to it.
  // `sheet` stands for the phone's modal: tapping a sentence there puts it
  // away, which unmounts the card, as the rail's close does.
  function Card({ proposal, sheet = false }: { proposal: AssistantProposal; sheet?: boolean }) {
    const [status, setStatus] = useState<ProposalState["status"]>("pending");
    const [open, setOpen] = useState(true);
    // New conversation drops the thread, and the card with it, whatever the sheet did.
    const [cleared, setCleared] = useState(false);
    if (cleared) return null;
    const card = open ? (
      <ProposalCard
        state={{ proposal, status, note: null }}
        onApprove={() => setStatus("applied")}
        onReject={() => setStatus("rejected")}
        {...(sheet ? { touch: true, onGlance: () => setOpen(false) } : {})}
      />
    ) : null;
    if (!sheet) return card;
    return (
      <>
        {card}
        <button type="button" onClick={() => setOpen(true)}>
          Reopen the sheet
        </button>
        <button type="button" onClick={() => setCleared(true)}>
          New conversation
        </button>
      </>
    );
  }

  const gelato = (tripId: string): BatchableCommand => ({
    type: "AddActivity",
    tripId,
    activityId: GELATO,
    dayId: DAY_2,
    title: "Gelato",
    timeWindow: { start: "14:00", end: "15:00" },
  });
  const mountWith = (
    commands: (tripId: string) => BatchableCommand[],
    texts: string[],
    collaborators: (tripId: string) => SuggestionChange[] = () => [],
    sheet = false,
  ) => mount("owner", collaborators, [], undefined, (tripId) => <Card proposal={proposalFor(commands(tripId), texts)} sheet={sheet} />);

  it("draws an added stop dashed on its day, as the assistant's and no collaborator's, with nothing to accept on it", async () => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"]);

    const ghost = await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    expect(ghost.getAttribute("data-provisional")).toBe("proposed");
    expect(within(ghost).getByText("Proposed")).toBeTruthy();
    fireEvent.click(ghost);
    expect(await screen.findByText("The assistant's proposal, waiting for your approval")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Accept:/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Dismiss:/ })).toBeNull();
  });

  it("ghosts a moved stop where it lands, and strikes a removed one", async () => {
    await mountWith(
      (t) => [{ type: "MoveActivity", tripId: t, activityId: COLOSSEUM, toDayId: DAY_2, position: 0 }],
      ["Move Colosseum tour to day 2"],
    );
    expect(await screen.findByRole("button", { name: "Proposed: Move Colosseum tour to day 2" })).toBeTruthy();
    // The block it leaves is the assistant's too, in words and in what a screen reader hears.
    const source = (await screen.findAllByTestId(/^activity-card-/)).find((el) => within(el).queryByText("Moving to Day 2") !== null);
    expect(source?.getAttribute("data-provisional")).toBe("proposed");
    expect(within(source!).getByRole("button", { name: /^Edit Colosseum tour,.*, proposed to move to Day 2$/ })).toBeTruthy();
    cleanup();

    await mountWith((t) => [{ type: "RemoveActivity", tripId: t, activityId: COLOSSEUM }], ["Remove Colosseum tour"]);
    const removed = (await screen.findAllByTestId(/^activity-card-/)).find((el) => within(el).queryByText("Removing") !== null);
    expect(removed?.getAttribute("data-provisional")).toBe("proposed");
    expect(within(removed!).getByRole("button", { name: /^Edit Colosseum tour,.*, proposed to be removed$/ })).toBeTruthy();
    // Decision 4 names the strike; the title is the one thing that carries it.
    expect(within(removed!).getByText("Colosseum tour").classList.contains("line-through")).toBe(true);
  });

  it("says a retimed stop has a proposed change, not a suggested one, and both when a collaborator has one too", async () => {
    const retime = (t: string): BatchableCommand => ({ type: "UpdateActivity", tripId: t, activityId: COLOSSEUM, timeWindow: { start: "10:00", end: "12:00" } });
    await mountWith((t) => [retime(t)], ["Move Colosseum tour to 10:00"]);
    const proposedOnly = (await screen.findAllByTestId(/^activity-card-/)).find((el) => el.getAttribute("data-provisional") === "proposed");
    expect(within(proposedOnly!).getByRole("button", { name: /^Edit Colosseum tour,.*, has a proposed change$/ })).toBeTruthy();
    cleanup();

    await mountWith((t) => [retime(t)], ["Move Colosseum tour to 10:00"], (t) => [
      change(t, "Retimed Colosseum tour", [{ type: "UpdateActivity", tripId: t, activityId: COLOSSEUM, timeWindow: { start: "13:00", end: "15:00" } }]),
    ]);
    expect(await screen.findByRole("button", { name: /^Edit Colosseum tour,.*, has a proposed change and a suggested change$/ })).toBeTruthy();
  });

  it("offers no eye and no tappable sentence for a stop with no time, which the river does not draw", async () => {
    await mountWith(
      (t) => [{ type: "AddActivity", tripId: t, activityId: GELATO, dayId: DAY_2, title: "Gelato" }],
      ["Add “Gelato” to day 2"],
    );
    // The card has rendered its one sentence by now; wait on a thing it always shows.
    await screen.findByRole("button", { name: "Not now" });
    expect(screen.queryByRole("button", { name: "Preview on the board" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add “Gelato” to day 2" })).toBeNull();
  });

  it("keeps a sentence a thumb's width tall on the sheet, between its neighbours", async () => {
    await mountWith(
      (t) => [gelato(t), { type: "RemoveActivity", tripId: t, activityId: COLOSSEUM }],
      ["Add “Gelato” to day 2", "Remove Colosseum tour"],
    );
    const sentence = within(await screen.findByRole("group", { name: "Suggested change" })).getByRole("button", { name: "Remove Colosseum tour" });
    const classes = sentence.className.split(/\s+/);
    expect(classes).not.toContain("min-h-0");
    expect(classes).toContain("fine:min-h-0");
  });

  it("hides its ghosts on the eye and brings them back, and keeps a collaborator's suggestion apart", async () => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"], (t) => [
      change(t, "Added Pasta to Day 1", [
        { type: "AddActivity", tripId: t, activityId: uuidFrom(9110, 7), dayId: DAY_1, title: "Pasta", timeWindow: { start: "19:00", end: "20:00" } },
      ]),
    ]);
    await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    expect(await screen.findByRole("button", { name: "Suggested: Added Pasta to Day 1" })).toBeTruthy();

    const eye = screen.getByRole("button", { name: "Preview on the board" });
    fireEvent.click(eye);
    expect(screen.queryByRole("button", { name: /^Proposed:/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Suggested: Added Pasta to Day 1" })).toBeTruthy();
    fireEvent.click(eye);
    expect(await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" })).toBeTruthy();
  });

  it("takes the ghost into focus when its sentence is tapped, showing the ghosts first if they were hidden", async () => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"]);
    const ghost = await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    // `:focus` asked of a queried element: reading `document.activeElement` is banned and there is no jest-dom.
    expect(ghost.matches(":focus")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Add “Gelato” to day 2" }));
    expect(ghost.matches(":focus")).toBe(true);
    cleanup();

    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"]);
    const eye = screen.getByRole("button", { name: "Preview on the board" });
    fireEvent.click(eye);
    expect(screen.queryByRole("button", { name: /^Proposed:/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add “Gelato” to day 2" }));
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    const shown = await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    await waitFor(() => expect(shown.matches(":focus")).toBe(true));
  });

  // Below 1100px the rail is a modal sheet over the board: focus cannot leave
  // it and the board is aria-hidden, so a tap puts the sheet away, and the
  // ghosts stay for as long as the proposal waits.
  it("puts the sheet away on a tap and still shows, and focuses, the ghost", async () => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"], undefined, true);
    fireEvent.click(await screen.findByRole("button", { name: "Add “Gelato” to day 2" }));
    expect(screen.queryByRole("group", { name: "Suggested change" })).toBeNull();
    const ghost = await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    await waitFor(() => expect(ghost.matches(":focus")).toBe(true));
  });

  // The tap kept the proposal when the sheet unmounted its card; once the card
  // is back, the next unmount is an ordinary one, and nothing is left to settle
  // the ghosts it would strand.
  it("takes the ghosts off with New conversation, even after a tap on the sheet", async () => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"], undefined, true);
    fireEvent.click(await screen.findByRole("button", { name: "Add “Gelato” to day 2" }));
    expect(await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reopen the sheet" }));
    await screen.findByRole("group", { name: "Suggested change" });
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(screen.queryByRole("button", { name: /^Proposed:/ })).toBeNull();
  });

  it("speaks in the collaborator's words where they move the stop and the proposal only retimes it", async () => {
    const retime = (t: string): BatchableCommand => ({ type: "UpdateActivity", tripId: t, activityId: COLOSSEUM, timeWindow: { start: "10:00", end: "12:00" } });
    await mountWith((t) => [retime(t)], ["Move Colosseum tour to 10:00"], (t) => [
      change(t, "Moved Colosseum tour to Day 2", [{ type: "MoveActivity", tripId: t, activityId: COLOSSEUM, toDayId: DAY_2, position: 0 }]),
    ]);
    await screen.findByRole("button", { name: /^Edit Colosseum tour,.*, suggested to move to Day 2 and a proposed change$/ });
    const source = (await screen.findAllByTestId(/^activity-card-/)).find((el) => within(el).queryByText("Moving to Day 2") !== null);
    expect(source?.getAttribute("data-provisional")).toBe("suggested");
  });

  // On Approve the card settles and its batch lands, so the stops are the
  // trip's own; here the card settling is what takes the ghosts off.
  it.each([["Not now"], ["Make the change"]])("removes the ghosts on %s", async (decision) => {
    await mountWith((t) => [gelato(t)], ["Add “Gelato” to day 2"]);
    await screen.findByRole("button", { name: "Proposed: Add “Gelato” to day 2" });
    fireEvent.click(screen.getByRole("button", { name: decision }));
    expect(screen.queryByRole("button", { name: /^Proposed:/ })).toBeNull();
  });
});
