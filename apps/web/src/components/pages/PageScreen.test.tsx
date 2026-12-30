import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { PageScreen } from "./PageScreen";
import { PhoneAskTab } from "@/components/nav/PhoneTabBar";
import { ChatMessage, CURRENT_PAGE_DOC_VERSION, newPageDoc, SuggestionChange, SYSTEM_ACTOR_ID, type MacroNode, type Page } from "@tc/contracts";
import { pageFixture as sharedPageFixture, tripDetailFixture, tripInviteFactory, uuidFrom } from "@tc/factories";
import { insertWidget, presetCatalog } from "@tc/pages";
import { makeChatHandlers, makePagesHandlers, makeAccountPlanHandler, makeWeatherHandler } from "@/mocks/handlers";
import { PreferencesProvider } from "@/components/account/PreferencesProvider";
import { SessionUserProvider } from "@/components/account/useSessionUser";
import { SaveLightMark, SaveLightProvider } from "@/components/SaveLight";
import { readPageDraft, rememberPageDraft } from "@/components/pages/pageDraft";
import { everyWidget, everyWidgetPage, rawSyntaxLeaks } from "@/test-support/rawSyntax";
import { toStoredPageDoc } from "@/components/pages/editor/storedPageDoc";
import { fetchTripGlobals } from "@/lib/apiClient";
import { attachDeviceStore, cachedRead, DEDUPE, peekCached } from "@/lib/queryCache";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { conflicts } from "@/lib/offline/conflicts";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { outbox } from "@/lib/offline/outbox";
import { replayOutbox } from "@/lib/net";
import { findPaletteCommand, runPaletteCommand } from "@/components/palette/paletteRegistry";
import { POLL_INTERVAL_MS } from "@/components/trip/context/broadcast";
import { EDIT_SESSION_IDLE_MS } from "./useEditSession";
import { CONFLICT_UNDO_MS } from "@/components/pages/ConflictBar";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}));

// The real save guard, behind a spy, so one test can make the editor's output
// unstorable on demand. Nothing else here changes what it returns.
vi.mock("@/components/pages/editor/storedPageDoc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/pages/editor/storedPageDoc")>();
  return { ...real, toStoredPageDoc: vi.fn(real.toStoredPageDoc) };
});

// jsdom has no layout engine, so ProseMirror's coordinate-based cursor
// placement throws on `elementFromPoint`/`getClientRects`. Stubbed in the same
// shape as `editor/PageEditor.test.tsx`. Without them the editor cannot place a
// caret, which both suites below depend on: `insertContent` at the cursor is
// what item G is about, and the autosave test would otherwise pass vacuously by
// never typing at all.
beforeEach(() => {
  document.elementFromPoint = () => null;
  Range.prototype.getClientRects = () => ({ length: 0, item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

const server = setupServer(
  // Every notebook page fetches the account now (ADR-037 open question 2), so
  // this is a suite-wide default rather than a line in each test. Individual
  // tests override it with `server.use` when the account is what they are
  // about. Without it the suite's `onUnhandledRequest: "error"` logs on every
  // test, which is how a genuinely unhandled request later gets missed.
  http.get("/api/account/preferences", () =>
    HttpResponse.json({ preferences: { displayName: null, homeAirport: null, distanceUnit: "km", timeFormat: "12h" } }),
  ),
  // And the same again for the plan the assistant rail reads.
  makeAccountPlanHandler(),
  // And the weather the seeded Overview asks for (ADR-052).
  makeWeatherHandler(),
  // Same reasoning as the account default above: every notebook page now asks
  // for the trip's addressable collections (ADR-037 open question 4).
  http.get("/api/trips/:tripId/globals", () =>
    HttpResponse.json({ globals: { days: [], cities: [], tags: [] } }),
  ),
  // And the reader's role, which every page reads now to decide whether it
  // offers Editing at all (a viewer gets no way in). An owner unless a test
  // says otherwise; tests about the role use a trip id of their own, because
  // `cachedRead` keeps each trip's answer.
  http.get("/api/trips/:tripId/access", ({ params }) =>
    HttpResponse.json({
      access: {
        tripId: params.tripId,
        myRole: "owner",
        members: [{ userId: "u1", role: "owner", name: null, email: null, image: null }],
        invites: [],
        guests: [],
        collaboratorsEntitled: true,
      },
    }),
  ),
  // And the history its live-chip cursor is read off (KI-2026-09-05-i item 5).
  http.get("/api/trips/:tripId/history", ({ params }) =>
    HttpResponse.json({ history: { tripId: params.tripId, entries: [], canUndo: false, canRedo: false } }),
  ),
  // `PeopleProvider` reads the trip's guests beside the members (guests spec
  // P4); no notebook page names guests on its own, so the list is empty here.
  http.get("/api/v1/trips/:tripId/guests", () => HttpResponse.json({ items: [] })),
  // And the trip's chat, which a page reads at idle for its Chat tab, as the
  // board does, wherever the access read failed or found a second member:
  // empty unless a test says otherwise.
  http.get("/api/trips/:tripId/chat", () => HttpResponse.json({ messages: [], hasEarlier: false, unread: 0, canPost: true })),
);

// **Each test gets its own page id, and a request for any other page is
// refused before the test's handlers see it** (KI-2026-09-24-t). Unmounting
// commits the session, and a commit queued behind a slow one is sent only when
// that one answers — which can be during the next test. With one shared id the
// next test's PATCH handler answered it, and moved its page. Waiting in
// `afterEach` for requests to settle would only make that unlikely: several
// tests here hold a PATCH open for good, so the wait needs a timeout. Refusing
// by id makes it impossible. `server.use` prepends, so the guard is re-added in
// front of every set a test installs.
let testPageId = "";
beforeEach(() => {
  testPageId = crypto.randomUUID();
});
function pageFixture(overrides: Parameters<typeof sharedPageFixture>[0] = {}) {
  return sharedPageFixture({ id: testPageId, ...overrides });
}
/** Page ids an earlier test's request carried, refused on the way in. */
const refusedWrites: string[] = [];
const otherTestsPages = http.all("/api/trips/:tripId/pages/:pageId", ({ params }) => {
  if (params.pageId === testPageId) return undefined;
  refusedWrites.push(params.pageId as string);
  return HttpResponse.json({ error: "a page from another test" }, { status: 410 });
});
const installHandlers = server.use.bind(server);
server.use = (...handlers) => installHandlers(otherTestsPages, ...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
// Unmount FIRST: leaving a page mid-session commits it (ADR-036), and that
// write has to reach this test's handlers rather than the defaults.
afterEach(() => {
  cleanup();
  server.resetHandlers();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  conflicts.forget();
});
afterAll(() => server.close());

describe("PageScreen", () => {
  it("loads a page and renders the editor with its content", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello notebook" }] }] },
    });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    expect(await screen.findByText("Hello notebook")).toBeTruthy();
  });

  // The widgets read places and zones from the globals, a read of its own;
  // mounted before them, they drew twice at different heights — the notebook
  // page's layout shift. The page holds its skeleton until they answer.
  it("does not mount the document until the globals have answered", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello notebook" }] }] },
    });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let tripServed = false;
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => {
        tripServed = true;
        return HttpResponse.json({ trip });
      }),
      http.get("/api/trips/:tripId/globals", async () => {
        await held;
        return HttpResponse.json({ globals: { days: [], cities: [], tags: [] } });
      }),
    );

    render(
      <>
        <PageScreen tripId={trip.tripId} pageId={page.id} />
        <PhoneAskTab />
      </>,
    );
    await waitFor(() => expect(tripServed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Hello notebook")).toBeNull();
    // Nor does the phone tab bar offer an Ask while the skeleton is held: there
    // is no assistant behind it yet (PR #384 review).
    expect(screen.queryByTestId("ask-tab")).toBeNull();

    release();
    expect(await screen.findByText("Hello notebook")).toBeTruthy();
    expect(screen.getByTestId("ask-tab")).toBeTruthy();
  });

  // PR #384 review: the skeleton waited on a bare `fetchTripGlobals`, so a
  // page opened from the board's Overview — which had just read the same
  // globals through the cache — held its skeleton for a second round trip.
  it("reads the globals through the cache the board's Overview fills", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello notebook" }] }] },
    });
    let globalsReads = 0;
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      http.get("/api/trips/:tripId/globals", () => {
        globalsReads++;
        return HttpResponse.json({ globals: { days: [], cities: [], tags: [] } });
      }),
    );
    // As OverviewLens leaves it.
    await cachedRead(tripKeys.globals(trip.tripId), () => fetchTripGlobals(trip.tripId), { dedupeMs: DEDUPE.DOCUMENT });
    expect(globalsReads).toBe(1);

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByText("Hello notebook")).toBeTruthy();
    expect(globalsReads).toBe(1);
  });

  // M14 link 10. What a template keeps is the STORED document, and an open
  // edit session has not been committed (ADR-036) — so the control is offered
  // in Reading, where the screen and the store agree, and not in Editing.
  it("offers Save as template in Reading and not while editing", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByRole("button", { name: "Save as template" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(screen.queryByRole("button", { name: "Save as template" })).toBeNull();
  });

  // Mitchell, PR #269 preview: *"Maybe a flag like when saving a day for saving
  // a notebook on the top right of the notebook"*. The pennant is ON the
  // document — inside the card its own title names — and not in the toolbar
  // above it, where "Edit page" stays.
  it("puts the Save as template pennant on the notebook, not in the toolbar", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, title: "Packing list" });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    const notebook = await screen.findByRole("article", { name: "Packing list" });
    expect(within(notebook).getByRole("heading", { level: 1, name: "Packing list" })).toBeTruthy();
    expect(within(notebook).getByRole("button", { name: "Save as template" })).toBeTruthy();
    expect(within(notebook).queryByRole("button", { name: "Edit page" })).toBeNull();
  });

  // The `⋯` holds one item, Reset to default, which is owner-only and
  // seed-only. On a notebook a person made there is nothing to put in it, so
  // there is no `⋯` — a menu that opens onto nothing lies about itself.
  it("shows no ⋯ on a notebook a person made", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, title: "Bookings", actorId: "dev-alice" });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByRole("button", { name: "Save as template" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More notebook actions" })).toBeNull();
  });

  // Mitchell, 2026-09-06 on a 411px phone, pointing at the notebook index's
  // Rename button: *"rename shouldn't be a button here, the title should be at
  // the top of the notebook as a h1 and when you edit the title it does the
  // actual edit/rename"*. The claim moved here with the surface — this used to
  // be `NotebookScreen.test.tsx`'s "renames a page via the client".
  it("renames the page when its heading is edited", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    const onUpdate = vi.fn();
    server.use(
      ...makePagesHandlers([page], { onUpdate }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    // Still a heading, and now the page's `h1`. Reading owns no chrome (§18),
    // so the title takes a caret only in Editing.
    const heading = await screen.findByRole("heading", { name: page.title, level: 1 });
    // ...and inside the page's `main` (axe landmark-one-main on notebook pages).
    expect(within(screen.getByRole("main")).getByRole("heading", { name: page.title, level: 1 })).toBe(heading);
    // `getAttribute`, not `isContentEditable`: jsdom does not implement the
    // property, and it reads `undefined` rather than `false` — which is how the
    // first cut of this test passed its own "not editable yet" assertion by
    // accident.
    expect(heading.getAttribute("contenteditable")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(heading.getAttribute("contenteditable")).toBe("true");

    // `contentEditable` is not an input: `userEvent.type` drives the browser's
    // own editing behaviour, which jsdom does not implement, so the text is set
    // the way the element's own `onBlur` reads it back.
    heading.textContent = "Renamed Page";
    // `focusout`, not `blur`. React has routed `onBlur` through the bubbling
    // `focusout` event since 17, so a dispatched `blur` reaches no handler at
    // all — and a test that dispatched one would pass its "nothing was renamed"
    // sibling below for entirely the wrong reason.
    await act(async () => {
      heading.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });

    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(page.id, expect.objectContaining({ title: "Renamed Page" })),
    );
    expect(screen.getByRole("heading", { name: "Renamed Page", level: 1 })).toBeTruthy();
  });

  // Two renames in flight at once, finishing out of order. CodeRabbit on #149:
  // *"Line 295 restores `previousTitle` even when a newer rename has already
  // succeeded."* A slow first PATCH that fails after a fast second one
  // succeeded used to put the ORIGINAL title back over the name the user can
  // see — the screen would then disagree with the server about what the
  // notebook is called, and only a reload would settle it.
  it("does not let a stale rename roll back a newer one", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    // The first PATCH is held open until the test releases it; nothing about
    // the ordering is a matter of timing luck.
    let releaseFirst: (() => void) | null = null;
    const firstSent = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let seen = 0;
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", async ({ request }) => {
        const patch = (await request.json()) as { title?: string };
        seen += 1;
        if (seen === 1) {
          await firstSent;
          return HttpResponse.json({ error: "boom" }, { status: 500 });
        }
        return HttpResponse.json({
          page: { ...page, title: patch.title ?? page.title, updatedAt: new Date().toISOString() },
        });
      }),
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    const heading = await screen.findByRole("heading", { name: page.title, level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));

    const rename = async (title: string) => {
      heading.textContent = title;
      await act(async () => {
        heading.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
    };

    await rename("First name");
    await rename("Second name");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Second name"));

    // Now the first rename fails, long after the second one landed.
    await act(async () => {
      releaseFirst?.();
      await firstSent;
    });

    await waitFor(() => expect(seen).toBe(2));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Second name");
  });

  // PR 258's preview walk: a refused rename put the old title back and said
  // nothing — no message, and the header light (the only save status this
  // route has) still read "All changes saved". The refusal it was found on
  // (409 `page-title-taken`) is gone, as titles are free since 2026-09-27;
  // a rename is still refused when the reader's role was taken away.
  it("says why a rename was refused, and the save light stops claiming it saved", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, title: "Bookings" });
    const refusedMessage = "Not allowed to edit this trip's notebooks.";
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: refusedMessage }, { status: 403 })),
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );

    render(
      <SaveLightProvider>
        <SaveLightMark />
        <PageScreen tripId={trip.tripId} pageId={page.id} />
      </SaveLightProvider>,
    );
    const heading = await screen.findByRole("heading", { name: "Bookings", level: 1 });
    expect(screen.getByRole("status", { name: "All changes saved" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));

    heading.textContent = "Money";
    await act(async () => {
      heading.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });

    expect((await screen.findByRole("alert")).textContent).toContain(refusedMessage);
    expect(screen.queryByRole("status", { name: "All changes saved" })).toBeNull();
    expect(screen.getByRole("status", { name: "Couldn't save — 1 change not sent" })).toBeTruthy();
    // Reverted with the error, as a save refused as stale is: the heading is
    // the name the server still has.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Bookings");

    // Dismissing the message hands the light back.
    await userEvent.click(within(screen.getByTestId("page-rename-failure")).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status", { name: "All changes saved" })).toBeTruthy();
  });

  it("resolves a day macro's own params against the loaded TripDetail", async () => {
    const dayId = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
    const trip = tripDetailFixture({
      days: [{ dayId, activityIds: [], date: "2027-06-01", costSubtotal: 0 }],
    });
    const page = pageFixture({
      tripId: trip.tripId,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              // The day is the widget's, not the page's (SPEC §18): the page
              // below is about nothing in particular.
              // Stored the v1 way, deliberately: `cost.day` with a `dayRef` is
              // what every page written before ADR-039 holds, and this is the
              // only test that walks a REAL stored document through
              // `parsePageDoc`'s v1 → v2 migration and out to the screen.
              { type: "macro", attrs: { name: "cost.day", params: { dayRef: { kind: "index", index: 0 } } } },
            ],
          },
        ],
      },
    });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    // Migrated to `cost{day: 0}` on read, resolved against the loaded trip, and
    // empty because the fixture has no costs — not "unknown macro", which is
    // what a page carrying a retired name renders if the migration does not run.
    expect(await screen.findByText("no costs yet")).toBeTruthy();
    expect(screen.queryByText(/unknown macro/)).toBeNull();
  });
});

// The M14 gate box *"No user-visible macro syntax anywhere, in either mode"*,
// on the whole screen rather than only the document: Editing brings the insert
// rail and a widget's settings, and both describe widgets. The document alone
// is `editor/noRawSyntax.test.tsx`; the detector is shared.
describe("PageScreen: no macro syntax on the screen", () => {
  it("in Reading, in Editing with the rail open, and with a widget's settings open", async () => {
    const trip = tripDetailFixture({
      startDate: "2027-06-01",
      days: [{ dayId: crypto.randomUUID(), activityIds: [], date: "2027-06-01", costSubtotal: 0 }],
    });
    const page = pageFixture({ tripId: trip.tripId, content: everyWidgetPage() });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    // Witness: the page on screen holds every widget, each rendered.
    const widgetCount = everyWidget().length;
    await waitFor(() => {
      // eslint-disable-next-line testing-library/no-node-access -- the witness is "every widget node view mounted"; no role or label names a node view.
      const views = document.body.querySelectorAll(".tc-page-editor [data-macro-name]");
      expect(views.length).toBeGreaterThanOrEqual(widgetCount);
      // Every widget draws something, *Trip chat* included: the trip has one
      // member, so it says how to get a chat (Mitchell, PR 537 walk).
      for (const view of views) {
        expect(view.textContent?.trim(), (view as HTMLElement).dataset.macroName).not.toBe("");
      }
    });
    expect(rawSyntaxLeaks(document.body)).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(await screen.findByRole("searchbox", { name: "Search widgets" })).toBeTruthy();
    expect(rawSyntaxLeaks(document.body)).toEqual([]);

    // Inserting selects what it inserted, so the settings take the column.
    await userEvent.click(screen.getByRole("button", { name: /The days, in detail/ }));
    expect(await screen.findByTestId("widget-settings")).toBeTruthy();
    expect(rawSyntaxLeaks(document.body)).toEqual([]);
  });
});

