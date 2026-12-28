import { useSyncExternalStore, type ComponentProps } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { followHistory } from "@/test-support/nextHistory";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { tripFirstDataFixture } from "@/test-support/tripFirstData";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { ASK_FAILED_MESSAGE, ChatMessage, TripCommand, type TripDetail } from "@tc/contracts";
import { preloadTripBoardModules, TripBoardScreen } from "@/components/board/TripBoardScreen";
import { moveCommands } from "@/components/board/moveCommands";
import { TripProvider } from "@/components/trip/context/TripProvider";
import { EditorHost, useEditor } from "@/components/trip/context/EditorHost";
import { FocusProvider } from "@/components/trip/context/FocusProvider";
import { LensRouter } from "@/components/trip/context/LensRouter";
import { PreferencesProvider } from "@/components/account/PreferencesProvider";
import { PhoneAskTab } from "@/components/nav/PhoneTabBar";
import { registerPhoneAsk, usePhoneAsk } from "@/components/nav/phoneAsk";
import { DEMO_TRIPS } from "@/lib/demoTrip";
import { useBoardFocus } from "@/components/chat/boardFocus";
import { type PaletteCommand, usePaletteCommands } from "@/components/palette/paletteRegistry";
import { activityFactory, costedTripDetailFixture, historyFixture, locationFactory, pageFixture, tripCoverFactory, tripDetailFixture } from "@tc/factories";
import { makeTripHandlers, makeAccountPlanHandler, makeChatHandlers, makeNearbyStopsHandler, makePagesHandlers } from "@/mocks/handlers";
import { setViewportMatches, triggerResize } from "../../../vitest.setup";

// Scoped to the panel rather than reached for by bare role+name, still —
// the panel holds real conversation content (turns, proposal cards) a reader
// could otherwise word their way into a false match against, not because the
// name collides with anything else here. KI-2026-09-05-ac used to make that
// collision real (this button and the header's phone Ask pill, SPEC §23's
// `AskPill`, shared the bare accessible name "Ask" — jsdom loads no
// stylesheet, so the pill's `md:hidden` breakpoint never took it out of the
// accessibility tree the way it would in a browser); the composer's submit is
// now `aria-label`led "Ask the assistant" so the two no longer collide even
// unscoped.
const assistantPanel = () => screen.getByRole("complementary", { name: "Assistant" });
const askButton = () => within(assistantPanel()).getByRole("button", { name: "Ask the assistant" });

// The Assistant rail holds a real streaming conversation against
// /api/trips/:id/ask (M16 Wave 2). Mocked at the client seam rather than with
// an MSW handler this file otherwise has no use for — an SSE handler would
// only re-test apiClient.test.ts's own parser, and what this file is for is
// the thread, the scope and the refusals.
type AskArgs = Parameters<typeof import("@/lib/apiClient").askAssistant>;
const askAssistantMock = vi.fn();
const applyProposalMock = vi.fn();
vi.mock("@/lib/apiClient", async (orig) => {
  const actual = await orig<typeof import("@/lib/apiClient")>();
  return {
    ...actual,
    askAssistant: (...args: unknown[]) => askAssistantMock(...args),
    applyAssistantProposal: (...args: unknown[]) => applyProposalMock(...args),
  };
});

/**
 * An answer that streams `text` in one delta, after one tool call.
 *
 * The `meta` event goes first because that is where it goes on the wire — the
 * server sets a response header, which `askAssistant` reads before it touches
 * the body (Ruling B). `simulated` defaults to false so most tests say nothing
 * about it.
 */
function answers(text: string, toolName = "read_trip", input: unknown = {}, simulated = false) {
  return async (...args: AskArgs) => {
    const onEvent = args[2]!;
    onEvent({ type: "meta", simulated });
    onEvent({ type: "tool", toolCallId: "t1", toolName, input });
    onEvent({ type: "text", delta: text });
    return { ok: true as const, value: { text } };
  };
}

/** The same, plus the proposal the turn's final chunk carried. */
function proposes(text: string, proposal: import("@tc/contracts").AssistantProposal) {
  return async (...args: AskArgs) => {
    const onEvent = args[2]!;
    onEvent({ type: "meta", simulated: true });
    onEvent({ type: "tool", toolCallId: "t1", toolName: "AddActivity", input: { title: "Coffee" } });
    onEvent({ type: "text", delta: text });
    onEvent({ type: "proposal", proposal });
    return { ok: true as const, value: { text } };
  };
}

/** The scope of the nth (0-based) ask, and the thread it carried. */
function askCall(n: number) {
  const [where, messages] = askAssistantMock.mock.calls[n] as AskArgs;
  return { messages, scope: where.scope };
}

// The Map lens's own viewer gate — no double-click-to-create — is
// MapLens.test.tsx's subject. What only this file can state is that the screen
// hands it the same `readOnly` the Board and Schedule lenses get: without this
// spy, deleting that one prop at the call site breaks nothing anywhere.
// A pass-through rather than a stub, so the Map-lens tests below (tab
// switching, `.full-bleed`, the day-chips row) still render the real lens.
const mapLensProps = vi.fn();
vi.mock("@/components/lenses/MapLens", async (orig) => {
  const actual = await orig<typeof import("@/components/lenses/MapLens")>();
  return {
    MapLens: (props: ComponentProps<typeof actual.MapLens>) => {
      mapLensProps(props);
      return <actual.MapLens {...props} />;
    },
  };
});

// The same pass-through for the publish offer (M50 decision 7), so a test can
// wait for the screen to have decided who it is offered to, rather than
// reading an absent offer before the screen got that far.
const tripPageOfferProps = vi.fn();
vi.mock("@/components/trip/PublishTripOffer", async (orig) => {
  const actual = await orig<typeof import("@/components/trip/PublishTripOffer")>();
  return {
    ...actual,
    TripPageOffer: (props: ComponentProps<typeof actual.TripPageOffer>) => {
      tripPageOfferProps(props);
      return <actual.TripPageOffer {...props} />;
    },
  };
});

// LensRouter derives lens/view from the URL via next/navigation — mock it the
// same way F5's context.test.tsx does, with the URL as the store. Unlike that
// test (which only asserts the router.replace call), TripBoardScreen's tests
// click a tab and then assert on newly-rendered content, so the mock needs to
// actually trigger a re-render — wire it through useSyncExternalStore.
let search = new URLSearchParams("");
const listeners = new Set<() => void>();
const replaceSpy = vi.fn((url: string) => {
  search = new URLSearchParams(url.split("?")[1] ?? "");
  listeners.forEach((l) => l());
});
const pushSpy = vi.fn();
let restoreHistory: () => void = () => {};
vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    useSyncExternalStore(
      (onStoreChange) => {
        listeners.add(onStoreChange);
        return () => listeners.delete(onStoreChange);
      },
      () => search,
      // The server's snapshot too, for the suite that renders on the server.
      () => search,
    ),
  usePathname: () => "/trips/x",
  useRouter: () => ({ replace: replaceSpy, push: pushSpy }),
}));

// Navigates by `?view=` the same way a real URL change would: mutate the
// mocked search and notify the listeners `replaceSpy` itself notifies above.
// Used where a test needs a specific view without going through the tab strip
// (whose own selection logic is TripViewTabs.test.tsx's subject).
function navigateToView(view: string) {
  search = new URLSearchParams(`view=${view}`);
  listeners.forEach((l) => l());
}

// Navigates by the LEGACY `?lens=` form, for the tests that are specifically
// about an old URL still resolving (SPEC §24 kept the mapping).
function navigateToLegacyLens(lens: string) {
  search = new URLSearchParams(`lens=${lens}`);
  listeners.forEach((l) => l());
}

function renderScreen(tripId: string) {
  return render(
    <TripProvider tripId={tripId}>
      <FocusProvider>
        <EditorHost>
          <LensRouter>
            <TripBoardScreen tripId={tripId} />
          </LensRouter>
        </EditorHost>
      </FocusProvider>
    </TripProvider>,
  );
}

// The assistant rail mounts with this screen and asks for the account's plan
// (`useAiEntitled`). Without a default the suite logged 20 unhandled-request
// errors and the rail sat on "unknown" throughout — a state no signed-in user
// is in. A test about the refusal overrides it with `server.use`.
// The add-stop sheet asks the library for nearby stops (M34); this suite is
// not about them, so the library is empty.
const server = setupServer(
  makeAccountPlanHandler(),
  makeNearbyStopsHandler([]),
  // `PeopleProvider` reads the trip's guests beside the members (guests spec
  // P4); the board names none on its own, so the list is empty here.
  http.get("/api/v1/trips/:tripId/guests", () => HttpResponse.json({ items: [] })),
);
// The lenses, the rail and the editor load on demand; warm them once so a
// first render does not pay a cold transform inside a `findBy`.
beforeAll(() => preloadTripBoardModules());
// `"error"` alone only prints: the read fails, the board shrugs, and the test
// passes against a state it never meant to set up (KI-2026-10-24-f, the chat
// reads M52 added). So each test also fails on any request no handler answered.
const unhandled: string[] = [];
beforeAll(() =>
  server.listen({
    onUnhandledRequest: (request, print) => {
      unhandled.push(`${request.method} ${new URL(request.url).pathname}`);
      print.error();
    },
  }),
);
beforeEach(() => {
  // **`view=Plan`, not "" — and this is the single change SPEC §24 makes to
  // almost every test in this file.** A bare trip URL lands on Overview now
  // ("You read a trip before you change it"), and this suite is overwhelmingly
  // about the board: the day columns, the rack, the editor, the assistant's day
  // scope. Starting each test on the view it is actually about keeps the diff
  // honest — the alternative is a `navigateToView("Plan")` line pasted into
  // eighty tests, which reads like eighty decisions instead of one.
  //
  // The default itself is asserted on purpose, once, by "lands on Overview"
  // below, and by `context.test.tsx`.
  search = new URLSearchParams("view=Plan");
  replaceSpy.mockClear();
  // A tab writes the URL through `history.replaceState`, which Next syncs into
  // the search params (`LensRouter.setView`, PR 486); routed to the same spy,
  // so a test reads every URL change in one place.
  restoreHistory = followHistory((url) => replaceSpy(url));
  askAssistantMock.mockReset();
  applyProposalMock.mockReset();
  mapLensProps.mockClear();
  setViewportMatches({ "(min-width: 1180px)": true });
});
afterEach(() => {
  restoreHistory();
  // Unmount BEFORE dropping the test's handlers: the board polls chat,
  // suggestions and events, and a poll landing between the two met no handler
  // and failed whichever test was running (`/chat` on PR 569's CI, a different
  // test each run; with the gap widened to 3 s all three polls hit it).
  cleanup();
  server.resetHandlers();
  listeners.clear();
  // Last, so a failure here still leaves the next test a clean slate.
  expect(unhandled.splice(0), "requests no handler answered").toEqual([]);
});
afterAll(() => server.close());

