import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { pageFixture, tripDetailFixture } from "@tc/factories";
import { SYSTEM_ACTOR_ID, pageKindOf } from "@tc/contracts";
import { TEMPLATE_LIBRARY, instantiateDefaults } from "@tc/pages";
import { makePagesHandlers, makeAccountPlanHandler, makeSavedNotebookHandlers } from "@/mocks/handlers";
import type { AskEvent, AskWhere, AskWireMessage } from "@/lib/apiClient";

const TRIP_ID = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";
const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

// The wire is mocked at `askAssistant` and nothing else is, for the reason
// `PageAssistant.test.tsx` gives: `apiClient.test.ts` already owns SSE frame
// parsing, and these tests are about what this SCREEN does with an event once
// it has one. `fetchTripDetail` stays real, through MSW, because the title
// block's meta line is one of the things under test.
const askAssistantMock = vi.fn();
vi.mock("@/lib/apiClient", async (orig) => {
  const actual = await orig<typeof import("@/lib/apiClient")>();
  return { ...actual, askAssistant: (...args: unknown[]) => askAssistantMock(...args) };
});

// Imported after the `vi.mock` calls, which are hoisted anyway — written this
// way so a reader is not left wondering whether the screen got the real client.
import { NotebookScreen } from "./NotebookScreen";
import { PhoneAskTab } from "@/components/nav/PhoneTabBar";
import { registerPhoneAsk, usePhoneAsk } from "@/components/nav/phoneAsk";
import { DEMO_TRIPS } from "@/lib/demoTrip";
import { fetchTripAccess } from "@/lib/apiClient";
import { fetchSavedNotebooks } from "@/lib/savedNotebooksClient";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { offlinePolicy } from "@/lib/offline/policy";
import { warmSteps } from "@/lib/offline/warm";
import type { DeviceStore } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { clearSendFailures, getSendFailures } from "@/lib/net";

/**
 * ⌘K's *Ask:* row as the palette reads it: the mounted screen's entry, and its
 * `onAsk` if it offers one, and the entry's opener beside it. Buttons rather
 * than the palette itself, which would bring the session and trip reads along.
 */
function PaletteAskProbe({ text }: { text: string }) {
  const entry = usePhoneAsk();
  if (entry?.onAsk === undefined) return null;
  const { onAsk, onOpen } = entry;
  return (
    <>
      <button type="button" onClick={() => onAsk(text)}>
        Ask: {text}
      </button>
      <button type="button" onClick={onOpen}>
        Open the assistant
      </button>
    </>
  );
}

/** A notebook the reader saved as a template from another trip (M14 link 10). */
function savedPackingList() {
  return {
    savedNotebookId: "5a0e0000-0000-4000-8000-0000000000aa",
    ownerId: "dev-alice",
    title: "Packing list",
    docVersion: 1,
    visibility: "private" as const,
    provenance: {
      sourceTripId: "5a0e0000-0000-4000-8000-0000000000bb",
      sourceTripName: "Kyoto 2026",
      sourcePageId: "5a0e0000-0000-4000-8000-0000000000cc",
      savedAt: new Date().toISOString(),
    },
    content: { v: 1 as const, type: "doc" as const, content: [] },
  };
}

/** The turn as `askAssistant` runs it: emit these events, then resolve `ok`. */
function turnEmitting(...events: AskEvent[]) {
  return async (
    _where: AskWhere,
    _messages: AskWireMessage[],
    onEvent: (e: AskEvent) => void,
  ) => {
    for (const event of events) onEvent(event);
    return { ok: true as const, value: { text: "" } };
  };
}

// The Ask sheet mounts the assistant rail, which reads the account's plan.
// See `makeAccountPlanHandler` for why this is a shared default.
const server = setupServer(
  makeAccountPlanHandler(),
  // Every render of this screen now fetches the trip: SPEC §23 puts the trip
  // name in the title block, and with the tab bar scoped (§22) there is no trip
  // header above this route to carry it. A suite-wide default rather than a
  // line in each test — without it `onUnhandledRequest: "error"` fires on every
  // one, which is how a genuinely unhandled request later gets missed.
  http.get("/api/trips/:tripId", () => HttpResponse.json({ trip: tripDetailFixture() })),
  // And the reader's saved notebooks (M14 link 10), read on every render for
  // the gallery. An empty library, which renders nothing extra.
  ...makeSavedNotebookHandlers(),
  // And the reader's role, read whenever the trip is missing a default
  // notebook ("Add missing default notebooks" is the owner's). An EDITOR by
  // default, so a suite written before the action sees the list it was
  // written against; the tests about the action set `accessRole`.
  //
  // This read RACES the list, and every write the index offers (Delete, Blank,
  // the template gallery and its filter) waits on it. So a test reaches a
  // write with `findBy*`, never with `getBy*` after waiting on the list or on
  // `Loading` — that wait can pass before the role lands, and on a slow CI
  // runner it did (PR 641, `test / unit`; KI-2026-10-30-d).
  http.get("/api/trips/:tripId/access", async ({ params }) => {
    accessReads += 1;
    // A test that needs the role PENDING holds the answer here until it lets go.
    if (accessHeld) await accessHeld;
    return HttpResponse.json({
      access: {
        tripId: params.tripId,
        myRole: accessRole,
        members: [{ userId: "dev-alice", role: accessRole, name: null, email: null, image: null }],
        invites: [],
        guests: [],
        collaboratorsEntitled: true,
      },
    });
  }),
);
let accessRole: "owner" | "editor" | "viewer" | "suggester" = "editor";
let accessReads = 0;
let accessHeld: Promise<void> | null = null;
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  pushMock.mockClear();
  askAssistantMock.mockReset();
  askAssistantMock.mockImplementation(turnEmitting({ type: "text", delta: "Two notebooks, both trip-wide." }));
});
afterEach(() => {
  server.resetHandlers();
  cleanup();
  accessRole = "editor";
  accessReads = 0;
  accessHeld = null;
});
afterAll(() => server.close());