// The M14 gate: *"moving a day or a stop changes the page with nobody editing
// it"*. The page used to read the trip once, so this is KI-2026-09-05-i item 5.
// Driven through the visibility-regain poll — the path a solo trip has, and the
// same code an interval tick takes — rather than wall-clock waiting.
describe("PageScreen: the trip moves under an open page", () => {
  const day = () => ({ dayId: crypto.randomUUID(), activityIds: [], date: null, costSubtotal: 0 });

  function serve() {
    let trip = tripDetailFixture({ days: [day()] });
    let head = 0;
    const page = pageFixture({
      tripId: trip.tripId,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "We are away for " },
              { type: "macro", attrs: { name: "count", params: { of: "day" } } },
            ],
          },
        ],
      },
    });
    const pageReads = vi.fn();
    server.use(
      // Counted and passed through: the document is not what moved, so it must
      // be read exactly once however often the trip does.
      http.get("/api/trips/:tripId/pages/:pageId", () => {
        pageReads();
      }),
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: head, events: [], resync: false })),
    );
    // Somebody elsewhere — another tab, a co-traveller — adds a day.
    const addDayElsewhere = () => {
      trip = { ...trip, days: [...trip.days, day()] };
      head += 1;
    };
    return { page, trip, pageReads, addDayElsewhere };
  }

  // Coming back to the tab. Dispatched on every retry: the listener attaches in
  // a passive effect a tick after the page renders (KI-2026-09-22-e), and one
  // event sent before that reaches nothing.
  const comeBack = async (expected: string) =>
    waitFor(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      expect(screen.getByText(expected)).toBeTruthy();
    });

  // KI-2026-10-05-h: the page stays, for words that can now only be copied out, and says so.
  it("tells a reader removed while it was open that nothing here will be saved, with a way home", async () => {
    const { page, trip } = serve();
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByRole("heading", { level: 1, name: page.title });
    server.use(http.get("/api/trips/:tripId/events", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
    await comeBack("Back to your trips");
    expect(screen.getByText(/You no longer have access to this trip, so nothing you change here will be saved/)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: page.title })).toBeTruthy();
  });

  it("re-resolves a widget in Reading without a reload", async () => {
    const { page, trip, pageReads, addDayElsewhere } = serve();
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByText("1 day")).toBeTruthy();

    addDayElsewhere();
    await comeBack("2 days");
    expect(screen.queryByText("1 day")).toBeNull();
    expect(pageReads).toHaveBeenCalledTimes(1);
  });

  // The half that must NOT happen: the document reloading under an author.
  // Widget VALUES follow the trip; what they typed stays.
  it("re-resolves a widget in Editing and keeps what the author typed", async () => {
    const { page, trip, pageReads, addDayElsewhere } = serve();
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByText("1 day")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    const editor = screen.getByRole("textbox");
    await userEvent.type(editor, "Unsaved words");

    addDayElsewhere();
    await comeBack("2 days");
    expect(editor.textContent).toContain("Unsaved words");
    expect(pageReads).toHaveBeenCalledTimes(1);
  });
});

// ADR-037 open question 2: the account is always in scope. This is the only
// test that proves `WidgetContext.user` actually ARRIVES — everything else
// about it is types, and a typed field nothing populates renders "not set up"
// forever without failing anything.
describe("PageScreen and the account (ADR-037 open question 2)", () => {
  const pageWithAccountName = {
    type: "doc" as const,
    content: [
      {
        type: "paragraph",
        content: [{ type: "macro", attrs: { name: "attribute", params: { field: "account.name" } } }],
      },
    ],
  };

  async function renderWithPreferences(preferences: unknown | null) {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, content: pageWithAccountName as never });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      http.get("/api/account/preferences", () =>
        preferences === null
          ? HttpResponse.json({ error: "boom" }, { status: 500 })
          : HttpResponse.json({ preferences }),
      ),
    );
    // Wrapped in the REAL provider, because the screen reads preferences from it
    // now rather than fetching its own copy — that fetch went stale against a
    // value the same session had just saved (Copilot, PR 139). The provider does
    // the `/api/account/preferences` read the handler above answers, so this
    // still walks the whole path rather than injecting a value.
    render(
      <PreferencesProvider>
        <PageScreen tripId={trip.tripId} pageId={page.id} />
      </PreferencesProvider>,
    );
  }

  it("renders the account's chosen name in a widget on the page", async () => {
    await renderWithPreferences({ displayName: "Priya", homeAirport: "SFO", distanceUnit: "km", timeFormat: "12h" });
    expect(await screen.findByText("Priya")).toBeTruthy();
  });

  it("still opens the notebook when the preferences request fails, and says the widget is not set up", async () => {
    // The trade this makes explicit: a preferences fetch is not a page
    // dependency. Failing it must cost one widget, never the notebook — the
    // page below must still render rather than showing the error screen.
    await renderWithPreferences(null);
    // **"your name is not set", not "nothing to show".** `attribute` is five
    // different questions behind one primitive and they all used to share the
    // widget's one `emptyText`; a resolver can now say which of the five is
    // empty (`MacroResult.because`). Asserting the specific line is also what
    // makes this test non-vacuous — the old string matched a missing budget, a
    // missing name and a missing airport equally.
    expect(await screen.findByText("your name is not set")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the widget is not set up rather than falling back to anything else", async () => {
    // ADR-037 decision 6, and the reason this widget does NOT use
    // `lib/displayName.ts`'s fallback chain: that chain ends at the email
    // address, and a notebook is a shared document.
    //
    // `homeAirport` is deliberately NON-empty. CodeRabbit caught this on #134:
    // with every other preference null too, a resolver that wrongly fell back
    // to a sibling field would still render "no name set" and this test would
    // still pass. A real value there makes that fallback observable: the widget
    // must still say it has nothing to show, and "SFO" must appear nowhere.
    //
    // CodeRabbit also suggested scoping the assertion to the widget's own node
    // via `closest('[data-macro-name="attribute"]')`. Not taken: that trips
    // `testing-library/no-node-access`, which KI-2026-09-02-b grandfathers for
    // existing violations and says not to add more of. It buys nothing here
    // either — breaking the resolver to fall back to `homeAirport` fails the
    // first assertion below on its own, which is how this was checked.
    await renderWithPreferences({ displayName: null, homeAirport: "SFO", distanceUnit: "km", timeFormat: "12h" });
    expect(await screen.findByText("your name is not set")).toBeTruthy();
    expect(screen.queryByText("SFO")).toBeNull();
  });
});