describe("TripBoardScreen", () => {
  it("loads the trip and adds a day through the command endpoint", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // Plan's own code arrives after the header (it loads per view).
    fireEvent.click(await screen.findByRole("button", { name: "Add a day" }));
    await waitFor(() => expect(screen.getAllByTestId("day-column")).toHaveLength(1));
  });

  it("shows an error state for a missing trip", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen("00000000-0000-4000-8000-000000000000");
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  // PR #384 review: the board registered the phone tab bar's Ask above its
  // early returns, so the error state (and the skeleton, and the sign-in
  // prompt) offered an Ask item with no assistant behind it.
  // PR #384 review: the cover band mounted above the header when the cover
  // read answered — after the board had painted — and pushed it all down
  // 112px. From 768px up the header skeleton is held until that read answers,
  // so the band and the header arrive in one paint.
  it("holds the header skeleton until the cover read answers, then draws band and header together", async () => {
    setViewportMatches({ "(min-width: 768px)": true, "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let tripServed = false;
    server.use(
      http.get("/api/trips/:tripId", () => {
        tripServed = true;
        return HttpResponse.json({ trip: fixture });
      }),
      http.get("/api/trips/:tripId/cover", async () => {
        await held;
        return HttpResponse.json({ cover: tripCoverFactory.build({ alt: "Rooftops at dusk" }) });
      }),
      ...makeTripHandlers(fixture),
    );
    renderScreen(fixture.tripId);
    await waitFor(() => expect(tripServed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId("trip-header-skeleton")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Rome 2027" })).toBeNull();

    release();
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Rooftops at dusk" })).toBeTruthy();
  });

  it("offers the phone tab bar no Ask while the board is not rendered", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    render(
      <>
        <TripProvider tripId="00000000-0000-4000-8000-000000000000">
          <FocusProvider>
            <EditorHost>
              <LensRouter>
                <TripBoardScreen tripId="00000000-0000-4000-8000-000000000000" />
              </LensRouter>
            </EditorHost>
          </FocusProvider>
        </TripProvider>
        <PhoneAskTab />
      </>,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByTestId("ask-tab")).toBeNull();
  });

  // The tab bar draws the route's Ask, pending, from the first frame on a
  // trip's board until the board offers its own (PR 655; it held the
  // notebook's before, PR 601). A board that settles on offering none must
  // let it go, or a dead Ask stands for as long as the reader stays.
  describe("lets go of the Ask the tab bar draws from the route", () => {
    async function heldThen(tripId: string, fixture: TripDetail, ...first: Parameters<typeof server.use>) {
      setViewportMatches({ "(max-width: 767px)": true });
      server.use(...first, ...makeTripHandlers(fixture));
      const bar = <PhoneAskTab pathname={`/trips/${tripId}`} />;
      const takeBack = registerPhoneAsk({ open: false, onOpen: () => {} });
      // `{null}` where the board will be keeps the bar in place, so it is the
      // same bar, pending, as the layout's is.
      const { rerender } = render(
        <>
          {null}
          {bar}
        </>,
      );
      act(() => takeBack());
      expect(screen.getByTestId("ask-tab").getAttribute("data-pending")).toBe("true");
      rerender(
        <>
          <TripProvider tripId={tripId}>
            <FocusProvider>
              <EditorHost>
                <LensRouter>
                  <TripBoardScreen tripId={tripId} />
                </LensRouter>
              </EditorHost>
            </FocusProvider>
          </TripProvider>
          {bar}
        </>,
      );
    }

    it("when its read fails", async () => {
      await heldThen("00000000-0000-4000-8000-000000000000", tripDetailFixture());
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.queryByTestId("ask-tab")).toBeNull();
    });

    // A signed-in reader can reach a demo trip at `/trips/<id>`; its board
    // never offers an Ask (KI-79), and nor does its notebook.
    it("when it is a demo's, which offers none", async () => {
      const tripId = DEMO_TRIPS[0]!.tripId;
      await heldThen(tripId, tripDetailFixture({ tripId }));
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      expect(screen.queryByTestId("ask-tab")).toBeNull();
    });

    // The skeleton is not a screen without an Ask: letting go there drops the
    // Ask for the whole load and brings it back after, the flicker the hold
    // exists to stop (PR 601 review).
    it("but not while it is still loading", async () => {
      const fixture = tripDetailFixture();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await heldThen(
        fixture.tripId,
        fixture,
        http.get("/api/trips/:tripId", async () => {
          await held;
          return HttpResponse.json({ trip: fixture });
        }),
      );
      expect(await screen.findByTestId("trip-header-skeleton")).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByTestId("ask-tab").getAttribute("data-pending")).toBe("true");

      release();
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId("ask-tab").hasAttribute("data-pending")).toBe(false));
    });
  });

  // I3 (final review): this used to render a bare `<Heading>Caesura</Heading>`
  // plus a link to Auth.js's default `/api/auth/signin` — exactly the
  // bare-front-door pattern M15 exists to eliminate, and it dropped
  // `callbackUrl` (Auth.js's default page honoured it; our own /signin screen
  // does too — see AuthScreen.test.tsx — but this one hardcoded it away).
  // Signed-out now routes through our own /signin, carrying the trip as the
  // callback target so signing in returns here instead of the trip list.
  it("prompts a signed-out visitor to sign in at our own /signin, carrying the trip as the callback target", async () => {
    const fixture = tripDetailFixture();
    server.use(
      http.get("/api/trips/:tripId", () => HttpResponse.json({ error: "unauthenticated" }, { status: 401 })),
      http.get("/api/trips/:tripId/history", () => HttpResponse.json({ error: "unauthenticated" }, { status: 401 })),
      // `/access` 401s for a signed-out visitor too. It was missing rather
      // than deliberately omitted — the request went out unhandled on every
      // run — and stubbing it makes the fixture the shape a real signed-out
      // visitor meets instead of one endpoint short of it.
      http.get("/api/trips/:tripId/access", () => HttpResponse.json({ error: "unauthenticated" }, { status: 401 })),
      // `/pages` 401s for a signed-out visitor too. Same story as `/access`
      // above: missing rather than deliberately omitted, unhandled on every
      // run until now.
      http.get("/api/trips/:tripId/pages", () => HttpResponse.json({ error: "unauthenticated" }, { status: 401 })),
    );
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Sign in to see this trip" })).toBeTruthy();
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe(`/signin?callbackUrl=${encodeURIComponent(`/trips/${fixture.tripId}`)}`);
  });

  it("history panel previews a past version read-only, and reverts to it", async () => {
    const ancientId = "55555555-5555-4555-8555-555555555555";
    const fixture = tripDetailFixture();
    const history = historyFixture(fixture.tripId);
    const pastFixture = tripDetailFixture({
      backlog: [ancientId],
      activities: {
        [ancientId]: { activityId: ancientId, title: "Ancient Rome", timeWindow: null, location: null, notes: null, anchors: [], kind: "planned" as const, tags: [], cost: null , bookedBy: null, participants: [], addedBy: null, mode: null, endLocation: null, pendingReason: null, flightNumber: null, booking: null},
      },
    });
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { history, detailAt: { 2: pastFixture }, onCommand }));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // P2 surface move: History is now a Popover trigger in TripHeader (#13),
    // not an inline toggle — the click opens the popover the same way.
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: /Undid: Added "Colosseum" to the backlog/ }));

    await screen.findByText("Viewing version 2 (read-only)");
    // The previewed version's parked stop shows in the Unscheduled drawer now
    // (Task 3.3 deleted the Backlog column that used to render it), collapsed
    // by default. The rack is itself wrapped in the same inert treatment as
    // the rest of the board while previewing (its "Add to day" dispatches
    // real, persisted commands with no other guard) — but jsdom's fireEvent
    // doesn't implement the browser behavior `inert` actually relies on
    // (blocking pointer events/focus at the rendering layer), so this click
    // still "succeeds" here regardless of the wrapper. That real-browser
    // guarantee isn't unit-testable; this assertion only proves the preview
    // fixture's rack contents render correctly, not that the rack is inert.
    fireEvent.click(screen.getByRole("button", { name: /unscheduled/i }));
    expect(await screen.findByText("Ancient Rome")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Revert to here" }));
    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith(
        expect.objectContaining({ type: "RevertToState", toSeq: 2 }),
      ),
    );
    await waitFor(() => expect(screen.queryByText(/Viewing version/)).toBeNull());
  });

  // M41 D8, review of PR 397: ⌘V is a document listener, and `inert` stops
  // pointer and focus but not a document's own events. So the preview has to
  // tell the board, or a paste opens a live editor over a past version and
  // its "Add stop" sends a real AddActivity.
  it("a paste while previewing a past version opens no editor", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { history: historyFixture(fixture.tripId), detailAt: { 2: tripDetailFixture() } }));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: /Undid: Added "Colosseum" to the backlog/ }));
    await screen.findByText("Viewing version 2 (read-only)");

    fireEvent.paste(document.body, { clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? "Gelato" : "") } });
    expect(screen.queryByRole("heading", { name: "Add a stop" })).toBeNull();
  });

  it("switches between Overview, Plan, Calendar and Map", async () => {
    // SPEC §24: four peer views, and Timeline is deleted rather than hidden.
    // Each click below asserts the view actually MOUNTED, by something only it
    // renders — a tab that changes `aria-selected` and nothing else is the
    // failure mode a strip test invites.
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // Plan's own trailing "One more day?" column stands in for "Plan is
    // showing": this fixture has no days, so there is no `day-column` to look
    // for either.
    expect(screen.getByTestId("one-more-day-column")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Map" }));
    expect(await screen.findByRole("heading", { name: "No pins on this map yet" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Calendar" }));
    expect(await screen.findByText("Set a start date to see the calendar.")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    // The Overview fetches its page, so its `ovBody` placeholder is the first
    // thing it draws. The region's own NAME is what proves this tab mounted
    // its own surface rather than falling through to Plan — it used to look
    // for an unnamed `role="status"`, which any lens's spinner would have
    // satisfied (M26 link 7 gave every region a label of its own).
    expect(await screen.findByRole("status", { name: "Loading the Overview" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(await screen.findByTestId("one-more-day-column")).toBeTruthy();
  });

  // §24: *"Entering a trip lands on Overview. You read a trip before you change
  // it."* Asserted once, here, because every other test in this file starts on
  // `view=Plan` deliberately (see `beforeEach`) — so without this line the
  // default would be untested by the suite that most depends on it.
  it("lands on Overview when the URL names no view", async () => {
    search = new URLSearchParams("");
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("one-more-day-column")).toBeNull();
  });

  it("opens TripDateControl from the clickable Dates row in Trip settings (restored, M10 Phase 4)", async () => {
    // Task 4.2's redesign shipped the sheet's Dates row read-only, leaving
    // TripDateControl (the only way to actually change a trip's dates) with
    // no mount point anywhere in the app — an unintentional capability loss
    // (product-owner ruling, 2026-08-22; see the former D-2 entry in
    // docs/known-issues/). This test confirms the real integration once restored:
    // opening Trip settings and clicking the Dates row opens a Popover
    // containing TripDateControl, pre-filled with the trip's real dates.
    // TripDateControl's own dispatch logic (SetTripStartDate, clearing)
    // stays covered directly in TripDateControl.test.tsx; the sheet's
    // onCommand pass-through is covered in SettingsSheet.test.tsx.
    const fixture = tripDetailFixture({ startDate: "2027-06-01" });
    // The sheet asks who is reading (`useSessionUser`).
    server.use(
      ...makeTripHandlers(fixture),
      http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "dev-alice" } })),
    );
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /trip settings/i }));

    const datesRow = await screen.findByRole("button", { name: "Dates" });
    expect(screen.queryByLabelText("Trip start date")).toBeNull();

    fireEvent.click(datesRow);

    const startInput = (await screen.findByLabelText("Trip start date")) as HTMLInputElement;
    expect(startInput.value).toBe("2027-06-01");
  });

  it("shows the conflict badge for an anchor-violating activity and clears it once the trip date resolves the conflict", async () => {
    const activityId = "44444444-4444-4444-8444-444444444444";
    const dayId = "66666666-6666-4666-8666-666666666666";

    const withConflict = tripDetailFixture({
      startDate: "2027-06-07", // a Monday
      days: [{ dayId, activityIds: [activityId], date: "2027-06-07", costSubtotal: 0 }],
      activities: {
        [activityId]: {
          activityId,
          title: "Weekday Market",
          // Timed, so it is a block on the river: an untimed stop is drawn in
          // the Unscheduled rack since PR #269. This test is about the badge
          // clearing, and the river block carries it in its name.
          timeWindow: { start: "10:00", end: "11:00" },
          location: null,
          notes: null,
          anchors: [{ kind: "dayOfWeek", days: ["tue", "wed"] }],
          kind: "planned" as const,
          tags: [],
          cost: null,
          bookedBy: null,
          participants: [],
          addedBy: null,
          mode: null,
          endLocation: null,
          pendingReason: null,
          flightNumber: null, booking: null,
        },
      },
      conflicts: [
        {
          id: `anchor-violation:${activityId}:dayOfWeek`,
          kind: "anchor-violation",
          severity: "warn",
          subjects: [activityId],
          description: '"Weekday Market" has an anchor its current placement does not satisfy.',
          resolutions: ["Shift the trip's dates", "Move the activity to a different day", "Edit or remove the anchor"],
        },
      ],
    });
    const resolved: TripDetail = { ...withConflict, startDate: "2027-06-08", conflicts: [] };

    let detail = withConflict;
    server.use(
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip: detail })),
      http.post("/api/trips/:tripId/commands", async ({ request }) => {
        const command = TripCommand.parse(await request.json());
        // Task 4.2: the settings sheet's Dates row is read-only now, and
        // TripDateControl (the only UI that used to resolve this conflict by
        // changing the start date) no longer mounts anywhere in the app —
        // see docs/known-issues/. What this test actually verifies (a
        // conflict badge clearing once the server-confirmed detail resolves
        // it) doesn't depend on which command triggered that refetch, so
        // this drives it through Undo, a still-real, always-present control,
        // instead of the removed date input.
        if (command.type === "UndoLastChange") detail = resolved;
        return HttpResponse.json({
          ok: true,
          tripId: detail.tripId,
          detail,
          history: { tripId: detail.tripId, entries: [], canUndo: false, canRedo: false },
        });
      }),
      http.get("/api/trips/:tripId/history", () =>
        HttpResponse.json({ history: { tripId: withConflict.tripId, entries: [], canUndo: true, canRedo: false } }),
      ),
      // Everything this test does not override — `/access`, `/globals`,
      // `/pages`. LAST on purpose: MSW takes the first match, so the two
      // handlers above still win for the endpoints they exist to control.
      ...makeTripHandlers(withConflict),
    );

    renderScreen(withConflict.tripId);

    expect(await screen.findByRole("button", { name: /^Edit Weekday Market.*, has conflicts$/ })).toBeTruthy();

    // Undo moved inside the History popover (PR #55 preview feedback), so it
    // has to be opened first — it is no longer a bare header button.
    fireEvent.click(await screen.findByRole("button", { name: /history/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: /has conflicts/ })).toBeNull());
    expect(screen.getByRole("button", { name: /^Edit Weekday Market/ })).toBeTruthy();
  });

  // KI-20: Itinerary/Daily/Trip are retired, not merely nav-less. An old
  // bookmarked `?lens=Itinerary` must not throw or render a blank screen. SPEC
  // §24 moved where it lands — the default is Overview now, not Board — which
  // is the right destination for a URL this build cannot interpret: it is the
  // one view that cannot do damage.
  it("falls back to Overview for a retired ?lens= value", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    navigateToLegacyLens("Itinerary");

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true"),
    );
    expect(screen.queryByTestId("one-more-day-column")).toBeNull();
  });

  it("posts a SetTripBudget command from TripMoneySettings", async () => {
    const fixture = tripDetailFixture();
    const onCommand = vi.fn<(command: TripCommand) => void>();
    // The sheet asks who is reading (`useSessionUser`).
    server.use(
      ...makeTripHandlers(fixture, { onCommand }),
      http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "dev-alice" } })),
    );
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // P2 surface move: TripMoneySettings re-homed into SettingsSheet (comment 12b) —
    // open it via the header's gear button first.
    fireEvent.click(screen.getByRole("button", { name: /trip settings/i }));
    // Task 4.2 relabeled the field "Total for the trip" (was "Trip budget").
    await userEvent.type(await screen.findByLabelText(/cost|total for the trip/i), "500");
    await userEvent.tab();

    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith(
        expect.objectContaining({ type: "SetTripBudget", tripId: fixture.tripId }),
      ),
    );
  });

  it("shows the over-budget warning in the conflict banner", async () => {
    const fixture = tripDetailFixture({
      budget: { amountMinor: 1000, currency: "USD" },
      tripCostTotal: 5000,
      budgetRemaining: -4000,
      conflicts: [
        {
          id: "over-budget:trip",
          kind: "over-budget",
          severity: "warn",
          subjects: [],
          description: "Trip total (50.00 USD) exceeds the budget (10.00 USD) by 40.00 USD.",
          resolutions: ["Raise the budget", "Remove or reduce a cost"],
        },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByText(/exceeds the budget/)).toBeTruthy();
  });

  // E1 review finding: the ActivityEditorSheet (portable Sheet raised via
  // EditorHost) had zero coverage of its open/seed/dispatch/close cycle.
  // Edit-mode is reachable through a real UI trigger today: the Schedule
  // lens's Timeline view renders a per-activity "Edit" button wired to
  // onSelectActivity -> useEditor().openEdit (see TripBoardScreen.tsx). This
  // drove the same seam through ItineraryLens until KI-20 retired it.
  it("opens the activity editor from Plan, edits, and dispatches UpdateActivity", async () => {
    const fixture = costedTripDetailFixture();
    const colosseumId = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");

    // Plan's per-card Edit button raises openEdit. It was the timeline's
    // `timeline-edit-<id>` testid until SPEC §24 deleted that lens; the day
    // card's control has a real accessible name, so this asks for it by name
    // rather than inheriting a testid.
    fireEvent.click(await screen.findByRole("button", { name: /^Edit Colosseum tour, / }));

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Edit activity" })).toBeTruthy();

    // Seeded from the existing activity's data.
    const titleInput = screen.getByLabelText("What or where") as HTMLInputElement;
    expect(titleInput.value).toBe("Colosseum tour");

    fireEvent.change(titleInput, { target: { value: "Colosseum night tour" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "UpdateActivity",
          activityId: colosseumId,
          title: "Colosseum night tour",
        }),
      ),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  // M19: Booked by decides who is owed money, so the editor this screen mounts
  // names members through `PeopleProvider` — a dev-login id resolves to its
  // username. Without the provider the sheet still says "Traveler 1", which is
  // what this tells apart.
  it("names the trip's members in the editor's attribution controls", async () => {
    const fixture = costedTripDetailFixture();
    fixture.members = [
      { userId: "dev-dana", role: "owner" },
      { userId: "dev-sam", role: "editor" },
    ];
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");
    fireEvent.click(await screen.findByRole("button", { name: /^Edit Colosseum tour, / }));

    expect(await screen.findByRole("button", { name: "Dana" })).toBeTruthy();
    const bookedBy = screen.getByLabelText("Booked by") as HTMLSelectElement;
    expect([...bookedBy.options].map((o) => o.text)).toEqual(["Nobody yet", "Dana", "Sam"]);
  });

  // M51 decision 8a, review r1 of PR 508: a river block names its adder and
  // booker from the trip's people. Outside `PeopleProvider` it reads the id's
  // handle ("Traveler u-dana"), on the board and on `/demo`, which mounts it.
  it("names who booked and who added a stop on the river, from the trip's people", async () => {
    const fixture = costedTripDetailFixture();
    fixture.members = [
      { userId: "u-dana", role: "owner" },
      { userId: "u-sam", role: "editor" },
    ];
    const colosseum = fixture.days[0]!.activityIds[0]!;
    fixture.activities[colosseum] = { ...fixture.activities[colosseum]!, bookedBy: "u-sam", addedBy: "u-dana" };
    server.use(...makeTripHandlers(fixture));
    // The mock's access has no names; these two have chosen theirs.
    const names: Record<string, string> = { "u-dana": "Dana Okafor", "u-sam": "Sam Reyes" };
    server.use(
      http.get("/api/trips/:tripId/access", () =>
        HttpResponse.json({
          access: {
            tripId: fixture.tripId,
            myRole: "owner",
            members: fixture.members.map((m) => ({ ...m, name: null, email: null, image: null, displayName: names[m.userId] })),
            invites: [],
            collaboratorsEntitled: true,
            accessRev: "0",
            viewerId: "u-dana",
            guests: [],
          },
        }),
      ),
    );
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("button", { name: /^Edit Colosseum tour, .*, booked by Sam Reyes, added by Dana Okafor/ })).toBeTruthy();
  });

  // E1 review finding, continued: E2 hasn't wired any UI trigger to
  // openCreate yet (confirmed by review), so create-mode is exercised via a
  // direct useEditor() consumer rendered inside the same provider stack —
  // same pattern as F5's context.test.tsx Consumer.
  it("opens the activity editor via useEditor().openCreate, seeds the prefill, and dispatches AddActivity", async () => {
    const dayId = "77777777-7777-4777-8777-777777777777";
    const fixture = tripDetailFixture({
      days: [{ dayId, activityIds: [], date: null, costSubtotal: 0 }],
    });
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));

    function OpenCreateButton() {
      const { openCreate } = useEditor();
      return <button onClick={() => openCreate({ dayId })}>trigger create</button>;
    }

    render(
      <TripProvider tripId={fixture.tripId}>
        <FocusProvider>
          <EditorHost>
            <LensRouter>
              <TripBoardScreen tripId={fixture.tripId} />
              <OpenCreateButton />
            </LensRouter>
          </EditorHost>
        </FocusProvider>
      </TripProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "trigger create" }));

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Add a stop" })).toBeTruthy();

    const titleInput = screen.getByLabelText("What or where") as HTMLInputElement;
    expect(titleInput.value).toBe("");

    fireEvent.change(titleInput, { target: { value: "Vatican tour" } });
    // Create mode's submit is "Add stop" (Phase 7), same label as
    // TripHeader's own trigger that's still rendered behind the open dialog
    // — `.at(-1)` picks the sheet's own footer button (portalled last in the
    // DOM), same disambiguation the Phase 7 e2e specs needed.
    fireEvent.click(screen.getAllByRole("button", { name: "Add stop" }).at(-1)!);

    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "AddActivity",
          dayId,
          title: "Vatican tour",
        }),
      ),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  // M29 part 3 — the river's gestures, asserted at the command they send. The
  // costed fixture's one day holds 09:00–11:00 and 11:30–13:00, so its axis
  // runs 9:00–13:00; jsdom lays nothing out, so a pointer's clientY is its y
  // down the river, 44px an hour from 9:00.
  const riverY = (hours: number) => (hours - 9) * 44;

  it("a sketch across empty time opens the add sheet with that start and that length, and adds the stop it drew", async () => {
    const fixture = costedTripDetailFixture();
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));
    renderScreen(fixture.tripId);

    const river = await screen.findByTestId("day-river");
    fireEvent.pointerDown(river, { button: 0, clientY: riverY(11) });
    fireEvent.pointerMove(document, { buttons: 1, clientY: riverY(13.25) });
    fireEvent.pointerUp(document, { clientY: riverY(13.25) });

    expect(await screen.findByRole("heading", { name: "Add a stop" })).toBeTruthy();
    expect((screen.getByLabelText("Start") as HTMLInputElement).value).toBe("11:00");
    // 2 h 15 m is none of the five lengths, so it is offered as drawn.
    const howLong = screen.getByLabelText("How long") as HTMLSelectElement;
    expect(howLong.selectedOptions[0]?.textContent).toBe("2 h 15 m");

    fireEvent.change(screen.getByLabelText("What or where"), { target: { value: "Gelato" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Add stop" }).at(-1)!);
    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "AddActivity",
          dayId: fixture.days[0]!.dayId,
          title: "Gelato",
          timeWindow: { start: "11:00", end: "13:15" },
        }),
      ),
    );
  });

  it("dragging a block's bottom edge sends the stop's new end, and says so", async () => {
    const fixture = costedTripDetailFixture();
    const colosseumId = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));
    renderScreen(fixture.tripId);

    const block = await screen.findByTestId(`activity-card-${colosseumId}`);
    fireEvent.pointerDown(within(block).getByTitle("Drag to change when it ends"), { button: 0, clientY: riverY(11) });
    fireEvent.pointerMove(document, { buttons: 1, clientY: riverY(10.5) });
    fireEvent.pointerUp(document, { clientY: riverY(10.5) });

    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith({
        type: "UpdateActivity",
        tripId: fixture.tripId,
        activityId: colosseumId,
        timeWindow: { start: "09:00", end: "10:30" },
      }),
    );
    expect(screen.getByTestId("toast").textContent).toContain("Now ends at 10:30 am");
  });

  // M10 redesign-feedback follow-up: the standalone board-level "Ask AI to
  // plan" box (ComposePanel) is removed — the Assistant rail's own Ask box
  // covers the same real feature now, and having both on screen at once was
  // exactly the "which one is real" confusion this removal fixes.
  it("does not render the standalone board-level AI compose box", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.queryByLabelText(/ask ai to plan/i)).toBeNull();
  });

  it("the Ask box holds a real conversation: the question, the tool call and the streamed answer all land in the transcript", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Rome 2027 runs to 0 days.", "read_trip", {}));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    // The rail is closed until asked for now, so open it before reaching for
    // anything inside it.
    fireEvent.click(screen.getByTestId("ask-pill"));
    // The rail's code loads when it is first opened.
    fireEvent.change(await screen.findByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "How is it looking?" } });
    fireEvent.click(askButton());

    const log = await screen.findByRole("log", { name: "Conversation" });
    await waitFor(() => expect(log.textContent).toContain("Rome 2027 runs to 0 days."));
    expect(log.textContent).toContain("How is it looking?");
    // Visible, and quiet — a sentence, not the tool's JSON output.
    expect(log.textContent).toContain("Read the trip");
    expect(log.textContent).not.toContain("{");
  });

  // KI-2026-10-12-e: the model's note beside a tool call streams, then the server
  // takes it back. It must leave the rendered thread as the signal arrives.
  it("drops text the server takes back from the transcript", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    let takeBack = () => {};
    askAssistantMock.mockImplementation(async (...args: AskArgs) => {
      const onEvent = args[2]!;
      onEvent({ type: "meta", simulated: false });
      onEvent({ type: "text", delta: "Checking day 1 first.", id: "0" });
      await new Promise<void>((resolve) => (takeBack = resolve));
      onEvent({ type: "retract", text: "Checking day 1 first." });
      onEvent({ type: "tool", toolCallId: "t1", toolName: "read_day", input: { days: 1 } });
      onEvent({ type: "text", delta: "Day 1 is free.", id: "aitxt-1" });
      return { ok: true as const, value: { text: "Day 1 is free." } };
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "When is day 1 free?" } });
    fireEvent.click(askButton());

    const log = await screen.findByRole("log", { name: "Conversation" });
    await waitFor(() => expect(log.textContent).toContain("Checking day 1 first."));
    act(() => takeBack());
    await waitFor(() => expect(log.textContent).toContain("Day 1 is free."));
    expect(log.textContent).not.toContain("Checking day 1 first.");
  });

  // Ruling R1: conversation state is client-held, so turn 2 is the same POST
  // with a longer array. Without this the follow-up "what about the next day?"
  // has nothing to refine and the assistant answers a question nobody asked.
  it("accumulates the thread across turns and posts the whole of it", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Five stops."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    const box = screen.getByPlaceholderText(/ask about this (?:day|trip)/i);
    fireEvent.change(box, { target: { value: "What's planned?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askButton()).toBeTruthy());

    askAssistantMock.mockImplementation(answers("Four stops."));
    fireEvent.change(box, { target: { value: "What about the next day?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));

    expect(askCall(0).messages.map((m) => [m.role, m.parts[0]!.text])).toEqual([["user", "What's planned?"]]);
    expect(askCall(1).messages.map((m) => [m.role, m.parts[0]!.text])).toEqual([
      ["user", "What's planned?"],
      ["assistant", "Five stops."],
      ["user", "What about the next day?"],
    ]);
    // Every message carries a distinct non-empty id: the endpoint requires one
    // and `validateUIMessages` is the thing that rejects a thread without.
    const ids = askCall(1).messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => id.length > 0)).toBe(true);
  });

  it("New conversation empties the thread and takes the transcript with it", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Five stops."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "What's planned?" } });
    fireEvent.click(askButton());
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Five stops.")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(screen.queryByRole("log", { name: "Conversation" })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Fresh start" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));
    expect(askCall(1).messages.map((m) => m.parts[0]!.text)).toEqual(["Fresh start"]);
  });

  // The scope the server is told and the scope the rail claims are the same
  // value. A rail that says "Looking at Day 2" while asking about the whole
  // trip is the bug this is written against.
  it("sends the focused day as the scope, 0-based, and says so in the same words", async () => {
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(screen.getByText("Looking at Rome 2027")).toBeTruthy();
    // The composer says the same thing the context line does — it used to say
    // "this day" here regardless (final branch review, finding 3).
    expect(screen.getByPlaceholderText("Ask about this trip…")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "What's planned?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).scope).toEqual({ kind: "trip" });

    fireEvent.click(screen.getByRole("button", { name: "Day 2" }));
    expect(screen.getByText("Looking at Day 2")).toBeTruthy();
    expect(screen.getByPlaceholderText("Ask about this day…")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "And here?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));
    expect(askCall(1).scope).toEqual({ kind: "day", dayIndex: 1 });
  });

  // Derived, not canned (Ruling R5). suggestedQuestions.ts owns the rules;
  // what only this file can state is that the rail is actually re-fed them
  // when the focus moves.
  it("re-derives the suggested questions when the focused day changes, and asking one starts the conversation", async () => {
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    const suggestions = () =>
      within(screen.getByRole("list", { name: "Suggested questions" }))
        .getAllByRole("button")
        .map((b) => b.textContent);
    expect(suggestions()).toContain("How is the trip looking?");

    fireEvent.click(screen.getByRole("button", { name: "Day 2" }));
    expect(suggestions()).toEqual(["Day 2 is empty — what could I do with it?"]);

    fireEvent.click(screen.getByRole("button", { name: "Day 2 is empty — what could I do with it?" }));
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).messages[0]!.parts[0]!.text).toBe("Day 2 is empty — what could I do with it?");
  });

  // THE reproduction for the stale-focus bug. `focusedDay` is a bare index and
  // nothing resets it when its day is removed, so before the clamp the rail
  // said "Looking at Day 2" for a day that no longer existed and every ask
  // came back `this trip has 1 days, so day 2 is out of range` — and with the
  // chips' toggle also gone, there was no way back short of a reload.
  it("stops scoping to a focused day once that day is deleted", async () => {
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.click(screen.getByRole("button", { name: "Day 2" }));
    expect(screen.getByText("Looking at Day 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Remove Day 2/ }));
    await waitFor(() => expect(screen.getAllByTestId("day-column")).toHaveLength(1));

    // All three consumers agree that a stale index is no focus at all.
    expect(screen.getByText("Looking at Rome 2027")).toBeTruthy();
    expect(
      within(screen.getByRole("list", { name: "Suggested questions" })).getAllByRole("button").map((b) => b.textContent),
    ).toContain("How is the trip looking?");

    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "What's planned?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).scope).toEqual({ kind: "trip" });
  });

  // Half of M16's gate is "no day selected, same question", so trip scope has
  // to be reachable from the UI rather than only on a fresh page load.
  it("clicking the focused day chip again returns the assistant to trip scope", async () => {
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.click(screen.getByRole("button", { name: "Day 2" }));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Here?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).scope).toEqual({ kind: "day", dayIndex: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Day 2" }));
    expect(screen.getByText("Looking at Rome 2027")).toBeTruthy();
    expect(screen.getByPlaceholderText("Ask about this trip…")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "And now?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));
    expect(askCall(1).scope).toEqual({ kind: "trip" });
  });

  // Finding 2 of the final branch review. `MAX_ASK_MESSAGES` was a server 400
  // with no counterpart here: at message 41 every turn failed with "a thread
  // may hold at most 40 messages", the question rolled back into a composer
  // that still looked ready, and nothing said New conversation was the way out.
  // Twenty exchanges is reachable in one "plan a trip start to finish" session.
  //
  // This drives the whole thread rather than poking a number, because the thing
  // that can drift is the ARITHMETIC — the client's count has to land on exactly
  // the turn the server would refuse.
  it("stops at the thread's ceiling instead of letting the server refuse the turn", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Two days."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ask-pill"));

    const ask = async (n: number) => {
      fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
        target: { value: `question ${n}` },
      });
      fireEvent.click(askButton());
      await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(n));
    };

    // 40 messages is 20 exchanges, and the 20th ask is the last that fits: it
    // posts 19 answered exchanges plus the new question, 39 messages. A 21st
    // would post 41 and be refused. A posted thread is always odd, so 39 is the
    // real ceiling here rather than the client stopping short of the server's.
    for (let n = 1; n <= 20; n++) await ask(n);
    expect(askCall(19).messages).toHaveLength(39);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText(/reached its limit of 40 messages/)).toBeTruthy());

    // The composer is gone, so there is no 21st ask to make…
    expect(screen.queryByPlaceholderText(/ask about this (?:day|trip)/i)).toBeNull();
    expect(within(assistantPanel()).queryByRole("button", { name: "Ask the assistant" })).toBeNull();
    // …and nothing was trimmed out from under the user: the first question is
    // still on screen.
    expect(screen.getByText("question 1")).toBeTruthy();

    // The way out is a control, and it works.
    fireEvent.click(screen.getByRole("button", { name: "Start a new conversation" }));
    await waitFor(() => expect(screen.queryByText("question 1")).toBeNull());
    expect(screen.getByPlaceholderText(/ask about this (?:day|trip)/i)).toBeTruthy();
    expect(askAssistantMock).toHaveBeenCalledTimes(20);
  });

  it("warns before the thread is full, not only once it is", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Two days."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ask-pill"));

    for (let n = 1; n <= 17; n++) {
      fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
        target: { value: `question ${n}` },
      });
      fireEvent.click(askButton());
      await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(n));
    }
    // 34 messages posted-so-far leaves room for three more questions, which is
    // where the warning starts — with room to finish the thought you are in.
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Room for 3 more questions in this conversation.")).toBeTruthy());
    expect(screen.getByPlaceholderText(/ask about this (?:day|trip)/i)).toBeTruthy();
  });

  it("clears a stale Simulated badge when a follow-up ask fails", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementationOnce(answers("Rome 2027 runs to 0 days.", "read_trip", {}, true));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "First ask" } });
    fireEvent.click(askButton());
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Simulated")).not.toBeNull());

    // A second ask that fails must not leave the previous answer's Simulated
    // badge on screen next to the new error — that would misattribute a
    // request that never produced a new answer at all.
    // Exactly what `askAssistant` makes of `/ask`'s 503: its body is
    // `{ error: ASK_FAILED_MESSAGE, simulated }`, and there is no `code`.
    askAssistantMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 503, message: ASK_FAILED_MESSAGE, code: undefined },
    });
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Second ask" } });
    fireEvent.click(askButton());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(ASK_FAILED_MESSAGE));
    expect(screen.queryByText("Simulated")).toBeNull();
  });

  // A turn that produced nothing did not happen. Leaving the question in the
  // thread would post it again on the next turn, and the model would answer a
  // question the user watched fail.
  it("rolls the question back out of the thread when the turn produced no answer at all", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 400, message: "this trip has 2 days, so day 9 is out of range" },
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Day nine?" } });
    fireEvent.click(askButton());

    // The 400's own words, verbatim: they are the actionable part.
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("this trip has 2 days, so day 9 is out of range"),
    );
    expect(screen.queryByRole("log", { name: "Conversation" })).toBeNull();

    // Wait for the rolled-back question to be BACK IN THE COMPOSER before
    // typing over it. The alert and the restore are two separate state
    // updates — the parent sets `restoredDraft`, and the rail copies it into
    // its own `ask` from an effect (`AssistantRail`, `[restoreDraft]`) — so
    // synchronising on the alert alone leaves the restore in flight. Under
    // load it lands AFTER the change below and overwrites it, and the second
    // ask then posts "Day nine?" again. Seen once in a full `pnpm check`,
    // green on six other runs of the same suite: a race, not a defect, and
    // waiting for the right state is the fix rather than a retry.
    const composer = screen.getByPlaceholderText(/ask about this (?:day|trip)/i) as HTMLTextAreaElement;
    await waitFor(() => expect(composer.value).toBe("Day nine?"));

    askAssistantMock.mockImplementationOnce(answers("Two days."));
    fireEvent.change(composer, { target: { value: "How many days?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));
    expect(askCall(1).messages.map((m) => m.parts[0]!.text)).toEqual(["How many days?"]);
  });

  // PR 426 review round 4, finding 2: the rail remounts on every open, and the
  // refused question stayed set, so each open put it back over the box.
  it("puts a rolled-back question back once, not again on a later open", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 400, message: "this trip has 2 days, so day 9 is out of range" },
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const composer = () => screen.getByPlaceholderText(/ask about this (?:day|trip)/i) as HTMLInputElement;

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(composer(), { target: { value: "Day nine?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(composer().value).toBe("Day nine?"));

    // No signed-in user here, so nothing is stored: the box opens empty.
    fireEvent.change(composer(), { target: { value: "" } });
    fireEvent.click(within(assistantPanel()).getByRole("button", { name: "Hide" }));
    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
    expect(composer().value).toBe("");
  });

  // A half-written answer stays: the words are on screen and deleting them
  // under the user is the worse lie. The failure arrived INSIDE a 200 stream,
  // which is the channel a `res.ok` check cannot see.
  it("keeps a partial answer when the stream fails half way, and still says what went wrong", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementationOnce(async (...args: AskArgs) => {
      args[2]!({ type: "text", delta: "Rome 2027 runs to " });
      args[2]!({ type: "error", message: ASK_FAILED_MESSAGE });
      return { ok: false as const, error: { status: 200, message: ASK_FAILED_MESSAGE, code: "ask-stream-error" } };
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "How is it looking?" } });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(ASK_FAILED_MESSAGE),
    );
    expect(screen.getByRole("log", { name: "Conversation" }).textContent).toContain("Rome 2027 runs to ");
  });

  // Branching on the CODE, not the prose — the one 403 a legitimate signed-in
  // user can provoke (KI-79).
  it("says the assistant is unavailable on the demo trip, from the code rather than the message", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 403, message: "some other wording entirely", code: "demo-trip-unsupported" },
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Anything" } });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("The assistant isn't available on the demo trip."),
    );
  });

  // A partial answer with no badge claims a model wrote it. The verdict comes
  // from the response header, so it is known before any prose arrives — Task
  // 5's prose sniff could only decide this from the answer's LAST sentence,
  // which a half-written answer never reaches.
  it("badges a simulated answer that died half way through", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementationOnce(async (...args: AskArgs) => {
      // The header arrives before the body, so the badge is decided before a
      // single word is — which is the whole reason it is a header.
      args[2]!({ type: "meta", simulated: true });
      args[2]!({ type: "text", delta: "Rome 2027 runs to 0 days. " });
      args[2]!({ type: "error", message: ASK_FAILED_MESSAGE });
      return {
        ok: false as const,
        error: { status: 200, message: ASK_FAILED_MESSAGE, code: "ask-stream-error" },
      };
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "How is it looking?" } });
    fireEvent.click(askButton());

    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText("Simulated")).toBeTruthy();
  });

  // The same promise the two synchronous refusals keep, kept for a refusal
  // that arrives a moment later: being told your message is too long is not
  // actionable if the message is gone.
  it("puts the question back in the composer when its turn is rolled back", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 400, message: "your message must be 4000 characters or fewer" },
    });
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    const box = screen.getByPlaceholderText(/ask about this (?:day|trip)/i) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "a very long question" } });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("your message must be 4000 characters or fewer"),
    );
    await waitFor(() => expect(box.value).toBe("a very long question"));
  });

  // Navigating away mid-answer used to leave the read running and its
  // setState firing into a tree that is gone.
  it("hangs up on a turn that is still streaming when the screen unmounts", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    let signal: AbortSignal | undefined;
    askAssistantMock.mockImplementation(
      (...args: AskArgs) =>
        new Promise(() => {
          signal = args[3];
        }),
    );
    const view = renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Slow one" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);

    view.unmount();
    expect(signal!.aborted).toBe(true);
  });

  it("the Assistant rail can be hidden and shown again, reclaiming the reserved layout width", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // The rail is closed until asked for now, so open it before reaching for
    // anything inside it.
    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();

    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
  });

  // Phase 9's gate walk found this in a real browser: the launcher's `bottom`
  // was stuck at the bare 24px at every width, so it sat over the unscheduled
  // rack it is measured to clear — 15px of it with the rack collapsed, 212px
  // with it open. That launcher is gone (M39 D3: Ask is in the trip header at
  // every width), and the same measurement now feeds `--rack-height`, the
  // board's gap above the rack. The cause was not the arithmetic but the
  // measurement never happening: the rack's wrapper mounts *below* the `status === "loading"`
  // early return, so an effect keyed on `[lens]` ran once against a null ref
  // and registered no ResizeObserver, then never re-ran.
  //
  // This asserts the observer exists rather than the number: `triggerResize`
  // (vitest.setup.ts) is a no-op when nothing is observed, which is exactly
  // the broken state, and it hands the component no geometry — the component
  // reads the height installed below itself, the way a real one does.
  it("measures the unscheduled rack the board keeps its gap above", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const content = screen.getByTestId("trip-board-content");
    expect(content.style.getPropertyValue("--rack-height")).toBe("0px");

    const rack = screen.getByTestId("unscheduled-rack");
    vi.spyOn(rack, "getBoundingClientRect").mockReturnValue({ height: 56 } as DOMRect);
    triggerResize();

    await waitFor(() => expect(content.style.getPropertyValue("--rack-height")).toBe("56px"));
  });

  // The same defect one level down (PR 481 review): the rack loads with
  // Plan's code, so in a browser its wrapper can commit empty and the rack
  // appear inside it later, which fires no ref. This suite preloads every
  // module (`preloadTripBoardModules`), so the rack is always there first;
  // the late arrival is staged here by swapping the wrapper's child, which is
  // what the dynamic import's resolution does to the DOM.
  it("measures the rack when it arrives after its wrapper", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const content = screen.getByTestId("trip-board-content");
    const wrapper = screen.getByTestId("rack-dock");

    const arrived = document.createElement("section");
    vi.spyOn(arrived, "getBoundingClientRect").mockReturnValue({ height: 72 } as DOMRect);
    wrapper.replaceChildren(arrived);

    await waitFor(() => expect(content.style.getPropertyValue("--rack-height")).toBe("72px"));
  });

  // What used to be here: "publishes the launcher's flow height on attach".
  // `--launcher-height` was a real measurement with a real consumer — MapLens
  // sized its canvas from `calc(100dvh - … - var(--launcher-height))`, because
  // below 768px the launcher was an in-flow button at the end of the plan
  // column (SPEC §13.5 allows no phone FAB) and cost flow space the canvas had
  // to give back. SPEC §23 deleted that button: the phone's entry point is the
  // trip header's Ask pill now, so the launcher is `position: fixed` at every
  // width it renders at, and the variable could only ever publish `0px`.
  //
  // This is the replacement, and it is the same claim from the other side —
  // the launcher costs the plan column no flow space — asserted against the
  // thing that is now true by construction rather than by measurement.
  it("publishes no launcher height, because nothing is in flow to measure", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    // Since M39 D3 there is no launcher on the board at any width to be in
    // flow or out of it — the next tests hold that. What IS checkable here is the variable: gone rather than pinned at zero,
    // because a custom property that always publishes `0px` reads to the next
    // person as a live measurement, which is what MapLens spent three comments
    // believing.
    const content = screen.getByTestId("trip-board-content");
    expect(content.style.getPropertyValue("--launcher-height")).toBe("");
    // The one measurement that IS still live on this element is untouched.
    expect(content.style.getPropertyValue("--rack-height")).toBe("0px");
  });

  // KI-2026-09-05-ac: the header's Ask pill (SPEC §23) and the Timeline's
  // per-stop Ask (SPEC §9, a Preview shell but still real markup in the a11y
  // tree) used to share the bare accessible name "Ask" — on a real,
  // multi-stop trip that is one control per stop plus the pill, all
  // indistinguishable to a voice-control user saying "click Ask". Regression:
  // on a phone-width Schedule lens with stops on the board, an unscoped name
  // query resolves to exactly the pill. Before the fix (per-stop Ask's
  // `aria-label`), this failed with `expected 3 to be 1` on this same
  // two-activity fixture (one pill + two per-stop asks).
  // §23's "one entry point per phone screen", which this used to check by
  // counting controls named "Ask" — there was exactly one, because the desktop
  // launcher was called "Assistant".
  //
  // **SPEC §28 renamed that launcher to "Ask" too**, and it is the same control
  // at the other breakpoint, so the two agreeing is the design and not a
  // collision. What that costs is this assertion: jsdom applies no media
  // queries, so `md:hidden` and `max-md:hidden` are both inert here and BOTH
  // controls are in the tree at every width. Counting by name now counts two on
  // a phone and would count two on a desktop, which measures nothing.
  //
  // So the unit test asserts the half jsdom can actually see — the phone's
  // entry point is the header pill, and there is one of it — and the half that
  // is enforced by CSS is left to the test that runs at a real width in a real
  // browser: `e2e/responsive.spec.ts`, which drives 390px and 1280px and would
  // fail on a launcher that did not disappear.
  //
  // **Since 2026-10-10 the phone's way in is the tab bar's Ask item**
  // (Mitchell: the one-row header was "way too crowded"). The bar is mounted by
  // the layout, outside this screen, so the board offers its opener through
  // `usePhoneAskEntry`; this asserts the board's half of that hand-off — the
  // item the bar would draw opens THIS board's assistant.
  it("offers the phone tab bar an Ask that opens this board's assistant", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    render(
      <>
        <TripProvider tripId={fixture.tripId}>
          <FocusProvider>
            <EditorHost>
              <LensRouter>
                <TripBoardScreen tripId={fixture.tripId} />
              </LensRouter>
            </EditorHost>
          </FocusProvider>
        </TripProvider>
        <PhoneAskTab />
      </>,
    );
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");
    const tab = await screen.findByTestId("ask-tab");
    expect(tab.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
    fireEvent.click(tab);
    expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
  });

  // M39 D3 (KI-2026-09-24-j): above 768px the board's way in was a floating
  // launcher, and it sat over the right-hand column's stop costs — SPEC
  // §13.5's "nothing floats over data". It is gone, so jsdom, which applies no
  // breakpoints, can count again: one control called "Ask", in the header.
  it("offers Ask once, in the header, with no floating launcher over the board", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");
    await waitFor(() => expect(screen.queryAllByTestId("ask-pill")).toHaveLength(1));
    expect(screen.queryByTestId("assistant-launcher")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Ask" })).toHaveLength(1);
  });

  // M39 D3, "the band wins" (Mitchell, 2026-10-09): from 768 to 1099px Ask
  // comes up as the sheet over the board, whatever shape the reader stored,
  // and offers no Dock/Float it would not honour there. Stored as `docked`, so
  // this is the band overriding a choice rather than the default agreeing.
  it("opens Ask as a sheet in the tablet band, over a stored docked choice", async () => {
    window.localStorage.setItem("assistant:shape:board", "docked");
    setViewportMatches({ "(min-width: 768px) and (max-width: 1099px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Float it free" })).toBeNull();
    // The sheet asks about the day in view, so it says so, as the phone's does
    // — not the docked rail's trip-wide line (CodeRabbit, PR #365).
    expect(screen.getByText(/It reads the day you have open/)).toBeTruthy();
    expect(screen.queryByText("Ask about this trip and the conversation stays here.")).toBeNull();
  });

  // The other side of the band: from 1100px up the stored choice is the
  // reader's again, and the control to change it is back.
  it("honours the stored docked choice from 1100px up", async () => {
    window.localStorage.setItem("assistant:shape:board", "docked");
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(await screen.findByRole("button", { name: "Float it free" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // SPEC §23's entry point, and the reason the in-flow launcher could go: the
  // phone reaches the assistant from the trip header, at every scroll position
  // and whether the panel is open or shut.
  it("opens the assistant from the trip header's Ask pill", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const pill = screen.getByTestId("ask-pill");
    // Shut, and saying so — `aria-expanded` is what carries the state, since
    // the label never changes.
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();

    fireEvent.click(pill);
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
    expect(pill.getAttribute("aria-expanded")).toBe("true");
  });

  // The presentation swap, and the half of §23 that is not chrome: the sheet
  // states the day it is looking at in the DAY RAIL's own words, where the
  // docked rail says "Looking at Day 2" — an array position the reader has no
  // way to check. Both are derived from the same clamped index the scope is
  // built from, so the line and the wire can never disagree.
  it("opens as a bottom sheet on a phone, and names the day the way the day rail does", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ask-pill"));

    const panel = assistantPanel();
    // The scrim is what tells the two presentations apart here, and it is the
    // right thing to reach for rather than `.assistant-sheet`: it is a rendered
    // element, not a class whose meaning lives in a stylesheet jsdom never
    // loads. The docked rail below asserts its absence. The sheet's actual
    // geometry — fixed, full width, flush to the bottom, `max-height: 80dvh`,
    // 18px on the top corners only — is measured in a browser by
    // e2e/m16-mobile-assistant.spec.ts ("the sheet is at most 80% of the
    // viewport, anchored to the bottom, with rounded top corners"), and the
    // scrim's own job by "the scrim covers the tab bar" in the same file.
    expect(screen.getByTestId("assistant-scrim")).toBeTruthy();

    // This fixture has NO days, so there is no day 1 for the arrival default
    // below to focus and the sheet is trip-scoped — saying the trip's name in
    // `phoneAskContext`'s wording, not the rail's "Looking at". A trip with
    // days opens on day 1; that is the next test.
    expect(within(panel).getByText("Asking about Rome 2027")).toBeTruthy();

    // DRIFT §2i wants the sheet's copy derived from the surface, and the
    // rail's default sentence is the one piece that was not: "Ask about this
    // trip and the conversation stays here" is a promise a day-scoped sheet
    // does not keep. The hint says what the sheet actually reads.
    expect(within(panel).getByText(/It reads the day you have open/)).toBeTruthy();
    expect(within(panel).queryByText(/the conversation stays here/)).toBeNull();
  });

  // The arrival default, and the symptom it was reported as. §23's sheet
  // "inherits the surface's scope" — but at 412×855 on the seeded 14-day trip
  // the rail rendered fourteen chips with none of them pressed, so `focusedDay`
  // was null and the FIRST tap of Ask opened on the whole trip. That is the
  // trip-wide default a fourth tab was rejected for, arrived at by another
  // route. Tapping a chip was already correct, so what is pinned here is the
  // arrival, not the derivation.
  //
  // Day 1 always — no "today's day if the trip is in progress", which is why
  // this fixture's days carry no dates and the test still knows the answer.
  it("focuses day 1 on arrival on a phone, so the sheet is day-scoped from the first tap", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    // The rail's own half of the symptom: a chip is pressed without anybody
    // having tapped one. `useIsPhone` corrects in an effect, so the ring
    // arrives a tick after the first paint — hence `waitFor` rather than a
    // bare read.
    const dayOne = screen.getByRole("button", { name: "Day 1, 0 stops" });
    await waitFor(() => expect(dayOne.getAttribute("aria-pressed")).toBe("true"));

    fireEvent.click(screen.getByTestId("ask-pill"));
    const panel = assistantPanel();
    expect(within(panel).getByText("Asking about Day 1")).toBeTruthy();
    expect(within(panel).queryByText("Asking about Rome 2027")).toBeNull();

    // The line and the wire are built from one index, so the sheet naming a
    // day while asking about the trip is not reachable — the same claim the
    // desktop's "says so in the same words" test makes, at the arrival the
    // phone now has and the desktop deliberately does not.
    fireEvent.change(within(panel).getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "What's here?" },
    });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).scope).toEqual({ kind: "day", dayIndex: 0 });

    // And it is a default, not a floor: re-tapping the chip clears the focus
    // and the effect does not put it straight back. On a phone this toggle is
    // the ONLY route to trip scope, so a default that re-armed would take it
    // away entirely.
    fireEvent.click(dayOne);
    expect(dayOne.getAttribute("aria-pressed")).toBe("false");
    expect(within(panel).getByText("Asking about Rome 2027")).toBeTruthy();
  });

  // KI-2026-09-25-f: the board handed `phoneAskContext` "plan" on every tab
  // but Map, so the arrival default above made the phone's Overview — §24's
  // whole-trip tab — ask about day 1. The line AND the wire, for the reason
  // the test above checks both: fixing the sheet's words alone would leave a
  // sheet saying "the trip" over a day-scoped turn.
  it("asks about the whole trip from a phone's Overview, with a day focused", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = tripDetailFixture({
      days: [
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", activityIds: [], date: null, costSubtotal: 0 },
        { dayId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", activityIds: [], date: null, costSubtotal: 0 },
      ],
    });
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Nothing yet."));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // On Plan first, so day 1 is focused by the arrival default before the
    // Overview is opened — the state a reader is in after one tap of the bar.
    const dayOne = screen.getByRole("button", { name: "Day 1, 0 stops" });
    await waitFor(() => expect(dayOne.getAttribute("aria-pressed")).toBe("true"));

    navigateToView("Overview");
    fireEvent.click(await screen.findByTestId("ask-pill"));
    const panel = assistantPanel();
    expect(within(panel).getByText("Asking about Rome 2027")).toBeTruthy();
    expect(within(panel).getByText(/It reads the whole trip/)).toBeTruthy();

    fireEvent.change(within(panel).getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "What's here?" },
    });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).scope).toEqual({ kind: "trip" });
  });

  it("stays a docked rail above the breakpoint", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ask-pill"));

    const panel = assistantPanel();
    // No scrim: the docked rail is a flex sibling that shrinks the plan, not a
    // layer over it, so there is nothing to dismiss it past. That it actually
    // shrinks the plan — by exactly its own 356px, at 1280px and at 1100px —
    // is measured in a browser by e2e/responsive.spec.ts ("docked contract"),
    // and KI-16's click sink by the test above it in that file. Neither is
    // something a class-name match here could have told us.
    expect(screen.queryByTestId("assistant-scrim")).toBeNull();
    expect(within(panel).getByText("Looking at Rome 2027")).toBeTruthy();
    // The desktop copy is unchanged by §23. Asserted here rather than only on
    // the phone, because a call site that passed the phone's hint
    // unconditionally would leave the sheet test above green and change every
    // desktop board.
    expect(within(panel).getByText("Ask about this trip and the conversation stays here.")).toBeTruthy();
  });
});