describe("NotebookScreen", () => {
  // KI-2026-10-05-h: it was a list that failed, headed "forbidden", over templates nobody here can use.
  it("says a reader who is not on the trip has no access, with a way home", async () => {
    server.use(http.get("/api/trips/:tripId/pages", () => HttpResponse.json({ error: "forbidden" }, { status: 403 })));
    render(<NotebookScreen tripId={TRIP_ID} />);
    expect(await screen.findByRole("heading", { name: "You don't have access to this trip" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to your trips" })).toBeTruthy();
    expect(screen.queryByText("forbidden")).toBeNull();
  });

  it("lists the trip's notebooks by title", async () => {
    const overview = pageFixture({ id: "11111111-1111-4111-8111-111111111111", title: "Trip Overview" });
    const daySheet = pageFixture({ id: "22222222-2222-4222-8222-222222222222", title: "Day Sheet" });
    server.use(...makePagesHandlers([overview, daySheet]));

    render(<NotebookScreen tripId={TRIP_ID} />);

    // Scoped to the list: the gallery above offers a card called "Trip
    // Overview" too, because a seeded notebook is named after its template.
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    // The list is the page's `main` content (axe landmark-one-main).
    expect(within(screen.getByRole("main")).getByRole("region", { name: "Your notebooks" })).toBe(list);
    expect(within(list).getByText("Trip Overview")).toBeTruthy();
    expect(within(list).getByText("Day Sheet")).toBeTruthy();
    // A notebook has no scope to name (SPEC §18), so the badge #126 shipped
    // here must not come back. Removing the positive assertion only stopped
    // this test requiring the badge — it did not stop it passing WITH one,
    // which is the invariant the PR actually establishes (CodeRabbit on PR 129).
    expect(within(list).queryByText(/Trip-wide|Day \d/)).toBeNull();
  });

  // M50 part 6: the empty list speaks to who is reading it.
  it("says the trip has no notebooks yet, and points a writer at the templates", async () => {
    server.use(...makePagesHandlers([]));
    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(await within(list).findByRole("heading", { level: 3, name: "Nothing written down yet" })).toBeTruthy();
    expect(within(list).getByText("Pick a template below, or start a blank one and write it your way.")).toBeTruthy();
  });

  it("tells a reader nobody has started a notebook, since the templates are not theirs", async () => {
    accessRole = "viewer";
    server.use(...makePagesHandlers([]));
    render(<NotebookScreen tripId={TRIP_ID} />);
    expect(await screen.findByText("No one on this trip has started a notebook.")).toBeTruthy();
  });

  it("creates a new page via the client and navigates to it", async () => {
    const onCreate = vi.fn();
    server.use(...makePagesHandlers([], { onCreate }));

    render(<NotebookScreen tripId={TRIP_ID} />);
    fireEvent.click(await screen.findByRole("button", { name: "Start from Blank notebook" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(expect.stringContaining(`/trips/${TRIP_ID}/pages/`)));
  });

  // M14 link 10: a notebook kept from ANOTHER trip is offered here, under its
  // own heading, and choosing it asks the server to instantiate it into THIS
  // trip — the browser never builds the page from the snapshot itself.
  it("offers your saved templates, and starting from one instantiates it into this trip", async () => {
    const onInstantiate = vi.fn();
    server.use(
      ...makePagesHandlers([]),
      ...makeSavedNotebookHandlers([savedPackingList()], { onInstantiate }),
    );

    render(<NotebookScreen tripId={TRIP_ID} />);
    const yours = await screen.findByRole("region", { name: "Your templates" });
    expect(within(yours).getByText(/From Kyoto 2026/)).toBeTruthy();

    fireEvent.click(within(yours).getByRole("button", { name: "Start from your template Packing list" }));

    await waitFor(() => expect(onInstantiate).toHaveBeenCalledWith(TRIP_ID, "5a0e0000-0000-4000-8000-0000000000aa"));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(expect.stringContaining(`/trips/${TRIP_ID}/pages/`)));
  });

  it("shows no Your templates section when the library is empty", async () => {
    server.use(...makePagesHandlers([]));
    render(<NotebookScreen tripId={TRIP_ID} />);
    await screen.findByRole("region", { name: "Start from a template" });
    // An empty library renders nothing, so no element says the saved read has
    // landed. Join it instead: this read is issued after the component's, to
    // the same handler, so once it answers the component's has too.
    await act(async () => {
      await fetchSavedNotebooks();
    });
    expect(screen.queryByRole("region", { name: "Your templates" })).toBeNull();
  });

  // Mitchell, 2026-09-06 on a 411px phone: *"start from template should be
  // below existing notebooks"*. On a trip that already has notebooks, the
  // gallery was a screenful of choices already made, sitting above the list of
  // what those choices produced.
  //
  // Read off `getAllByRole`, which returns elements in document order, so this
  // asserts the ORDER rather than the presence of two sections — which is the
  // whole of the request, and which a `mb-8` moved to the wrong element would
  // still satisfy if it only counted them. The level-3 headings rather than the
  // regions, because the gallery's groups are regions of their own now (PR
  // #269 preview) and each top-level section is labelled by its level-3 one.
  it("lists your notebooks above the template gallery", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));

    render(<NotebookScreen tripId={TRIP_ID} />);
    await screen.findByRole("region", { name: "Your notebooks" });
    await screen.findByRole("region", { name: "Start from a template" });

    const inOrder = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(inOrder).toEqual(["Your notebooks", "Start from a template"]);
  });

  // The rename moved to the notebook's own `h1` (`PageTitle`, asserted in
  // `PageScreen.test.tsx`). Mitchell, 2026-09-06: *"rename shouldn't be a
  // button here"*. Asserted as an absence because that is the request — a row
  // that grew the button back would still pass every other test in this file.
  it("offers no rename button in the list", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(within(list).getByText(page.title)).toBeTruthy();

    // Delete stays: it is the one row action that has nowhere else to live.
    // Found first, so the absence below is read with the role answered.
    expect(await screen.findByRole("button", { name: `Delete ${page.title}` })).toBeTruthy();
    expect(screen.queryByRole("button", { name: `Rename ${page.title}` })).toBeNull();
  });

  it("deletes a page via the client", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    const onDelete = vi.fn();
    server.use(...makePagesHandlers([page], { onDelete }));

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(within(list).getByText(page.title)).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: `Delete ${page.title}` }));

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(page.id));
    await waitFor(() => expect(within(list).queryByText(page.title)).toBeNull());
  });

  // M69 part 6 (ADR-099): the row goes before the server answers, and comes
  // back with the reason when it refuses.
  it("takes a deleted notebook off the list before the answer, and puts it back on a refusal", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // Apart, so the held refusal is the handler that answers.
    server.use(...makePagesHandlers([page]));
    server.use(
      http.delete("/api/trips/:tripId/pages/:pageId", async () => {
        await gate;
        return HttpResponse.json({ error: "the server said no" }, { status: 500 });
      }),
    );

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    fireEvent.click(await screen.findByRole("button", { name: `Delete ${page.title}` }));

    await waitFor(() => expect(within(list).queryByText(page.title)).toBeNull());
    release();
    expect((await screen.findByRole("alert")).textContent).toContain("the server said no");
    expect(within(list).getByText(page.title)).toBeTruthy();
    expect(getSendFailures()).toHaveLength(1);
    clearSendFailures();
  });

  // The screen that comes back mid-delete reads the list from the cache, which already shows it gone.
  it("puts a notebook back on a screen reopened while its delete was still out, on a refusal", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(...makePagesHandlers([page]));
    server.use(
      http.delete("/api/trips/:tripId/pages/:pageId", async () => {
        await gate;
        return HttpResponse.json({ error: "the server said no" }, { status: 500 });
      }),
    );
    const first = render(<NotebookScreen tripId={TRIP_ID} />);
    fireEvent.click(await screen.findByRole("button", { name: `Delete ${page.title}` }));
    first.unmount();

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    // Ready, so what is asserted next is the list the screen holds and not its skeleton.
    await screen.findByRole("button", { name: "Start from Blank notebook" });
    expect(within(list).queryByText(page.title)).toBeNull();
    release();

    expect(await within(list).findByText(page.title)).toBeTruthy();
    clearSendFailures();
  });

  // **A viewer reads the notebooks and writes none of them** (Mitchell,
  // 2026-10-01). Every write this index offers — Delete, a blank notebook, a
  // template — is withheld from a viewer, not left for the server to refuse.
  // Withheld until the role is KNOWN, too, so a viewer is never shown them for
  // the moment before the read lands.
  it("offers a viewer no Delete and no templates to start from", async () => {
    accessRole = "viewer";
    let release: () => void = () => undefined;
    accessHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = pageFixture({ tripId: TRIP_ID, title: "Day Sheet" });
    server.use(...makePagesHandlers([page]));

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(await within(list).findByText("Day Sheet")).toBeTruthy();
    // The list is up and the role is still unanswered: no write offered yet.
    await waitFor(() => expect(accessReads).toBe(1));
    expect(screen.queryByRole("button", { name: "Delete Day Sheet" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Start from a template" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Start from/ })).toBeNull();
    release();
    // Join the read the component made, through the cache it made it with:
    // once that has answered, so has the component's, inside `act`.
    await act(async () => {
      await cachedRead(tripKeys.access(TRIP_ID), () => fetchTripAccess(TRIP_ID));
    });

    expect(screen.queryByRole("button", { name: "Delete Day Sheet" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Start from a template" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Start from/ })).toBeNull();
    // The way in to read it is still there.
    expect(within(list).getByRole("link", { name: /Day Sheet/ })).toBeTruthy();
    // And all of the above was asserted with the role answered, not pending.
    expect(accessReads).toBe(1);
  });

  // Spec §2.2: a suggester's notebook is a viewer's — they suggest on the
  // board and nowhere else.
  it("offers a suggester no Delete and no templates either", async () => {
    accessRole = "suggester";
    const page = pageFixture({ tripId: TRIP_ID, title: "Day Sheet" });
    server.use(...makePagesHandlers([page]));

    render(<NotebookScreen tripId={TRIP_ID} />);
    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(await within(list).findByText("Day Sheet")).toBeTruthy();
    await act(async () => {
      await cachedRead(tripKeys.access(TRIP_ID), () => fetchTripAccess(TRIP_ID));
    });

    expect(accessReads).toBe(1);
    expect(screen.queryByRole("button", { name: "Delete Day Sheet" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Start from a template" })).toBeNull();
    expect(within(list).getByRole("link", { name: /Day Sheet/ })).toBeTruthy();
  });

  it("offers an editor the same index with Delete and the templates", async () => {
    const page = pageFixture({ tripId: TRIP_ID, title: "Day Sheet" });
    server.use(...makePagesHandlers([page]));

    render(<NotebookScreen tripId={TRIP_ID} />);
    expect(await screen.findByRole("button", { name: "Delete Day Sheet" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Start from a template" })).toBeTruthy();
  });

  // "Add missing default notebooks" (Mitchell, 2026-09-27; owner only). The
  // trip's notebooks come from `instantiateDefaults`, so "complete" means what
  // a new trip gets rather than a list typed here.
  describe("adding the default notebooks a trip is missing", () => {
    const ADD = { name: "Add missing default notebooks" };
    const defaults = () =>
      instantiateDefaults(TRIP_ID, () => crypto.randomUUID()).map((seed) =>
        // With the kind the seeder's row gets (M43).
        pageFixture({ ...seed, kind: pageKindOf(seed.seedKey) ?? undefined, tripId: TRIP_ID, actorId: SYSTEM_ACTOR_ID }),
      );

    it("offers the owner the action only while a default is missing, and adding brings it back", async () => {
      accessRole = "owner";
      const all = defaults();
      const gone = all.at(-1)!;
      server.use(...makePagesHandlers(all));

      render(<NotebookScreen tripId={TRIP_ID} />);
      const list = await screen.findByRole("region", { name: "Your notebooks" });
      await within(list).findByText(gone.title);
      // Delete is found first, so the absence below is read with the role
      // answered: while it is pending nobody is the owner, and that passes.
      const deleteGone = await screen.findByRole("button", { name: `Delete ${gone.title}` });
      expect(screen.queryByRole("button", ADD)).toBeNull();

      // Deleting a seed is how a trip comes to be missing one; the action
      // follows the list rather than the page load.
      fireEvent.click(deleteGone);
      await waitFor(() => expect(within(list).queryByText(gone.title)).toBeNull());
      fireEvent.click(await screen.findByRole("button", ADD));

      expect(await within(list).findByText(gone.title)).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("button", ADD)).toBeNull());
    });

    // The Overview and Today come with the trip for good (SPEC §25; M52,
    // Mitchell 2026-10-23), so neither offers a Delete the server would refuse.
    it("offers no Delete on the Overview or on Today, and one on every other default", async () => {
      accessRole = "owner";
      const all = defaults();
      server.use(...makePagesHandlers(all));

      render(<NotebookScreen tripId={TRIP_ID} />);
      const list = await screen.findByRole("region", { name: "Your notebooks" });
      await within(list).findByText("Today");
      const deletable = (await within(list).findAllByRole("button", { name: /^Delete / })).map((button) => button.getAttribute("aria-label"));
      expect(deletable).toEqual(all.filter((p) => p.seedKey !== "overview" && p.seedKey !== "today").map((p) => `Delete ${p.title}`));
    });

    it("does not offer it to an editor, even with a default missing", async () => {
      server.use(...makePagesHandlers(defaults().slice(0, 1)));

      render(<NotebookScreen tripId={TRIP_ID} />);
      await screen.findByRole("region", { name: "Your notebooks" });
      await waitFor(() => expect(accessReads).toBe(1));
      // Join the read the component made, through the cache it made it with:
      // once that has answered, so has the component's, inside `act`.
      await act(async () => {
        await cachedRead(tripKeys.access(TRIP_ID), () => fetchTripAccess(TRIP_ID));
      });
      expect(screen.queryByRole("button", ADD)).toBeNull();
    });
  });

  // SPEC §7's index half. Each of these asserts one thing the design asked for
  // that the flat list did not say — not that a component rendered.

  it("states the standfirst's promise that pages follow the plan", async () => {
    server.use(...makePagesHandlers([pageFixture({ tripId: TRIP_ID })]));

    render(<NotebookScreen tripId={TRIP_ID} />);

    // The promise is the point: a notebook that follows the plan looks exactly
    // like one that does not until something moves.
    expect(await screen.findByText(/Move a day or a stop and every page here follows it/)).toBeTruthy();
  });

  it("tells the three provenances apart — seeded, the reader's own, and a collaborator's", async () => {
    const seeded = pageFixture({
      id: "11111111-1111-4111-8111-111111111111",
      tripId: TRIP_ID,
      title: "Trip Overview",
      actorId: SYSTEM_ACTOR_ID,
    });
    const mine = pageFixture({
      id: "22222222-2222-4222-8222-222222222222",
      tripId: TRIP_ID,
      title: "Packing",
      actorId: "dev-alice",
    });
    // The case that used to read "Yours": a notebook somebody ELSE on this
    // shared trip wrote. `actorId` alone cannot tell it from the reader's own,
    // which is why the route sends `viewerId` (Copilot, PR #126).
    const theirs = pageFixture({
      id: "33333333-3333-4333-8333-333333333333",
      tripId: TRIP_ID,
      title: "Bob's notes",
      actorId: "dev-bob",
    });
    server.use(...makePagesHandlers([seeded, mine, theirs], { viewerId: "dev-alice" }));

    render(<NotebookScreen tripId={TRIP_ID} />);

    expect(await screen.findByText(/Comes with your trip · edited/)).toBeTruthy();
    expect(screen.getByText(/^Yours · edited/)).toBeTruthy();
    expect(screen.getByText(/^From another traveler · edited/)).toBeTruthy();
  });

  it("dates each notebook relatively, not as a wall-clock timestamp", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    server.use(...makePagesHandlers([pageFixture({ tripId: TRIP_ID, updatedAt: threeHoursAgo })]));

    render(<NotebookScreen tripId={TRIP_ID} />);

    // "3 hours ago" answers "is this stale?"; the locale timestamp it replaced
    // answered "at what second?", which nobody asks of a notebook.
    expect(await screen.findByText(/edited 3 hours ago/)).toBeTruthy();
  });

  it("offers every template in the library plus a blank, and creates from the seed's own content", async () => {
    const onCreate = vi.fn();
    server.use(...makePagesHandlers([], { onCreate }));
    // Not `DEFAULT_TEMPLATES`: the gallery offers the whole LIBRARY, of which
    // the seeded pair is the leading subset (2026-09-06). A test reading the
    // seeded list would still pass while the four gallery-only templates went
    // missing, which is precisely the regression worth catching.
    const dayTemplate = TEMPLATE_LIBRARY.find((t) => t.key === "day-overview")!;
    // A template that is offered but NOT seeded — the half of the split a test
    // over the seeded list cannot see at all.
    const galleryOnly = TEMPLATE_LIBRARY.find((t) => t.key === "dinner-tracker")!;

    render(<NotebookScreen tripId={TRIP_ID} />);
    await screen.findByRole("radiogroup", { name: "Show templates" });

    // Every template is offered under one of the two filters (there is no
    // "All" — Mitchell, PR #269 preview), so this walks both.
    const offered = new Set<string>();
    for (const group of ["Essentials", "More"]) {
      fireEvent.click(screen.getByRole("radio", { name: group }));
      for (const template of TEMPLATE_LIBRARY) {
        if (screen.queryByRole("button", { name: `Start from ${template.title}` })) offered.add(template.key);
      }
    }
    expect([...offered].sort()).toEqual(TEMPLATE_LIBRARY.map((t) => t.key).sort());
    expect(screen.getByRole("button", { name: "Start from Blank notebook" })).toBeTruthy();
    // Still on "More": the gallery-only one, with its description.
    expect(screen.getByText(galleryOnly.description)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: `Start from ${dayTemplate.title}` }));

    // The seed's OWN context and content, not a blank doc with the seed's
    // name — the gallery is a second way to reach `templates.ts`, not a
    // second definition of what those templates contain.
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        TRIP_ID,
        expect.objectContaining({
          title: dayTemplate.title,
          context: dayTemplate.buildContext(TRIP_ID),
          content: dayTemplate.content,
        }),
      ),
    );
  });

  // Mitchell, PR #269 preview: *"its just a wall of templates, its ugly and
  // hard to navigate"*. The gallery is grouped by the seed's own
  // `seedIntoNewTrips` and a filter narrows it to one group. Every expectation
  // is derived from `TEMPLATE_LIBRARY`, so a template landing in the wrong
  // group, or a filter that hides nothing, fails here by name.
  it("groups the templates by whether a trip comes with them, and the filter narrows to one group", async () => {
    server.use(...makePagesHandlers([]));
    const essentials = TEMPLATE_LIBRARY.filter((t) => t.seedIntoNewTrips);
    const more = TEMPLATE_LIBRARY.filter((t) => !t.seedIntoNewTrips);
    // Witnesses (CodeRabbit, PR #269): an empty group would run its loop
    // below zero times and pass while checking nothing.
    expect(essentials.length).toBeGreaterThan(0);
    expect(more.length).toBeGreaterThan(0);
    const startButton = (title: string) => ({ name: `Start from ${title}` });

    render(<NotebookScreen tripId={TRIP_ID} />);

    // Mitchell, PR #269 preview: *"Make the options, Essential and More, no
    // all, and more shouldnt include essentials"*. It opens on Essentials alone.
    const filter = await screen.findByRole("radiogroup", { name: "Show templates" });
    expect(within(filter).getAllByRole("radio").map((r) => r.textContent)).toEqual(["Essentials", "More"]);
    expect(within(filter).getByRole("radio", { name: "Essentials", checked: true })).toBeTruthy();
    const essentialGroup = screen.getByRole("region", { name: "Essentials" });
    for (const t of essentials) expect(within(essentialGroup).getByRole("button", startButton(t.title))).toBeTruthy();
    expect(screen.queryByRole("region", { name: "More templates" })).toBeNull();

    fireEvent.click(within(filter).getByRole("radio", { name: "More" }));
    const moreGroup = screen.getByRole("region", { name: "More templates" });
    expect(screen.queryByRole("heading", { name: "More templates" })).toBeNull();
    for (const t of more) expect(within(moreGroup).getByRole("button", startButton(t.title))).toBeTruthy();
    for (const t of essentials) expect(screen.queryByRole("button", startButton(t.title))).toBeNull();
    // Blank is not a group, so no filter takes it away.
    expect(screen.getByRole("button", { name: "Start from Blank notebook" })).toBeTruthy();

    fireEvent.click(within(filter).getByRole("radio", { name: "Essentials" }));
    for (const t of essentials) expect(screen.getByRole("button", startButton(t.title))).toBeTruthy();
    // Mitchell, PR #269 preview: *"Remove More templates, the tabs do the
    // same"*, and of the Essentials note, *"Remove this line, and the Title"*.
    // The filter says which group is showing; the group only names itself to
    // assistive tech.
    expect(screen.queryByRole("heading", { name: "Essentials" })).toBeNull();
    expect(screen.queryByText(/every new trip comes with/)).toBeNull();
    for (const t of more) expect(screen.queryByRole("button", startButton(t.title))).toBeNull();
  });

  it("filters to your own templates, and falls back to Essentials once the last one is removed", async () => {
    server.use(...makePagesHandlers([]), ...makeSavedNotebookHandlers([savedPackingList()]));
    const aSeed = TEMPLATE_LIBRARY[0]!;

    render(<NotebookScreen tripId={TRIP_ID} />);
    await screen.findByRole("region", { name: "Your templates" });

    fireEvent.click(screen.getByRole("radio", { name: "Yours" }));
    expect(screen.getByRole("button", { name: "Start from your template Packing list" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: `Start from ${aSeed.title}` })).toBeNull();

    // Removing the last one takes the chip with it, and the gallery must not
    // be left filtered onto a group that no longer exists — i.e. empty.
    fireEvent.click(screen.getByRole("button", { name: "Remove your template Packing list" }));
    await waitFor(() => expect(screen.queryByRole("radio", { name: "Yours" })).toBeNull());
    expect(screen.getByRole("radio", { name: "Essentials", checked: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Start from ${aSeed.title}` })).toBeTruthy();
  });

  // SPEC §23 — the phone assistant, and this is the ONE screen where §23's
  // *"no entry point at all"* was literally true (KI-2026-09-05-aa audited the
  // other three, which all had one). So these are not "the pill still renders"
  // tests: each is a claim §23 or DRIFT build-check 4c makes that nothing else
  // in the suite holds.
  describe("SPEC §23's Ask pill and sheet", () => {
    // A `matchMedia` that a test can actually MOVE. The suite-wide shim in
    // `vitest.setup.ts` answers a fixed map and its listeners are no-ops, which
    // is enough for "render at width X" and not enough for "the width changed
    // while the sheet was open" — the case Copilot found on PR #148. Every test
    // in this block starts phone-width, because that is the only width at which
    // §23's pill exists at all.
    let widen: () => void;

    const originalMatchMedia = window.matchMedia;
    beforeEach(() => {
      const listeners = new Set<() => void>();
      let phone = true;
      window.matchMedia = ((query: string) =>
        ({
          // A getter, not a snapshot: `useIsPhone` calls `matchMedia` once and
          // holds the result, so a fixed `matches` would freeze at open time
          // and the test could never leave phone width.
          get matches() {
            return phone;
          },
          media: query,
          onchange: null,
          addEventListener: (_type: string, fn: () => void) => void listeners.add(fn),
          removeEventListener: (_type: string, fn: () => void) => void listeners.delete(fn),
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList) as typeof window.matchMedia;
      // 411×852 turned landscape: 852px wide, past the 768px line. A real
      // device case, which is why the stranded sheet is worth a guard.
      widen = () => {
        phone = false;
        for (const fn of listeners) fn();
      };
    });
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    async function openSheet() {
      server.use(...makePagesHandlers([pageFixture({ tripId: TRIP_ID })]));
      render(
        <>
          <NotebookScreen tripId={TRIP_ID} />
          {/* The phone's Ask is the tab bar's item since 2026-10-10. */}
          <PhoneAskTab />
        </>,
      );
      await screen.findByRole("region", { name: "Your notebooks" });
      await userEvent.click(await screen.findByRole("button", { name: "Ask" }));
    }

    // §23: *"the Notebook index gained a title block — 'Notebook' at title
    // scale with the trip name as its meta line… That is where the trip name
    // lives now."* Load-bearing rather than decorative: since §22 scoped the
    // tab bar, this route sits under no trip header of any kind, so without
    // this line the phone Notebook names no trip at all.
    it("names the trip under the heading, because nothing else on this screen does", async () => {
      server.use(
        ...makePagesHandlers([pageFixture({ tripId: TRIP_ID })]),
        http.get("/api/trips/:tripId", () => HttpResponse.json({ trip: tripDetailFixture({ name: "Kyoto 2027" }) })),
      );

      render(<NotebookScreen tripId={TRIP_ID} />);

      expect(await screen.findByText("Kyoto 2027")).toBeTruthy();
    });

    // The scope is what §23 is actually about — *"the pill inherits the
    // surface's scope"*, which is why it is a pill and not a fourth tab. On
    // this surface no page is open, so the honest scope is the whole trip, and
    // the sheet's first line has to SAY so ("scope is stated, never inferred by
    // the user"). Both halves, because a line that says one thing while the
    // wire carries another is the failure worth catching.
    it("opens a sheet scoped to the trip's Notebook, and says so", async () => {
      await openSheet();

      expect(screen.getByText("Asking about this trip’s Notebook")).toBeTruthy();

      // DRIFT §2i asks for the empty-state hint to be derived from the surface
      // too, not only the context line. Two sentences are wrong on this screen
      // and the hint has to be neither. The rail's default — "Ask about this
      // trip and the conversation stays here" — sounds nearly right and says
      // nothing about what the sheet can reach. The PAGE hint is worse: this
      // screen's scope is `trip`, so a promise to read a page is a promise the
      // server cannot keep (KI-2026-09-05-ad — `briefFor` sends the title only
      // and no page-read tool exists).
      expect(screen.getByText(/It cannot read your pages/)).toBeTruthy();
      // Asserted as ABSENT, not merely "the other one is present": the two
      // notebook hints are the pair most likely to be swapped, and a test that
      // only checks its own string stays green through that swap.
      expect(screen.queryByText(/lands in the document/)).toBeNull();
      expect(screen.queryByText(/the conversation stays here/)).toBeNull();

      await userEvent.type(screen.getByPlaceholderText(/Ask about this trip/i), "Which of these is stale?{Enter}");
      await waitFor(() => expect(askAssistantMock).toHaveBeenCalled());
      const [{ scope }] = askAssistantMock.mock.calls[0]!;
      expect(scope).toEqual({ kind: "trip" });
    });

    // M45 D6: ⌘K's *Ask: <text>* works "inside a trip", and the palette
    // offers the row only where the screen's entry carries `onAsk`
    // (`CommandPalette.test.tsx` pins that half). Choosing it opens the sheet
    // and sends the words with this screen's scope.
    it("takes ⌘K's Ask: text into the sheet and sends it, scoped to the trip", async () => {
      server.use(...makePagesHandlers([pageFixture({ tripId: TRIP_ID })]));
      render(
        <>
          <NotebookScreen tripId={TRIP_ID} />
          <PaletteAskProbe text="Which of these is stale?" />
        </>,
      );
      await screen.findByRole("region", { name: "Your notebooks" });
      await userEvent.click(await screen.findByRole("button", { name: "Ask: Which of these is stale?" }));

      expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
      await waitFor(() => expect(askAssistantMock).toHaveBeenCalled());
      const [{ scope }, messages] = askAssistantMock.mock.calls[0]! as [AskWhere, AskWireMessage[]];
      expect(scope).toEqual({ kind: "trip" });
      expect(JSON.stringify(messages.at(-1))).toContain("Which of these is stale?");

      // Taken once: the sheet mounts afresh on the next open, and must not
      // find the words again (PR 426, the board's finding 3).
      await userEvent.click(within(screen.getByRole("complementary", { name: "Assistant" })).getByRole("button", { name: "Hide" }));
      await userEvent.click(screen.getByRole("button", { name: "Open the assistant" }));
      expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
      expect(askAssistantMock).toHaveBeenCalledTimes(1);
    });

    // PR 426 review round 4, finding 2, as the board has it: the sheet mounts
    // afresh on every open, and a refused question left set went back over
    // the box each time.
    it("puts a refused question back once, not again on a later open", async () => {
      askAssistantMock.mockResolvedValueOnce({
        ok: false,
        error: { status: 400, message: "Your message must be 4000 characters or fewer." },
      });
      await openSheet();
      const composer = () => screen.getByPlaceholderText<HTMLInputElement>(/Ask about this trip/i);
      await userEvent.type(composer(), "Which of these is stale?{Enter}");
      await waitFor(() => expect(composer().value).toBe("Which of these is stale?"));

      // No signed-in user here, so nothing is stored: the box opens empty.
      await userEvent.clear(composer());
      await userEvent.click(within(screen.getByRole("complementary", { name: "Assistant" })).getByRole("button", { name: "Hide" }));
      await userEvent.click(await screen.findByRole("button", { name: "Ask" }));
      expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
      expect(composer().value).toBe("");
    });

    // DRIFT.md build-check 4c: *"An open assistant sheet must block the tab
    // bar. Switching tabs behind an open sheet changes its scope mid-
    // conversation."* The scrim is the mechanism, and it is `position: fixed`
    // — so what this asserts is that it is MOUNTED, and the review note beside
    // it records that no ancestor of this mount point creates a containing or
    // stacking block that would trap it (`(app)/layout.tsx` puts only a
    // padding-only wrapper between `<body>` and here).
    it("covers the phone tab bar with a scrim while the sheet is open", async () => {
      await openSheet();

      expect(screen.getByTestId("assistant-scrim")).toBeTruthy();
    });

    // **Closing hangs up on the turn.** The thread lives on this screen, so
    // unmounting the sheet cancels nothing by itself — the same defect Copilot
    // and CodeRabbit found on PR 139 for the notebook page. Asserting the
    // sheet went away would pass whether or not the request was abandoned;
    // asserting the SIGNAL is what makes this about hanging up.
    it("hangs up on a turn in flight when the sheet is dismissed", async () => {
      let signal: AbortSignal | null = null;
      askAssistantMock.mockImplementation(
        async (
          _w: AskWhere,
          _m: AskWireMessage[],
          _onEvent: (e: AskEvent) => void,
          abortSignal: AbortSignal,
        ) => {
          signal = abortSignal;
          return await new Promise<never>(() => {});
        },
      );
      await openSheet();
      await userEvent.type(screen.getByPlaceholderText(/Ask about this trip/i), "Which of these is stale?{Enter}");
      await waitFor(() => expect(signal).not.toBeNull());
      expect(signal!.aborted).toBe(false);

      await userEvent.click(screen.getByRole("button", { name: "Hide" }));

      await waitFor(() => expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull());
      expect(signal!.aborted).toBe(true);
    });

    // **The sheet must not outlive the width that justifies it** (Copilot, PR
    // #148). `assistantOpen` proves the viewport was phone-sized when the pill
    // was tapped and nothing more; a 411×852 phone turned landscape is 852px
    // wide, and before this the phone bottom sheet — scrim over the tab bar and
    // all — stayed pinned to a desktop-width screen with `AskPill`'s `md:hidden`
    // having removed the only control that could put it back.
    //
    // Unlike `PageScreen`, this screen closes rather than re-dressing, because
    // it has no desktop presentation to become. Both halves are asserted: the
    // sheet goes, AND the turn is hung up on. A render gate would satisfy the
    // first and leave the request streaming against a server behind a surface
    // that is gone, which is the failure the sibling test above exists for.
    it("closes the sheet and hangs up when the viewport rotates past phone width", async () => {
      let signal: AbortSignal | null = null;
      askAssistantMock.mockImplementation(
        async (
          _w: AskWhere,
          _m: AskWireMessage[],
          _onEvent: (e: AskEvent) => void,
          abortSignal: AbortSignal,
        ) => {
          signal = abortSignal;
          return await new Promise<never>(() => {});
        },
      );
      await openSheet();
      await userEvent.type(screen.getByPlaceholderText(/Ask about this trip/i), "Which of these is stale?{Enter}");
      await waitFor(() => expect(signal).not.toBeNull());
      expect(screen.getByTestId("assistant-scrim")).toBeTruthy();

      act(() => widen());

      await waitFor(() => expect(screen.queryByRole("complementary", { name: "Assistant" })).toBeNull());
      expect(screen.queryByTestId("assistant-scrim")).toBeNull();
      expect(signal!.aborted).toBe(true);
    });

    // A trip-scoped turn reaches the WRITE tools, so unlike a notebook page
    // this surface really can be handed a proposal — and it is the board, not
    // this screen, that can land one. Left unhandled the proposal is dropped
    // silently and the answer promises a change nothing carries out, which
    // reads as the assistant being broken rather than as this surface
    // declining (`PageScreen`'s READING_REFUSAL, same argument).
    it("says where a proposal has to be applied instead of dropping it", async () => {
      askAssistantMock.mockImplementation(
        turnEmitting(
          { type: "text", delta: "I can move that." },
          {
            type: "proposal",
            // The command is not decoration: `AssistantProposal` is refined to
            // carry at least one command or insert, so a changes-only proposal
            // is a shape no parsed turn can reach — the refinement does not
            // show up in the inferred type, which is the only reason one
            // compiled here.
            proposal: {
              proposalId: "p1",
              changes: [{ type: "MoveActivity", text: "Move “Dinner” to day 2" }],
              commands: [
                {
                  type: "MoveActivity",
                  tripId: TRIP_ID,
                  activityId: "8c2f1d4a-5e6b-4c7d-8e9f-0a1b2c3d4e5f",
                  toDayId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
                  position: 0,
                },
              ],
              inserts: [],
              skipped: [],
            },
          },
        ),
      );
      await openSheet();

      await userEvent.type(screen.getByPlaceholderText(/Ask about this trip/i), "Move dinner to Tuesday{Enter}");

      // The answer's own paragraph. Two other nodes carry the same string —
      // the turn's wrapper, which holds nothing else, and the `sr-only` live
      // region that reads the answer out — so an unqualified query is
      // ambiguous rather than wrong. (That the live region carries it too is
      // the right behaviour: a refusal a screen-reader user does not hear is
      // a refusal that reads as silence.)
      expect(await screen.findByText(/open Plan and ask again/i, { selector: "p:not(.sr-only)" })).toBeTruthy();
    });

    // ADR-067: a trip-scoped turn of several changes is STORED as a suggestion
    // on the plan, and its final chunk says so instead of carrying a proposal.
    // Dropped, the user sees an answer and no trace of what was stored.
    it("says the changes are on the plan as suggestions, and how to review them", async () => {
      askAssistantMock.mockImplementation(
        turnEmitting(
          { type: "text", delta: "Here is a day in Kyoto." },
          {
            type: "suggested",
            suggested: {
              suggestionId: "8c2f1d4a-5e6b-4c7d-8e9f-0a1b2c3d4e5f",
              changeCount: 3,
              snapshotId: null,
              snapshotName: null,
              skipped: [],
            },
          },
        ),
      );
      await openSheet();

      await userEvent.type(screen.getByPlaceholderText(/Ask about this trip/i), "add a day in Kyoto{Enter}");

      const said = await screen.findByText(/I put 3 suggestions on the board\. They are on the trip's plan — open Plan to review them/, {
        selector: "p:not(.sr-only)",
      });
      expect(said.textContent).not.toMatch(/ask again/);
    });
  });
});

// M26 link 7, §3b. This route answered a slow read with a bare `Loading…` for
// the WHOLE page — chrome included — and a failed one by replacing the page
// with a sentence. Both are the dead end §3b forbids: the reader loses the way
// out, the templates, and any way to ask for the list again.
describe("NotebookScreen — the states between asked and answered", () => {
  it("keeps its chrome and its templates while the list is still arriving", async () => {
    server.use(http.get("/api/trips/:tripId/pages", () => new Promise(() => {})));

    render(<NotebookScreen tripId={TRIP_ID} />);

    expect(await screen.findByRole("status", { name: "Loading your notebooks" })).toBeTruthy();
    // Rule 1: the chrome is real from the first frame.
    expect(screen.getByRole("heading", { name: "Notebooks", level: 1 })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Your trips/ })).toBeTruthy();
    // And the one thing this page can still DO without its list.
    expect(await screen.findByRole("region", { name: "Start from a template" })).toBeTruthy();
    // The sections sit one level under the page's h1 (axe heading-order).
    expect(screen.getByRole("heading", { name: "Your notebooks", level: 2 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Start from a template", level: 2 })).toBeTruthy();
  });

  it("puts a failed list's retry in place, and the templates still work", async () => {
    let attempts = 0;
    const page = pageFixture({ tripId: TRIP_ID, title: "Trip Overview" });
    server.use(
      http.get("/api/trips/:tripId/pages", () => {
        attempts += 1;
        return attempts === 1
          ? HttpResponse.json({ error: "Could not load your notebooks." }, { status: 500 })
          : HttpResponse.json({ pages: [page], viewerId: "dev-alice" });
      }),
    );

    render(<NotebookScreen tripId={TRIP_ID} />);

    const failed = await screen.findByTestId("notebook-pages-error");
    // The templates gallery is a module constant, so it survives a failed read
    // — which is the whole reason it sits outside the branch.
    expect(within(await screen.findByRole("region", { name: "Start from a template" })).getByText("Blank notebook")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Notebooks", level: 1 })).toBeTruthy();

    await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));

    const list = await screen.findByRole("region", { name: "Your notebooks" });
    expect(within(list).getByText("Trip Overview")).toBeTruthy();
    expect(screen.queryByTestId("notebook-pages-error")).toBeNull();
    // The retry really went back to the network rather than replaying the
    // cached failure — `cachedRead` never stores one (`queryCache.ts:189`).
    expect(attempts).toBe(2);
  });

  // The tab bar draws the route's Ask, pending, from the first frame here
  // until this screen offers its own (PR 655; it held the board's before,
  // PR 601). A failed read offers none, so the pending one must go rather
  // than stand dead in the bar.
  it("lets go of the Ask the tab bar draws from the route when its read fails", async () => {
    server.use(http.get("/api/trips/:tripId/pages", () => HttpResponse.json({ error: "Could not load your notebooks." }, { status: 500 })));
    const bar = <PhoneAskTab pathname={`/trips/${TRIP_ID}/pages`} />;
    const takeBack = registerPhoneAsk({ open: false, onOpen: () => {} });
    // `{null}` where the screen will be keeps the bar in place, pending.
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
        <NotebookScreen tripId={TRIP_ID} />
        {bar}
      </>,
    );

    expect(await screen.findByTestId("notebook-pages-error")).toBeTruthy();
    expect(screen.queryByTestId("ask-tab")).toBeNull();
  });

  // PR 601 review: `/ask` refuses a demo trip (KI-079), so the board offers no
  // Ask there. A notebook that did would open a sheet whose every question is
  // refused.
  it("offers no Ask on a demo trip, and lets go of the one the tab bar draws from the route", async () => {
    const tripId = DEMO_TRIPS[0]!.tripId;
    server.use(...makePagesHandlers([pageFixture({ tripId })]));
    const bar = <PhoneAskTab pathname={`/trips/${tripId}/pages`} />;
    const takeBack = registerPhoneAsk({ open: false, onOpen: () => {} });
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
        <NotebookScreen tripId={tripId} />
        {bar}
      </>,
    );

    expect(await screen.findByRole("region", { name: "Your notebooks" })).toBeTruthy();
    expect(screen.queryByTestId("ask-tab")).toBeNull();
  });
});

// M69 part 8: the device can answer this screen offline only for the keys it was
// given when the trip opened. The screen is not changed for it; what has to
// agree is the key each read is made under and the key `warmTrip` fills.
describe("NotebookScreen's reads and what a trip's warm fills", () => {
  afterEach(() => attachDeviceStore(null));

  it("asks the device for no key that warming does not fill", async () => {
    clearQueryCache();
    const asked: string[] = [];
    const recording: DeviceStore = {
      read: async (key) => {
        asked.push(key);
        return null;
      },
      write: async () => false,
      tripIds: async () => [],
      keys: async () => [],
      dropTrip: async () => undefined,
      dropUnder: async () => undefined,
    };
    attachDeviceStore(recording);
    // No network: each read falls back to the device, which is where its key shows.
    server.use(
      http.get("/api/trips/:tripId/pages", () => HttpResponse.error()),
      http.get("/api/trips/:tripId", () => HttpResponse.error()),
    );
    render(<NotebookScreen tripId={TRIP_ID} />);
    await waitFor(() => expect(asked).toContain(tripKeys.pages(TRIP_ID)));
    await waitFor(() => expect(asked).toContain(tripKeys.detail(TRIP_ID)));

    const filled: string[] = [];
    for (const row of offlinePolicy.filter((r) => r.warm)) {
      await warmSteps[row.family]?.(TRIP_ID, async (key) => {
        filled.push(key);
        return { ok: false, error: { status: 0, message: "not read here" } };
      }, async () => undefined);
    }
    const screenKeys = asked.filter((key) => key.startsWith(tripKeys.all(TRIP_ID)));
    expect(screenKeys.length).toBeGreaterThan(0);
    for (const key of screenKeys) expect(filled, key).toContain(key);
  });
});