// M14 item G, end to end and from the reader's side: this is the first thing in
// the builder half a person can actually click. Insert a widget from the
// sidebar, point it at a day from its chrome row, and watch it save.
describe("PageScreen: inserting and pointing a widget (item G)", () => {
  async function openPage(context: Partial<Page["context"]> = {}) {
    const dayId = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
    const trip = tripDetailFixture({
      days: [
        { dayId, activityIds: [], date: "2027-06-01", costSubtotal: 0 },
        { dayId: "2b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d", activityIds: [], date: "2027-06-02", costSubtotal: 0 },
      ],
    });
    const page = pageFixture({
      tripId: trip.tripId,
      context: { tripId: trip.tripId, ...context },
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
    });
    const onUpdate = vi.fn();
    server.use(
      ...makePagesHandlers([page], { onUpdate }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      // The suite default answers with no days at all, which is fine for every
      // widget that reads `TripDetail` and useless for the one that does not.
      // `day.city` is served entirely by this projection.
      http.get("/api/trips/:tripId/globals", () =>
        HttpResponse.json({
          globals: {
            days: [
              { index: 0, date: "2027-06-01", cities: ["Lisbon"], activityCount: 0, costSubtotal: 0 },
              { index: 1, date: "2027-06-02", cities: ["Porto"], activityCount: 0, costSubtotal: 0 },
            ],
            cities: [
              { name: "Lisbon", dayIndexes: [0], activityCount: 0 },
              { name: "Porto", dayIndexes: [1], activityCount: 0 },
            ],
            tags: [],
          },
        }),
      ),
    );
    render(
      <>
        <PageScreen tripId={trip.tripId} pageId={page.id} />
        {/* A phone's Ask is the tab bar's item since 2026-10-10. */}
        <PhoneAskTab />
      </>,
    );
    await screen.findByText("Notes");
    // A page opens in READING now (Mitchell, 2026-09-04), so a test about
    // authoring says so rather than relying on the default. That is the honest
    // shape: the default is a product decision, and a spec that silently
    // depended on it is how the previous default came to be defended by a test
    // instead of by a reason.
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    // **Nothing to open.** The widget list was behind a popover trigger and is
    // now the right column's own content: SPEC §26's rail, open for as long as
    // Editing is (Mitchell, 2026-09-20: *"The rail should be open in edit mode,
    // and the preview shrinks"*). So Edit is the only click between a reader and
    // the catalogue, and `reachInsert` — which existed to skip the second one —
    // went with it. The phone still has the trigger and its tests still press
    // it; that divergence is §19's, not an oversight.
    return { onUpdate };
  }

  // **An insert from the rail gives the editor focus a frame LATE, and a test
  // that opens a popover has to let that land first.** The rail's insert runs
  // `chain().focus()`, and tiptap's `focus` defers `view.focus()` to a
  // `requestAnimationFrame`. A popover opened inside that frame is open when
  // the editor takes focus, Radix reads that as focus leaving the popover, and
  // dismisses it — so the days grid the next line waits for never appears
  // ("Unable to find role=group and name Trip days"). Nobody clicks twice in
  // one frame; `userEvent` does, whenever the suite is running quickly enough,
  // which is why this failed in the full file and passed alone
  // (KI-2026-10-01-b).
  async function insertFromRail(name: RegExp) {
    // Heard as the editor's own `focus` event, listened for BEFORE the click so
    // it cannot be missed — not read off `document.activeElement`, which the
    // test-quality wall bans (KI-2026-09-02-b, "do not add more").
    const editorFocused = new Promise<void>((resolve) => {
      screen.getByRole("textbox").addEventListener("focus", () => resolve(), { once: true });
    });
    await userEvent.click(screen.getByRole("button", { name }));
    await editorFocused;
  }

  // The end of an edit session, which is when a page writes (ADR-036).
  async function finishEditing() {
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
  }

  // Opening Editing to look and closing it again is the common case, and it
  // must not manufacture a history entry (ADR-036 decision 5). It also holds
  // `PageEditor` to `setEditable(…, false)`: a toggle that emitted an update
  // would start a session nobody typed in.
  //
  // Asserted on `fetch` rather than on the handler, and with no wait: a session
  // settles synchronously in the effect that leaving Editing runs, and
  // `updatePage` calls `fetch` before its first `await`. So any write this
  // toggle caused has already been started by the time the click resolves —
  // where the handler sees it a hop later, which only a sleep could cover.
  it("writes nothing for an edit session that changed nothing", async () => {
    await openPage();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await finishEditing();
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    await finishEditing();
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "PATCH")).toEqual([]);
  });

  // One write per session means nothing re-sends a failed one behind it, so
  // the failure has to keep the document, say so, and offer the retry.
  it("keeps a save the server refused, says so, and sends it again on Retry", async () => {
    const { onUpdate } = await openPage();
    let refuse = true;
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", () =>
        refuse ? HttpResponse.json({ error: "offline" }, { status: 503 }) : undefined,
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: /What it costs/ }));
    await finishEditing();

    const banner = await screen.findByTestId("page-save-failure");
    expect(banner.textContent).toContain("Couldn't save");
    expect(onUpdate).not.toHaveBeenCalled();
    // ...and kept past this screen too, for a reload before the retry lands.
    expect(localStorage.getItem(`page_draft:${pageFixture().id}`)).toContain('"name":"cost');

    refuse = false;
    await userEvent.click(within(banner).getByRole("button", { name: "Retry saving" }));
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(onUpdate.mock.calls[0]![1].content)).toContain('"name":"cost');
    await waitFor(() => expect(screen.queryByTestId("page-save-failure")).toBeNull());
    expect(localStorage.getItem(`page_draft:${pageFixture().id}`)).toBeNull();
  });

  // The "saving has stopped" notice is a promise: the last good document is
  // committed rather than thrown away, and nothing after it is written.
  it("commits the last good document on an unstorable one, then writes nothing more", async () => {
    await openPage();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const patches = () => fetchSpy.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => String(init!.body));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box, "Q");
    vi.mocked(toStoredPageDoc).mockReturnValueOnce(null);
    await userEvent.type(box, "Z");
    expect(screen.getAllByRole("status").some((n) => n.textContent?.includes("saving has stopped"))).toBe(true);
    expect(patches()).toHaveLength(1);
    expect(patches()[0]).toContain("Q");

    await userEvent.type(box, "K");
    await finishEditing();
    cleanup();
    expect(patches()).toHaveLength(1);
  });

  // KI-2026-09-24-g: leaving the page mid-session CANCELLED the pending write,
  // so a client-side navigation lost the last edit. Leaving is stopping.
  it("keeps the last edit when the page is left mid-session", async () => {
    const { onUpdate } = await openPage();
    await userEvent.click(screen.getByRole("button", { name: /What it costs/ }));
    expect(await screen.findByText("no costs yet")).toBeTruthy();
    expect(onUpdate).not.toHaveBeenCalled();

    cleanup();

    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(onUpdate.mock.calls[0]![1].content)).toContain('"name":"cost');
  });

  it("opens in Reading, and Reading hides the WHOLE authoring surface", async () => {
    // Reading is the default (Mitchell, 2026-09-04, walking the preview), and
    // Reading is the traveller's view (§18): no insert affordance, no chrome
    // row, and — the part that was missing — no compose box either.
    const trip = tripDetailFixture({ days: [] });
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
    });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("Notes");

    // The rail IS the authoring surface now, so its search box is what must be
    // absent — there is no trigger button left to look for on a desktop.
    expect(screen.queryByRole("searchbox", { name: "Search widgets" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    // **The assistant is NOT one of them, and that is a reversal.** It used to
    // be hidden here on the argument that what it inserts is autosaved, so a
    // page in Reading could still be changed by it. Mitchell asked for the
    // opposite — *"always available in both editing and reading mode"* — so the
    // write is refused by the insert guard instead of by hiding the surface,
    // which is where it belonged: cancellation and unmounting both leave a
    // window for a frame already in flight, and a guard on "is this page still
    // being edited" does not. `PageAssistant.test.tsx` walks that refusal.
    expect(screen.getByTestId("assistant-launcher")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    // §26's other half: entering Editing OPENS the column. The measure changes
    // once and the rail is there without being asked for.
    expect(screen.getByRole("searchbox", { name: "Search widgets" })).toBeTruthy();
    // The notebook's AI surface is the assistant panel, not a prompt box —
    // Mitchell: *"This should be the same style AI Assistant as on the trip
    // page, not the top of the UI input box"*.
    const launcher = screen.getByTestId("assistant-launcher");
    expect(launcher).toBeTruthy();
    await userEvent.click(launcher);
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
  });

  // SPEC §9's bubble and floating panel are ONE control in two states —
  // *"expanding and collapsing keep the bottom-right corner planted, so the
  // panel grows out of the bubble rather than jumping across the screen"*. So
  // the bubble is not a launcher that stays behind: opening replaces it.
  //
  // The header button it replaced could not do this, which is why this is the
  // desktop assertion worth having: a launcher still sitting in the header
  // beside an open panel is the shape Mitchell asked to be rid of.
  it("grows the panel out of the bubble rather than leaving a launcher beside it", async () => {
    const trip = tripDetailFixture({ days: [] });
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
    });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("Notes");

    await userEvent.click(screen.getByTestId("assistant-launcher"));
    expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Assistant$/ })).toBeNull();
  });

  // The bubble is the notebook's usual opener, and Hide hands focus back to
  // whatever opened the panel. A bubble that came back as a new element left
  // a keyboard user on <body> (PR 537 round 11).
  it("gives focus back to the bubble on Hide", async () => {
    const trip = tripDetailFixture({ days: [] });
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
    });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("Notes");

    await userEvent.click(screen.getByTestId("assistant-launcher"));
    await userEvent.click(within(screen.getByRole("complementary", { name: "Assistant" })).getByRole("button", { name: "Hide" }));
    expect(screen.getByTestId("assistant-launcher").matches(":focus")).toBe(true);
  });

  // SPEC §23 gave the phone a sheet and changed nothing above 768px. Worth its
  // own assertion because the two presentations now share one call site and
  // one `phoneAskContext` import: a branch written the wrong way round would
  // put the phone's scrim and the phone's context line on every desktop, and
  // every desktop test above this line would still pass.
  it("leaves the desktop panel floating, with the panel's own words and no scrim", async () => {
    const trip = tripDetailFixture({ days: [] });
    const page = pageFixture({
      tripId: trip.tripId,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
    });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("Notes");

    await userEvent.click(screen.getByTestId("assistant-launcher"));

    expect(screen.getByText("Looking at Trip Overview")).toBeTruthy();
    expect(screen.queryByTestId("assistant-scrim")).toBeNull();
    // The hint is the same shape of branch as the context line above it, and
    // the same way round — a call site that passed the phone's hint
    // unconditionally would leave the phone test green and reword the desktop.
    expect(screen.getByText("Ask about this trip and the conversation stays here.")).toBeTruthy();
  });

  it("lists widgets by the name a person calls them, not by their stored id", async () => {
    await openPage();
    // `title`, not `name`: "cost" is a stored identifier a document keeps
    // forever, and it is not what a sidebar shows a reader.
    expect(screen.getByRole("button", { name: /What it costs/ })).toBeTruthy();
    expect(screen.queryByText("cost.rows")).toBeNull();
  });

  // M52 decision 10: the rail marks what the page's scope will narrow, so the
  // page's context has to reach the picker.
  it("marks a widget that follows today on a page scoped to today", async () => {
    await openPage({ dateScope: "today" });
    expect(within(screen.getByRole("button", { name: /The days, in detail/ })).getByText("follows today")).toBeTruthy();
  });

  it("inserts a widget at the cursor and renders it live", async () => {
    await openPage();
    await userEvent.click(screen.getByRole("button", { name: /What it costs/ }));
    // It resolved against the loaded trip rather than rendering a placeholder:
    // the fixture has no costs, so the widget's own emptyText is what shows.
    expect(await screen.findByText("no costs yet")).toBeTruthy();
  });

  it("narrows a widget to one day from its own chrome row, and saves it", async () => {
    // The whole reason the chrome row exists: with no modal step at insert
    // time, a widget lands WIDE and this is where it gets narrowed.
    const { onUpdate } = await openPage();
    await insertFromRail(/What it costs/);

    // **Wide on arrival, not unbound** — ADR-039 decision 2, and the change
    // Mitchell asked for: *"it can also select All at the top, and it gives you
    // a sum"*. The fixture has no costs, so the widget says so; what it must
    // NOT say is that it is waiting for a day.
    expect(await screen.findByText("no costs yet")).toBeTruthy();
    expect(screen.queryByText("that day was removed")).toBeNull();

    // And the CONTROL agrees with the widget: it reads All days. Asserting only
    // the widget's text let a break through where the control displayed "Day 1"
    // while the widget covered the whole trip — a control lying about what the
    // document holds, which is worse than either state alone because the reader
    // believes it.
    //
    // ONE control for "which days", not a day select plus a date pair
    // (Mitchell, on the preview: *"combine them into one experience"*).
    //
    // **Found inside the settings panel now.** SPEC §26 moved this control out
    // of the document and into the surface's side channel; the control itself
    // is unchanged, including its name — the date-range control carries its own
    // `aria-label` in both layouts, unlike the plain selects beside it, which
    // take a visible `FormField` label when stacked.
    const panel = within(await screen.findByTestId("widget-settings"));
    const days = panel.getByRole("button", { name: /What it costs: dates/ });
    expect(days.textContent).toBe("All days");
    await userEvent.click(days);
    await userEvent.click(
      within(await screen.findByRole("group", { name: "Trip days" })).getByRole("button", { name: /Day 2/ }),
    );

    // **One save, when Editing ends, and it carries the binding.** The insert,
    // opening the panel and each pick in the day picker each used to land an
    // autosave of their own, which is why this wait once had to retry past the
    // earlier ones. The edit session commits once (ADR-036, M14 link 9).
    //
    // The binding is stored on the widget instance's own params — ADR-035
    // decision 3, and what lets two widgets on one page read two different days.
    // A single day is a range whose ends are equal — `DateRangeRef`'s own shape
    // for one date rather than a second spelling of it.
    expect(onUpdate).not.toHaveBeenCalled();
    await finishEditing();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    const saved = JSON.stringify(onUpdate.mock.calls[0]![1].content);
    expect(saved).toContain('"from":"2027-06-02"');
    expect(saved).toContain('"through":"2027-06-02"');
  });

  // A BLOCK widget rather than the inline ones the other walks use — and a
  // note about what this does NOT prove, because it was written to pin a
  // regression and does not.
  //
  // The bug: for a block-shaped widget `insertContent` brings a paragraph with
  // the macro inside it, so the position the insert started from holds the
  // paragraph, and a selection that only fired when `nodeAt(from)` was a macro
  // opened the settings for every inline widget and no block one. **That
  // positional difference does not reproduce in jsdom** — this test passes with
  // the old, inline-only check restored, which was checked rather than assumed
  // (CLAUDE.md rule 3).
  //
  // So it is kept as what it honestly is: a cheap assertion that a block
  // widget's settings open. The witness for the regression is the e2e walk
  // `a multi-filter widget keeps every binding`, in a real browser, which is
  // where the difference is real and where it was found.
  it("opens the settings for a BLOCK widget it inserts", async () => {
    await openPage();
    await userEvent.click(screen.getByRole("button", { name: /The days, in detail/ }));

    const panel = within(await screen.findByTestId("widget-settings"));
    expect(panel.getByRole("heading", { name: "The days in detail" })).toBeTruthy();
    expect(panel.getByRole("button", { name: /The days in detail: dates/ })).toBeTruthy();
  });

  // The panel must close after you have USED it — and, as with the block-widget
  // test above, a note on what this does not prove.
  //
  // The bug: a node view remounts when its attrs change, which is every
  // rebind, so a clear keyed on the mount id was discarded and the panel stayed
  // open forever once a binding had been picked. **jsdom does not remount the
  // node view**, so this test passes with the broken key-matched clear
  // restored — checked, not assumed (CLAUDE.md rule 3).
  //
  // Kept as a cheap assertion that the panel closes when the selection leaves.
  // The witness for the regression is the e2e walk `two widgets on one page
  // read two different days`, in a real browser, which is where the remount
  // happens and where it was found.
  it("closes the settings panel when the selection leaves", async () => {
    await openPage();
    await insertFromRail(/What it costs/);
    const panel = within(await screen.findByTestId("widget-settings"));

    await userEvent.click(panel.getByRole("button", { name: /What it costs: dates/ }));
    await userEvent.click(
      within(await screen.findByRole("group", { name: "Trip days" })).getByRole("button", { name: /Day 1/ }),
    );
    await userEvent.keyboard("{Escape}");

    // Away, into the prose — what a person does next.
    await userEvent.click(screen.getByText("Notes"));
    await vi.waitFor(() => expect(screen.queryByTestId("widget-settings")).toBeNull());
    // The column's two states, and this is the swap back: settings out, rail in.
    expect(screen.getByRole("searchbox", { name: "Search widgets" })).toBeTruthy();
  });

  // **The rail's filter has to survive the column's own state swap.** Mitchell,
  // 2026-09-20, describing the exact round trip: *"Drag widget to page, click
  // widget to edit settings, finish and the widget container opens back up.
  // Expectation: The same."*
  //
  // **"Expectation: the inline tab should still be open, not all"** — his
  // words, and the reason both radios are asserted below rather than just the
  // one: "Inline is still on" and "All did not take over" are the two halves of
  // what he described, and the bug shows up as the second.
  //
  // §26 swaps the insert rail out for the selected widget's settings, which
  // UNMOUNTS the picker — so a filter owned inside it came back as All every
  // time, and working through one kind meant re-picking that kind after every
  // insert. The fix moves the filter up to `PageScreen`, which spans both
  // states; this is the test that says so.
  //
  // Asserted through the RADIO'S CHECKED STATE and the list it produces, not
  // through a class: "List is still selected" and "the rows are still only
  // lists" are the two halves, and a filter that merely LOOKS selected while
  // showing everything would pass on the first alone.
  it("comes back from a widget's settings with the kind filter still on", async () => {
    await openPage();
    const kinds = () => screen.getByRole("radiogroup", { name: "How it reads" });

    await userEvent.click(within(kinds()).getByRole("radio", { name: "Inline" }));
    const listedUnderFilter = within(screen.getByRole("list")).getAllByRole("button").length;
    expect(listedUnderFilter).toBeGreaterThan(0);
    expect(listedUnderFilter).toBeLessThan(presetCatalog().length);

    // Insert one, which selects it and swaps the column to its settings.
    // An INLINE widget, so it is one the filter actually left on screen — the
    // round trip has to start from a list this filter produced, not from a row
    // that happened to survive.
    await insertFromRail(/What it costs/);
    expect(await screen.findByTestId("widget-settings")).toBeTruthy();
    // The rail really is gone while the settings are up — otherwise this test
    // would pass without the filter ever having survived an unmount.
    expect(screen.queryByRole("radiogroup", { name: "How it reads" })).toBeNull();

    // Back to the prose, which returns the column to the rail. Escape first,
    // then the click — the same two beats the sibling tests use: Escape drops
    // the node selection and the click puts the caret back in the document.
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByText("Notes"));
    await vi.waitFor(() => expect(screen.queryByTestId("widget-settings")).toBeNull());

    expect(within(kinds()).getByRole("radio", { name: "Inline", checked: true })).toBeTruthy();
    expect(within(kinds()).getByRole("radio", { name: "All", checked: false })).toBeTruthy();
    expect(within(screen.getByRole("list")).getAllByRole("button")).toHaveLength(listedUnderFilter);
  });

  it("lets two widgets on one page point at different days", async () => {
    // ADR-037 open question 1, settled by Mitchell: "i should be able to have a
    // notebook that shows day 1, day 3 and day 9". Each widget carries its own
    // binding, so this is the assertion that an aggregated control would break.
    //
    // **Bound in insert order, one at a time**, because SPEC §26 put the
    // controls in the column and the column shows one widget's settings at a
    // time. That is not a weaker test: the claim was never "two controls on
    // screen", it is "two bindings in one document", and the document is
    // asserted directly at the end.
    const { onUpdate } = await openPage();

    // Binds whatever widget is currently selected, from the column's settings
    // panel.
    //
    // `findByTestId`, not `getBy`: the panel is rendered from an effect the node
    // view fires on selection, so it lands a tick after the insert.
    const bindSelectedTo = async (control: RegExp, day: RegExp) => {
      const panel = within(await screen.findByTestId("widget-settings"));
      await userEvent.click(panel.getByRole("button", { name: control }));
      const grid = await screen.findByRole("group", { name: "Trip days" });
      await userEvent.click(within(grid).getByRole("button", { name: day }));
    };

    // **No Escape inside the helper.** It used to close the day popover, and
    // since §26 the same key also drops the NODE SELECTION — which closes the
    // panel the control lives in, so the assertion after it found nothing. Two
    // things now answer to one key, and the order matters: assert while the
    // widget is still selected, then deselect on purpose.
    await insertFromRail(/What it costs/);
    // The widget itself, before its panel: this is the insert landing, and
    // waiting for it here keeps a failure in the bind below meaning "the panel
    // did not open" rather than "the insert did not happen".
    expect(await screen.findByText("no costs yet")).toBeTruthy();
    await bindSelectedTo(/What it costs: dates/, /Day 1/);
    // Re-queried inside the wait, never captured before it. The control follows
    // the DOCUMENT, not its own click — the pick writes the node's attrs, the
    // node view re-reports, and the panel re-renders from what it is handed. A
    // `within(...)` taken before that round trip is bound to the DOM node React
    // has since replaced, and reads the value from before the change.
    await vi.waitFor(() =>
      expect(
        within(screen.getByTestId("widget-settings"))
          .getByRole("button", { name: /What it costs: dates/ })
          .textContent,
      ).toBe("Jun 1"),
    );

    // Back to the prose, then Escape — which is how a person leaves a widget:
    // the first Escape closes the day popover, and the click puts focus back in
    // the editor so the second one reaches the editor's own Escape handler.
    // (Escape typed while focus is still inside the panel is consumed by the
    // popover and never reaches the document.)
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByText("Notes"));
    await userEvent.keyboard("{Escape}");
    // No reopening step: leaving the widget put the column back on the rail, so
    // the catalogue is already there.
    await screen.findByRole("button", { name: /The days, in detail/ });
    await insertFromRail(/The days, in detail/);
    await bindSelectedTo(/The days in detail: dates/, /Day 2/);
    await vi.waitFor(() =>
      expect(
        within(screen.getByTestId("widget-settings"))
          .getByRole("button", { name: /The days in detail: dates/ })
          .textContent,
      ).toBe("Jun 2"),
    );

    // The document holds both, which is the actual claim — and the only place
    // both are visible at once now. One save, at the end of the session.
    await finishEditing();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    const saved = JSON.stringify(onUpdate.mock.calls[0]![1].content);
    expect(saved).toContain('"from":"2027-06-01"');
    expect(saved).toContain('"from":"2027-06-02"');
  });

  // The globals seam, end to end, and the only test that walks it. `city`
  // is the one widget served by NOTHING on `TripDetail` — its cities come from
  // the projection item D built, which travels a separate route
  // (`GET /api/trips/:id/globals`), a separate piece of screen state, and the
  // editor context before it reaches a resolver. Every other widget would keep
  // rendering if that whole chain were cut; this one would quietly say "no city
  // on this day", which reads like a trip with no cities rather than a bug.
  it("renders a widget that is served only by the globals projection", async () => {
    await openPage();
    await insertFromRail(/Which cities/);

    await userEvent.click(screen.getByRole("button", { name: /The cities: dates/ }));
    await userEvent.click(
      within(await screen.findByRole("group", { name: "Trip days" })).getByRole("button", { name: /Day 2/ }),
    );

    // Day 2 is Porto. Asserting the SECOND day rather than the first is what
    // makes this about the binding as well as the fetch: a widget that ignored
    // its day and always read `days[0]` would pass on "Lisbon". Unfiltered it
    // would show both, which is the other way this can be wrong.
    expect(await screen.findByText("Porto")).toBeTruthy();
    expect(screen.queryByText("Lisbon")).toBeNull();
  });

  // The phone Notebook — design handoff 2026-09-03, `SPEC.md` §19. The model is
  // identical (DRIFT §2f: *"This adds no API surface"*); what differs is
  // density, and these tests are about the two places it differs. Everything
  // above this block takes the desktop branch through `useIsPhone`'s feature
  // detection, which is what keeps them meaningful as desktop tests.
  describe("on a phone", () => {
    // The listeners are REAL, and `matches` is a getter rather than a snapshot,
    // so a test can move the viewport after the screen has mounted — `useIsPhone`
    // calls `matchMedia` once and holds the result it got, which a fixed
    // `matches` would freeze at render time. That is what the rotation test
    // below needs and what a no-op listener could not give it.
    let listeners: Set<() => void>;
    let phone = false;
    function setPhone(matches: boolean) {
      listeners = new Set();
      phone = matches;
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          get matches() {
            return phone;
          },
          media: query,
          onchange: null,
          addEventListener: (_type: string, fn: () => void) => void listeners.add(fn),
          removeEventListener: (_type: string, fn: () => void) => void listeners.delete(fn),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }),
      });
    }

    // 411×852 turned landscape is 852px wide — past the 768px line, and a real
    // device case rather than a contrived one.
    function widenPastPhone() {
      phone = false;
      for (const fn of listeners) fn();
    }

    afterEach(() => {
      Reflect.deleteProperty(window, "matchMedia");
    });

    // Used to need `expanded: false` to disambiguate from the composer's
    // submit button — both were named the bare "Ask" (KI-2026-09-05-ac,
    // "three affordances share the accessible name Ask"), which is exactly
    // the collision that made a voice-control user's "click Ask" ambiguous.
    // `AssistantRail`'s submit button is `aria-label`led "Ask the assistant"
    // now, so the name alone is unique; `expanded: false` stays here anyway
    // because it is honestly what this call site wants — the pill in its shut
    // state, immediately before it is clicked open — not because anything
    // else on the page could still answer to "Ask".
    const askPill = () => screen.getByRole("button", { name: "Ask", expanded: false });

    // (A test here used to pin the pill LAST in the page's top row, after the
    // mode toggle — §23's positional claim. The pill left that row on
    // 2026-10-10 for the tab bar, whose position never changes, so there is no
    // row order left to hold.)

    // SPEC §13.5, unchanged by §19: *"Nothing floats over data. No floating
    // action button."* So the bubble the desktop gained is desktop-only, and
    // the phone opens the same panel from a fixed control — the tab bar's Ask
    // since 2026-10-10 (Mitchell: "Dont forget this 'Ask' element when moving
    // ask to toolbar"), the page header's pill before that.
    it("opens the assistant from the tab bar's Ask, since nothing floats over data here", async () => {
      setPhone(true);
      await openPage();

      await userEvent.click(askPill());
      expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();

      // The pill is NOT offered while the sheet is open, and that is the point
      // rather than a side effect. The sheet is a modal (Radix `Dialog`,
      // `aria-modal`, `hideOthers`), so everything outside it carries a real
      // `aria-hidden` — DRIFT build-check 4c asks that the tab bar be
      // unreachable behind an open sheet, and a scrim only does that for
      // pointers. A keyboard or screen-reader user has to be stopped too, or
      // they can reach the bar and change the sheet's scope mid-conversation.
      //
      // This assertion used to read "still there, and now expanded", from
      // before the sheet had modal semantics (Copilot, PR #148). Offering a
      // covered, inert control to a screen reader with an `aria-expanded` it
      // cannot act on is exactly what `hideOthers` exists to prevent.
      // A bare name query is enough now: the sheet's composer submit used to
      // answer to "Ask" too (KI-2026-09-05-ac), which is why this used to be
      // two `expanded`-qualified queries rather than one — that submit button
      // is legitimately inside the dialog and reachable, and would have made
      // a plain "Ask" query ambiguous. `AssistantRail`'s submit is
      // `aria-label`led "Ask the assistant" now, so "Ask" names only the
      // pill, and this asks the precise question directly — is the HEADER
      // control reachable, in either state it could be in.
      expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
      // Deliberately NOT asserting the pill is still mounted here. It is, and
      // it matters (focus is restored to it on close), but that claim belongs
      // to, and is pinned by, `AssistantRail.test.tsx`'s focus-restoration
      // test.

      // And it comes back, unexpanded, once the sheet closes — which is where
      // "the pill was not replaced by the panel" is a claim worth making. On
      // the desktop the bubble IS replaced by the panel it becomes; here there
      // is no bubble to replace.
      await userEvent.click(screen.getByRole("button", { name: "Hide" }));
      expect(askPill()).toBeTruthy();
    });

    // **§23's sheet, not KI-84's full-screen takeover — a reversal Mitchell
    // took on the record (2026-09-05).** The scrim is what tells the two
    // apart: `docked` below 768px is a surface with nothing behind it and no
    // scrim at all, and the sheet has one *because* DRIFT build-check 4c
    // requires the phone tab bar to be covered — switching tabs under an open
    // sheet would change its scope mid-conversation, which is the single thing
    // §23 exists to prevent.
    it("opens as a sheet with a scrim over the tab bar, not as a full-screen takeover", async () => {
      setPhone(true);
      await openPage();

      await userEvent.click(askPill());

      expect(screen.getByTestId("assistant-scrim")).toBeTruthy();
    });

    // The other half of the sheet's life, and the sibling claim to
    // `NotebookScreen`'s rotation test. Copilot's point on PR #148 was that an
    // open state proves the width only at the moment of the tap; this screen
    // answers it by TRANSITIONING, because it has a desktop presentation to
    // transition into (`isPhone ? "sheet" : "floating"`, plus a bubble to
    // reopen from) where the Notebook index has none and therefore closes.
    //
    // The scrim and the context line are what tell the two presentations apart
    // from the outside, and both are asserted: the panel still being mounted is
    // what makes this "it re-dressed" rather than "it closed", and the scrim
    // going is what makes it "no longer a phone sheet" rather than "unchanged".
    it("re-dresses the sheet as the desktop panel when the viewport widens, rather than stranding it", async () => {
      setPhone(true);
      await openPage();
      await userEvent.click(askPill());
      expect(screen.getByTestId("assistant-scrim")).toBeTruthy();

      act(() => widenPastPhone());

      await waitFor(() => expect(screen.queryByTestId("assistant-scrim")).toBeNull());
      expect(screen.getByRole("complementary", { name: "Assistant" })).toBeTruthy();
      // The floating panel's own voice, not the sheet's — the conversation
      // survived the resize instead of being replaced by a differently-dressed
      // empty one.
      expect(screen.getByText("Looking at Trip Overview")).toBeTruthy();
      expect(screen.queryByText(/Asking about/)).toBeNull();
    });

    // The sheet's line comes from the surface (§23: *"scope is stated, never
    // inferred by the user"*), and it is worded differently from the desktop
    // panel's on purpose — the floating panel says "Looking at", the sheet says
    // what it is *asking* about, because the sheet is the one whose scope a
    // user cannot otherwise see.
    it("names the open page in the sheet, in the sheet's own words", async () => {
      setPhone(true);
      await openPage();

      await userEvent.click(askPill());

      expect(screen.getByText("Asking about “Trip Overview”")).toBeTruthy();
      expect(screen.queryByText(/Looking at/)).toBeNull();

      // §2i: the context line is not the only derived copy — the empty-state
      // hint is too. The rail's default says the conversation is about "this
      // trip", which on a page-scoped sheet describes something the sheet
      // cannot reach. What this hint may NOT do is promise the opposite either:
      // a page turn gets the page's title and nothing else, so "add to" is the
      // honest verb and reading the document is not on offer
      // (KI-2026-09-05-ad).
      expect(screen.getByText(/lands in the document/)).toBeTruthy();
      // The index's hint asserted absent, so swapping the two fails here as
      // well as on the index — see NotebookScreen.test.tsx for the pair.
      expect(screen.queryByText(/It cannot read your pages/)).toBeNull();
      expect(screen.queryByText(/the conversation stays here/)).toBeNull();
    });

    it("marks a widget that follows today in the sheet on a page scoped to today", async () => {
      setPhone(true);
      await openPage({ dateScope: "today" });
      await userEvent.click(screen.getByRole("button", { name: "Insert a widget" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(within(dialog).getByRole("button", { name: /The days, in detail/ })).getByText("follows today")).toBeTruthy();
    });

    // §19: "Insert is the desktop sheet, full height… two steps inside it."
    // Browse, then point it at — not a sheet over a sheet (project rule 3).
    it("inserts through a sheet with a bind step, and lands the widget already pointed", async () => {
      setPhone(true);
      const { onUpdate } = await openPage();
      await userEvent.click(screen.getByRole("button", { name: "Insert a widget" }));

      // Step 1: browse. The same registry, the same order, the same copy.
      const dialog = await screen.findByRole("dialog");
      await userEvent.click(within(dialog).getByRole("button", { name: /What it costs/ }));

      // Step 2: point it at. This is what the desktop does NOT have — there the
      // widget lands at the caret with its chrome row under it, so a bind step
      // would be the same choice offered twice (project rule 4).
      await userEvent.click(within(dialog).getByRole("button", { name: /dates/i }));
      await userEvent.click(
        within(await screen.findByRole("group", { name: "Trip days" })).getByRole("button", { name: /Day 2/ }),
      );
      await userEvent.click(within(dialog).getByRole("button", { name: "Insert it" }));

      // It arrives NARROWED, and it arrives as the PRIMITIVE with the filter
      // the bind step chose — never as the preset's id, which is not a thing a
      // document stores (ADR-039 decision 4). A phone insert that landed wide
      // would mean the bind step decided nothing, which is the failure worth
      // catching here.
      await finishEditing();
      await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
      const saved = JSON.stringify(onUpdate.mock.calls[0]![1].content);
      expect(saved).toContain('"cost"');
      expect(saved).not.toContain('"cost.day"');
      expect(saved).toContain('"from":"2027-06-02"');
    });

    // §19's one real divergence, and it is density: at 390px the desktop chrome
    // row — a name chip plus a select per input, inline — wraps into
    // unreadability. So the phone shows the resolved binding on a button and
    // opens the same controls in a sheet.
    // **SPEC §26 deleted the "Showing …" button this used to assert**, and the
    // rule it deleted it under is absolute: *"The document reads identically in
    // both modes. No widget control is ever in the document flow."* That button
    // was the last widget control left in the prose on a phone.
    //
    // **What this test can no longer witness, and does not pretend to.** What
    // replaces the button is the same sheet, opened by SELECTING the widget —
    // and jsdom does not turn a click on a node view into a ProseMirror
    // `NodeSelection`, so there is no way to open the phone inspector from
    // here. Rewriting it to tap the widget produced a test that failed for the
    // environment's reason rather than the product's, which is the same trap
    // two other tests on this branch were relabelled for.
    //
    // So this asserts the half jsdom CAN see, and it is not a consolation
    // prize: it is the exact claim behind the phone's divergence from desktop.
    // The witness for the sheet itself is `e2e/m14-mobile-notebook.spec.ts`,
    // which taps the widget in a real browser.
    it("leaves no widget control in the document, and no sheet open, after a phone insert", async () => {
      setPhone(true);
      await openPage();
      await userEvent.click(screen.getByRole("button", { name: "Insert a widget" }));
      await userEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: /What it costs/ }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Insert it" }));

      // The widget landed.
      expect(await screen.findByText("no costs yet")).toBeTruthy();

      // **The phone insert does not open the inspector, and that is the whole
      // difference between the two surfaces.** On desktop, inserting selects
      // what it inserted so the side column has something to show (§26). The
      // phone has no side column, and its insert is already "one sheet with a
      // bind step" (§19) — the widget arrives pointed — so selecting here would
      // answer the user by reopening the question they just answered: §19's
      // "one sheet deep, ever", served twice in a row.
      expect(screen.queryByTestId("widget-settings")).toBeNull();

      // And the document itself carries no widget control at all. Both halves
      // were real controls in the flow before §26: the inline select row (the
      // wrapping the phone treatment originally replaced) and the "Showing …"
      // button that replaced it.
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(screen.queryByRole("button", { name: /^Showing/ })).toBeNull();
    });
  });
});