// SPEC §35.3: the rail is Plan's, above the day columns, and nowhere else — the
// header is the same height on every tab. It used to sit in the header on all
// four views but Map. Asserted by absence from the TREE, not by visibility,
// because the reason it is gone elsewhere is fourteen focusable chips on a view
// none of them drives.
describe("the day-chips row belongs to Plan", () => {
  it("renders on Plan, below the header, and on no other view", async () => {
    setViewportMatches({ "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    await userEvent.click(await screen.findByRole("tab", { name: "Plan" }));
    const chips = screen.getByRole("group", { name: "Days" });
    // Out of the sticky header: it scrolls with the columns now.
    expect(screen.getByRole("banner", { name: "Trip" }).contains(chips)).toBe(false);

    for (const name of ["Overview", "Calendar", "Map"]) {
      await userEvent.click(screen.getByRole("tab", { name }));
      expect(screen.getByRole("tab", { name, selected: true })).toBeTruthy();
      expect(screen.queryByRole("group", { name: "Days" })).toBeNull();
    }

    await userEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(screen.getByRole("group", { name: "Days" })).toBeTruthy();
  });

  // M39 D6 (KI-2026-09-24-i): a phone pins the rail with the header's one row,
  // so it is in the box `--sticky-stack-height` measures. One copy: two would
  // be two sets of focusable chips and two owners of the chips' day-sync.
  it("pins in the trip header on a phone's Plan, and is still Plan's alone", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    navigateToView("Plan");
    const header = screen.getByRole("banner", { name: "Trip" });
    await waitFor(() => expect(header.contains(screen.getByRole("group", { name: "Days" }))).toBe(true));
    expect(screen.getAllByRole("group", { name: "Days" })).toHaveLength(1);

    navigateToView("Overview");
    await waitFor(() => expect(screen.queryByRole("group", { name: "Days" })).toBeNull());
  });
});

// Preview review fix: lens content gets a bottom margin against the page via
// `.trip-board-content`'s `padding-bottom` (globals.css), except on the Map
// lens, which is deliberately full-bleed (Task 2.3's "mapwrap") — exempted
// via the `.full-bleed` modifier class. jsdom doesn't apply real CSS, so this
// asserts the class toggle that drives the exemption, not the rendered pixels.
describe("lens bottom-margin exemption for the full-bleed Map lens", () => {
  it("carries .full-bleed only while the Map lens is active", async () => {
    setViewportMatches({ "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const { container } = renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    const content = container.querySelector(".trip-board-content");
    expect(content?.classList.contains("full-bleed")).toBe(false);

    await userEvent.click(screen.getByRole("tab", { name: "Map" }));
    expect(content?.classList.contains("full-bleed")).toBe(true);

    await userEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(content?.classList.contains("full-bleed")).toBe(false);
  });
});

// The rail is now closed until asked for, at EVERY width (Mitchell, walking
// the #71 preview). These used to assert the old per-width default — one for
// each side of the 1180px breakpoint, plus a third proving a user's "hide"
// survived the media query re-opening it. There is no automatic opening left
// to override, so what is worth pinning now is that width does not decide
// this and the launcher is always the way in.
describe("assistant rail visibility", () => {
  for (const [label, wide] of [["below", false], ["at or above", true]] as const) {
    it(`starts hidden ${label} the 1180px breakpoint, with the launcher offering it`, async () => {
      setViewportMatches({ "(min-width: 1180px)": wide });
      const fixture = tripDetailFixture();
      server.use(...makeTripHandlers(fixture));
      renderScreen(fixture.tripId);

      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
      expect(screen.getByTestId("ask-pill")).toBeTruthy();
    });
  }

  // Both directions, so "hidden" is known to be a real default rather than a
  // rail that never opens at all.
  it("opens on the launcher and closes again on Hide, at a wide viewport", async () => {
    setViewportMatches({ "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    await userEvent.click(screen.getByTestId("ask-pill"));
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy());

    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
  });

  // PR 426 review round 4, finding 3: docked, Hide dropped focus to <body>
  // with its own button, and opening left it on the launcher.
  it("moves focus to the composer on open, and back to the launcher on Hide", async () => {
    setViewportMatches({ "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    await userEvent.click(screen.getByTestId("ask-pill"));
    const open = await screen.findByRole("complementary", { name: "Assistant" });
    // The keys go wherever focus is, as they do for a keyboard user.
    await userEvent.keyboard("busiest day?");
    expect((within(open).getByPlaceholderText(/ask about this (?:day|trip)/i) as HTMLInputElement).value).toBe("busiest day?");

    await userEvent.click(within(open).getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
  });

  // M46's preview walk (Mitchell: "I also don't think we need a ask and a chat
  // button, combine everywhere and you use same interface in the modal to
  // switch"): one button opens the panel on the tab last open, carries the
  // chat's unread count, and the panel's own tabs are the only switch. A trip
  // with two members, since a trip you are alone on has nobody to chat with.
  describe("one button for Ask and Chat", () => {
    const shared = () =>
      tripDetailFixture({ members: [{ userId: "dev-alice", role: "owner" }, { userId: "u-bea", role: "viewer" }] });
    const said = ChatMessage.parse({
      messageId: "6e9a2c9e-0000-4b6e-9d3f-2b1a5c8d7e60",
      authorId: "u-bea",
      createdAt: "2026-10-13T10:00:00.000Z",
      editedAt: null,
      removed: false,
      body: "Train at nine?",
    });
    function renderWithTabBar(tripId: string) {
      return render(
        <>
          <TripProvider tripId={tripId}>
            <FocusProvider>
              <EditorHost>
                <LensRouter>
                  <TripBoardScreen tripId={tripId} />
                </LensRouter>
              </EditorHost>
            </FocusProvider>
          </TripProvider>
          <PhoneAskTab />
        </>,
      );
    }
    const selected = (panel: HTMLElement) =>
      within(panel)
        .getAllByRole("tab")
        .filter((tab) => tab.getAttribute("aria-selected") === "true")
        .map((tab) => tab.textContent);
    async function openFromTabBar() {
      await userEvent.click(await screen.findByTestId("ask-tab"));
      return screen.findByRole("complementary", { name: "Assistant" });
    }
    async function reload(tripId: string) {
      cleanup();
      renderWithTabBar(tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    }

    // jsdom applies no breakpoints, so the desktop title row and the phone's
    // header row both render here: before, that was Ask, Chat and the 💬.
    it("renders one button that opens the panel, where there were two", async () => {
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderScreen(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await screen.findByTestId("ask-pill");
      expect(screen.getAllByRole("button", { name: /^(Ask|Chat)\b/ }).map((b) => b.getAttribute("data-testid"))).toEqual(["ask-pill"]);
    });

    it("opens on the tab last open, Chat with its composer focused, and Ask once Ask was chosen", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      window.localStorage.setItem("assistant:tab", "chat");
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      expect(selected(panel)).toEqual(["Chat"]);
      // Into the panel, as Ask's opener takes its composer (PR 426).
      expect((await within(panel).findByRole("combobox", { name: "Message" })).matches(":focus")).toBe(true);
      await userEvent.click(within(panel).getByRole("tab", { name: "Ask" }));

      await reload(fixture.tripId);
      await userEvent.click(screen.getByTestId("ask-pill"));
      expect(selected(await screen.findByRole("complementary", { name: "Assistant" }))).toEqual(["Ask"]);
    });

    it("carries the unread count on the button, the tab bar's Ask and the Chat tab, and clears it once read", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      const fixture = shared();
      server.use(...makeChatHandlers({ viewerId: "dev-alice", messages: [said] }).handlers, ...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

      const name = "Ask or chat, 1 unread message";
      await waitFor(() => expect(screen.getByTestId("ask-pill").getAttribute("aria-label")).toBe(name));
      expect(screen.getByTestId("ask-tab").getAttribute("aria-label")).toBe(name);
      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      expect(selected(panel)).toEqual(["Ask"]);
      await userEvent.click(within(panel).getByRole("tab", { name: "Chat, 1 unread message" }));
      expect(within(within(panel).getByRole("list", { name: "Messages" })).getAllByRole("listitem")).toHaveLength(1);
      await waitFor(() => expect(screen.getByTestId("ask-pill").getAttribute("aria-label")).toBe("Ask or chat"));
      expect(within(panel).getByRole("tab", { name: "Chat" })).toBeTruthy();
    });

    // KI-2026-10-05-h: only the chat said so, and the board went on looking like the trip.
    it("replaces the trip with a way home once the reader is removed", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      const addListener = vi.spyOn(document, "addEventListener");
      const fixture = shared();
      server.use(...makeChatHandlers({ viewerId: "dev-alice", messages: [said] }).handlers, ...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId("ask-pill").getAttribute("aria-label")).toBe("Ask or chat, 1 unread message"));
      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      expect(within(panel).getByRole("tab", { name: "Chat, 1 unread message" })).toBeTruthy();
      // KI-2026-09-22-e: a rendered trip is not yet an armed poll.
      await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      addListener.mockRestore();

      server.use(http.get("/api/trips/:tripId/events", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));

      expect(await screen.findByRole("heading", { name: "You no longer have access to this trip" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Back to your trips" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Rome 2027" })).toBeNull();
      expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
      expect(screen.queryByTestId("ask-tab")).toBeNull();

      // Invited back, or signed back in: the next answered poll brings the trip back.
      server.use(http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false })));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    });

    it("says a trip the reader is not on is one they have no access to, not a bare forbidden", async () => {
      const fixture = shared();
      server.use(
        http.get("/api/trips/:tripId", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })),
        ...makeTripHandlers(fixture),
      );
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "You don't have access to this trip" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Back to your trips" })).toBeTruthy();
      expect(screen.queryByText("forbidden")).toBeNull();
    });

    // A solo trip has no chat anywhere (Mitchell on PR 537, reversing M46's
    // solo tab): a remembered Chat opens the assistant alone, with no switch
    // to an empty Chat, and the button is plain Ask.
    it("opens the assistant alone over a remembered Chat on a trip you are alone on, and is called Ask", async () => {
      window.localStorage.setItem("assistant:tab", "chat");
      const fixture = tripDetailFixture();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      const panel = await openFromTabBar();
      expect(within(panel).queryAllByRole("tab")).toEqual([]);
      expect(within(panel).getByRole("textbox", { name: "Question for the assistant" })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Ask" }).map((b) => b.getAttribute("data-testid"))).toEqual(["ask-pill", "ask-tab"]);
    });

    // Who is on the trip moves under an open panel: the poll's `accessRev`,
    // and the access read it sends for.
    function membersMove(fixture: ReturnType<typeof shared>, members: ReturnType<typeof shared>["members"]) {
      const accessRev = `members-${members.length}`;
      server.use(
        http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev })),
        http.get("/api/trips/:tripId/access", () =>
          HttpResponse.json({
            access: {
              tripId: fixture.tripId,
              myRole: "owner",
              members: members.map((m) => ({ ...m, name: null, email: null, image: null })),
              invites: [],
              collaboratorsEntitled: true,
              accessRev,
              viewerId: "dev-alice",
              guests: [],
            },
          }),
        ),
      );
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }

    // The last other member leaves while the panel is on Chat: it falls back
    // to Ask, and focus, which went with the chat's composer, goes to Ask's.
    // Someone joining again does not pull the panel back onto Chat.
    it("falls back to Ask, with its composer focused, when the trip goes solo under an open Chat", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      window.localStorage.setItem("assistant:tab", "chat");
      const addListener = vi.spyOn(document, "addEventListener");
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      expect((await within(panel).findByRole("combobox", { name: "Message" })).matches(":focus")).toBe(true);
      // KI-2026-09-22-e: a rendered trip is not yet an armed poll.
      await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      addListener.mockRestore();

      membersMove(fixture, [fixture.members[0]!]);

      await waitFor(() => expect(within(panel).queryAllByRole("tab")).toEqual([]));
      expect(within(panel).getByRole("textbox", { name: "Question for the assistant" }).matches(":focus")).toBe(true);

      membersMove(fixture, shared().members);
      expect(await within(panel).findByRole("tab", { name: "Chat" })).toBeTruthy();
      expect(selected(panel)).toEqual(["Ask"]);
    });

    // The person did not make that switch (PR 537 round 12): focus they had
    // put on the board stays there, and is not taken mid-word.
    it("leaves focus on the board when the trip goes solo under an open Chat", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      window.localStorage.setItem("assistant:tab", "chat");
      const addListener = vi.spyOn(document, "addEventListener");
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      addListener.mockRestore();
      const addDay = screen.getByRole("button", { name: "Add a day" });
      act(() => addDay.focus());

      membersMove(fixture, [fixture.members[0]!]);

      await waitFor(() => expect(within(panel).queryAllByRole("tab")).toEqual([]));
      expect(addDay.matches(":focus")).toBe(true);
    });

    // A phone's sheet never takes focus for a composer it did not open on:
    // the keyboard would rise over it (PR 442).
    it("does not focus Ask's composer in the phone's sheet when the trip goes solo under Chat", async () => {
      setViewportMatches({ "(max-width: 767px)": true });
      window.localStorage.setItem("assistant:tab", "chat");
      const addListener = vi.spyOn(document, "addEventListener");
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await userEvent.click(await screen.findByTestId("ask-tab"));
      expect(await screen.findByRole("dialog", { name: "Chat" })).toBeTruthy();
      await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      addListener.mockRestore();

      membersMove(fixture, [fixture.members[0]!]);

      const sheet = await screen.findByRole("dialog", { name: "Assistant" });
      expect(within(sheet).getByRole("textbox", { name: "Question for the assistant" }).matches(":focus")).toBe(false);
    });

    // And the switch arriving under an open Ask is no reason to move focus.
    it("leaves focus where it is when someone joins under an open Ask", async () => {
      setViewportMatches({ "(min-width: 1180px)": true });
      const addListener = vi.spyOn(document, "addEventListener");
      const fixture = tripDetailFixture();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
      await userEvent.click(screen.getByTestId("ask-pill"));
      const panel = await screen.findByRole("complementary", { name: "Assistant" });
      await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      addListener.mockRestore();
      const hide = within(panel).getByRole("button", { name: "Hide" });
      act(() => hide.focus());

      membersMove(fixture, [...fixture.members, { userId: "u-bea", role: "viewer" }]);

      expect(await within(panel).findByRole("tab", { name: "Chat" })).toBeTruthy();
      expect(hide.matches(":focus")).toBe(true);
    });

    it("opens the phone's sheet on a remembered Chat from the tab bar", async () => {
      setViewportMatches({ "(max-width: 767px)": true });
      window.localStorage.setItem("assistant:tab", "chat");
      const fixture = shared();
      server.use(...makeTripHandlers(fixture));
      renderWithTabBar(fixture.tripId);
      expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

      await userEvent.click(await screen.findByTestId("ask-tab"));
      const sheet = await screen.findByRole("dialog", { name: "Chat" });
      expect(within(sheet).getByRole("tabpanel", { name: "Chat" })).toBeTruthy();
    });

    it("opens on Ask when storage throws, and the panel's tab still switches to Chat", async () => {
      const reads = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      const writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      try {
        const fixture = shared();
        server.use(...makeTripHandlers(fixture));
        renderWithTabBar(fixture.tripId);
        expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
        const panel = await openFromTabBar();
        expect(selected(panel)).toEqual(["Ask"]);
        await userEvent.click(within(panel).getByRole("tab", { name: "Chat" }));
        expect(selected(panel)).toEqual(["Chat"]);

        await reload(fixture.tripId);
        expect(selected(await openFromTabBar())).toEqual(["Ask"]);
      } finally {
        reads.mockRestore();
        writes.mockRestore();
      }
    });
  });
});