// ADR-038 decision 4, end to end and from the reader's side.
//
// The loss this prevents is not exotic: open a page, edit, and when the session
// ends this screen writes `editor.getJSON()` back over it. When TipTap did not understand
// one node in the stored document, that `getJSON()` is an EMPTY document —
// measured in `editor/PageEditor.test.tsx`, and it takes the user's own
// paragraphs with it. So the assertion that carries the weight here is the
// negative one: `onUpdate` is never called.
describe("PageScreen given a document the editor cannot mount (ADR-038 decision 4)", () => {
  // A node from a newer build has no TipTap extension behind it, so this is a
  // document that parses, round-trips byte-identically, and would still cost
  // its owner the page. See `editor/storedPageDoc.test.ts` for that pair of
  // facts asserted side by side. (It was a `repeat` until M14 link 6 gave the
  // editor one.)
  const withNewerNode = {
    v: 1,
    type: "doc" as const,
    content: [
      { type: "paragraph", content: [{ type: "text", text: "written by the user" }] },
      { type: "callout", content: [] },
    ],
  };

  // Two things on this screen have role `textbox` — the compose panel's
  // textarea and the editor itself — so "is there an editor" has to ask for
  // the contenteditable one specifically. Asking for `textbox` alone would
  // make the negative assertions below pass for the wrong reason (the compose
  // panel going away) and the positive one type into the wrong element.
  // `el.isContentEditable` is the obvious spelling and jsdom does not implement
  // it — it answers `false` for the real editor — so this reads the attribute
  // ProseMirror actually sets.
  const editorTextbox = () =>
    screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true") ?? null;

  async function renderWithStoredContent(content: unknown) {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, content: content as never });
    const onUpdate = vi.fn();
    server.use(
      ...makePagesHandlers([page], { onUpdate }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    render(
      <>
        <PageScreen tripId={trip.tripId} pageId={page.id} />
        {/* The bar as the layout mounts it, on this page's route. */}
        <PhoneAskTab pathname={`/trips/${trip.tripId}/pages/${page.id}`} />
      </>,
    );
    return { onUpdate };
  }

  // PR 902 review: a refusal replayed for a page this build cannot edit still has to be reachable.
  it("shows the words of a refused write on the locked page", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, content: withNewerNode as never });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    await conflicts.record({ key: tripKeys.page(trip.tripId, page.id), kind: "refused", mine: { content: { v: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "my words" }] }] } }, base: null, message: "No.", at: new Date().toISOString(), adopted: true });
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    const bar = await screen.findByTestId("conflict-bar");
    expect(bar.textContent).toContain("my words");
  });

  it("opens read-only, explains why, and never autosaves over the page", async () => {
    const { onUpdate } = await renderWithStoredContent(withNewerNode);

    // The loading outlines are a `status` region too; the notice is the one
    // left once they are gone.
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading this notebook" })).toBeNull());
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("callout");

    // No editor at all: mounting one is what destroys the document, so the
    // refusal has to be "do not mount", not "mount it and don't save".
    expect(editorTextbox()).toBeNull();

    // The reader can still READ their notebook. A banner over a blank page
    // would show them exactly the loss the guard exists to prevent.
    expect(screen.getByText("written by the user")).toBeTruthy();
    expect(screen.getByTestId("read-only-page")).toBeTruthy();

    // And nothing is written. This needs the keystroke to mean anything: the
    // loss is `onUpdate` firing with an emptied document, and it takes an edit
    // to trigger. Asserting "no PATCH" without typing passes whether or not the
    // guard exists — checked by removing the guard and watching this stay
    // green, which is CLAUDE.md rule 3 catching a test that asserted nothing.
    // So type if there is anywhere to type: with the guard there is not, and
    // without it there is, which is exactly the difference under test.
    const box = editorTextbox();
    if (box) await userEvent.type(box, "x");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("takes the assistant away too, since what it inserts would be autosaved", async () => {
    await renderWithStoredContent(withNewerNode);
    // The loading outlines are a `status` too, so wait for them to go and the
    // locked branch to be what is on screen before asserting absences
    // (CodeRabbit, PR #269).
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading this notebook" })).toBeNull());
    await screen.findByRole("status");
    // Not only the rail — its launcher, in BOTH of its shapes. This branch
    // never mounts an editor at all (that is the whole of decision 4), so an
    // assistant offered here would be a control with nowhere to put its
    // answer. The `Ask` pill is named too because SPEC §23 moved the phone's
    // way in and the locked branch must not have quietly regrown one.
    expect(screen.queryByTestId("assistant-launcher")).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull();
  });

  // PR 655: the tab bar draws a notebook page's Ask from the route, before the
  // page is read. A locked page settles on offering none, so it lets that go
  // rather than leave a dead Ask in the bar.
  it("lets go of the Ask the tab bar draws from the route", async () => {
    await renderWithStoredContent(withNewerNode);
    expect(screen.getByTestId("ask-tab").getAttribute("data-pending")).toBe("true");
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading this notebook" })).toBeNull());
    await screen.findByRole("status");
    expect(screen.queryByTestId("ask-tab")).toBeNull();
  });

  it("locks a document it cannot parse at all, and says so without pretending to show it", async () => {
    // A heading at level 9: a broken known node, not a node from the future.
    const { onUpdate } = await renderWithStoredContent({
      type: "doc",
      content: [{ type: "heading", attrs: { level: 9 }, content: [] }],
    });

    // The loading outlines are a `status` region too; the notice is the one
    // left once they are gone.
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading this notebook" })).toBeNull());
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("can't read");
    expect(editorTextbox()).toBeNull();
    // Nothing parsed, so there is no AST to render — and inventing one would be
    // the lie. The notice stands alone.
    expect(screen.queryByTestId("read-only-page")).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("still mounts and still saves an ordinary document", async () => {
    // The other half of the trade ADR-038 weighed: a guard that locks pages it
    // did not need to lock costs real editing. This is the test that would
    // catch that, and it is why the two above are worth trusting.
    const { onUpdate } = await renderWithStoredContent({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "ordinary" }] }],
    });

    await screen.findByText("ordinary");
    // The document mounts in Reading, so the editor exists but is not editable.
    // Writing is an EDITING behaviour, which is the point of Reading — so this
    // walks the same path a person does: switch on, type, switch off.
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    const box = editorTextbox();
    expect(box).not.toBeNull();
    await userEvent.type(box!, "x");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));

    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled());
    // And what it wrote carries its version (decision 2).
    expect(onUpdate.mock.calls[0]![1].content.v).toBe(CURRENT_PAGE_DOC_VERSION);
  });
});