// docs/reviews/2026-08-28-project-review.md §1.4. The AI batch is decided
// server-side against state that does not include anything still queued here,
// and `applyOutcome` clears `pending` to take its result — so drag a card and
// immediately ask, and the queued-but-unsent edit was discarded from the UI
// and the server both, with nothing said. History commands have guarded
// exactly this since M6 (`if (pending) return`); this path had no equivalent.
describe("assistant ask — unsent work blocks the ask", () => {
  it("refuses the ask, says why, and sends nothing while an edit is still unsent", async () => {
    const fixture = tripDetailFixture();
    server.use(
      // Never settles: the head stays in flight, so `pending` stays true for
      // the whole test rather than for the handful of microseconds a resolved
      // handler would give us. FIRST in the list on purpose — within one
      // `server.use` call MSW takes the earliest matching handler, so putting
      // this after the spread would silently lose to makeTripHandlers' own
      // commands handler and the ask would run with an empty queue.
      http.post("/api/trips/:tripId/commands", () => new Promise<never>(() => {})),
      ...makeTripHandlers(fixture),
    );
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    // Queue an edit that will never be confirmed.
    fireEvent.click(screen.getByRole("button", { name: "Add a day" }));
    await waitFor(() => expect(screen.getAllByTestId("day-column")).toHaveLength(1));

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "Plan my afternoon" },
    });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Finish saving your changes before asking the assistant.",
      ),
    );
    expect(askAssistantMock).not.toHaveBeenCalled();
    // The optimistic day is still on the board — the whole point of refusing.
    expect(screen.getAllByTestId("day-column")).toHaveLength(1);
  });
});

// docs/reviews/2026-08-28-m11-pr71-review.md §5: TripHeader was thoroughly
// viewer-gated and this screen never read `readOnly` at all, so everything
// below the header stayed live for a viewer. The end-to-end statement — one
// real `myRole: "viewer"` access read, one real board — that the individual
// component tests (board.test.tsx, UnscheduledRack.test.tsx,
// ActivityEditorSheet.test.tsx) each make about their own surface.
//
// The server refuses each of these commands independently (accessPolicy.ts);
// this is defence in depth and a legible read-only board, never the boundary.
// PR #269, Mitchell on the board's "Any time" shelf: "Maybe anything without a
// time is in unscheduled?", then "not sure how we should show the date
// ownership still in the unscheduled rack". The stop keeps its day in the
// trip; the rack draws it under that day, and its column points there.
describe("TripBoardScreen — a day's untimed stops", () => {
  const DAY_1 = "71111111-1111-4111-8111-111111111111";
  const DAY_2 = "72222222-2222-4222-8222-222222222222";
  const TIMED = "73333333-3333-4333-8333-333333333333";
  const UNTIMED = "74444444-4444-4444-8444-444444444444";
  const PARKED = "75555555-5555-4555-8555-555555555555";
  const LATER = "76666666-6666-4666-8666-666666666666";
  const stop = (activityId: string, title: string, timeWindow: { start: string; end: string } | null) => ({
    activityId,
    title,
    timeWindow,
    location: null,
    notes: null,
    anchors: [],
    kind: "planned" as const,
    tags: [],
    cost: null,
    bookedBy: null,
    participants: [],
    addedBy: null,
    mode: null,
    endLocation: null,
    pendingReason: null,
    flightNumber: null, booking: null,
  });
  const trip = () =>
    tripDetailFixture({
      days: [
        { dayId: DAY_1, activityIds: [TIMED], date: null, costSubtotal: 0 },
        // The untimed stop is NOT last on its day: a MoveActivity "to the end"
        // of its own day is then a real reorder the server would record, not
        // a no-op the provider drops unsent — so the test below can see one.
        { dayId: DAY_2, activityIds: [UNTIMED, LATER], date: null, costSubtotal: 0 },
      ],
      backlog: [PARKED],
      activities: {
        [TIMED]: stop(TIMED, "Fushimi Inari", { start: "09:00", end: "11:00" }),
        [UNTIMED]: stop(UNTIMED, "Nishiki market", null),
        [LATER]: stop(LATER, "Gion walk", { start: "18:00", end: "19:00" }),
        [PARKED]: stop(PARKED, "Tea ceremony", null),
      },
    });

  // M41 D6: the trip says which day a parked stop left; the card names it by
  // where that day is now, and a stop the trip names no day for gets none.
  it("names the day a parked stop left, from the trip's own record of it", async () => {
    const fixture = { ...trip(), parkedFrom: { [PARKED]: DAY_2 } };
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Unscheduled/ }));
    const parked = screen.getAllByTestId("rack-card").find((c) => c.textContent?.includes("Tea ceremony"))!;
    expect(within(parked).getByText("From Day 2")).toBeTruthy();
    const untimed = screen.getAllByTestId("rack-card").find((c) => c.textContent?.includes("Nishiki market"))!;
    expect(within(untimed).queryByText(/^From /)).toBeNull();
  });

  it("draws one in the rack under its day, after the stops with no day, and only counts it on its column", async () => {
    const fixture = trip();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const day2 = screen.getAllByTestId("day-column")[1]!;
    expect(within(day2).queryByText("Nishiki market")).toBeNull();

    // The chip opens the collapsed rack on Day 2's group.
    fireEvent.click(within(day2).getByRole("button", { name: /^1 Unscheduled on Day 2/ }));

    const rack = screen.getByTestId("unscheduled-rack");
    const toggle = within(rack).getByRole("button", { name: /^Unscheduled/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(toggle).getByText("2")).toBeTruthy();
    const group = within(rack).getByRole("group", { name: "Day 2" });
    expect(within(group).getByText("Nishiki market")).toBeTruthy();
    expect(within(rack).getAllByTestId("rack-card").map((card) => within(card).queryByText("Tea ceremony") !== null)).toEqual([
      true,
      false,
    ]);
  });

  // M39 D6: on a phone the rack is no drawer fixed over the list but a row
  // after the day the phone shows, collapsed to its count and opening where it
  // is. That it covers nothing and still takes a finger's drop is measured in
  // a browser, by e2e/m39-phone-header.spec.ts and m26-phone-plan.spec.ts.
  it("is a row after the day on a phone, collapsed to its count, that opens in place", async () => {
    setViewportMatches({ "(max-width: 767px)": true });
    const fixture = trip();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    const columns = screen.getByRole("group", { name: "Day columns" });
    const rack = await within(columns).findByTestId("unscheduled-rack");
    expect(screen.getAllByTestId("unscheduled-rack")).toHaveLength(1);
    const toggle = within(rack).getByRole("button", { name: /^Unscheduled/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(toggle).getByText("2")).toBeTruthy();
    expect(within(rack).queryAllByTestId("rack-card")).toHaveLength(0);

    fireEvent.click(toggle);
    expect(within(rack).getAllByTestId("rack-card")).toHaveLength(2);
  });

  it("stays the drawer below the board above the breakpoint", async () => {
    const fixture = trip();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    expect(screen.getAllByTestId("unscheduled-rack")).toHaveLength(1);
    expect(within(screen.getByRole("group", { name: "Day columns" })).queryByTestId("unscheduled-rack")).toBeNull();
  });

  // Mitchell, 2026-09-30 (option "B"): a leg's destination shows wherever the
  // stop does. The badge already says the mode; the area line says where.
  it("names a parked leg by both its ends", async () => {
    const fixture = trip();
    fixture.activities[PARKED] = activityFactory.build({
      activityId: PARKED,
      title: "Shinkansen",
      timeWindow: null,
      kind: "transit",
      mode: "train",
      location: locationFactory.build({ name: "Odawara Station, Odawara, Japan", city: "Odawara", area: "Odawara" }),
      endLocation: locationFactory.build({ name: "Kyoto Station, Shimogyō, Kyoto, Japan", city: "Kyoto", area: "Shimogyō" }),
    });
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const rack = screen.getByTestId("unscheduled-rack");
    fireEvent.click(within(rack).getByRole("button", { name: /^Unscheduled/ }));
    const card = within(rack).getAllByTestId("rack-card")[0]!;
    expect(within(card).getByText("Shinkansen")).toBeTruthy();
    expect(within(card).getByText("Train")).toBeTruthy();
    expect(within(card).getByText("Odawara → Kyoto")).toBeTruthy();
  });

  // M41 D4: the card is the control; its editor times, moves and removes it.
  it("opens one in its editor when its card is tapped", async () => {
    const fixture = trip();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(within(screen.getAllByTestId("day-column")[1]!).getByRole("button", { name: /^1 Unscheduled/ }));
    const group = screen.getByRole("group", { name: "Day 2" });
    await userEvent.click(within(group).getByRole("button", { name: "Edit Nishiki market" }));

    const sheet = await screen.findByRole("dialog");
    expect((within(sheet).getByLabelText("What or where") as HTMLInputElement).value).toBe("Nishiki market");
    expect((within(sheet).getByLabelText("Day") as HTMLSelectElement).value).toBe(DAY_2);
  });

  it("still shows a viewer where they are", async () => {
    const fixture = trip();
    server.use(...makeTripHandlers(fixture, { myRole: "viewer" }));
    renderScreen(fixture.tripId);

    expect(await screen.findByText("Viewer")).toBeTruthy();
    fireEvent.click(within(screen.getAllByTestId("day-column")[1]!).getByRole("button", { name: /^1 Unscheduled/ }));
    const group = screen.getByRole("group", { name: "Day 2" });
    expect(within(group).getByText("Nishiki market")).toBeTruthy();
    // …and nothing on the card that would change it.
    expect(within(group).queryByRole("button", { name: /^(Edit|Remove) Nishiki market$/ })).toBeNull();
  });
});

describe("TripBoardScreen — a viewer's board", () => {
  it("says Viewer and offers no way to change the trip", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "viewer" }));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.getByText("Viewer")).toBeTruthy();

    expect(screen.queryByTestId("one-more-day-column")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a day" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove Day / })).toBeNull();
    // A rack card opens its editor, the drawer's non-drag write path.
    fireEvent.click(screen.getByRole("button", { name: /unscheduled/i }));
    expect(within(screen.getByTestId("unscheduled-rack")).queryAllByRole("button", { name: /^Edit / })).toHaveLength(0);
  });

  it("offers all of them to an owner", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);

    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.queryByText("Viewer")).toBeNull();
    expect(screen.getByTestId("one-more-day-column")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a day" })).toBeTruthy();
  });

  // /ask itself admits a viewer and writes nothing, so this refusal is a
  // product call about who the assistant is offered to rather than a guard
  // against a batch the server would refuse (which is what it was on the
  // command path). Kept, with its copy, and reported through the rail's own
  // error surface — a control that silently does nothing is the failure mode
  // TripProvider's runDispatch comment was written about.
  it("refuses the assistant ask and says why", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "viewer" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "Plan my afternoon" },
    });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("You have view-only access to this trip."),
    );
    expect(askAssistantMock).not.toHaveBeenCalled();
  });
});