// ADR-036 decision 3's browser-local draft: what the server has not confirmed
// survives the page going away.
describe("PageScreen — a draft kept in the browser", () => {
  const draftKey = (pageId: string) => `page_draft:${pageId}`;
  // The kept document alone, as text. Not the raw entry: its `base` is an ISO
  // timestamp, which ends in "Z" and made a `toContain("Z")` pass vacuously.
  const draftText = (pageId: string) =>
    JSON.stringify((JSON.parse(localStorage.getItem(draftKey(pageId)) ?? "null") as { doc?: unknown } | null)?.doc ?? null);
  const paragraph = (text: string) => ({
    v: CURRENT_PAGE_DOC_VERSION,
    type: "doc" as const,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  function serve(content: unknown, patch?: Parameters<typeof http.patch>[1]) {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, content: content as never });
    const onUpdate = vi.fn();
    // The override goes first: msw takes the first handler that matches, and
    // `makePagesHandlers` answers every PATCH.
    server.use(
      ...(patch ? [http.patch("/api/trips/:tripId/pages/:pageId", patch)] : []),
      ...makePagesHandlers([page], { onUpdate }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    return { trip, page, onUpdate };
  }

  // Past the 64 KiB `keepalive` cap the unload write goes as a plain request,
  // which can die with the page and report nothing. So the document is kept.
  // The PATCH never answers here, which is what an unloading page sees.
  it("keeps a document too big for keepalive when the page is hidden", async () => {
    const { trip, page } = serve(paragraph("x".repeat(70_000)), () => new Promise<never>(() => {}));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box, "Q");
    window.dispatchEvent(new Event("pagehide"));

    const kept = JSON.parse(localStorage.getItem(draftKey(page.id)) ?? "null") as { base: string; doc: unknown } | null;
    expect(kept?.base).toBe(page.updatedAt);
    expect(JSON.stringify(kept?.doc)).toContain("Q");
  });

  // ...and so is one keepalive CAN carry: a request sent while the page
  // unloads may still never complete, and nothing is left to read its result
  // (CodeRabbit, PR #222). The server taking it clears the draft again.
  it("keeps even a small document when the page is hidden, until the server takes it", async () => {
    const { trip, page, onUpdate } = serve(paragraph("small"));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box, "Q");
    window.dispatchEvent(new Event("pagehide"));
    expect(draftText(page.id)).toContain("Q");

    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(localStorage.getItem(draftKey(page.id))).toBeNull());
  });

  // Commits are one at a time, except the unload one, which cannot wait. So an
  // older commit can fail after it, and its document is the older of the two.
  it("does not let an older commit's failure overwrite the unload draft", async () => {
    let failFirst: () => void = () => {};
    const firstFails = new Promise<void>((r) => (failFirst = r));
    let patches = 0;
    const { trip, page } = serve(paragraph("small"), async () => {
      if (++patches > 1) return new Promise<never>(() => {});
      await firstFails;
      return HttpResponse.error();
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = () => screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box(), "Q");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    await userEvent.type(box(), "Z");
    window.dispatchEvent(new Event("pagehide"));
    expect(draftText(page.id)).toContain("Z");

    // Wait on the first PATCH's own promise, then drain the microtasks
    // `updatePage` and the commit hang off it: no timer, so no sleep.
    const first = fetchSpy.mock.results.find((_, i) => fetchSpy.mock.calls[i]![1]?.method === "PATCH")!;
    failFirst();
    await act(async () => {
      await (first.value as Promise<Response>).catch(() => {});
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(draftText(page.id)).toContain("Z");
  });

  it("opens on a draft nobody has written over, and sends it", async () => {
    const { trip, page, onUpdate } = serve(paragraph("as stored"));
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: page.updatedAt, doc: paragraph("from the draft") }));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByText("from the draft")).toBeTruthy();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(onUpdate.mock.calls[0]![1].content)).toContain("from the draft");
    await waitFor(() => expect(localStorage.getItem(draftKey(page.id))).toBeNull());
  });

  // The page moved since the draft was typed: a co-traveller's write is data,
  // not something to overwrite unasked (invariant 3).
  it("offers a draft the page has moved on from, and restores it only when asked", async () => {
    const { trip, page, onUpdate } = serve(paragraph("theirs"));
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: "2020-01-01T00:00:00.000Z", doc: paragraph("mine") }));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    const offer = await screen.findByTestId("page-draft-offer");
    expect(screen.getByText("theirs")).toBeTruthy();
    expect(onUpdate).not.toHaveBeenCalled();

    await userEvent.click(within(offer).getByRole("button", { name: "Restore mine" }));
    expect(await screen.findByText("mine")).toBeTruthy();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(onUpdate.mock.calls[0]![1].content)).toContain("mine");
  });

  // What the unload write was racing to deliver arrived after all.
  it("drops a draft the stored page already matches", async () => {
    const { trip, page } = serve(paragraph("same"));
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: "2020-01-01T00:00:00.000Z", doc: paragraph("same") }));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("same");
    expect(screen.queryByTestId("page-draft-offer")).toBeNull();
    expect(localStorage.getItem(draftKey(page.id))).toBeNull();
  });

  // Every unload now leaves a draft, so the common case is that its keepalive
  // DID land. Nothing moved the page since, so the base still matches, and it
  // is dropped as already matching rather than sent again as a no-op edit.
  it("drops, without sending it, a draft whose unload write landed", async () => {
    const { trip, page } = serve(paragraph("same"));
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: page.updatedAt, doc: paragraph("same") }));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await screen.findByText("same");
    expect(localStorage.getItem(draftKey(page.id))).toBeNull();
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "PATCH")).toEqual([]);
  });

  // ── A draft meets a reader who may no longer edit (Copilot, PR #280) ──────
  //
  // A draft is left by an editing session, so a viewer holding one was an
  // editor when it was typed. Replaying it would PATCH (refused) and show
  // words the page does not hold; offering it would be a save control. So a
  // viewer gets neither — and the draft is LEFT in storage: the role can be
  // given back, and deleting someone's unsaved words on a role read is the
  // one step here that cannot be undone.

  /** `serve`, on a trip of its own whose access read this test controls. */
  function serveAs(content: unknown, access: Parameters<typeof http.get>[1]) {
    const trip = tripDetailFixture({ tripId: crypto.randomUUID() });
    const page = pageFixture({ tripId: trip.tripId, content: content as never });
    const onUpdate = vi.fn();
    server.use(
      http.get("/api/trips/:tripId/access", access),
      ...makePagesHandlers([page], { onUpdate }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    return { trip, page, onUpdate };
  }
  const answerAs = (myRole: "viewer" | "editor") => ({ params }: { params: Record<string, unknown> }) =>
    HttpResponse.json({
      access: {
        tripId: params.tripId,
        myRole,
        members: [{ userId: "u1", role: myRole, name: null, email: null, image: null }],
        invites: [],
        guests: [],
        collaboratorsEntitled: true,
      },
    });
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  it("neither applies nor sends a viewer's draft nobody has written over, and keeps it", async () => {
    const { trip, page, onUpdate } = serveAs(paragraph("as stored"), answerAs("viewer"));
    const kept = JSON.stringify({ base: page.updatedAt, doc: paragraph("from the draft") });
    localStorage.setItem(draftKey(page.id), kept);
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    await screen.findByRole("heading", { level: 1 });
    await settle();
    expect(screen.queryByText("from the draft")).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByText("as stored")).toBeTruthy();
    expect(localStorage.getItem(draftKey(page.id))).toBe(kept);
  });

  it("never offers a viewer Restore mine, not even while the role is unknown", async () => {
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const viewer = answerAs("viewer");
    const { trip, page, onUpdate } = serveAs(paragraph("theirs"), async (info) => {
      await answered;
      return viewer(info);
    });
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: "2020-01-01T00:00:00.000Z", doc: paragraph("mine") }));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    // The page is loaded and the role is still held: no offer.
    expect(await screen.findByText("theirs")).toBeTruthy();
    expect(screen.queryByTestId("page-draft-offer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore mine" })).toBeNull();

    answer();
    expect(await screen.findByText("theirs")).toBeTruthy();
    await settle();
    expect(screen.queryByTestId("page-draft-offer")).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  // The editor paths, on a trip of their own so the role is genuinely read
  // for them: unchanged — the matching draft is sent, the moved one offered.
  it("still sends an editor's draft, and offers an editor the moved one", async () => {
    const sent = serveAs(paragraph("as stored"), answerAs("editor"));
    localStorage.setItem(draftKey(sent.page.id), JSON.stringify({ base: sent.page.updatedAt, doc: paragraph("from the draft") }));
    render(<PageScreen tripId={sent.trip.tripId} pageId={sent.page.id} />);
    expect(await screen.findByText("from the draft")).toBeTruthy();
    await vi.waitFor(() => expect(sent.onUpdate).toHaveBeenCalledTimes(1));
    cleanup();

    const offered = serveAs(paragraph("theirs"), answerAs("editor"));
    localStorage.setItem(draftKey(offered.page.id), JSON.stringify({ base: "2020-01-01T00:00:00.000Z", doc: paragraph("mine") }));
    render(<PageScreen tripId={offered.trip.tripId} pageId={offered.page.id} />);
    expect(within(await screen.findByTestId("page-draft-offer")).getByRole("button", { name: "Restore mine" })).toBeTruthy();
  });

  // A role read that fails is not "viewer" — the rule the Edit toggle follows —
  // so an editor's draft is not lost to a network blip.
  it("sends the draft when the role cannot be read", async () => {
    const { trip, page, onUpdate } = serveAs(paragraph("as stored"), () =>
      HttpResponse.json({ error: "boom" }, { status: 500 }),
    );
    localStorage.setItem(draftKey(page.id), JSON.stringify({ base: page.updatedAt, doc: paragraph("from the draft") }));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByText("from the draft")).toBeTruthy();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
  });

  // ── The stale-save guard (CodeRabbit, PR #222) ─────────────────────────────
  //
  // Every ordinary commit names the revision it was typed against, so that of
  // two saves racing from this screen the OLDER one is refused rather than
  // landing last and winning.

  /** A page store whose revisions are known, and every PATCH body it saw. */
  function serveRevisions(first: unknown) {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId, content: first as never });
    const bodies: Record<string, unknown>[] = [];
    let current = page;
    const answer = (body: Record<string, unknown>) => {
      current = {
        ...current,
        ...(body.content === undefined ? {} : { content: body.content as never }),
        updatedAt: new Date(Date.parse(current.updatedAt) + 1000).toISOString(),
      };
      return HttpResponse.json({ page: current });
    };
    const store = {
      trip,
      page,
      bodies,
      /** Replace what the server holds, as another device's save would. */
      moveTo: (next: Partial<typeof page>) => {
        current = { ...current, ...next, updatedAt: new Date(Date.parse(current.updatedAt) + 1000).toISOString() };
        return current;
      },
      current: () => current,
      /** Set per test: what a PATCH is answered with. Defaults to taking it. */
      onPatch: (body: Record<string, unknown>): Response | Promise<Response> => answer(body),
      answer,
    };
    server.use(
      http.get("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ page: current })),
      http.patch("/api/trips/:tripId/pages/:pageId", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        return store.onPatch(body);
      }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    return store;
  }
  const pageChanged = () =>
    HttpResponse.json({ error: "This page changed since you opened it.", code: "page-changed" }, { status: 409 });
  const editableBox = () =>
    screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;

  // M69 part 10: typing with no signal is kept on the device and sent later.
  describe("with no signal", () => {
    const setOnline = (on: boolean) => Object.defineProperty(navigator, "onLine", { configurable: true, value: on });
    beforeEach(async () => {
      attachAccount("acct", (key) => openDeviceStore(key, memoryAdapter()));
      await deviceStore();
      await outbox.hydrate();
      server.use(http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "acct" } })));
    });
    afterEach(async () => {
      setOnline(true);
      detachAccount();
      await outbox.hydrate();
    });

    it("says Saved on this device, then Saved once the queued write lands, and names the new revision next", async () => {
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      setOnline(false);
      await userEvent.type(editableBox(), "Q");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(screen.getByTestId("page-save-state").textContent).toBe("Saved on this device"));
      expect(store.bodies).toEqual([]);

      setOnline(true);
      await act(() => replayOutbox());
      await vi.waitFor(() => expect(screen.getByTestId("page-save-state").textContent).toBe("Saved"));
      expect(store.bodies).toHaveLength(1);
      const landed = store.current().updatedAt;

      await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
      await userEvent.type(editableBox(), "Z");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(store.bodies).toHaveLength(2));
      expect(store.bodies[1]!.expectedUpdatedAt).toBe(landed);
    });

    it("keeps a new title on screen and reports no refusal when the rename is queued", async () => {
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      setOnline(false);
      const heading = screen.getByRole("heading", { level: 1 });
      heading.textContent = "Money";
      await act(async () => void heading.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

      await vi.waitFor(() => expect(outbox.getSnapshot().pending).toHaveLength(1));
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Money");
      expect(screen.queryByTestId("page-rename-failure")).toBeNull();
    });

    it("renames on Keep mine when what was refused was a new title", async () => {
      const store = serveRevisions(paragraph("base"));
      await conflicts.record({
        key: tripKeys.page(store.trip.tripId, store.page.id),
        kind: "refused",
        mine: { title: "Money" },
        base: null,
        message: "No.",
        at: new Date().toISOString(),
        adopted: true,
      });
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      const bar = await screen.findByTestId("conflict-bar");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      fireEvent.click(within(bar).getByRole("button", { name: "Keep mine" }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
      await vi.waitFor(() => expect(store.bodies).toEqual([{ title: "Money" }]));
    });

    // PR 902 review: the chosen title has to stay somewhere a reload finds it until the server has it.
    it("keeps the record when the rename Keep mine asks for is refused", async () => {
      const store = serveRevisions(paragraph("base"));
      server.use(http.patch("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
      await conflicts.record({ key: tripKeys.page(store.trip.tripId, store.page.id), kind: "refused", mine: { title: "Money" }, base: null, message: "No.", at: new Date().toISOString(), adopted: true });
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      const bar = await screen.findByTestId("conflict-bar");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      fireEvent.click(within(bar).getByRole("button", { name: "Keep mine" }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
      await screen.findByTestId("page-rename-failure");
      expect(conflicts.getSnapshot()).toHaveLength(1);
    });

    // Another tab saw theirs and marked the record; this one is still showing what it loaded.
    it("shows theirs before offering the choice on a record another tab adopted", async () => {
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await screen.findByText("base");
      await screen.findByRole("button", { name: "Edit page" });
      store.moveTo({ content: paragraph("theirs") as never });
      await act(async () => void (await conflicts.record({ key: tripKeys.page(store.trip.tripId, store.page.id), kind: "changed", mine: { content: paragraph("queued") }, base: store.page.updatedAt, message: "Changed.", at: new Date().toISOString(), adopted: true })));
      expect(await screen.findByText("theirs")).toBeTruthy();
    });

    // The refusal comes from the outbox while this screen is open and being typed in: the server's
    // page takes the screen, and nothing typed meanwhile may be sent over it unasked.
    it("keeps what was typed beside a replayed conflict, and does not send it over theirs", async () => {
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      await userEvent.type(editableBox(), "Q");
      store.moveTo({ content: paragraph("theirs") as never });
      await act(async () => void (await conflicts.record({
        key: tripKeys.page(store.trip.tripId, store.page.id),
        kind: "changed",
        mine: { content: paragraph("queued") },
        base: store.page.updatedAt,
        message: "This page changed since you opened it.",
        at: new Date().toISOString(),
        adopted: false,
      })));

      expect(await screen.findByText("theirs")).toBeTruthy();
      await vi.waitFor(() => expect(conflicts.getSnapshot()[0]?.adopted).toBe(true));
      // Both survive: what was queued (by another tab, for all this screen knows) and what was typed here.
      await vi.waitFor(() => expect(JSON.stringify(conflicts.getSnapshot().map((r) => r.mine))).toContain("Q"));
      expect(JSON.stringify(conflicts.getSnapshot().map((r) => r.mine))).toContain("queued");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      expect(store.bodies).toEqual([]);
    });

    // ADR-098 decision 6: one person's words are never read back to the next.
    it("never saves one account's page draft under the next account", async () => {
      const store = serveRevisions(paragraph("base"));
      rememberPageDraft(store.page.id, { base: store.page.updatedAt, doc: paragraph("A's words") as never });
      detachAccount();
      attachAccount("other", (key) => openDeviceStore(key, memoryAdapter()));
      await deviceStore();
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      // A write of their own is the signal: one of A's words would have gone out before it.
      await userEvent.type(editableBox(), "Z");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
      expect(JSON.stringify(store.bodies)).not.toContain("A's words");
      expect(screen.queryByText("A's words")).toBeNull();
      // Kept for the one who typed it.
      detachAccount();
      attachAccount("acct", (key) => openDeviceStore(key, memoryAdapter()));
      expect(readPageDraft(store.page.id)).not.toBeNull();
    });

    const replayed = (store: ReturnType<typeof serveRevisions>, mine: unknown) =>
      act(async () => void (await conflicts.record({
        key: tripKeys.page(store.trip.tripId, store.page.id),
        kind: "changed",
        mine,
        base: store.page.updatedAt,
        message: "This page changed since you opened it.",
        at: new Date().toISOString(),
        adopted: false,
      })));

    // This tab's last document is saved, not unsent: it must not stand in for what another tab queued.
    it("does not replace a replayed conflict's words with ones this screen already saved", async () => {
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      await userEvent.type(editableBox(), "Q");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
      // The draft goes when the screen has taken the answer.
      await vi.waitFor(() => expect(readPageDraft(store.page.id)).toBeNull());
      store.moveTo({ content: paragraph("theirs") as never });
      await replayed(store, { content: paragraph("other tab") });

      expect(await screen.findByText("theirs")).toBeTruthy();
      await vi.waitFor(() => expect(conflicts.getSnapshot()[0]?.adopted).toBe(true));
      expect(conflicts.getSnapshot().map((r) => r.mine)).toEqual([{ content: paragraph("other tab") }]);
    });

    it("starts the next record's bar afresh once a choice has been acted on", async () => {
      const store = serveRevisions(paragraph("base"));
      const record = (text: string) =>
        conflicts.record({
          key: tripKeys.page(store.trip.tripId, store.page.id),
          kind: "changed",
          mine: { content: paragraph(text) },
          base: null,
          message: "Changed.",
          at: new Date().toISOString(),
          adopted: true,
        });
      await record("first");
      await record("second");
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      const bar = await screen.findByTestId("conflict-bar");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      fireEvent.click(within(bar).getByRole("button", { name: "Keep theirs" }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
      expect(within(screen.getByTestId("conflict-bar")).getByRole("button", { name: "Keep mine" })).toBeTruthy();
      expect(conflicts.getSnapshot()).toHaveLength(1);
    });

    it("keeps the record when Keep mine holds words this page cannot take", async () => {
      const store = serveRevisions(paragraph("base"));
      await conflicts.record({
        key: tripKeys.page(store.trip.tripId, store.page.id),
        kind: "changed",
        mine: { content: { type: "not-a-document" } },
        base: null,
        message: "Changed.",
        at: new Date().toISOString(),
        adopted: true,
      });
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      const bar = await screen.findByTestId("conflict-bar");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      fireEvent.click(within(bar).getByRole("button", { name: "Keep mine" }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
      expect(conflicts.getSnapshot()).toHaveLength(1);
      expect(store.bodies).toEqual([]);
      expect(screen.getByTestId("conflict-bar").textContent).toContain("can't be put back");
    });

    const keyOf = (store: ReturnType<typeof serveRevisions>) => tripKeys.page(store.trip.tripId, store.page.id);
    const words = () => JSON.stringify(conflicts.getSnapshot().map((r) => r.mine));
    /** The server refuses a save that names any revision but the current one. */
    const guard = (store: ReturnType<typeof serveRevisions>) => {
      store.onPatch = (body) =>
        body.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== store.current().updatedAt ? pageChanged() : store.answer(body);
    };
    const rename = async (title: string) => {
      const heading = screen.getByRole("heading", { level: 1 });
      heading.textContent = title;
      await act(async () => void heading.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    };
    /** "one" typed and committed with no signal, so the outbox holds it. */
    async function queueOne(store: ReturnType<typeof serveRevisions>) {
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      setOnline(false);
      await userEvent.type(editableBox(), "one");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(outbox.getSnapshot().pending).toHaveLength(1));
    }
    /** ...then the draft gets words the queued write does not have, as a phone locked mid-sentence leaves it. */
    const draftGets = (store: ReturnType<typeof serveRevisions>, text: string, writer?: string) => {
      const kept = readPageDraft(store.page.id)!;
      rememberPageDraft(store.page.id, { base: kept.base, doc: paragraph(text) as never, writer: writer ?? kept.writer });
    };

    it.each([
      ["made offline, delivered later", true],
      ["made with signal", false],
    ])("does not let a rename %s move the next save past a co-traveller's words", async (_when, offline) => {
      const store = serveRevisions(paragraph("base"));
      guard(store);
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      if (offline) setOnline(false);
      else store.moveTo({ content: paragraph("theirs") as never });
      await rename("Money");
      if (offline) {
        await vi.waitFor(() => expect(outbox.getSnapshot().pending).toHaveLength(1));
        store.moveTo({ content: paragraph("theirs") as never });
        setOnline(true);
        await act(() => replayOutbox());
      }
      await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
      await userEvent.type(editableBox(), "Z");
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));

      await screen.findByTestId("conflict-bar");
      expect(JSON.stringify(store.current().content)).toContain("theirs");
      expect(words()).toContain("Z");
    });

    it("keeps a draft newer than the queued write when that write is delivered", async () => {
      const store = serveRevisions(paragraph("base"));
      await queueOne(store);
      draftGets(store, "one two");
      setOnline(true);
      await act(() => replayOutbox());
      await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
      await vi.waitFor(() => expect(screen.getByTestId("page-save-state").textContent).toBe("Saved"));
      expect(JSON.stringify(readPageDraft(store.page.id))).toContain("one two");
    });

    it.each([
      ["typed on top of it", undefined, 1],
      ["from another session", "someone-else", 2],
    ])("keeps a draft %s in the conflict record when the queued write is refused", async (_how, writer, records) => {
      const store = serveRevisions(paragraph("base"));
      guard(store);
      await queueOne(store);
      draftGets(store, "one two", writer);
      cleanup();
      store.moveTo({ content: paragraph("theirs") as never });
      setOnline(true);
      await act(() => replayOutbox());
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await screen.findByTestId("conflict-bar");
      await vi.waitFor(() => expect(words()).toContain("one two"));
      expect(conflicts.getSnapshot()).toHaveLength(records);
    });

    // *Done editing* pressed while the screen is still reading theirs for a replayed refusal.
    it("does not send a save made during the adoption over theirs", async () => {
      const store = serveRevisions(paragraph("base"));
      guard(store);
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      await userEvent.type(editableBox(), "Q");
      store.moveTo({ content: paragraph("theirs") as never });
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let answerPatch: () => void = () => {};
      const patched = new Promise<void>((resolve) => (answerPatch = resolve));
      server.use(
        http.get("/api/trips/:tripId/pages/:pageId", async () => {
          await held;
          return HttpResponse.json({ page: store.current() });
        }),
      );
      store.onPatch = async (body) => {
        if (body.expectedUpdatedAt === store.current().updatedAt) return store.answer(body);
        await patched;
        return pageChanged();
      };
      await replayed(store, { content: paragraph("queued") });
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
      await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
      // The adoption's read answers first, then the refusal.
      release();
      await screen.findByText("theirs");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      answerPatch();
      await vi.waitFor(() => expect(words()).toContain("Q"));
      // Past the session's idle retry, which is what would send it again.
      await act(async () => void (await vi.advanceTimersByTimeAsync(EDIT_SESSION_IDLE_MS * 2)));
      expect(store.bodies).toHaveLength(1);
      expect(JSON.stringify(store.current().content)).toContain("theirs");
    });

    it("does not say Saved for a write that was refused", async () => {
      const store = serveRevisions(paragraph("base"));
      guard(store);
      await queueOne(store);
      store.moveTo({ content: paragraph("theirs") as never });
      setOnline(true);
      await act(() => replayOutbox());
      await screen.findByTestId("conflict-bar");
      expect(screen.queryByText("Saved")).toBeNull();
    });

    it.each(["a deleted page", "a viewer"])("still shows the words of a refused write on %s", async (who) => {
      const store = serveRevisions(paragraph("base"));
      if (who === "a viewer") server.use(http.get("/api/trips/:tripId/access", () => HttpResponse.json({ access: { tripId: store.trip.tripId, myRole: "viewer", members: [{ userId: "u1", role: "viewer", name: null, email: null, image: null }], invites: [], guests: [], collaboratorsEntitled: true } })));
      else server.use(http.get("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: "not-found" }, { status: 404 })));
      await conflicts.record({ key: keyOf(store), kind: "refused", mine: { content: paragraph("my words") }, base: null, message: "not-found", at: new Date().toISOString(), adopted: true });
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      const bar = await screen.findByTestId("conflict-bar");
      await vi.waitFor(() => expect(within(bar).getByRole("button", { name: "Discard" })).toBeTruthy());
      expect(screen.getByTestId("conflict-bar").textContent).toContain("my words");
    });

    it("shows them to somebody no longer on the trip, under the way home", async () => {
      const store = serveRevisions(paragraph("base"));
      server.use(http.get("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
      await conflicts.record({ key: keyOf(store), kind: "refused", mine: { content: paragraph("my words") }, base: null, message: "forbidden", at: new Date().toISOString(), adopted: true });
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      expect(await screen.findByRole("heading", { name: "You don't have access to this trip" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Back to your trips" })).toBeTruthy();
      await vi.waitFor(() => expect(screen.getByTestId("conflict-bar").textContent).toContain("my words"));
    });

    // IndexedDB answers a copy of what it holds, so the re-read `online` makes is a new record and the
    // screen tries the adoption again.
    it("adopts theirs after a first read that failed, once the outbox runs again", async () => {
      const memory = memoryAdapter();
      const cloning = { ...memory, get: async (key: string) => structuredClone(await memory.get(key)) };
      detachAccount();
      attachAccount("acct", (key) => openDeviceStore(key, cloning));
      await deviceStore();
      const store = serveRevisions(paragraph("base"));
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await screen.findByRole("button", { name: "Edit page" });
      store.moveTo({ content: paragraph("theirs") as never });
      let down = true;
      let failedReads = 0;
      server.use(http.get("/api/trips/:tripId/pages/:pageId", () => (down ? (failedReads++, HttpResponse.error()) : HttpResponse.json({ page: store.current() }))));
      await replayed(store, { content: paragraph("queued") });
      await vi.waitFor(() => expect(failedReads).toBeGreaterThan(0));
      expect(screen.queryByText("theirs")).toBeNull();
      down = false;
      await act(() => replayOutbox());
      expect(await screen.findByText("theirs")).toBeTruthy();
    });
  });

  it("names the revision it last read on every ordinary commit", async () => {
    const store = serveRevisions(paragraph("small"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
    expect(store.bodies[0]!.expectedUpdatedAt).toBe(store.page.updatedAt);
    const afterFirst = store.current().updatedAt;

    // ...and the next session names the revision the first one produced.
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Z");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await vi.waitFor(() => expect(store.bodies).toHaveLength(2));
    expect(store.bodies[1]!.expectedUpdatedAt).toBe(afterFirst);
  });

  // A keepalive with nothing ahead of it knows the revision like any commit.
  it("names the revision on a keepalive with nothing in flight", async () => {
    const store = serveRevisions(paragraph("small"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
    expect(store.bodies[0]!.expectedUpdatedAt).toBe(store.page.updatedAt);
  });

  // **The inverted case, which is the whole fix.** Commit A is in flight when
  // the page unloads. The keepalive cannot know the revision A is about to
  // produce, so it names none and wins by arriving; A still names its own, so
  // if it arrives second it is refused. Naming A's base on the keepalive
  // instead would get the keepalive, the NEWER words, refused every time A
  // landed first.
  it("names no revision on a keepalive that overtakes a commit in flight", async () => {
    const store = serveRevisions(paragraph("small"));
    store.onPatch = () => new Promise<never>(() => {});
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Z");
    window.dispatchEvent(new Event("pagehide"));

    await vi.waitFor(() => expect(store.bodies).toHaveLength(2));
    expect(store.bodies[0]!.expectedUpdatedAt).toBe(store.page.updatedAt);
    expect(store.bodies[1]).not.toHaveProperty("expectedUpdatedAt");
    expect(JSON.stringify(store.bodies[1]!.content)).toContain("Z");
  });

  // Somebody else saved the page while this one was being edited. Their words
  // are data (invariant 3): the page shows them, and the author's are kept and
  // OFFERED, the same offer a reload makes. Never retried as they stand: the
  // same save would be refused again, and it would be the older document.
  it("shows the page as it now stands on page-changed, and offers mine without retrying it", async () => {
    const store = serveRevisions(paragraph("base"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    const theirs = store.moveTo({ content: paragraph("theirs") as never });
    store.onPatch = () => pageChanged();
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));

    const bar = await screen.findByTestId("conflict-bar");
    expect(await screen.findByText("theirs")).toBeTruthy();
    expect(draftText(store.page.id)).toContain("Q");
    expect(screen.queryByTestId("page-save-failure")).toBeNull();
    expect(store.bodies).toHaveLength(1);

    store.onPatch = store.answer;
    // Keep mine holds for ten seconds, with Undo, before it acts.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    fireEvent.click(within(bar).getByRole("button", { name: "Keep mine" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
    await vi.waitFor(() => expect(store.bodies).toHaveLength(2));
    expect(JSON.stringify(store.bodies[1]!.content)).toContain("Q");
    expect(store.bodies[1]!.expectedUpdatedAt).toBe(theirs.updatedAt);
  });

  // M69 part 7: the screen's read of a page goes through the read cache, under
  // the page view's key, which is what lets the device copy hold it.
  it("leaves the page it read in the read cache, under the page view's key", async () => {
    const store = serveRevisions(paragraph("base"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await screen.findByRole("button", { name: "Edit page" });
    expect(peekCached<{ page: { id: string } }>(tripKeys.pageView(store.trip.tripId, store.page.id))?.page.id).toBe(store.page.id);
  });

  // The check that a refused save's page moved is a question for the server. A
  // device copy answering it (no signal) would be the page as it was, and the
  // save would be sent again on a revision that is not the server's.
  it("does not take the device copy for the server's word when the page is re-read after a refusal", async () => {
    const store = serveRevisions(paragraph("base"));
    const device = await openDeviceStore("acct-a", memoryAdapter());
    await device.write(tripKeys.pageView(store.trip.tripId, store.page.id), { page: store.page, publicToken: null, publishable: false });
    attachDeviceStore(device);
    try {
      render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
      await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
      await userEvent.type(editableBox(), "Q");
      server.use(http.get("/api/trips/:tripId/pages/:pageId", () => HttpResponse.error()));
      store.onPatch = () => pageChanged();
      await userEvent.click(screen.getByRole("button", { name: "Done editing" }));

      await vi.waitFor(() => expect(draftText(store.page.id)).toContain("Q"));
      expect(store.bodies).toHaveLength(1);
    } finally {
      attachDeviceStore(null);
    }
  });

  // The refusal is answered by re-reading the page, and the author can still
  // be typing while that read is out. What they type is on the same stale page
  // and the session drops it, so it has to be in what is kept.
  it("keeps what was typed while the refused page was being re-read", async () => {
    const store = serveRevisions(paragraph("base"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    store.moveTo({ content: paragraph("theirs") as never });
    store.onPatch = () => pageChanged();
    let reread: () => void = () => {};
    const held = new Promise<void>((r) => (reread = r));
    server.use(
      http.get("/api/trips/:tripId/pages/:pageId", async () => {
        await held;
        return HttpResponse.json({ page: store.current() });
      }),
    );
    // A keepalive with nothing in flight names the revision, and is refused.
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(store.bodies).toHaveLength(1));
    await userEvent.type(editableBox(), "Z");
    reread();

    await screen.findByTestId("conflict-bar");
    expect(draftText(store.page.id)).toContain("Z");
  });

  // A rename moves `updatedAt` too, and one can land between a commit being
  // sent and arriving: the title blurs as Done is pressed. Only the TITLE
  // changed, so there is nothing to choose between. Sent again, named against
  // the new revision, with nothing offered.
  it("sends again, on the new revision, a save refused only because the title moved", async () => {
    const store = serveRevisions(paragraph("base"));
    render(<PageScreen tripId={store.trip.tripId} pageId={store.page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(editableBox(), "Q");
    const renamed = store.moveTo({ title: "Renamed elsewhere" });
    store.onPatch = (body) => (body.expectedUpdatedAt === renamed.updatedAt ? store.answer(body) : pageChanged());
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));

    await vi.waitFor(() => expect(store.bodies).toHaveLength(2));
    expect(store.bodies[1]!.expectedUpdatedAt).toBe(renamed.updatedAt);
    expect(JSON.stringify(store.bodies[1]!.content)).toContain("Q");
    await waitFor(() => expect(localStorage.getItem(draftKey(store.page.id))).toBeNull());
    expect(screen.queryByTestId("page-draft-offer")).toBeNull();
    expect(screen.queryByTestId("page-save-failure")).toBeNull();
  });
});

// SPEC §35.3 / M27 D6: *"Editing a notebook page always has a way back to the
// trip."* It was "← Notebooks", one level up, with the trip two clicks away.
describe("PageScreen — the breadcrumb", () => {
  function accessAs(myRole: "owner" | "editor" | "viewer" | "suggester") {
    return http.get("/api/trips/:tripId/access", ({ params }) =>
      HttpResponse.json({
        access: {
          tripId: params.tripId,
          myRole,
          members: [{ userId: "u1", role: myRole, name: null, email: null, image: null }],
          invites: [],
          guests: [],
          collaboratorsEntitled: true,
        },
      }),
    );
  }

  // Each test its own trip: `cachedRead` keeps a trip's access answer, and an
  // owner's answer left behind would make the viewer case below pass for the
  // wrong reason.
  async function open(
    tripId: string,
    from: "overview" | null,
    role?: "owner" | "editor" | "viewer" | "suggester" | "unanswered" | "failed",
  ) {
    const trip = tripDetailFixture({ tripId, name: "Japan: Tokyo → Kyoto" });
    const page = pageFixture({ tripId, title: "Packing" });
    const access =
      role === "unanswered"
        ? [http.get("/api/trips/:tripId/access", () => new Promise<never>(() => {}))]
        : role === "failed"
          ? [http.get("/api/trips/:tripId/access", () => HttpResponse.json({ error: "boom" }, { status: 500 }))]
          : role === undefined
            ? []
            : [accessAs(role)];
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      ...access,
    );
    render(<PageScreen tripId={tripId} pageId={page.id} from={from} />);
    return screen.findByRole("navigation", { name: "Breadcrumb" });
  }

  it("leads back to the trip by its short name, then the Notebook, then says where you are", async () => {
    const tripId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const crumbs = await open(tripId, null);

    // Up to the first ':' — the rest of the name is a subtitle.
    expect(within(crumbs).getByRole("link", { name: "← Japan" }).getAttribute("href")).toBe(`/trips/${tripId}`);
    expect(within(crumbs).getByRole("link", { name: "Notebook" }).getAttribute("href")).toBe(
      `/trips/${tripId}/pages`,
    );
    const here = within(crumbs).getByText("Packing");
    expect(here.getAttribute("aria-current")).toBe("page");
    expect(here.tagName).not.toBe("A");
    // And it opened as every page does, in Reading.
    expect(screen.getByRole("button", { name: "Edit page" }).getAttribute("aria-pressed")).toBe("false");
  });

  // Overview's Edit sent the reader: the page is open for editing, and the way
  // back names where they were.
  it("from Overview's Edit, opens for editing and goes back to the Overview", async () => {
    const tripId = "8b2c3d4e-5f60-4b7c-9d8e-0f1a2b3c4d5e";
    const crumbs = await open(tripId, "overview", "owner");

    expect(within(crumbs).getByRole("link", { name: "← Japan overview" }).getAttribute("href")).toBe(
      `/trips/${tripId}`,
    );
    expect((await screen.findByRole("button", { name: "Done editing" })).getAttribute("aria-pressed")).toBe("true");
  });

  // The editor must not open for a viewer even for the moment before the
  // role read lands, and a read that fails is not an answer that says "edit".
  //
  // **Nor is the CONTROL there while the role is unknown** (Mitchell,
  // 2026-10-01): offering "Edit page" and then taking it away when the read
  // says viewer is a flash of something a viewer may not do. Nothing renders
  // in its place until the answer lands. A read that FAILS is not "viewer",
  // and gets the toggle, as the board does (TripProvider: an unknown role
  // behaves as before roles existed; the server is the boundary).
  it("stays in Reading until the role is known, and when it cannot be known", async () => {
    await open("ad4e5f60-7182-4d9e-8f0a-2b3c4d5e6f70", "overview", "unanswered");
    expect(screen.queryByRole("button", { name: "Edit page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull();
    cleanup();

    const failed = vi.fn();
    server.events.on("response:mocked", ({ request }) => {
      if (request.url.endsWith("/access")) failed();
    });
    await open("be5f6071-8293-4e0f-9a1b-3c4d5e6f7081", "overview", "failed");
    await waitFor(() => expect(failed).toHaveBeenCalled());
    // One task for the client's `.then` to run: without it the assertion
    // below would read the state from BEFORE the failed read landed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByRole("button", { name: "Edit page" }).getAttribute("aria-pressed")).toBe("false");
    server.events.removeAllListeners();
  });

  // Overview withholds Edit from a viewer, but a URL can be typed or shared.
  it("keeps a viewer who arrives that way in Reading", async () => {
    const tripId = "9c3d4e5f-6071-4c8d-8e9f-1a2b3c4d5e6f";
    const roleAnswered = watchRole();
    await open(tripId, "overview", "viewer");
    await roleAnswered();

    expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Packing" }).getAttribute("contenteditable")).toBe("false");
  });

  /**
   * Call BEFORE `open`; await what it returns to be one task past the access
   * read's answer, so the screen's `.then` has run.
   */
  function watchRole() {
    const answered = vi.fn();
    server.events.on("response:mocked", ({ request }) => {
      if (request.url.endsWith("/access")) answered();
    });
    const settle = async () => {
      // Tolerated here, and asserted by the caller AFTER what it is about, so
      // a screen that never reads the role fails on the control it shows
      // rather than on this wait.
      await waitFor(() => expect(answered).toHaveBeenCalled()).catch(() => undefined);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      server.events.removeAllListeners();
    };
    return Object.assign(settle, { answered });
  }

  // **A viewer cannot edit a notebook** (Mitchell, 2026-10-01). The toggle
  // used to be offered to everyone, "the server is the boundary" — which put
  // a viewer in an editor whose every save came back 403. The page now reads
  // the role on every arrival and offers no way into Editing to a viewer.
  it("offers a viewer no Edit page, and so no way into Editing", async () => {
    const tripId = "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f";
    const roleAnswered = watchRole();
    await open(tripId, null, "viewer");
    await roleAnswered();

    expect(screen.queryByRole("button", { name: "Edit page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Insert a widget" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Packing" }).getAttribute("contenteditable")).toBe("false");
    // And the above was asserted with the role KNOWN, not merely pending.
    expect(roleAnswered.answered).toHaveBeenCalled();
  });

  // Spec §2.2: the notebook stays read-only for a suggester, exactly as for a
  // viewer — they suggest on the board and nowhere else. Arriving from
  // Overview's Edit is the path that would otherwise open Editing unasked.
  it("gives a suggester the page exactly as a viewer gets it", async () => {
    const tripId = "e3f4a5b6-c7d8-4e9f-8a1b-2c3d4e5f6071";
    const roleAnswered = watchRole();
    await open(tripId, "overview", "suggester");
    await roleAnswered();

    expect(screen.queryByRole("button", { name: "Edit page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Packing" }).getAttribute("contenteditable")).toBe("false");
    expect(roleAnswered.answered).toHaveBeenCalled();
  });

  // M45 D4, ADR-068 §2: ⌘K's *Edit › Notebook* is the toolbar's toggle, so
  // what the palette turns on the button turns off, and the reverse.
  it("turns editing on and off from ⌘K by the toolbar's own toggle", async () => {
    await open("f4a5b6c7-d8e9-4f0a-9b1c-2d3e4f506172", null, "editor");
    await screen.findByRole("button", { name: "Edit page" });
    expect(findPaletteCommand("notebook-editing")?.target?.label).toBe("Turn editing on");

    act(() => void runPaletteCommand("notebook-editing"));
    expect(screen.getByRole("button", { name: "Done editing" }).getAttribute("aria-pressed")).toBe("true");
    expect(findPaletteCommand("notebook-editing")?.target?.label).toBe("Turn editing off");

    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    act(() => void runPaletteCommand("notebook-editing"));
    expect(screen.getByRole("button", { name: "Done editing" }).getAttribute("aria-pressed")).toBe("true");
    act(() => void runPaletteCommand("notebook-editing"));
    expect(screen.getByRole("button", { name: "Edit page" }).getAttribute("aria-pressed")).toBe("false");
  });

  // ADR-072 §5: what the page withholds from its toolbar, ⌘K withholds too.
  it("offers a viewer no Edit › Notebook in ⌘K", async () => {
    const roleAnswered = watchRole();
    await open("a5b6c7d8-e9f0-4a1b-8c2d-3e4f50617283", null, "viewer");
    await roleAnswered();

    expect(roleAnswered.answered).toHaveBeenCalled();
    expect(findPaletteCommand("notebook-editing")).toBeUndefined();
  });

  it("still offers an editor Edit page, which opens Editing", async () => {
    const tripId = "d2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f60";
    await open(tripId, null, "editor");

    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    expect(screen.getByRole("button", { name: "Done editing" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("heading", { level: 1, name: "Packing" }).getAttribute("contenteditable")).toBe("true");
  });
});

// KI-2026-09-20-e. A slow read used to paint the word `Loading…` alone, which
// is the flicker Mitchell saw going Overview → Edit Overview. The page is now
// not there until its data is, the rule the trip board already follows. The
// trip read never settles here, so the screen is held in exactly the window
// the word used to fill.
describe("PageScreen while its first read is pending", () => {
  it("paints no loading word", () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => new Promise<never>(() => {})),
    );

    const { container } = render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    expect(container.textContent).not.toMatch(/Loading/);
  });

  // Mitchell, PR #269 preview: "Theres no skeleton loading page when opening a
  // notebook". Not a word (above) and not a blank frame either: the toolbar
  // row and the document card, outlined.
  it("draws the notebook's shape in outlines", () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => new Promise<never>(() => {})),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    expect(screen.getByRole("status", { name: "Loading this notebook" })).toBeTruthy();
    expect(screen.getByTestId("notebook-skeleton")).toBeTruthy();
    expect(screen.getAllByTestId("notebook-skeleton-line").length).toBeGreaterThan(0);
  });
});

// KI-2026-09-24-t, the guard at the top of this file. The first test ends with
// its unmount commit queued behind a PATCH it never lets answer; the second
// lets it answer, so the queued write is sent during the second test. Without
// the guard, the second test's handler takes it. The pair runs in order and
// must stay together.
describe("PageScreen — a write left behind by an earlier test", () => {
  let releaseEarlier: (() => void) | undefined;

  it("ends with its unmount commit queued behind a slow one", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    const answered = new Promise<void>((resolve) => (releaseEarlier = resolve));
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", async () => {
        await answered;
        return HttpResponse.json({ page: { ...page, updatedAt: new Date().toISOString() } });
      }),
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    const box = () => screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(box(), "Q");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    await userEvent.type(box(), "Z");
  });

  it("is not answered by the next test's handlers", async () => {
    expect(releaseEarlier, "runs only after the test above").toBeDefined();
    const trip = tripDetailFixture();
    const page = pageFixture({ tripId: trip.tripId });
    const mine: string[] = [];
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", ({ params }) => {
        mine.push(params.pageId as string);
        return HttpResponse.json({ page });
      }),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    // Cleared first: an earlier test's refusal would end the wait below
    // before this pair's write had been sent at all.
    refusedWrites.length = 0;
    releaseEarlier?.();
    await vi.waitFor(() => expect(mine.length + refusedWrites.length).toBeGreaterThan(0));
    expect(mine).toEqual([]);
  });
});

// *Undo reset* is gated like *Reset to default*: Reading only. In Editing the
// session holds words the log has not seen yet, and the undo replaced the
// editor's document with the version before the reset, losing them without a
// word (review of the reset PR, 2026-09-27). Hidden rather than dismissed, so
// an owner who opens Editing and changes nothing still has the undo after.
describe("PageScreen — Undo reset", () => {
  it("is not offered while Editing, and is again back in Reading", async () => {
    const trip = tripDetailFixture();
    const page = pageFixture({
      tripId: trip.tripId,
      title: "Money",
      actorId: SYSTEM_ACTOR_ID,
      seedKey: "money",
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "My own budget" }] }] },
    });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      http.get("/api/trips/:tripId/access", ({ params }) =>
        HttpResponse.json({
          access: {
            tripId: params.tripId,
            myRole: "owner",
            members: [{ userId: "u1", role: "owner", name: null, email: null, image: null }],
            invites: [],
            guests: [],
            collaboratorsEntitled: true,
          },
        }),
      ),
    );

    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    // Behind the `⋯` since Mitchell's PR #269 preview: not in the toolbar
    // until the menu is opened.
    const more = await screen.findByRole("button", { name: "More notebook actions" });
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
    await userEvent.click(more);
    await userEvent.click(await screen.findByRole("button", { name: "Reset to default" }));
    await userEvent.click(await screen.findByRole("button", { name: "Reset notebook" }));
    expect(await screen.findByRole("button", { name: "Undo reset" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(screen.queryByRole("button", { name: "Undo reset" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    expect(await screen.findByRole("button", { name: "Undo reset" })).toBeTruthy();
  });
});

// M52, Mitchell on PR 537 (2026-10-23): the notebook's assistant panel holds
// the trip's chat as the board's does, an *Ask · Chat* switch on the floating
// panel and the phone's sheet alike, with the same reader's role behind it.
// The tab is the board's rule (`tripHasChat`): a trip of two or more, never a
// solo one, and kept for a member the chat refuses, whose 403 the tab says out
// loud. A notebook's *Trip chat* shows the last messages and opens that tab in
// place for a reader with someone to chat with (`hasTripChat`); on a solo trip
// it says how to get a chat and opens nothing (Mitchell, PR 537 walk); a
// reader the chat is not for gets none (decision 15, SPEC §27: nothing renders
// disabled).
describe("PageScreen: a notebook's Trip chat", () => {
  const said = ChatMessage.parse({
    messageId: "6e9a2c9e-0000-4b6e-9d3f-2b1a5c8d7e61",
    authorId: "u-bea",
    createdAt: "2026-10-13T10:00:00.000Z",
    editedAt: null,
    removed: false,
    body: "Train at nine?",
  });
  // `access` a promise: a member's read, answered once it settles.
  function chatNotebook(
    members: { userId: string; role: "owner" | "viewer" }[],
    access: "member" | "refused" | "failed" | Promise<void> = "member",
    me?: string,
  ) {
    const trip = tripDetailFixture({ members });
    const widget = insertWidget("chat.recent");
    if (!widget.ok) throw new Error("could not build Trip chat");
    const page = pageFixture({ tripId: trip.tripId, content: newPageDoc([{ type: "paragraph", content: [widget.node as MacroNode] }]) });
    server.use(
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
      http.get("/api/trips/:tripId/access", async ({ params }) => {
        if (access instanceof Promise) await access;
        return access === "refused"
          ? HttpResponse.json({ error: "forbidden" }, { status: 403 })
          : access === "failed"
            ? HttpResponse.json({ error: "internal" }, { status: 500 })
            : HttpResponse.json({
          access: {
            tripId: params.tripId,
            myRole: "owner",
            members: members.map((m) => ({ ...m, name: null, email: null, image: null })),
            invites: [],
            guests: [],
            collaboratorsEntitled: true,
            accessRev: `members-${members.length}`,
          },
        });
      }),
    );
    const screenEl = <PageScreen tripId={trip.tripId} pageId={page.id} />;
    render(me === undefined ? screenEl : <SessionUserProvider initialUser={{ id: me }}>{screenEl}</SessionUserProvider>);
    return trip;
  }
  const pair = [{ userId: "u1", role: "owner" as const }, { userId: "u-bea", role: "viewer" as const }];

  const card = { name: "Trip chat Open chat" };
  // "Edit page" waits out the role read, which says whether there is a chat.
  const openAssistant = async () => {
    await screen.findByRole("button", { name: "Edit page" });
    await userEvent.click(screen.getByTestId("assistant-launcher"));
    return screen.getByRole("complementary", { name: "Assistant" });
  };
  const chatTab = { name: "Chat" };
  const chatPanel = () => within(screen.getByRole("complementary", { name: "Assistant" })).getByRole("tabpanel", { name: "Chat" });

  it("gives a chat member's assistant panel a Chat tab beside Ask", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair);

    const panel = await openAssistant();
    await within(panel).findByRole("tab", chatTab);
    expect(within(panel).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Chat", "Ask"]);
  });

  it("opens the panel on Chat in place when the Trip chat card is tapped, with focus in its composer", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair);
    const widget = await screen.findByRole("button", card);
    await waitFor(() => expect(widget.textContent).toContain("Train at nine?"));

    await userEvent.click(widget);
    // The board's own chat panel, reading the one subscription the card reads.
    expect(await within(chatPanel()).findByText("Train at nine?")).toBeTruthy();
    // Into the panel, as the board's opener takes it, not left on the card.
    expect(within(chatPanel()).getByRole("combobox", { name: "Message" }).matches(":focus")).toBe(true);
  });

  // Mitchell, PR 537 walk (2026-10-24): a chat nobody has written in yet is
  // the same card, saying so, and still the way into the conversation.
  it("draws a chat with no messages as the card, which opens the panel on Chat", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [] }).handlers);
    chatNotebook(pair);
    const widget = await screen.findByRole("button", card);
    expect(await within(widget).findByText("No messages yet")).toBeTruthy();

    await userEvent.click(widget);
    expect(within(chatPanel()).getByRole("combobox", { name: "Message" })).toBeTruthy();
  });

  it("opens the phone's sheet on Chat when the Trip chat card is tapped", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: query === "(max-width: 767px)", media: query, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    try {
      server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
      chatNotebook(pair);

      await userEvent.click(await screen.findByRole("button", card));
      const sheet = await screen.findByRole("dialog", { name: "Chat" });
      expect(within(sheet).getByRole("tabpanel", { name: "Chat" })).toBeTruthy();
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  // ADR-069: *Open chat* is the trip's, on whichever of its screens is up.
  it("offers ⌘K's Open chat, which opens the panel on Chat", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair);
    await screen.findByRole("button", { name: "Edit page" });

    await waitFor(() => expect(findPaletteCommand("chat")?.action).toBe("Open chat"));
    act(() => void runPaletteCommand("chat"));
    expect(await within(chatPanel()).findByText("Train at nine?")).toBeTruthy();
  });

  // D6, as on the board: the owner deletes anyone's message.
  it("lets the trip's owner delete another member's message", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair, "member", "u1");

    await userEvent.click(await screen.findByRole("button", card));
    await userEvent.click(await within(chatPanel()).findByRole("button", { name: /^Actions for .*'s message$/ }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Delete"]);
  });

  // ADR-067's 2026-10-23 amendment: the asker accepts the assistant's
  // suggestion where they read it, here as on the board.
  it("offers the asker Accept on the assistant's suggestion", async () => {
    const suggestionId = uuidFrom(9, 537);
    const reply = ChatMessage.parse({
      messageId: uuidFrom(2, 537),
      authorId: "assistant",
      kind: "assistant",
      requestedBy: "u1",
      replyTo: said.messageId,
      suggestionId,
      createdAt: "2026-10-13T10:01:00.000Z",
      editedAt: null,
      removed: false,
      body: "I can push dinner back an hour.",
    });
    const trip = chatNotebook(pair, "member", "u1");
    const change = SuggestionChange.parse({
      id: uuidFrom(21, 537),
      suggestionId,
      tripId: trip.tripId,
      authorId: "u1",
      note: null,
      createdAt: "2026-10-13T10:01:00.000Z",
      commands: [{ type: "SetTripName", tripId: trip.tripId, name: "Lisbon" }],
      description: "Rename the trip",
      status: "pending",
      dependsOn: [],
      resolvedBy: null,
      resolvedAt: null,
      via: "assistant",
      requestedBy: "u1",
    });
    server.use(
      ...makeChatHandlers({ viewerId: "u1", messages: [said, reply] }).handlers,
      http.get("/api/trips/:tripId/suggestions", () => HttpResponse.json({ changes: [change], rev: "1" })),
    );

    await userEvent.click(await screen.findByRole("button", card));
    const suggestion = await within(chatPanel()).findByRole("group", { name: "The assistant's suggestion" });
    expect(within(suggestion).getByRole("button", { name: "Accept" })).toBeTruthy();
  });

  // A second `@assistant` reply on a later poll: the chat re-reads on its
  // revision, and only the suggestions' revision re-reads the list its Accept
  // comes from. Without that, the new card offers nothing until a remount.
  it("offers Accept on a suggestion that arrives on a later poll", async () => {
    const trip = chatNotebook(pair, "member", "u1");
    const suggested = (n: number) => {
      const suggestionId = uuidFrom(9 + n, 537);
      const reply = ChatMessage.parse({
        messageId: uuidFrom(2 + n, 537),
        authorId: "assistant",
        kind: "assistant",
        requestedBy: "u1",
        replyTo: said.messageId,
        suggestionId,
        createdAt: `2026-10-13T10:0${n}:00.000Z`,
        editedAt: null,
        removed: false,
        body: `Suggestion ${n}`,
      });
      const change = SuggestionChange.parse({
        id: uuidFrom(21 + n, 537),
        suggestionId,
        tripId: trip.tripId,
        authorId: "u1",
        note: null,
        createdAt: `2026-10-13T10:0${n}:00.000Z`,
        commands: [{ type: "SetTripName", tripId: trip.tripId, name: `Lisbon ${n}` }],
        description: "Rename the trip",
        status: "pending",
        dependsOn: [],
        resolvedBy: null,
        resolvedAt: null,
        via: "assistant",
        requestedBy: "u1",
      });
      return { reply, change };
    };
    const first = suggested(1);
    const second = suggested(2);
    let rev = "1";
    let messages = [said, first.reply];
    let changes = [first.change];
    server.use(
      http.get("/api/trips/:tripId/chat", () => HttpResponse.json({ messages, hasEarlier: false, unread: 0, canPost: true })),
      http.get("/api/trips/:tripId/suggestions", () => HttpResponse.json({ changes, rev })),
      http.get("/api/trips/:tripId/events", () =>
        HttpResponse.json({ headSeq: 0, events: [], resync: false, suggestionsRev: rev, chatRev: rev }),
      ),
    );
    await userEvent.click(await screen.findByRole("button", card));
    await within(chatPanel()).findByRole("button", { name: "Accept" });

    rev = "2";
    messages = [said, first.reply, second.reply];
    changes = [first.change, second.change];
    // Coming back to the tab polls; dispatched on every retry, as above.
    await waitFor(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      expect(within(chatPanel()).getAllByRole("button", { name: "Accept" })).toHaveLength(2);
    });
  });

  it("is no control while the page is being edited", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair);
    await screen.findByRole("button", card);

    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(await within(await screen.findByRole("group", { name: "Trip chat" })).findByText("Train at nine?")).toBeTruthy();
    expect(screen.queryByRole("button", card)).toBeNull();
  });

  // A solo trip has no chat anywhere, board and notebook alike (Mitchell on
  // PR 537): no ⌘K Open chat, and the assistant alone in the panel, a
  // remembered Chat included. The card stays, saying how to get a chat, and
  // opens nothing (Mitchell, PR 537 walk, 2026-10-24).
  it("gives a reader alone on the trip only the assistant, and a Trip chat card saying why there is no chat", async () => {
    window.localStorage.setItem("assistant:tab", "chat");
    chatNotebook([{ userId: "u1", role: "owner" }]);

    const solo = await screen.findByRole("group", { name: "Trip chat" });
    expect(within(solo).getByText("Add other travelers to see the trip chat")).toBeTruthy();
    expect(screen.queryByRole("button", card)).toBeNull();
    const panel = await openAssistant();
    expect(within(panel).queryAllByRole("tab")).toEqual([]);
    expect(within(panel).getByRole("textbox", { name: "Question for the assistant" })).toBeTruthy();
    expect(findPaletteCommand("chat")).toBeUndefined();
  });

  // Who is on the trip moves while the notebook is open: the poll's
  // `accessRev`, and the access read it sends for, as on the board (PR 537
  // round 12). Coming back to the tab polls; dispatched on every retry.
  async function membersMove(members: { userId: string; role: "owner" | "viewer" }[], seen: () => void) {
    const accessRev = `members-${members.length}`;
    server.use(
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev })),
      http.get("/api/trips/:tripId/access", ({ params }) =>
        HttpResponse.json({
          access: {
            tripId: params.tripId,
            myRole: "owner",
            members: members.map((m) => ({ ...m, name: null, email: null, image: null })),
            invites: [],
            guests: [],
            collaboratorsEntitled: true,
            accessRev,
          },
        }),
      ),
    );
    await waitFor(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      seen();
    });
  }

  it("takes the chat away when the last other member leaves: no Chat tab or Open chat, and the card says why", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair);
    await userEvent.click(await screen.findByRole("button", card));
    await within(chatPanel()).findByText("Train at nine?");

    const panel = screen.getByRole("complementary", { name: "Assistant" });
    await membersMove([pair[0]!], () => expect(within(panel).queryAllByRole("tab")).toEqual([]));
    expect(within(panel).getByRole("textbox", { name: "Question for the assistant" })).toBeTruthy();
    // The card hears of it a render later (`usePhoneAskEntry` publishes in an effect).
    await waitFor(() => expect(screen.queryByRole("button", card)).toBeNull());
    expect(within(screen.getByRole("group", { name: "Trip chat" })).getByText("Add other travelers to see the trip chat")).toBeTruthy();
    expect(findPaletteCommand("chat")).toBeUndefined();

    // Someone joining again does not pull the panel back onto Chat.
    await membersMove(pair, () => expect(within(panel).getByRole("tab", chatTab)).toBeTruthy());
    expect(within(panel).getByRole("tab", { name: "Ask" }).getAttribute("aria-selected")).toBe("true");
  });

  it("offers the chat once someone joins a trip the reader was alone on", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook([pair[0]!]);
    const panel = await openAssistant();
    expect(within(panel).queryAllByRole("tab")).toEqual([]);

    await membersMove(pair, () => expect(within(panel).getByRole("tab", chatTab)).toBeTruthy());
    expect(await screen.findByRole("button", card)).toBeTruthy();
    expect(findPaletteCommand("chat")?.action).toBe("Open chat");
  });

  // A share link's reader holds no role on the trip: its access read is
  // refused, as it is for anyone who is not a member.
  it("gives a reader the trip's access read refuses no Chat tab", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair, "refused");

    expect(within(await openAssistant()).queryByRole("tab", chatTab)).toBeNull();
    expect(screen.queryByRole("button", card)).toBeNull();
    // No member, so not a solo trip's card either: nothing at all.
    expect(screen.queryByRole("group", { name: "Trip chat" })).toBeNull();
    expect(findPaletteCommand("chat")).toBeUndefined();
  });

  // The access read unanswered (a 5xx, a dropped connection) says nothing of
  // who this is, so the notebook keeps the board's tab, as the board does when
  // its own read fails: the chat's own refusal is what a stranger then sees.
  // And the card beside it (PR 537 round 17): a notebook that offers the chat
  // in its panel does not say on the page that the chat is not for this reader.
  it("keeps the Chat tab, Open chat and the Trip chat card when the trip's access read fails", async () => {
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair, "failed");

    const widget = await screen.findByRole("button", card);
    await waitFor(() => expect(widget.textContent).toContain("Train at nine?"));
    // Counted too, as for any member: the count is the chat's, not the access read's.
    expect(await within(await openAssistant()).findByRole("tab", { name: "Chat, 1 unread message" })).toBeTruthy();
    expect(findPaletteCommand("chat")?.action).toBe("Open chat");
    await userEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(await screen.findByRole("group", { name: "Trip chat" })).toBeTruthy();
    expect(screen.queryByText(/shown to people who can see the trip's chat/)).toBeNull();
  });

  // A cold load reads the trip's access after the page has drawn. Until it
  // answers, the card's frame holds its place and is no control (round 17), so
  // nothing is pushed down under a reader's tap when it does.
  it("holds the Trip chat card's place, and opens nothing, until the access read answers", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    chatNotebook(pair, answered);

    const frame = await screen.findByRole("group", { name: "Trip chat" });
    expect(frame.getAttribute("aria-busy")).toBe("true");
    expect(within(frame).getAllByTestId("chat-recent-skeleton")).toHaveLength(2);
    expect(screen.queryByRole("button", card)).toBeNull();
    expect(within(frame).queryByText("Open chat")).toBeNull();

    answer();
    const widget = await screen.findByRole("button", card);
    await waitFor(() => expect(widget.textContent).toContain("Train at nine?"));
  });

  // The access read answered and the chat's own first read still out (it
  // waits for idle): the card keeps the skeleton until the messages are known,
  // rather than dropping to an empty card and growing again (round 18).
  it("holds the Trip chat card's place until the chat's first read answers", async () => {
    let asked!: () => void;
    const chatAsked = new Promise<void>((resolve) => (asked = resolve));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    server.use(...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers);
    // Registered after, so it comes first, holds the read, then hands it on.
    server.use(
      http.get("/api/trips/:tripId/chat", async () => {
        asked();
        await answered;
        return undefined;
      }),
    );
    chatNotebook(pair);

    await screen.findByRole("button", { name: "Edit page" });
    await chatAsked;
    const frame = screen.getByRole("group", { name: "Trip chat" });
    expect(frame.getAttribute("aria-busy")).toBe("true");
    expect(within(frame).getAllByTestId("chat-recent-skeleton")).toHaveLength(2);
    expect(screen.queryByRole("button", card)).toBeNull();

    answer();
    const widget = await screen.findByRole("button", card);
    await waitFor(() => expect(widget.textContent).toContain("Train at nine?"));
  });

  // A first read that fails ends the wait: the card opens the chat, whose
  // panel says what went wrong, rather than staying a skeleton for good.
  it("stops holding the Trip chat card's place when the chat's first read fails", async () => {
    server.use(http.get("/api/trips/:tripId/chat", () => HttpResponse.json({ error: "internal" }, { status: 500 })));
    chatNotebook(pair);

    const widget = await screen.findByRole("button", card);
    expect(widget.getAttribute("aria-busy")).toBeNull();
    expect(within(widget).queryAllByTestId("chat-recent-skeleton")).toEqual([]);
  });

  // Removed from the trip while it still lists them: the chat's 403 is the
  // answer, and the tab is what says so (M46, KI-2026-10-05-h).
  it("gives a reader the chat refuses no Trip chat, and a Chat tab that says why", async () => {
    let asked!: () => void;
    const refused = new Promise<void>((resolve) => (asked = resolve));
    server.use(
      http.get("/api/trips/:tripId/chat", () => {
        asked();
        return HttpResponse.json({ error: "forbidden" }, { status: 403 });
      }),
    );
    chatNotebook(pair);

    await refused;
    const panel = await openAssistant();
    await userEvent.click(await within(panel).findByRole("tab", chatTab));
    expect(within(chatPanel()).getByRole("link", { name: "Back to your trips" })).toBeTruthy();
    expect(screen.queryByRole("button", card)).toBeNull();
    expect(screen.queryByRole("group", { name: "Trip chat" })).toBeNull();
  });

  // Removed while the panel is open on Chat: the panel stays on Chat and says
  // why, rather than turning into Ask under a ⌘K that still thinks it is Chat.
  it("keeps a panel open on Chat on Chat when a send is refused for access", async () => {
    server.use(
      http.post("/api/trips/:tripId/chat", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })),
      ...makeChatHandlers({ viewerId: "u1", messages: [said] }).handlers,
    );
    chatNotebook(pair, "member", "u1");

    await userEvent.click(await screen.findByRole("button", card));
    await userEvent.type(await within(chatPanel()).findByRole("combobox", { name: "Message" }), "Still here?{Enter}");
    await waitFor(() => expect(within(chatPanel()).getByRole("link", { name: "Back to your trips" })).toBeTruthy());
  });
});