// W8 as amended (docs/specs/2026-10-03-suggester-role-design.md): `readOnly`
// means "may not write directly", so it is true for a suggester, and every
// control nobody has opted in to suggest mode stays hidden — never offered and
// then refused with a 403. Creating a notebook never opts in (spec §2.2), and
// its gate is `canEditNotebook`, not `readOnly` (W22): the notebook test below
// goes red if that rule lets a suggester in, even with `readOnly` still true.
describe("TripBoardScreen — a suggester's board", () => {
  // The surfaces that opt in through `canEditBoard`, against the one that
  // must not (W13): undo and redo are history commands, which need "editor".
  it("says Suggester, offers the stop editor from the river, and no undo or redo", async () => {
    const fixture = tripDetailFixture({ days: [{ dayId: "71111111-1111-4111-8111-111111111111", activityIds: [], date: null, costSubtotal: 0 }] });
    server.use(...makeTripHandlers(fixture, { myRole: "suggester" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    expect(screen.getByText("Suggester")).toBeTruthy();
    expect(screen.queryByText("Viewer")).toBeNull();

    // M41 D1: a stop is made on the day it lives on, with the river's gesture.
    fireEvent.doubleClick(screen.getAllByTestId("day-river")[0]!, { clientY: 44 });
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByRole("heading", { name: "Add a stop" })).toBeTruthy();
    expect(within(sheet).getByLabelText("What or where")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));

    // Open, so an absent Undo is the gate and not a closed popover.
    const history = screen.getByRole("button", { name: "History" });
    fireEvent.click(history);
    await waitFor(() => expect(history.getAttribute("aria-expanded")).toBe("true"));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Redo" })).toBeNull();
  });

  // Mitchell's production test, 2026-10-04: the tray sat in the page flow under
  // the header, so an edit further down never saw it, and the draft died on a
  // reload. It is the bottom bar now (W69), there before the first edit, and
  // the header says the count wherever the reader has scrolled to (W70).
  it("holds an edit in the bottom bar instead of sending it, and the header counts it", async () => {
    const fixture = tripDetailFixture();
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { myRole: "suggester", onCommand }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    const tray = screen.getByRole("region", { name: "Suggestion draft" });
    expect(within(tray).getByRole("button", { name: "Send suggestion" })).toHaveProperty("disabled", true);
    expect(screen.queryByText(/not sent/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add a day" }));

    expect(await within(tray).findByText("1 change not sent")).toBeTruthy();
    expect(within(tray).getByRole("button", { name: "Send suggestion" })).toHaveProperty("disabled", false);
    expect(screen.getByText("1 not sent", { exact: true })).toBeTruthy();
    expect(screen.getAllByTestId("day-column")).toHaveLength(1);
    expect(onCommand).not.toHaveBeenCalled();
  });

  // Mitchell, 2026-10-04: a suggester does not use the Unscheduled rack (W71).
  // The bar is the tray, and nothing else on the board leads into the rack: a
  // day's "Unscheduled" chip only counts, and a new stop starts on a day.
  it("has the tray where the rack was, and no way into the rack", async () => {
    const untimed = activityFactory.build({ title: "Nishiki market", timeWindow: null });
    const day = { dayId: "71111111-1111-4111-8111-111111111111", activityIds: [untimed.activityId], date: null, costSubtotal: 0 };
    const fixture = tripDetailFixture({ days: [day], activities: { [untimed.activityId]: untimed } });
    server.use(...makeTripHandlers(fixture, { myRole: "suggester" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    expect(screen.getByRole("region", { name: "Suggestion draft" })).toBeTruthy();
    expect(screen.queryByTestId("unscheduled-rack")).toBeNull();
    const column = screen.getAllByTestId("day-column")[0]!;
    expect(within(column).getByText("1 Unscheduled")).toBeTruthy();
    expect(within(column).queryByRole("button", { name: /Unscheduled/ })).toBeNull();

    fireEvent.doubleClick(screen.getAllByTestId("day-river")[0]!, { clientY: 44 });
    const sheet = await screen.findByRole("dialog");
    const dayPicker = within(sheet).getByRole("combobox", { name: "Day" }) as HTMLSelectElement;
    await waitFor(() => expect(dayPicker.value).toBe(day.dayId));
    expect(within(dayPicker).queryByRole("option", { name: "Unscheduled" })).toBeNull();
  });

  it("offers no way to create a notebook", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "suggester" }), ...makePagesHandlers([]));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Notebooks" }));
    // The menu is open and has answered, so an absent create row is the gate.
    expect(await screen.findByText("No notebooks yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New notebook" })).toBeNull();
  });

  // KI-2026-10-03-c: the assistant stays read-only for a suggester (spec
  // §2.2), but its refusal used to be the viewer's "view-only access" — to a
  // member whose badge says Suggester and whose drags land in a draft.
  it("refuses the assistant ask in a suggester's words, not a viewer's", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "suggester" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "Plan my afternoon" },
    });
    fireEvent.click(askButton());

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Suggesting doesn't include the assistant yet."),
    );
    expect(askAssistantMock).not.toHaveBeenCalled();
  });
});

// PR 902 review: an owner with no signal reads the board only, and was told they could only ever view it.
describe("TripBoardScreen — with no signal", () => {
  afterEach(() => void Object.defineProperty(navigator, "onLine", { configurable: true, value: true }));

  it("refuses the assistant ask with Reconnect to edit, not as view-only", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "Plan my afternoon" } });
    fireEvent.click(askButton());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Reconnect to edit"));
    expect(askAssistantMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Propose -> review -> approve (M9)
// ---------------------------------------------------------------------------
//
// The claim this whole block exists to hold: an assistant turn changes nothing
// until a human clicks Approve, and rejecting one leaves the trip exactly as
// it was.
describe("TripBoardScreen — approving an assistant proposal", () => {
  const NEW_ACTIVITY_ID = "77777777-7777-4777-8777-777777777777";

  function proposalFor(tripId: string, dayId: string) {
    return {
      proposalId: "p1",
      changes: [{ type: "AddActivity" as const, text: "Add “Coffee at Fuglen” to day 1" }],
      commands: [
        {
          type: "AddActivity" as const,
          tripId,
          activityId: NEW_ACTIVITY_ID,
          dayId,
          title: "Coffee at Fuglen",
        },
      ],
      inserts: [],
      skipped: [],
    };
  }

  /** The same trip with the proposed stop really on it — what the server answers with. */
  function afterApproval(fixture: ReturnType<typeof costedTripDetailFixture>) {
    const day = fixture.days[0]!;
    return {
      ...fixture,
      days: [{ ...day, activityIds: [...day.activityIds, NEW_ACTIVITY_ID] }],
      activities: {
        ...fixture.activities,
        [NEW_ACTIVITY_ID]: {
          activityId: NEW_ACTIVITY_ID,
          title: "Coffee at Fuglen",
          // Timed, so it is drawn on day 1's river: an untimed stop is drawn
          // in the (collapsed) Unscheduled rack since PR #269, where "on the
          // board" and "gone again after Undo" could not be told apart.
          timeWindow: { start: "15:00", end: "16:00" },
          location: null,
          notes: null,
          anchors: [],
          kind: "planned" as const,
          tags: [],
          cost: null,
          bookedBy: null,
          participants: [],
          addedBy: null,
          mode: null,
          endLocation: null,
          pendingReason: null,
          flightNumber: null, booking: null,
        },
      },
    };
  }

  async function askForAChange(fixture: ReturnType<typeof costedTripDetailFixture>) {
    askAssistantMock.mockImplementation(
      proposes("I've drafted 1 change. Nothing is applied yet.", proposalFor(fixture.tripId, fixture.days[0]!.dayId)),
    );
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), {
      target: { value: "add a coffee stop" },
    });
    // Deliberately the BUTTON, not Enter: the Ask control has been covered by
    // the fixed rack before, and every keyboard-driven test missed it.
    fireEvent.click(askButton());
    return screen.findByRole("group", { name: "Suggested change" });
  }

  it("renders the proposal, applies NOTHING, and offers the two buttons", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const card = await askForAChange(fixture);

    expect(card.textContent).toContain("Add “Coffee at Fuglen” to day 1");
    expect(card.textContent).toContain("Ready when you are");
    expect(applyProposalMock).not.toHaveBeenCalled();
    // The board is untouched while it sits there.
    expect(screen.queryByText("Coffee at Fuglen")).toBeNull();
    expect(within(card).getByRole("button", { name: "Make the change" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Not now" })).toBeTruthy();
  });

  it("approving commits ONE batch and the stop really lands on the board", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const card = await askForAChange(fixture);

    applyProposalMock.mockResolvedValueOnce({
      ok: true,
      value: {
        detail: afterApproval(fixture),
        history: historyFixture(fixture.tripId),
        message: "Done — added “Coffee at Fuglen” to day 1.",
        simulated: false,
      },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Make the change" }));

    // The board, not just the card: this is the assertion Ruling A is about.
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Coffee at Fuglen")).toBeTruthy());
    expect(applyProposalMock).toHaveBeenCalledTimes(1);
    const [tripIdArg, proposalArg] = applyProposalMock.mock.calls[0] as [string, { commands: unknown[] }];
    expect(tripIdArg).toBe(fixture.tripId);
    // ONE batch for the whole proposal (ADR-013) — not one call per change.
    expect(proposalArg.commands).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain(
      "Done — added “Coffee at Fuglen” to day 1.",
    );
    expect(screen.queryByRole("button", { name: "Make the change" })).toBeNull();
  });

  // M27 D17, end to end on the board: the card's Undo is the trip's own
  // `UndoLastChange`, sent through the provider, and the card's "put back"
  // is read off the history that comes BACK — not patched in on the click.
  it("undoes an applied change from its card while it is still the last one", async () => {
    const fixture = costedTripDetailFixture();
    const APPLIED = "55555555-5555-4555-8555-555555555555";
    const appliedEntry = {
      batchId: APPLIED,
      fromSeq: 3,
      toSeq: 3,
      actorId: "dev-alice",
      occurredAt: "2026-09-23T10:00:00.000Z",
      origin: { kind: "user" as const },
      description: 'Added "Coffee at Fuglen"',
      undone: false,
    };
    const sent: string[] = [];
    server.use(
      http.post("*/api/trips/:tripId/commands", async ({ request }) => {
        const command = TripCommand.parse(await request.json());
        sent.push(command.type);
        return HttpResponse.json({
          ok: true,
          tripId: fixture.tripId,
          detail: fixture,
          history: {
            tripId: fixture.tripId,
            entries: [
              { ...appliedEntry, batchId: "66666666-6666-4666-8666-666666666666", fromSeq: 4, toSeq: 4, origin: { kind: "undo", undoesBatchId: APPLIED } },
              { ...appliedEntry, undone: true },
            ],
            canUndo: false,
            canRedo: true,
          },
        });
      }),
      ...makeTripHandlers(fixture),
    );
    const card = await askForAChange(fixture);
    applyProposalMock.mockResolvedValueOnce({
      ok: true,
      value: {
        detail: afterApproval(fixture),
        history: { tripId: fixture.tripId, entries: [appliedEntry], canUndo: true, canRedo: false },
        message: "Done — added “Coffee at Fuglen” to day 1.",
        simulated: false,
      },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Make the change" }));

    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undo);

    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toBe("Put back the way it was."),
    );
    expect(sent).toEqual(["UndoLastChange"]);
  });

  // The race D17 exists for, closed where it is decided: the board still
  // shows the card's batch on top, but a collaborator's write reached the
  // server first. The Undo names its batch, the server refuses, and the card
  // says so — nothing is undone and no banner repeats it.
  it("an Undo the server refuses as stale reads 'Changed since' and undoes nothing", async () => {
    const fixture = costedTripDetailFixture();
    const APPLIED = "55555555-5555-4555-8555-555555555555";
    const appliedEntry = {
      batchId: APPLIED,
      fromSeq: 3,
      toSeq: 3,
      actorId: "dev-alice",
      occurredAt: "2026-09-23T10:00:00.000Z",
      origin: { kind: "user" as const },
      description: 'Added "Coffee at Fuglen"',
      undone: false,
    };
    const REFUSAL = "This trip has changed since. Undo it from History instead.";
    const sent: unknown[] = [];
    let collaboratorWrote = false;
    server.use(
      http.post("*/api/trips/:tripId/commands", async ({ request }) => {
        sent.push(TripCommand.parse(await request.json()));
        collaboratorWrote = true;
        return HttpResponse.json({ error: REFUSAL, code: "undo-target-changed" }, { status: 409 });
      }),
      http.get("*/api/trips/:tripId/history", () =>
        HttpResponse.json({
          history: {
            tripId: fixture.tripId,
            entries: collaboratorWrote
              ? [
                  { ...appliedEntry, batchId: "77777777-7777-4777-8777-777777777777", fromSeq: 4, toSeq: 4, actorId: "dev-bob", description: "Added Day 3" },
                  appliedEntry,
                ]
              : [],
            canUndo: collaboratorWrote,
            canRedo: false,
          },
        }),
      ),
      ...makeTripHandlers(fixture),
    );
    const card = await askForAChange(fixture);
    applyProposalMock.mockResolvedValueOnce({
      ok: true,
      value: {
        detail: afterApproval(fixture),
        history: { tripId: fixture.tripId, entries: [appliedEntry], canUndo: true, canRedo: false },
        message: "Done — added “Coffee at Fuglen” to day 1.",
        simulated: false,
      },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Make the change" }));

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));

    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain(
        "Changed since — undo it from History.",
      ),
    );
    expect(sent).toEqual([{ type: "UndoLastChange", tripId: fixture.tripId, undoesBatchId: APPLIED }]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByText(REFUSAL)).toBeNull();
  });

  // The requirement in its own test: rejection is not an operation.
  it("rejecting sends nothing and leaves the trip byte-identical", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const card = await askForAChange(fixture);
    const boardBefore = screen.getByTestId("day-column").textContent;

    fireEvent.click(within(card).getByRole("button", { name: "Not now" }));

    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toBe("Left as it is."),
    );
    expect(applyProposalMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("day-column").textContent).toBe(boardBefore);
    expect(screen.queryByText("Coffee at Fuglen")).toBeNull();
    expect(screen.queryByRole("button", { name: "Make the change" })).toBeNull();
  });

  it("a refused batch changes nothing and says why, and Approve stays available", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const card = await askForAChange(fixture);
    const boardBefore = screen.getByTestId("day-column").textContent;

    applyProposalMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 409, message: "someone else changed this trip", code: "concurrency-conflict" },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Make the change" }));

    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain("someone else changed this trip"),
    );
    // Atomic: nothing applied, so retrying is the honest affordance.
    expect(screen.getByTestId("day-column").textContent).toBe(boardBefore);
    expect(screen.getByRole("button", { name: "Make the change" })).toBeTruthy();
  });

  // IMPORTANT 2 (review round 1). The refusal below covers a `pending` queue
  // that exists BEFORE Approve is pressed. This covers the window that opens
  // after it: `approveProposal` read `pending` from a render closure, then
  // awaited a whole AI batch round-trip, then called `applyOutcome` — which
  // clears `pending` unconditionally. An edit queued during that round-trip was
  // silently discarded from the UI and the server both, which is the exact
  // failure the rail's "Finish saving your changes" refusal exists to prevent
  // (docs/reviews/2026-08-28-project-review.md §1.4).
  it("does not discard an edit queued WHILE the approval is in flight", async () => {
    const fixture = costedTripDetailFixture();
    let releaseApply: (value: unknown) => void = () => {};
    const applyLanded = new Promise((resolve) => {
      releaseApply = resolve;
    });
    server.use(
      // Never resolves, so the day the user adds mid-approval stays queued for
      // the whole test — the strongest form of "still pending".
      http.post("*/api/trips/:tripId/commands", () => new Promise(() => {})),
      ...makeTripHandlers(fixture),
    );
    const card = await askForAChange(fixture);

    // Approve, and hold the response open.
    applyProposalMock.mockImplementationOnce(async () => {
      await applyLanded;
      return {
        ok: true,
        value: {
          detail: afterApproval(fixture),
          history: historyFixture(fixture.tripId),
          message: "Done — added “Coffee at Fuglen” to day 1.",
          simulated: false,
        },
      };
    });
    fireEvent.click(within(card).getByRole("button", { name: "Make the change" }));
    await waitFor(() => expect(applyProposalMock).toHaveBeenCalledTimes(1));

    // …and queue an edit while it is in the air.
    fireEvent.click(screen.getByRole("button", { name: "Add a day" }));
    await waitFor(() => expect(screen.getAllByTestId("day-column")).toHaveLength(2));

    releaseApply(undefined);

    // Wait on the state BOTH branches reach, so the two assertions below are
    // each load-bearing rather than one of them short-circuiting the other.
    await waitFor(() => expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain("✓ Done"));

    // The queued day is STILL THERE. Before the fix, `applyOutcome` took the
    // server's outcome whole and this column vanished — the data loss.
    expect(screen.getAllByTestId("day-column")).toHaveLength(2);
    // …and the user is told why the approved stop is not on the board yet,
    // rather than watching a receipt describe something they cannot see.
    expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain(
      "It will appear on your board once your other unsaved changes have saved.",
    );
  });

  // `applyOutcome`'s stated precondition: apply an outcome only when `pending`
  // is empty, or the queued units are discarded from the UI and the server
  // both. The ask is already refused while pending; approving is a SECOND
  // moment, later, when a drag may have queued something since.
  it("blocks approving while unsent edits are still queued, and says why", async () => {
    const fixture = costedTripDetailFixture();
    server.use(
      // FIRST, so it wins over makeTripHandlers' own POST /commands: MSW takes
      // the first matching handler, and a command that actually resolves
      // closes the `pending` window this test is about in a millisecond.
      http.post("*/api/trips/:tripId/commands", () => new Promise(() => {})),
      ...makeTripHandlers(fixture),
    );
    await askForAChange(fixture);

    fireEvent.click(screen.getByRole("button", { name: "Add a day" }));

    // Re-queried, not captured: the optimistic add re-renders the whole board.
    // Both assertions inside the same `waitFor`, so a transient `pending`
    // window cannot satisfy one and then close before the other.
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Make the change" }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByRole("group", { name: "Suggested change" }).textContent).toContain(
        "Finish saving your changes before applying this.",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Make the change" }));
    expect(applyProposalMock).not.toHaveBeenCalled();
  });
});

// CodeRabbit, PR #78: M11 link 3's commit claimed the trip surface but gated
// only the Board lens, so a viewer switching to Timeline got a per-day "Add
// stop", the dashed add row, and the overlap warning's own fix and dismiss —
// the last two dispatching UpdateActivity and DismissConflict through
// ScheduleLens's `onCommand` seam. The end-to-end statement, with one real
// `myRole: "viewer"` access read, that TimelineLens.test.tsx and
// OverlapWarning.test.tsx each make about their own surface.
//
// What a viewer must STILL get is asserted first, and deliberately: the
// schedule, its days, its stops and its overlap warnings are information about
// the trip. This withholds controls, never information.
describe("TripBoardScreen — a viewer's Schedule lens", () => {
  // The plan's worked overlap example, so the warning and both of its controls
  // are on screen for an editor and can be asserted absent for a viewer. Real
  // uuids, unlike the lens's own unit fixtures: these go over MSW, and
  // makeTripHandlers validates the payload against the TripDetail contract.
  const DAY = "11111111-1111-4111-8111-111111111111";
  const EARLIER = "22222222-2222-4222-8222-222222222222";
  const LATER = "33333333-3333-4333-8333-333333333333";

  function overlappingFixture() {
    return tripDetailFixture({
      startDate: "2027-06-01",
      days: [{ dayId: DAY, activityIds: [EARLIER, LATER], date: "2027-06-01", costSubtotal: 0 }],
      activities: {
        [EARLIER]: { activityId: EARLIER, title: "Nezu Museum", timeWindow: { start: "10:30", end: "13:00" }, location: null, notes: null, anchors: [], kind: "planned" as const, tags: [], cost: null , bookedBy: null, participants: [], addedBy: null, mode: null, endLocation: null, pendingReason: null, flightNumber: null, booking: null},
        [LATER]: { activityId: LATER, title: "Lunch at Kagari", timeWindow: { start: "12:30", end: "14:00" }, location: null, notes: null, anchors: [], kind: "planned" as const, tags: [], cost: null , bookedBy: null, participants: [], addedBy: null, mode: null, endLocation: null, pendingReason: null, flightNumber: null, booking: null},
      },
      conflicts: [
        {
          id: `time-overlap:${DAY}:${EARLIER}:${LATER}`,
          kind: "time-overlap",
          severity: "warn",
          subjects: [EARLIER, LATER],
          description: '"Nezu Museum" and "Lunch at Kagari" overlap in time on the same day.',
          resolutions: ["Change one activity's time window"],
        },
      ],
    });
  }

  // **These two moved from Timeline to Plan when SPEC §24 deleted Timeline**,
  // and the property they assert is the one worth carrying: SPEC §27's
  // *"nothing renders disabled"* — a viewer does not get greyed-out controls,
  // the command-raising affordances are simply ABSENT — asserted in BOTH
  // directions, so "absent" cannot pass by the affordance never existing.
  //
  // What the reader still gets is the half that is not a command: the stops,
  // and the overlap warning itself. An overlap is part of the plan they came to
  // look at; dismissing one is a decision, so only that half goes.
  it("shows the plan and its overlap warning to a viewer, and offers no way to change either", async () => {
    const fixture = overlappingFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "viewer" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");

    const day = await screen.findByTestId("day-column");
    expect(within(day).getByText("Nezu Museum")).toBeTruthy();
    expect(within(day).getByText("Lunch at Kagari")).toBeTruthy();
    // The river says it in the block itself (M29 part 2): OVERLAP on both
    // halves, and the other stop in what a screen reader hears.
    expect(within(day).getAllByText("Overlap")).toHaveLength(2);
    expect(within(day).getByText(/^Lunch at Kagari, .*, overlaps Nezu Museum$/)).toBeTruthy();

    expect(within(day).queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(within(day).queryByRole("button", { name: "Dismiss overlap warning" })).toBeNull();
    // The trailing "One more day?" column is Plan's AddDay affordance, and it
    // gates itself off the same context read — asserted here because it is the
    // fourth command-raising control on this surface.
    expect(screen.queryByTestId("one-more-day-column")).toBeNull();
  });

  // W3: dismissing a warning cannot be suggested, so a suggester gets the
  // edits and not the dismissals — in the river or in the banner.
  it("offers a suggester the edits, and no way to dismiss a warning", async () => {
    const fixture = overlappingFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "suggester" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");

    const day = await screen.findByTestId("day-column");
    expect(within(day).getAllByRole("button", { name: /^Remove / }).length).toBeGreaterThan(0);
    expect(screen.getByTestId("one-more-day-column")).toBeTruthy();
    expect(within(day).queryByRole("button", { name: "Dismiss overlap warning" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Dismiss: / })).toBeNull();
  });

  it("offers every one of them to an owner", async () => {
    const fixture = overlappingFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Plan");

    const day = await screen.findByTestId("day-column");
    // `getAll`, because a day column carries a Remove for the DAY and one per
    // card. The property is that an owner gets them at all — the viewer case
    // above asserts the absence, which is the half that can rot.
    expect(within(day).getAllByRole("button", { name: /^Remove / }).length).toBeGreaterThan(0);
    expect(within(day).getByRole("button", { name: "Dismiss overlap warning" })).toBeTruthy();
    expect(screen.getByTestId("one-more-day-column")).toBeTruthy();
  });
});

// The Map lens's gate is one prop wide, and it is the prop — not the lens —
// that this file can lose without any other test noticing.
describe("TripBoardScreen — a viewer's Map lens", () => {
  it("hands the Map lens the same readOnly the Board and Schedule lenses get", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture, { myRole: "viewer" }));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Map");

    await waitFor(() =>
      expect(mapLensProps).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true })),
    );
    expect(mapLensProps).not.toHaveBeenCalledWith(expect.objectContaining({ readOnly: false }));
  });

  it("leaves it false for an owner, so double-click-to-create stays", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    navigateToView("Map");

    await waitFor(() => expect(mapLensProps).toHaveBeenCalled());
    expect(mapLensProps).not.toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
  });
});

// Mitchell, PR #269 preview: "i cant add a stop, it just closes with no
// message". He was on a trip deleted a moment earlier in another flow; every
// command on a deleted trip is refused locally, and the sheet closed anyway,
// with the reason on a line under the header. The sheet now stays open with
// what was typed, and says why, and nothing is sent.
describe("the add-a-stop sheet on a refused change", () => {
  it("stays open with the reason when the trip refuses the stop, and sends nothing", async () => {
    const fixture = tripDetailFixture({ status: "deleted" });
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));
    renderScreen(fixture.tripId);
    await screen.findByRole("heading", { name: fixture.name });

    // A trip with no days: a parked stop, from the drawer (M41 D1).
    fireEvent.click(screen.getByRole("button", { name: /^Unscheduled/ }));
    fireEvent.doubleClick(screen.getByTestId("rack-cards"));
    await screen.findByRole("heading", { name: "Add a stop" });
    await userEvent.type(screen.getByLabelText("What or where"), "Gelato{enter}");

    const refused = await screen.findByTestId("activity-save-refused");
    expect(refused.textContent).toBe("This trip has been deleted. Nothing was saved.");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText("What or where") as HTMLInputElement).value).toBe("Gelato");
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("closes once the stop is accepted, with no refusal shown", async () => {
    // A day there to be wrongly prefilled: the drawer's stop must not take it.
    const fixture = tripDetailFixture({ days: [{ dayId: "71111111-1111-4111-8111-111111111111", activityIds: [], date: null, costSubtotal: 0 }] });
    const onCommand = vi.fn<(command: TripCommand) => void>();
    server.use(...makeTripHandlers(fixture, { onCommand }));
    renderScreen(fixture.tripId);
    await screen.findByRole("heading", { name: fixture.name });

    // A trip with no days: a parked stop, from the drawer (M41 D1).
    fireEvent.click(screen.getByRole("button", { name: /^Unscheduled/ }));
    fireEvent.doubleClick(screen.getByTestId("rack-cards"));
    await screen.findByRole("heading", { name: "Add a stop" });
    await userEvent.type(screen.getByLabelText("What or where"), "Gelato{enter}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("activity-save-refused")).toBeNull();
    await waitFor(() => expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "AddActivity", title: "Gelato" })));
    // The gate's capability (M41 D1): with no header button, the drawer's
    // double-click still makes a stop that belongs to no day.
    const added = onCommand.mock.calls.map(([c]) => c).find((c) => c.type === "AddActivity");
    expect(added && "dayId" in added ? added.dayId : undefined).toBeUndefined();
  });
});