// Who is on the trip, and as what, moves while a notebook is open: the poll's
// `accessRev`, and the access read it sends for (PR 537 rounds 12 and 13).
describe("PageScreen: the trip's access moving under an open page", () => {
  type Member = { userId: string; role: "owner" | "editor" | "viewer" };
  const pair: Member[] = [
    { userId: "u1", role: "editor" },
    { userId: "u-bea", role: "owner" },
  ];
  const accessBody = (tripId: unknown, myRole: Member["role"], members: Member[], accessRev: string, invites: object[] = []) => ({
    access: {
      tripId,
      myRole,
      members: members.map((m) => ({ ...m, name: null, email: null, image: null })),
      invites,
      guests: [],
      collaboratorsEntitled: true,
      accessRev,
    },
  });
  // A trip id of its own each time: `cachedRead` keeps each trip's answer.
  function notebook(members: Member[]) {
    const trip = tripDetailFixture({ tripId: crypto.randomUUID(), members });
    const page = pageFixture({ tripId: trip.tripId, title: "Packing" });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    return page;
  }
  // Coming back to the tab polls; dispatched on every retry.
  const pollUntil = (seen: () => void) =>
    waitFor(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      seen();
    });

  // Finding 1: the load's read is the one that settles the editing role, so a
  // poll's re-read started while it is slow must not drop it. Here the re-read
  // fails, which leaves the load's answer as the only one there will be.
  it("still settles the editing role when a poll's re-read crosses a slow load and fails", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    let polls = 0;
    let rev = "r1";
    server.use(
      http.get("/api/trips/:tripId/events", () => {
        polls++;
        return HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: rev });
      }),
      http.get("/api/trips/:tripId/access", async ({ params }) => {
        if (++reads > 1) return HttpResponse.json({ error: "internal" }, { status: 500 });
        await held;
        return HttpResponse.json(accessBody(params.tripId, "editor", pair, "r1"));
      }),
    );
    notebook(pair);
    await screen.findByRole("article");

    // The first poll is the baseline; one on a new rev re-reads.
    await pollUntil(() => expect(polls).toBeGreaterThan(0));
    rev = "r2";
    await pollUntil(() => expect(reads).toBe(2));
    release();

    expect(await screen.findByRole("button", { name: "Edit page" })).toBeTruthy();
  });

  // Finding 2: an editor made a viewer leaves Editing, and loses the toggle,
  // rather than keep typing into saves that come back 403. What they typed is
  // kept in the browser by the refused save, as any refused save keeps it.
  it("takes an editor made a viewer out of Editing, keeping what they typed", async () => {
    server.use(
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: "r1" })),
      http.get("/api/trips/:tripId/access", ({ params }) => HttpResponse.json(accessBody(params.tripId, "editor", pair, "r1"))),
    );
    const page = notebook(pair);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box, "Q");
    await pollUntil(() => expect(screen.getByRole("button", { name: "Done editing" })).toBeTruthy());

    const demoted: Member[] = [{ userId: "u1", role: "viewer" }, pair[1]!];
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })),
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: "r2" })),
      http.get("/api/trips/:tripId/access", ({ params }) => HttpResponse.json(accessBody(params.tripId, "viewer", demoted, "r2"))),
    );
    await pollUntil(() => expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Edit page" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Packing" }).getAttribute("contenteditable")).toBe("false");
    await waitFor(() => expect(localStorage.getItem(`page_draft:${page.id}`) ?? "").toContain("Q"));
  });

  // Round 14, finding 1: a save refused for the role is not retried every idle
  // minute nor called something that "will be tried again". The page says the
  // role changed, and given it back, offers what they typed.
  it("tells a demoted editor plainly, stops retrying, and offers their words back on promotion", async () => {
    let rev = "r1";
    let role: Member["role"] = "editor";
    const patches: string[] = [];
    let refuse = false;
    server.use(
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: rev })),
      http.get("/api/trips/:tripId/access", ({ params }) =>
        HttpResponse.json(accessBody(params.tripId, role, [{ userId: "u1", role }, pair[1]!], rev)),
      ),
    );
    const page = notebook(pair);
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", async ({ request }) => {
        const body = JSON.stringify(await request.json());
        patches.push(body);
        if (refuse) return HttpResponse.json({ error: "forbidden" }, { status: 403 });
        return HttpResponse.json({ page: { ...page, updatedAt: page.updatedAt } });
      }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    await userEvent.type(box, "Q");
    await pollUntil(() => expect(screen.getByRole("button", { name: "Done editing" })).toBeTruthy());

    const idleTimers = vi.spyOn(globalThis, "setTimeout");
    refuse = true;
    role = "viewer";
    rev = "r2";
    await pollUntil(() => expect(screen.getByText(/You can no longer edit this page/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Retry saving" })).toBeNull();
    expect(screen.queryByText(/will be tried again/)).toBeNull();
    // A refused save that is still retried re-arms the idle commit.
    expect(idleTimers.mock.calls.filter(([, ms]) => ms === EDIT_SESSION_IDLE_MS)).toHaveLength(0);
    expect(localStorage.getItem(`page_draft:${page.id}`) ?? "").toContain("Q");

    refuse = false;
    role = "editor";
    rev = "r3";
    const sent = patches.length;
    await pollUntil(() => expect(screen.getByRole("button", { name: "Restore mine" })).toBeTruthy());
    await userEvent.click(screen.getByRole("button", { name: "Restore mine" }));
    await waitFor(() => expect(patches.slice(sent).some((p) => p.includes("Q"))).toBe(true));
  });

  // A load held until a poll's re-read has answered: the shape findings 2 and
  // 3 of round 14 are about.
  async function reReadBeforeLoad(reRead: Member["role"], from: "overview" | null) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    let polls = 0;
    let loadAnswered = false;
    let rev = "r1";
    server.use(
      http.get("/api/trips/:tripId/events", () => {
        polls++;
        return HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: rev });
      }),
      http.get("/api/trips/:tripId/access", async ({ params }) => {
        if (++reads > 1) return HttpResponse.json(accessBody(params.tripId, reRead, [{ userId: "u1", role: reRead }, pair[1]!], "r2"));
        await held;
        loadAnswered = true;
        return HttpResponse.json(accessBody(params.tripId, "editor", pair, "r1"));
      }),
    );
    const trip = tripDetailFixture({ tripId: crypto.randomUUID(), members: pair });
    const page = pageFixture({ tripId: trip.tripId, title: "Packing" });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} from={from} />);
    await screen.findByRole("article");
    await pollUntil(() => expect(polls).toBeGreaterThan(0));
    rev = "r2";
    await pollUntil(() => expect(reads).toBe(2));
    release();
    await waitFor(() => expect(loadAnswered).toBe(true));
  }

  // Round 14, finding 2: Overview's Edit opens Editing whichever read settles
  // the role first.
  it("opens Overview's Edit in Editing when a poll's re-read answers before a slow load", async () => {
    await reReadBeforeLoad("editor", "overview");
    expect(await screen.findByRole("button", { name: "Done editing" })).toBeTruthy();
  });

  // Round 14, finding 3: once a re-read has answered, the slow load's older
  // answer is dropped rather than put back over it.
  it("keeps a re-read's viewer answer over a slow load's older editor one", async () => {
    await reReadBeforeLoad("viewer", "overview");
    await expect(screen.findByRole("button", { name: /^(Edit page|Done editing)$/ }, { timeout: 500 })).rejects.toThrow();
  });

  // Round 15, finding 2: Overview's Edit opens Editing once. Someone who has
  // since pressed Done editing stays in Reading when a join or a leave
  // re-reads the role and it is still editor.
  it("keeps Overview's Edit in Reading after Done editing when a re-read answers editor", async () => {
    let rev = "r1";
    let reads = 0;
    server.use(
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: rev })),
      http.get("/api/trips/:tripId/access", ({ params }) => {
        reads++;
        return HttpResponse.json(accessBody(params.tripId, "editor", pair, rev));
      }),
    );
    const trip = tripDetailFixture({ tripId: crypto.randomUUID(), members: pair });
    const page = pageFixture({ tripId: trip.tripId, title: "Packing" });
    server.use(...makePagesHandlers([page]), http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} from="overview" />);
    await userEvent.click(await screen.findByRole("button", { name: "Done editing" }));
    await pollUntil(() => expect(screen.getByRole("button", { name: "Edit page" })).toBeTruthy());

    rev = "r2";
    await pollUntil(() => expect(reads).toBe(2));
    await expect(screen.findByRole("button", { name: "Done editing" }, { timeout: 500 })).rejects.toThrow();
    expect(screen.getByRole("button", { name: "Edit page" })).toBeTruthy();
  });

  // Round 15, finding 1: words typed while the refused save was on the wire
  // are kept and offered with it, not dropped by `superseded`.
  it("keeps what a demoted editor typed while their refused save was in flight", async () => {
    let rev = "r1";
    let role: Member["role"] = "editor";
    const patches: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let refuse = true;
    server.use(
      http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: rev })),
      http.get("/api/trips/:tripId/access", ({ params }) =>
        HttpResponse.json(accessBody(params.tripId, role, [{ userId: "u1", role }, pair[1]!], rev)),
      ),
    );
    const page = notebook(pair);
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", async ({ request }) => {
        patches.push(JSON.stringify(await request.json()));
        if (!refuse) return HttpResponse.json({ page: { ...page, updatedAt: page.updatedAt } });
        await held;
        return HttpResponse.json({ error: "forbidden" }, { status: 403 });
      }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    const box = screen.queryAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!;
    const idleTimers = vi.spyOn(globalThis, "setTimeout");
    await userEvent.type(box, "Q");
    await pollUntil(() => expect(screen.getByRole("button", { name: "Done editing" })).toBeTruthy());
    // The idle commit, sent now rather than a minute from now.
    const idle = idleTimers.mock.calls.filter(([, ms]) => ms === EDIT_SESSION_IDLE_MS).at(-1)![0] as () => void;
    act(() => idle());
    await waitFor(() => expect(patches).toHaveLength(1));
    await userEvent.type(box, "wombat");

    role = "viewer";
    rev = "r2";
    await pollUntil(() => expect(screen.queryByRole("button", { name: "Done editing" })).toBeNull());
    release();
    expect(await screen.findByText(/You can no longer edit this page/)).toBeTruthy();
    expect(localStorage.getItem(`page_draft:${page.id}`) ?? "").toContain("wombat");

    refuse = false;
    role = "editor";
    rev = "r3";
    const sent = patches.length;
    await pollUntil(() => expect(screen.getByRole("button", { name: "Restore mine" })).toBeTruthy());
    await userEvent.click(screen.getByRole("button", { name: "Restore mine" }));
    await waitFor(() => expect(patches.slice(sent).some((p) => p.includes("wombat"))).toBe(true));
  });

  // Finding 3: the timed poll runs where a join can come — a second member, or
  // an invite out on a solo trip — and nowhere else, as on the board.
  describe("the timed poll", () => {
    let setIntervalSpy: MockInstance<typeof setInterval>;
    let clearIntervalSpy: MockInstance<typeof clearInterval>;
    beforeEach(() => {
      setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    });
    const runningPollTimers = () => {
      const cleared = new Set(clearIntervalSpy.mock.calls.map(([id]) => id));
      return setIntervalSpy.mock.calls.filter(([, ms], i) => ms === POLL_INTERVAL_MS && !cleared.has(setIntervalSpy.mock.results[i]!.value)).length;
    };
    const solo: Member[] = [{ userId: "u1", role: "owner" }];
    async function settled(members: Member[], inviteOut = false) {
      // The trip's own members say solo throughout: only the access read can start the poll.
      const trip = tripDetailFixture({ tripId: crypto.randomUUID(), members: solo });
      const page = pageFixture({ tripId: trip.tripId });
      const invites = inviteOut ? [tripInviteFactory.build({ tripId: trip.tripId, status: "pending" })] : [];
      let answered = false;
      server.use(
        ...makePagesHandlers([page]),
        http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
        http.get("/api/trips/:tripId/events", () => HttpResponse.json({ headSeq: 0, events: [], resync: false, accessRev: "r1" })),
        http.get("/api/trips/:tripId/access", ({ params }) => {
          answered = true;
          return HttpResponse.json(accessBody(params.tripId, "owner", members, "r1", invites));
        }),
      );
      render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
      await screen.findByRole("button", { name: "Edit page" });
      expect(answered).toBe(true);
    }

    it("runs none on a solo trip with no invite out", async () => {
      await settled(solo);
      expect(runningPollTimers()).toBe(0);
    });

    it("runs one on a solo trip with an invite out", async () => {
      await settled(solo, true);
      await waitFor(() => expect(runningPollTimers()).toBe(1));
    });

    it("runs one once the access read finds a second member", async () => {
      await settled(pair.map((m) => (m.userId === "u1" ? { ...m, role: "owner" as const } : { ...m, role: "viewer" as const })));
      await waitFor(() => expect(runningPollTimers()).toBe(1));
    });
  });
});

// M58 decisions 1 and 4: an editor publishes from the notebook's `⋯`, and
// everyone who can read the notebook sees that it is public, from the page
// itself, since only an editor can read the shares list.
describe("PageScreen: publishing a notebook", () => {
  const SHARE = {
    shareId: "33333333-3333-4333-8333-333333333333",
    tripId: "",
    pageId: "",
    token: "tok-from-the-server",
    createdBy: "u1",
    createdAt: "2026-11-04T00:00:00.000Z",
    revokedAt: null,
  };

  function serveWith({ role, publicToken = null, publishable = true }: { role: "owner" | "viewer"; publicToken?: string | null; publishable?: boolean }) {
    const trip = tripDetailFixture({ tripId: crypto.randomUUID() });
    const page = pageFixture({ tripId: trip.tripId, title: "Itinerary", actorId: "dev-alice" });
    server.use(
      http.get("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ page, publicToken, publishable })),
      http.get("/api/trips/:tripId/pages/:pageId/shares", () => HttpResponse.json({ shares: [] })),
      http.get("/api/trips/:tripId/pages/:pageId/public-preview", () =>
        HttpResponse.json({
          preview: {
            view: { title: "Itinerary", content: [{ type: "paragraph", content: [{ type: "text", text: "Seen by a stranger" }] }], accents: { cities: {}, days: {} } },
            plainText: [],
            alsoPublic: [],
          },
        }),
      ),
      http.post("/api/trips/:tripId/pages/:pageId/shares", () =>
        HttpResponse.json({ share: { ...SHARE, tripId: trip.tripId, pageId: page.id } }, { status: 201 }),
      ),
      http.get("/api/trips/:tripId/access", ({ params }) =>
        HttpResponse.json({
          access: {
            tripId: params.tripId,
            myRole: role,
            members: [{ userId: "u1", role, name: null, email: null, image: null }],
            invites: [],
            guests: [],
            collaboratorsEntitled: true,
          },
        }),
      ),
      ...makePagesHandlers([page]),
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip })),
    );
    return { trip, page };
  }

  it("offers an editor Make public behind the ⋯, and the dialog opens on what a stranger sees", async () => {
    const { trip, page } = serveWith({ role: "owner" });
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    await userEvent.click(await screen.findByRole("button", { name: "More notebook actions" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make public" }));
    const stranger = await screen.findByRole("region", { name: "What a stranger sees" });
    expect(within(stranger).getByText("Seen by a stranger")).toBeTruthy();
  });

  it("shows the Public chip once the notebook is published from the dialog", async () => {
    const { trip, page } = serveWith({ role: "owner" });
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Itinerary" })).toBeTruthy();
    expect(screen.queryByText("Public")).toBeNull();

    await userEvent.click(await screen.findByRole("button", { name: "More notebook actions" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make public" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make public" }));
    await screen.findByRole("textbox", { name: "Public link" });
    expect(screen.getByText("Public")).toBeTruthy();
  });

  it("previews only once an edit that was still saving has landed", async () => {
    const { trip, page } = serveWith({ role: "owner" });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let previewReads = 0;
    server.use(
      http.patch("/api/trips/:tripId/pages/:pageId", async () => {
        await gate;
        return HttpResponse.json({ page: { ...page, updatedAt: "2026-11-04T01:00:00.000Z" } });
      }),
      http.get("/api/trips/:tripId/pages/:pageId/public-preview", () => {
        previewReads += 1;
        return HttpResponse.json({
          preview: { view: { title: "Itinerary", content: [], accents: { cities: {}, days: {} } }, plainText: [], alsoPublic: [] },
        });
      }),
    );
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(screen.getAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!, "edit");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(await screen.findByRole("button", { name: "More notebook actions" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make public" }));

    // The PATCH is still held: a preview now would be of the page without the edit.
    expect(previewReads).toBe(0);
    release();
    await screen.findByRole("region", { name: "What a stranger sees" });
    expect(previewReads).toBe(1);
  });

  // A failed save leaves the stored page without the edit: previewing it would
  // show a stranger something other than what the editor holds.
  it("does not open the preview when the edit it waited for failed to save", async () => {
    const { trip, page } = serveWith({ role: "owner" });
    server.use(http.patch("/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: { code: "boom" } }, { status: 500 })));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(screen.getAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!, "edit");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(await screen.findByRole("button", { name: "More notebook actions" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make public" }));

    expect(await screen.findByTestId("page-save-failure")).toBeTruthy();
    // Give an opening dialog its turn, so a pass is not just "not yet".
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ends in the save-failed banner, not silence, when the save never answers", async () => {
    const { trip, page } = serveWith({ role: "owner" });
    server.use(http.patch("/api/trips/:tripId/pages/:pageId", () => new Promise(() => {})));
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit page" }));
    await userEvent.type(screen.getAllByRole("textbox").find((el) => el.getAttribute("contenteditable") === "true")!, "edit");
    await userEvent.click(screen.getByRole("button", { name: "Done editing" }));
    await userEvent.click(await screen.findByRole("button", { name: "More notebook actions" }));
    const makePublic = await screen.findByRole("button", { name: "Make public" });
    // Only the wait is faked: the rest of the screen runs on the real clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(makePublic);
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByTestId("page-save-failure")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("gives a viewer the chip and Copy link, and no control to publish or unpublish", async () => {
    const { trip, page } = serveWith({ role: "viewer", publicToken: "viewer-sees-this" });
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    expect(await screen.findByText("Public")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More notebook actions" })).toBeNull();
  });

  it("offers no Make public on a notebook the server says cannot be public", async () => {
    const { trip, page } = serveWith({ role: "owner", publishable: false });
    render(<PageScreen tripId={trip.tripId} pageId={page.id} />);

    expect(await screen.findByRole("button", { name: "Edit page" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More notebook actions" })).toBeNull();
  });
});