// ADR-068 §2, on the real screen: what the trip registers for ⌘K runs the
// page's own controls' functions. Each case does the thing both ways and
// compares, so a command that re-implemented its action, or a control that
// stopped using the shared one, fails here. The palette's own behaviour is
// `CommandPalette.test.tsx`; this reads the registry it lists from.
describe("⌘K runs the trip page's own actions", () => {
  function renderWithPalette(tripId: string) {
    let commands: readonly PaletteCommand[] = [];
    let ask: ReturnType<typeof usePhoneAsk> = null;
    function PaletteSpy() {
      commands = usePaletteCommands();
      ask = usePhoneAsk();
      return null;
    }
    render(
      <TripProvider tripId={tripId}>
        <FocusProvider>
          <EditorHost>
            <LensRouter>
              <TripBoardScreen tripId={tripId} />
              <PaletteSpy />
            </LensRouter>
          </EditorHost>
        </FocusProvider>
      </TripProvider>,
    );
    return {
      run: (id: string) => {
        const command = commands.find((c) => c.id === id);
        if (command === undefined) throw new Error(`no palette command "${id}" in ${commands.map((c) => c.id).join(", ")}`);
        act(() => command.run());
      },
      openAssistant: () => act(() => ask?.onOpen()),
      askAssistant: (text: string) => act(() => ask?.onAsk?.(text)),
      offered: () => ask,
      ids: () => commands.map((c) => c.id),
    };
  }

  // M45 D6: ⌘K's *Ask: <text>* works inside a trip, not only on Home (PR 426
  // review, finding 6: nothing failed without the board's offer). And the
  // board drops the hand-off once its rail takes it (finding 3): the rail
  // remounts on Hide and Show, as it does when the header skeleton comes
  // back, and must not ask the same words again. jsdom's `matchMedia` fires
  // no change, so Hide and Show is the remount this can drive.
  it("hands ⌘K's Ask: text to its rail, which asks it once", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    askAssistantMock.mockImplementation(answers("Day 2 is the busiest."));
    const page = renderWithPalette(fixture.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();

    page.askAssistant("which day is busiest?");
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(1));
    expect(askCall(0).messages.at(-1)!.parts[0]!.text).toBe("which day is busiest?");
    expect(await within(assistantPanel()).findByText("Day 2 is the busiest.")).toBeTruthy();

    fireEvent.click(within(assistantPanel()).getByRole("button", { name: "Hide" }));
    fireEvent.click(screen.getByTestId("ask-pill"));
    expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
    expect(askAssistantMock).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "and the quietest?" } });
    fireEvent.click(askButton());
    await waitFor(() => expect(askAssistantMock).toHaveBeenCalledTimes(2));
    expect(askCall(1).messages.at(-1)!.parts[0]!.text).toBe("and the quietest?");
  });

  // The one line that keeps a notebook's *Trip chat* from opening a chat on a
  // trip with nobody to chat with (M52 decision 15): the board offers its chat
  // only with `hasChat`, and says the trip is solo, so the widget says how to
  // get one (Mitchell, PR 537 walk). And ⌘K's *Open chat* with it: a solo trip
  // has no chat anywhere (Mitchell on PR 537).
  it("offers no chat, to ⌘K or a notebook, on a trip you are alone on, and says it is solo", async () => {
    const solo = tripDetailFixture();
    server.use(...makeTripHandlers(solo));
    const page = renderWithPalette(solo.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    await waitFor(() => expect(page.offered()?.onOpen).toBeDefined());
    await waitFor(() => expect(page.ids()).toContain("view:Plan"));
    expect(page.ids()).not.toContain("chat");
    expect(page.offered()?.chat).toBeUndefined();
    expect(page.offered()?.soloTrip).toBe(true);
  });

  it("offers its chat, to ⌘K and a notebook, on a shared trip", async () => {
    const shared = tripDetailFixture({ members: [{ userId: "dev-alice", role: "owner" }, { userId: "u-bea", role: "viewer" }] });
    server.use(...makeChatHandlers({ viewerId: "dev-alice", messages: [] }).handlers, ...makeTripHandlers(shared));
    const page = renderWithPalette(shared.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    await waitFor(() => expect(page.offered()?.chat).toBeDefined());
    expect(page.ids()).toContain("chat");
  });

  // The chat's first read still out: a notebook's *Trip chat* holds its place
  // rather than drawing an empty card that grows (PR 537 round 18). A failed
  // read ends the wait, so the card is never a skeleton for good.
  it("offers its chat as pending until the chat's first read answers, and not after it fails", async () => {
    const shared = tripDetailFixture({ members: [{ userId: "dev-alice", role: "owner" }, { userId: "u-bea", role: "viewer" }] });
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    server.use(
      http.get("/api/trips/:tripId/chat", async () => {
        await answered;
        return HttpResponse.json({ error: "internal" }, { status: 500 });
      }),
      ...makeTripHandlers(shared),
    );
    const page = renderWithPalette(shared.tripId);
    expect(await screen.findByRole("heading", { name: "Rome 2027" })).toBeTruthy();
    await waitFor(() => expect(page.offered()?.chat?.pending).toBe(true));

    answer();
    await waitFor(() => expect(page.offered()?.chat?.pending).toBeUndefined());
    expect(page.offered()?.chat?.messages).toBeNull();
  });

  // Every batch posted, as one list of commands each. Registered after the
  // trip's handlers, so it comes first (`server.use` prepends) and hands each
  // request on to them.
  function spyOnBatches() {
    const batches: unknown[][] = [];
    server.use(
      http.post("/api/trips/:tripId/commands/batch", async ({ request }) => {
        const body = (await request.clone().json()) as { commands?: unknown[]; units?: { commands: unknown[] }[] };
        batches.push(body.units ? body.units.flatMap((u) => u.commands) : (body.commands ?? []));
        return undefined;
      }),
    );
    return batches;
  }

  it("goes to a lens by the URL the lens's tab goes by", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    fireEvent.click(screen.getByRole("tab", { name: "Calendar" }));
    const byTab = replaceSpy.mock.calls.at(-1);
    navigateToView("Plan");
    replaceSpy.mockClear();

    run("view:Calendar");
    expect(replaceSpy.mock.calls.at(-1)).toEqual(byTab);
  });

  // KI-2026-10-19-a: closing a sheet opened by a `?settings=` link drops the
  // param from the address bar, and Next's router has to hear about it, or the
  // next tab switch builds its URL from the stale params and writes it back.
  // The page's history state carries Next's `__NA`, as it always does on an
  // app-router page; a write that passes it on is one Next does not sync.
  it("forgets a ?settings= link once the sheet closes, so a tab switch does not bring it back", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture), http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "dev-alice" } })));
    window.history.replaceState({ __NA: true }, "", "/trips/x?view=Plan&settings=people");
    search = new URLSearchParams("view=Plan&settings=people");
    try {
      renderScreen(fixture.tripId);
      await screen.findByRole("dialog", { name: /trip settings/i });
      await userEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /trip settings/i })).toBeNull());

      fireEvent.click(screen.getByRole("tab", { name: "Map" }));
      expect(replaceSpy.mock.calls.at(-1)?.[0]).toBe("/trips/x?view=Map");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("opens Trip settings, as the trip's title does", async () => {
    const fixture = tripDetailFixture();
    // The sheet asks who is reading (`useSessionUser`).
    server.use(...makeTripHandlers(fixture), http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "dev-alice" } })));
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    run("settings");
    expect(await screen.findByRole("dialog", { name: /trip settings/i })).toBeTruthy();
  });

  it("undoes through the History control's own UndoLastChange", async () => {
    const fixture = tripDetailFixture();
    const sent: string[] = [];
    server.use(
      ...makeTripHandlers(fixture, {
        history: { tripId: fixture.tripId, entries: [], canUndo: true, canRedo: false },
        onCommand: (command) => sent.push(command.type),
      }),
    );
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    await waitFor(() => run("undo"));
    await waitFor(() => expect(sent).toEqual(["UndoLastChange"]));
  });

  it("opens the assistant by the opener the header's Ask uses", async () => {
    setViewportMatches({ "(min-width: 1180px)": true });
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const { openAssistant } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();

    openAssistant();
    expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
  });

  it("opens New stop on the selected day, as a paste onto it does", async () => {
    const fixture = tripDetailFixture({
      days: [{ dayId: "9f1c2b7e-5d3a-4c8b-9e2f-7a6d4b1c8e35", activityIds: [], date: null, costSubtotal: 0 }],
      activities: {},
    });
    server.use(...makeTripHandlers(fixture));
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    const column = screen.getAllByTestId("day-column")[0]!;
    await userEvent.click(within(column).getByRole("button", { name: /^Day 1/ }));

    run("new-stop");
    const sheet = await screen.findByRole("dialog", { name: "Add a stop" });
    expect((within(sheet).getByLabelText("Day") as HTMLSelectElement).value).toBe(fixture.days[0]!.dayId);
  });

  // PR 395 review: a day's stops moved only by Plan's day-header drag. The
  // command is that drag's `moveDay`, so it sends what the drag sends: the
  // day's stops through `moveCommands`, as ONE batch (one History entry). It
  // replaces the Calendar city cards' commands (ADR-069 §4), so it is offered
  // for every day with stops, not only the selected one.
  it("moves a day's stops to another day as one batch, as the day header's drag does", async () => {
    const costed = costedTripDetailFixture();
    const day2 = "9f1c2b7e-5d3a-4c8b-9e2f-7a6d4b1c8e35";
    const fixture = { ...costed, days: [...costed.days, { dayId: day2, activityIds: [], date: "2027-06-02", costSubtotal: 0 }] };
    server.use(...makeTripHandlers(fixture));
    const batches = spyOnBatches();
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    run(`move:day:${fixture.days[0]!.dayId}:${day2}`);
    await waitFor(() => expect(batches).toEqual([moveCommands(fixture, fixture.days[0]!.activityIds, day2)]));
    expect(batches[0]).toHaveLength(2);
  });

  it("moves a day's stops to a new day after the last, the day and the moves in one batch", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const batches = spyOnBatches();
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    run(`move:day:${fixture.days[0]!.dayId}:new`);
    await waitFor(() => expect(batches).toHaveLength(1));
    const [addDay, ...moves] = batches[0] as TripCommand[];
    expect(addDay).toMatchObject({ type: "AddDay", tripId: fixture.tripId });
    const newDayId = addDay?.type === "AddDay" ? addDay.dayId : "";
    expect(moves).toEqual(moveCommands(fixture, fixture.days[0]!.activityIds, newDayId, { newDayIds: [newDayId] }).slice(1));
  });

  // ADR-068 §1, for the inline actions lifted into named functions: the
  // board's own ✕s and *One more day* and the palette send the same command.
  it("adds and removes days and stops by the board's own controls' functions", async () => {
    const fixture = costedTripDetailFixture();
    const dayId = fixture.days[0]!.dayId;
    const forum = fixture.days[0]!.activityIds[1]!;
    // What one render of the trip sends when `act` runs: a fresh trip each
    // time, since the first removal takes the thing off the board.
    const sentBy = async (act: (palette: ReturnType<typeof renderWithPalette>) => void) => {
      const sent: TripCommand[] = [];
      server.use(...makeTripHandlers(fixture, { onCommand: (command) => sent.push(command) }));
      const palette = renderWithPalette(fixture.tripId);
      await screen.findByRole("heading", { name: "Rome 2027" });
      act(palette);
      await waitFor(() => expect(sent).toHaveLength(1));
      cleanup();
      // A new day's id is the one thing that differs between two runs.
      return sent.map((command) => (command.type === "AddDay" ? { ...command, dayId: "new" } : command));
    };
    const pairs: [() => void, string][] = [
      [() => fireEvent.click(screen.getByRole("button", { name: "Remove Roman Forum" })), `remove:stop:${forum}`],
      [() => fireEvent.click(screen.getByRole("button", { name: /^Remove Day 1/ })), `remove:day:${dayId}`],
      [() => fireEvent.click(screen.getByRole("button", { name: "Add a day" })), "add-day"],
    ];
    const types: string[] = [];
    for (const [click, id] of pairs) {
      const byControl = await sentBy(click);
      expect(await sentBy(({ run }) => run(id))).toEqual(byControl);
      types.push(...byControl.map((c) => c.type));
    }
    expect(types).toEqual(["RemoveActivity", "RemoveDay", "AddDay"]);
  });

  it("moves a stop to another day or the rack by the board's moveActivity, as a drop at the end of it does", async () => {
    const costed = costedTripDetailFixture();
    const day2 = "9f1c2b7e-5d3a-4c8b-9e2f-7a6d4b1c8e35";
    const fixture = { ...costed, days: [...costed.days, { dayId: day2, activityIds: [], date: "2027-06-02", costSubtotal: 0 }] };
    const sent: TripCommand[] = [];
    server.use(...makeTripHandlers(fixture, { onCommand: (command) => sent.push(command) }));
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    const forum = fixture.days[0]!.activityIds[1]!;

    run(`move:stop:${forum}:${day2}`);
    await waitFor(() => expect(sent).toEqual(moveCommands(fixture, [forum], day2, { position: 0 })));
  });

  // ADR-069 §4: Go to › Stop switches to Plan, selects the stop's day and
  // focuses its block, as a click on its card would leave focus.
  it("goes to a stop: Plan, its day selected, its block focused", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const { run } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    act(() => navigateToView("Calendar"));
    const forum = fixture.days[0]!.activityIds[1]!;

    run(`go:stop:${forum}`);
    await waitFor(() => expect(replaceSpy.mock.calls.at(-1)?.[0]).toMatch(/view=Plan/));
    act(() => navigateToView("Plan"));
    // `:focus` asked of what a query found (no jest-dom here; SnapshotList.test.tsx).
    await waitFor(() => expect(within(screen.getByTestId(`activity-card-${forum}`)).getByRole("button", { name: /^Edit / }).matches(":focus")).toBe(true));
    const column = screen.getAllByTestId("day-column")[0]!;
    expect(within(column).getByRole("button", { name: /^Day 1/ }).getAttribute("aria-pressed")).toBe("true");
  });

  // M46 D3: a chat chip goes where *Go to › Stop* goes, through what the
  // board registers, and the board offers its own trip's days and stops.
  it("offers chat this trip's days and stops, and a chip's focus goes to the stop", async () => {
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    // Cast, so `board` is not narrowed to the null it starts as.
    let board = null as ReturnType<typeof useBoardFocus>;
    function BoardSpy() {
      board = useBoardFocus();
      return null;
    }
    renderWithPalette(fixture.tripId);
    render(<BoardSpy />);
    await screen.findByRole("heading", { name: "Rome 2027" });
    act(() => navigateToView("Calendar"));
    const forum = fixture.days[0]!.activityIds[1]!;

    expect(board?.days.map((d) => d.dayId)).toEqual(fixture.days.map((d) => d.dayId));
    act(() => board!.focusActivity(forum));
    await waitFor(() => expect(replaceSpy.mock.calls.at(-1)?.[0]).toMatch(/view=Plan/));
    act(() => navigateToView("Plan"));
    await waitFor(() => expect(within(screen.getByTestId(`activity-card-${forum}`)).getByRole("button", { name: /^Edit / }).matches(":focus")).toBe(true));
  });

  // PR 439 review: where Chat is a sheet, a chip puts it away, and the sheet's
  // close hands focus back to its opener a tick later. The stop must keep it.
  it("leaves a chip's stop focused once the sheet it was in has closed", async () => {
    setViewportMatches({ "(min-width: 768px) and (max-width: 1099px)": true });
    const fixture = costedTripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    let board = null as ReturnType<typeof useBoardFocus>;
    function BoardSpy() {
      board = useBoardFocus();
      return null;
    }
    renderWithPalette(fixture.tripId);
    render(<BoardSpy />);
    await screen.findByRole("heading", { name: "Rome 2027" });
    await userEvent.click(screen.getByTestId("ask-pill"));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    const forum = fixture.days[0]!.activityIds[1]!;

    act(() => board!.focusActivity(forum));
    // Past the sheet's own restore, which Radix runs on a zero timeout.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(screen.getByTestId(`activity-card-${forum}`)).getByRole("button", { name: /^Edit / }).matches(":focus")).toBe(true);
  });

  // M46 D3's preview walk: `/trips/<id>?view=Plan&stop=<id>` lands on the stop.
  it("arrives on a stop named by ?stop=: its day selected, its block focused", async () => {
    const fixture = costedTripDetailFixture();
    const forum = fixture.days[0]!.activityIds[1]!;
    search = new URLSearchParams(`view=Plan&stop=${forum}`);
    server.use(...makeTripHandlers(fixture));
    renderScreen(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    await waitFor(() => expect(within(screen.getByTestId(`activity-card-${forum}`)).getByRole("button", { name: /^Edit / }).matches(":focus")).toBe(true));
    const column = screen.getAllByTestId("day-column")[0]!;
    expect(within(column).getByRole("button", { name: /^Day 1/ }).getAttribute("aria-pressed")).toBe("true");
  });

  // PR 398 review: while a past version is previewed, `inert` on the board is
  // the only guard against a real command built from the preview's state, and
  // ⌘K needs no click. Every Add, Edit, Move and Remove goes; Go to stays.
  it("offers nothing that changes the trip while a past version is previewed", async () => {
    const costed = costedTripDetailFixture();
    const day2 = "9f1c2b7e-5d3a-4c8b-9e2f-7a6d4b1c8e35";
    const fixture = { ...costed, days: [...costed.days, { dayId: day2, activityIds: [], date: "2027-06-02", costSubtotal: 0 }] };
    server.use(...makeTripHandlers(fixture, { history: historyFixture(fixture.tripId), detailAt: { 2: fixture } }));
    const { ids } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    const column = screen.getAllByTestId("day-column")[0]!;
    await userEvent.click(within(column).getByRole("button", { name: /^Day 1/ }));
    const changes = (all: readonly string[]) => all.filter((id) => id === "new-stop" || id === "add-day" || /^(edit|move|remove):/.test(id));
    expect(changes(ids())).toContain("new-stop");
    expect(changes(ids())).toContain(`move:day:${fixture.days[0]!.dayId}:${day2}`);
    expect(changes(ids())).toContain(`remove:day:${fixture.days[0]!.dayId}`);

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: /Undid: Added "Colosseum" to the backlog/ }));
    await screen.findByText("Viewing version 2 (read-only)");
    expect(ids()).toContain("view:Calendar");
    expect(ids()).toContain(`go:day:${fixture.days[0]!.dayId}`);
    // Waited for: the registry is written in an effect, after the header has
    // painted the version it shows.
    await waitFor(() => expect(changes(ids())).toEqual([]));
  });

  // M45 D4: *Go to › Notebook* goes where the Notebooks menu's row links.
  it("goes to a notebook where the Notebooks menu's row goes", async () => {
    const fixture = tripDetailFixture();
    const notebook = pageFixture({ tripId: fixture.tripId, title: "Packing" });
    server.use(...makePagesHandlers([notebook]), ...makeTripHandlers(fixture));
    const { run, ids } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    fireEvent.click(screen.getByRole("button", { name: "Notebooks" }));
    const row = await screen.findByRole("link", { name: /^Packing/ });
    await waitFor(() => expect(ids()).toContain(`go:notebook:${notebook.id}`));
    run(`go:notebook:${notebook.id}`);
    expect(pushSpy).toHaveBeenLastCalledWith(row.getAttribute("href"));
  });

  // PR 422 review: the board stays mounted while a co-traveller deletes one
  // notebook and adds another, so ⌘K must re-read on the poll's news, as the
  // Notebooks menu and Overview do, or it offers a page that no longer exists.
  it("re-reads its notebooks when a co-traveller changes the trip", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const fixture = tripDetailFixture({
      members: [
        { userId: "dev-alice", role: "owner" },
        { userId: "dev-bob", role: "editor" },
      ],
    });
    const deleted = pageFixture({ tripId: fixture.tripId, title: "Packing" });
    const added = pageFixture({ id: "0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e", tripId: fixture.tripId, title: "Food" });
    server.use(...makePagesHandlers([deleted]), ...makeTripHandlers(fixture));
    const { ids } = renderWithPalette(fixture.tripId);
    await waitFor(() => expect(ids()).toContain(`go:notebook:${deleted.id}`));
    // KI-2026-09-22-e: a rendered trip is not yet an armed poll.
    await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
    addListener.mockRestore();

    server.use(
      ...makePagesHandlers([added]),
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 1, events: [], resync: false })),
    );
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => expect(ids()).toContain(`go:notebook:${added.id}`));
    expect(ids()).not.toContain(`go:notebook:${deleted.id}`);
  });

  // PR 422 review: a re-read that fails keeps the list it had. Emptied, the
  // assistant's run-by-id of a notebook that exists would do nothing.
  it("keeps its notebooks when a co-traveller's change is followed by a failed re-read", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const fixture = tripDetailFixture({
      members: [
        { userId: "dev-alice", role: "owner" },
        { userId: "dev-bob", role: "editor" },
      ],
    });
    const notebook = pageFixture({ tripId: fixture.tripId, title: "Packing" });
    server.use(...makePagesHandlers([notebook]), ...makeTripHandlers(fixture));
    const { ids } = renderWithPalette(fixture.tripId);
    await waitFor(() => expect(ids()).toContain(`go:notebook:${notebook.id}`));
    await waitFor(() => expect(addListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
    addListener.mockRestore();

    let reread = false;
    server.use(
      http.get("/api/trips/:tripId/pages", () => {
        reread = true;
        return HttpResponse.json({ error: { code: "internal", message: "down" } }, { status: 500 });
      }),
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 1, events: [], resync: false })),
    );
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => expect(reread).toBe(true));
    // A macrotask settles the failed read and the registry write after it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(ids()).toContain(`go:notebook:${notebook.id}`);
  });

  // PR 398 review: a create sheet keeps its draft, so New stop over an open
  // editor would drop its prefill (and focus would go back into the sheet);
  // an edit sheet holds a stop a move or removal would change under it.
  it("offers nothing that changes the trip while the editor is open", async () => {
    const fixture = tripDetailFixture();
    server.use(...makeTripHandlers(fixture));
    const { run, ids } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });

    run("new-stop");
    await screen.findByRole("dialog", { name: "Add a stop" });
    expect(ids().filter((id) => id === "new-stop" || id === "add-day" || /^(edit|move|remove):/.test(id))).toEqual([]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a stop" })).toBeNull());
    expect(ids()).toContain("new-stop");
    expect(ids()).toContain("add-day");
  });

  // PR 424 review: leaving the board unmounts the stop editor and its typed
  // fields, so a reply that lands while it is open does not open a notebook.
  it("does not leave for a notebook the assistant named while a stop is open for editing", async () => {
    const fixture = tripDetailFixture();
    const notebook = pageFixture({ tripId: fixture.tripId, title: "Packing" });
    server.use(...makePagesHandlers([notebook]), ...makeTripHandlers(fixture));
    let reply = () => {};
    const replied = new Promise<void>((resolve) => (reply = resolve));
    askAssistantMock.mockImplementation(async (...args: AskArgs) => {
      await replied;
      args[2]!({ type: "text", delta: "Opening Packing." });
      args[2]!({ type: "palette", commands: [{ id: `go:notebook:${notebook.id}`, needsApproval: false }] });
      return { ok: true as const, value: { text: "Opening Packing." } };
    });
    pushSpy.mockClear();
    const { run, ids } = renderWithPalette(fixture.tripId);
    await screen.findByRole("heading", { name: "Rome 2027" });
    await waitFor(() => expect(ids()).toContain(`go:notebook:${notebook.id}`));

    fireEvent.click(screen.getByTestId("ask-pill"));
    fireEvent.change(screen.getByPlaceholderText(/ask about this (?:day|trip)/i), { target: { value: "open my packing notebook" } });
    fireEvent.click(askButton());
    run("new-stop");
    await screen.findByRole("dialog", { name: "Add a stop" });
    await act(async () => reply());

    // The modal sheet hides the rail from the accessibility tree.
    const log = screen.getByRole("log", { name: "Conversation", hidden: true });
    await waitFor(() => expect(log.textContent).toContain("I didn't open that notebook, because you have a stop open for editing."));
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add a stop" })).toBeTruthy();
  });
});

// PR 486 e2e: with the trip sent from the server, the board's HTML arrives
// before its code. Until hydration its controls answer nothing, and a phone's
// lens would be drawn in its desktop form (`useIsPhone` is `false` there). So
// the server's board is `inert` and its lens is the view's skeleton; at
// hydration the lens mounts from the seeded cache, with no request, and the
// column comes alive.
describe("TripBoardScreen — the server's first data before and after hydration", () => {
  const seededTree = (first: ReturnType<typeof tripFirstDataFixture>) => (
    <TripProvider tripId={first.trip.trip.tripId} initial={first}>
      <FocusProvider>
        <EditorHost>
          <LensRouter>
            <TripBoardScreen tripId={first.trip.trip.tripId} />
          </LensRouter>
        </EditorHost>
      </FocusProvider>
    </TripProvider>
  );

  // A trip with a day, so Plan has day chips and columns to draw.
  const withADay = () => tripFirstDataFixture({ trip: costedTripDetailFixture() });

  it("renders the header on the server, inert, with the view's placeholder and nothing live outside it", () => {
    const html = renderToStaticMarkup(seededTree(withADay()));
    expect(html).toMatch(/<div[^>]*data-testid="trip-board-content"[^>]*inert=""/);
    expect(html).toContain("Rome 2027");
    // The lens is its placeholder — Plan's frame, chips above its columns.
    expect(html).toContain('data-testid="lens-placeholder"');
    expect(html).toContain('aria-label="Loading the plan"');
    expect(html).toContain('aria-label="Days"');
    // The rack's dock is outside the inert column, so it is not drawn at all.
    expect(html).not.toContain('data-testid="rack-dock"');
  });

  it("mounts the lens at hydration with no trip read, and is no longer inert", async () => {
    const first = withADay();
    server.use(...makeTripHandlers(first.trip.trip));
    const reads: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && /^\/api\/trips\/[^/]+(\/(history|access|cover|globals|pages))?$/.test(path)) reads.push(path);
    };
    server.events.on("request:start", onRequest);
    const container = document.createElement("div");
    document.body.appendChild(container);
    // `renderToString`, not static markup: hydration needs its text markers.
    container.innerHTML = renderToString(seededTree(first));
    const mismatches: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot> | undefined;
    try {
      await act(async () => {
        root = hydrateRoot(container, seededTree(first), { onRecoverableError: (error) => mismatches.push(error) });
      });
      // Plan's own columns, where the server drew the placeholder.
      await waitFor(() => expect(within(container).getAllByTestId("day-column").length).toBeGreaterThan(0));
      expect(within(container).queryByTestId("lens-placeholder")).toBeNull();
      expect(within(container).getByTestId("rack-dock")).toBeTruthy();
      expect(mismatches).toEqual([]);
      expect(within(container).getByTestId("trip-board-content").hasAttribute("inert")).toBe(false);
      expect(reads).toEqual([]);
    } finally {
      server.events.removeListener("request:start", onRequest);
      act(() => root?.unmount());
      document.body.removeChild(container);
    }
  });
});

// M50 decision 7: *"the top of the trip page"*, which is Overview for anyone
// arriving at a trip, and only for whoever the board lets keep a day.
describe("TripBoardScreen — the offer to publish a trip that is over", () => {
  const preferences = { displayName: null, homeAirport: null, distanceUnit: "km" as const, timeFormat: "12h" as const, avatar: null, color: null, publicDisplayName: false, dismissedPublishOffers: [] };
  function renderOver(myRole: "owner" | "viewer" | "suggester") {
    search = new URLSearchParams("");
    const fixture = tripDetailFixture({
      startDate: "2020-05-01",
      days: [{ dayId: "71111111-1111-4111-8111-111111111111", activityIds: [], date: "2020-05-01", costSubtotal: 0 }],
    });
    server.use(...makeChatHandlers({ viewerId: "dev-alice", messages: [] }).handlers, ...makeTripHandlers(fixture, { myRole }));
    render(
      <PreferencesProvider initialRead={{ preferences, defaultColor: null, isAdmin: false }}>
        <TripProvider tripId={fixture.tripId}>
          <FocusProvider>
            <EditorHost>
              <LensRouter>
                <TripBoardScreen tripId={fixture.tripId} />
              </LensRouter>
            </EditorHost>
          </FocusProvider>
        </TripProvider>
      </PreferencesProvider>,
    );
  }
  const offer = { name: "Publish Rome 2027 as a playbook" };

  it("is at the top of the Overview an editor lands on", async () => {
    renderOver("owner");
    expect(await screen.findByRole("group", offer)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each([
    ["viewer", "Viewer"],
    ["suggester", "Suggester"],
  ] as const)("is not offered to a %s", async (role, badge) => {
    tripPageOfferProps.mockClear();
    renderOver(role);
    // Witness: the role has been read and the offer mounted, so its gate has
    // been decided with the role in hand.
    expect(await screen.findByText(badge)).toBeTruthy();
    await waitFor(() => expect(tripPageOfferProps).toHaveBeenCalled());
    expect(tripPageOfferProps).not.toHaveBeenCalledWith(expect.objectContaining({ canPublish: true }));
    expect(screen.queryByRole("group", offer)).toBeNull();
  });
});
