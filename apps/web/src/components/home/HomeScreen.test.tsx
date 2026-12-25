import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ListedTripSummary, type TripSummary } from "@tc/contracts";
import { tripDetailFixture, historyFixture, tripSummaryFactory, tripSummaryMemberFactory } from "@tc/factories";
import { formatMoney } from "@/lib/formatMoney";
import { NEW_TRIP_PATH } from "@/lib/homePath";

const pushMock = vi.fn();
const replaceMock = vi.fn();
// The router's search params, which a client navigation updates after the new
// tree has rendered; a test moves them with `arriveAt`.
let searchParamsMock = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
  useSearchParams: () => searchParamsMock,
}));

// Who is reading, which is what decides whether a card's menu offers Delete or
// *Leave this trip* (M26 link 6b). `getSessionMock` is reset per test to the
// owner, so every existing test keeps the menu it was written against.
const getSessionMock = vi.fn();
vi.mock("next-auth/react", () => ({
  getSession: () => getSessionMock(),
  signOut: vi.fn(async () => {}),
}));

// The install card's own rules (phone only, returning, once) are
// `InstallNudge.test.tsx`'s. What only this file can say is WHERE Home puts it,
// so here it is a marker that always renders.
vi.mock("@/components/install/InstallNudge", () => ({
  InstallNudge: () => <div data-testid="install-nudge-slot" />,
}));

// The choice is read for real from `offlineStatus`; only the write is watched.
const chooseTripMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/chosenTrip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/offline/chosenTrip")>()),
  chooseTrip: chooseTripMock,
}));

const trackMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/analytics", () => ({ track: trackMock }));

import { HomeScreen } from "./HomeScreen";
import { offlineStatus } from "@/lib/offline/status";
import { localTodayIso } from "@/lib/today";
import { setViewportMatches } from "../../../vitest.setup";
import { usePhoneAsk } from "@/components/nav/phoneAsk";
import { SessionUserProvider } from "@/components/account/useSessionUser";
import { DEMO_TRIP_ID, DEMO_TRIPS } from "@/lib/demoTrip";
import { rememberDemoClone } from "@/lib/pendingDemoClone";
import { rememberPlaybookAdd } from "@/lib/pendingPlaybookAdd";
import { rememberNewTripHandOff, takeNewTripHandOff } from "@/lib/pendingCarriedAsks";
import { runPaletteCommand } from "@/components/palette/paletteRegistry";

const tripId = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";

/** A `TripSummary` from `tripSummaryFactory`, planned unless `overrides` say otherwise. */
function tripSummaryFixture(overrides: Partial<TripSummary> = {}): TripSummary {
  return tripSummaryFactory.build({
    tripId,
    name: "Japan",
    members: [tripSummaryMemberFactory.build({ userId: OWNER_ID, role: "owner" })],
    // Planned: these tests are about cards that carry a cost line, and an
    // unplanned trip's card shows its next steps in that slot instead (M37).
    dayCount: 1,
    stopCount: 1,
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OWNER_ID = "dev-alice";

beforeEach(() => {
  pushMock.mockReset();
  replaceMock.mockReset();
  getSessionMock.mockReset();
  getSessionMock.mockResolvedValue({ user: { id: OWNER_ID } });
});

describe("Home and the trip kept offline", () => {
  const OTHER_ID = "11111111-1111-4111-8111-111111111111";
  const inDays = (n: number) => localTodayIso(new Date(Date.now() + n * 86_400_000));

  beforeEach(() => {
    // Unsettled, like a save still running; the choice is moved by hand.
    chooseTripMock.mockReset().mockReturnValue(new Promise(() => {}));
    const trips = [
      tripSummaryFixture({ startDate: inDays(2), endDate: inDays(4) }),
      tripSummaryFixture({ tripId: OTHER_ID, name: "Portugal", startDate: inDays(30), endDate: inDays(33) }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/api/trips") ? jsonResponse({ trips }) : jsonResponse({ error: "unexpected" }, 404),
      ),
    );
  });
  afterEach(() => act(() => offlineStatus.reset()));

  it.each([
    ["the next one, saved after the one under way", [-1, 1], [3, 5], "! Portugal starts in 3 days. It saves after Japan ends, when Caesura is opened."],
    ["one under way that is not the one kept", [-3, 2], [-1, 2], "! Japan is under way and isn't saved for offline."],
  ])("words the warning about %s", async (_which, [from, to], [otherFrom, otherTo], words) => {
    const trips = [
      tripSummaryFixture({ startDate: inDays(from!), endDate: inDays(to!) }),
      tripSummaryFixture({ tripId: OTHER_ID, name: "Portugal", startDate: inDays(otherFrom!), endDate: inDays(otherTo!) }),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ trips })));
    offlineStatus.setChosen(null);
    render(<HomeScreen />);
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it("chooses a trip from its menu, and hands it back from the ticked item", async () => {
    offlineStatus.setChosen(null);
    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for portugal/i }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Keep offline", checked: false }));
    expect(chooseTripMock).toHaveBeenLastCalledWith(OTHER_ID);
    // The menu closes on the choice.
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();

    act(() => offlineStatus.setChosen(OTHER_ID));
    await userEvent.click(screen.getByRole("button", { name: /trip actions for portugal/i }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Keep offline", checked: true }));
    expect(chooseTripMock).toHaveBeenLastCalledWith(null);
  });

  it("warns about a due trip that is not the one kept, and saves it on the button", async () => {
    offlineStatus.setChosen(OTHER_ID);
    render(<HomeScreen />);
    expect(await screen.findByText("! Japan starts in 2 days and isn't saved for offline.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save it instead" }));
    expect(chooseTripMock).toHaveBeenCalledWith(tripId);
    act(() => offlineStatus.setChosen(tripId));
    expect(screen.queryByRole("button", { name: "Save it instead" })).toBeNull();
    // The line is gone with its button: focus stays where it was, and says what happened.
    expect(document.activeElement?.textContent).toBe("Keeping Japan offline.");
  });

  it("forgets a press the device refused, so a later choice leaves focus alone", async () => {
    chooseTripMock.mockResolvedValue(undefined);
    offlineStatus.setChosen(OTHER_ID);
    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Save it instead" }));
    act(() => offlineStatus.setChosen(tripId));
    expect(screen.queryByText("Keeping Japan offline.")).toBeNull();
  });
});

describe("Home trip actions", () => {
  it("deletes a trip and offers an undo that restores it", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${tripId}/commands`)) {
        return jsonResponse({
          detail: tripDetailFixture({ tripId, name: "Japan" }),
          history: historyFixture(tripId),
        });
      }
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture()] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    // **No confirm dialog since SPEC §27**: the card goes on the click, and
    // the toast's Undo is the recovery. The step that used to follow here was
    // a modal whose own copy said the action was undoable.
    await userEvent.click(screen.getByRole("menuitem", { name: /delete/i }));

    // **Scoped, because deleting the last trip empties the list** — which
    // renders the first-run conversation (SPEC §31), and a transcript carries
    // its own `role="status"` announcer. Two status regions on one page is
    // correct here; addressing the toast by its text is what makes the
    // assertion say which one it means.
    const toast = (await screen.findAllByRole("status")).find((node) =>
      /deleted "japan"/i.test(node.textContent ?? ""),
    )!;
    expect(toast).toBeTruthy();

    await userEvent.click(within(toast).getByRole("button", { name: /undo/i }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/trips/${tripId}/commands`),
      expect.objectContaining({ body: expect.stringContaining('"RestoreTrip"') }),
    );
  });

  it("removes the row immediately on the click, before the delete request resolves", async () => {
    let resolveDelete: (r: Response) => void;
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${tripId}/commands`)) {
        return new Promise<Response>((resolve) => {
          resolveDelete = resolve;
        });
      }
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture()] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /delete/i }));

    // The DeleteTrip request is still in flight (we haven't resolved it yet),
    // but the row should already be gone from the list.
    await waitFor(() => expect(screen.queryByText("Japan")).toBeNull());

    resolveDelete!(
      jsonResponse({ detail: tripDetailFixture({ tripId, name: "Japan" }), history: historyFixture(tripId) }),
    );
    await screen.findByRole("status");
  });

  it("brings the row back and shows an error if the delete request fails", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${tripId}/commands`)) {
        return jsonResponse({ error: "concurrency-conflict" }, 409);
      }
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture()] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /delete/i }));

    await screen.findByRole("alert");
    // Two "Japan"s now render: the next-trip hero heading and the trip-list
    // row link — assert the row link specifically survived the failed
    // delete (the hero also renders "Japan" as its `Heading level={2}`,
    // making a bare `getByText("Japan")` ambiguous).
    expect(screen.getByRole("link", { name: "Japan" })).toBeTruthy();
  });

  // M54: a card that was on the page when it loaded holds still; one that
  // comes back after a failed delete rises in, so the reader sees it return
  // rather than finding it there. The failure lands while the card is still
  // sinking, as it does in a browser: jsdom computes no animation, so without
  // the stub the exit ends at once, the card unmounts, and its return is a
  // fresh mount that proves nothing about a card turning back mid-exit.
  it("brings a grid card back after a failed delete, rising in where it loaded still", async () => {
    const computed = window.getComputedStyle.bind(window);
    const sinking = vi.spyOn(window, "getComputedStyle");
    onTestFinished(() => sinking.mockRestore());
    sinking.mockImplementation((el, pseudo) => {
      const style = computed(el, pseudo);
      if (el.getAttribute("data-motion") !== "sink") return style;
      return new Proxy(style, {
        get: (target, key) => (key === "animationName" ? "tc-sink-out" : Reflect.get(target, key, target)),
      });
    });
    const peruId = "0b9d4a1e-2c3f-4d5e-8f60-718293a4b5c6";
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${peruId}/commands`)) return jsonResponse({ error: "concurrency-conflict" }, 409);
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture(), tripSummaryFixture({ tripId: peruId, name: "Peru" })] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    const loaded = await screen.findByTestId("trip-card");
    expect(loaded.getAttribute("data-rise-in")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /trip actions for peru/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /delete/i }));

    await screen.findByRole("alert");
    const back = screen.getByTestId("trip-card");
    expect(back).toBe(loaded);
    expect(within(back).getByRole("link", { name: "Peru" })).toBeTruthy();
    expect(back.getAttribute("data-rise-in")).not.toBeNull();
    expect(back.getAttribute("data-state")).toBe("open");
    expect(back.hasAttribute("inert")).toBe(false);
  });

  it("duplicates a trip and navigates to the copy", async () => {
    const newTripId = "9f8e7d6c-5b4a-3928-1716-0f1e2d3c4b5a";
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${tripId}/duplicate`)) {
        return jsonResponse({ tripId: newTripId }, 201);
      }
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture()] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /duplicate/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/trips/${tripId}/duplicate`),
      expect.objectContaining({ method: "POST" }),
    );
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${newTripId}`));
  });

  // Phase 7 Task 7.2 replaced the single-field New-trip Dialog with the
  // 4-step NewTripWizard, hosted in a Sheet titled "New trip" (same
  // accessible name the old Dialog had). *create an empty one* is the wizard's
  // still-reachable name-only path (NewTripWizard.tsx), so this exercises
  // the same createTrip-fails-and-the-overlay-stays-open behavior the old
  // test covered, through the new control.
  it("shows the create-trip error inside the still-open New-trip sheet on failure", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips") && init?.method === "POST") {
        return jsonResponse({ error: "name already taken" }, 400);
      }
      if (url.endsWith("/api/trips")) {
        return jsonResponse({ trips: [tripSummaryFixture()] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^new trip$/i }));

    const dialog = await screen.findByRole("dialog", { name: /new trip/i });
    await userEvent.type(within(dialog).getByLabelText("Where are you going?"), "Iceland");
    await userEvent.click(within(dialog).getByRole("button", { name: /^create an empty one$/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/name already taken/i);
    // The error is rendered inside the sheet's content, not as a sibling
    // that would be visually stranded behind the overlay.
    expect(within(dialog).getByRole("alert").textContent).toMatch(/name already taken/i);
    // The sheet must still be open — createTrip does not close it on failure.
    expect(screen.getByRole("dialog", { name: /new trip/i })).toBeTruthy();
  });

  // M65 decision 7: the New-trip funnel through the sheet. The steps are the
  // pages' own (`NewTripWizard`), so the first-run card reports the same ones.
  it("reports the new-trip steps as the sheet opens, a way is chosen and a trip is made", async () => {
    trackMock.mockReset();
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips") && init?.method === "POST") return jsonResponse({ tripId: "1a2b3c4d-5e6f-4789-9abc-def012345678" }, 201);
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [tripSummaryFixture()] });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^new trip$/i }));
    const dialog = await screen.findByRole("dialog", { name: /new trip/i });
    // `opened` fires from a mount effect (NewTripWizard.tsx), which can land
    // after findBy sees the dialog: await it, as the later steps already do.
    await waitFor(() => expect(trackMock.mock.calls).toEqual([["new-trip-step", { step: "opened" }]]));
    await userEvent.type(within(dialog).getByLabelText("Where are you going?"), "Iceland");
    await userEvent.click(within(dialog).getByRole("button", { name: /^create an empty one$/i }));
    await waitFor(() => expect(trackMock).toHaveBeenLastCalledWith("new-trip-step", { step: "created" }));
    expect(trackMock.mock.calls.map(([, data]) => data.step)).toEqual(["opened", "chose-empty", "created"]);
  });

  // Regression (CI, PR #32): an earlier draft had "Create empty" navigate
  // straight to the new trip, same as the full wizard's "Create trip". That
  // broke every e2e spec built on the old single-field dialog's actual
  // behavior — close, refresh the list, stay put, then click the new trip to
  // navigate. *create an empty one* (§35.2's link, which replaced the button)
  // is explicitly that dialog's escape hatch (NewTripWizard.tsx), so it keeps
  // that exact behavior; only the full wizard (dates/budget applied, "Create
  // trip") navigates. The new trip is the list's newest, so it lands as the
  // hero — a level-2 heading, not a card's level-3 one.
  it("stays on the trip list and shows the new trip after create an empty one, without navigating", async () => {
    const newTripId = "1a2b3c4d-5e6f-4789-9abc-def012345678";
    let listCallCount = 0;
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips") && init?.method === "POST") {
        return jsonResponse({ tripId: newTripId }, 201);
      }
      if (url.endsWith("/api/trips")) {
        listCallCount += 1;
        const trips = listCallCount === 1 ? [] : [tripSummaryFixture({ tripId: newTripId, name: "Reykjavik" })];
        return jsonResponse({ trips });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    // The list loads empty, so the conversation is inline rather than in a
    // sheet (SPEC §31) — same flow, same link, one fewer click.
    const firstRun = await screen.findByTestId("first-trip-start");
    await userEvent.type(within(firstRun).getByLabelText("Where are you going?"), "Reykjavik");
    await userEvent.click(within(firstRun).getByRole("button", { name: /^create an empty one$/i }));

    expect(await screen.findByRole("heading", { name: "Reykjavik", level: 2 })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
  });

  // M65 decision 7, review of PR 809: a new account has no trips, so its New
  // trip is the inline first-run card, not the sheet. The funnel is about those
  // visitors above all, so the card reports the same steps.
  it("reports the new-trip steps from the first-run card, where every new signup starts", async () => {
    trackMock.mockReset();
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips") && init?.method === "POST") return jsonResponse({ tripId: "1a2b3c4d-5e6f-4789-9abc-def012345678" }, 201);
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [] });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    const firstRun = await screen.findByTestId("first-trip-start");
    // `opened` fires from a mount effect (NewTripWizard.tsx), which can land
    // after findBy sees the card: await it, as the later steps already do.
    await waitFor(() => expect(trackMock.mock.calls).toEqual([["new-trip-step", { step: "opened" }]]));
    await userEvent.click(within(firstRun).getByRole("button", { name: /^create an empty one$/i }));
    await waitFor(() => expect(trackMock).toHaveBeenLastCalledWith("new-trip-step", { step: "created" }));
    expect(trackMock.mock.calls.map(([, data]) => data.step)).toEqual(["opened", "chose-empty", "created"]);
  });

  // Task 18: "Start from a Playbook" — on the empty state since §35.2 took it
  // out of the page head — is a real navigation control. It must render
  // outside any Preview region and carry a real href, not merely appear in
  // the markup.
  it("renders a real, navigable Start from a Playbook link outside any Preview region", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [] });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    const link = await screen.findByRole("link", { name: /start from a playbook/i });
    expect(link.getAttribute("href")).toBe("/playbooks");
    // eslint-disable-next-line testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    expect(link.closest("[data-preview-id]")).toBeNull();
  });
});

// M46 D5: the unread chat count comes with the list, and Home hands each trip
// its own, the hero's to the hero and a card's to its card.
describe("Home's unread chat counts", () => {
  it("gives the hero and each card their own trip's count", async () => {
    const secondTripId = "9f8e7d6c-5b4a-3928-1716-0f1e2d3c4b5a";
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) {
        return jsonResponse({
          trips: [
            { ...tripSummaryFixture({ startDate: "2099-01-01" }), unreadChat: 2 },
            { ...tripSummaryFixture({ tripId: secondTripId, name: "Peru", startDate: "2099-06-01" }), unreadChat: 5 },
          ],
        });
      }
      if (url.includes("/api/trips/")) return jsonResponse({ trip: tripDetailFixture({ budget: null }) });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const hero = await screen.findByTestId("next-trip-hero");
    expect(within(hero).getByRole("img", { name: "2 unread messages" })).toBeTruthy();
    const card = screen.getByTestId("trip-card");
    expect(within(card).getByRole("img", { name: "5 unread messages" })).toBeTruthy();
  });
});

// Task 4.1 (M10 Phase 4): every grid card carries its trip's "{planned}
// planned of {budget}" line. The figures come in the trips list
// (`ListedTripSummary.spend`, computed server-side for every trip at once);
// the card used to fetch its own TripDetail for them, one request per card.
describe("Home trip cards' planned-of-budget line", () => {
  const secondTripId = "9f8e7d6c-5b4a-3928-1716-0f1e2d3c4b5a";
  const thirdTripId = "11112222-3333-4444-5555-666677778888";

  function renderGrid(trips: ListedTripSummary[]) {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith(`/api/trips/${tripId}`)) {
        return jsonResponse({ trip: tripDetailFixture({ tripId, budget: null }) });
      }
      if (url.endsWith("/api/trips")) return jsonResponse({ trips });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<HomeScreen />);
  }

  /** The grid card headed `name`. */
  async function cardFor(name: string): Promise<HTMLElement> {
    const heading = await screen.findByRole("heading", { name });
    // eslint-disable-next-line testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    return heading.closest("div")!;
  }

  it("gives each grid card the line its trip's figures in the list make, without fetching any card's TripDetail", async () => {
    renderGrid([
      { ...tripSummaryFixture(), unreadChat: 0, spend: null },
      {
        ...tripSummaryFixture({ tripId: secondTripId, name: "Peru" }),
        unreadChat: 0,
        spend: { totalMinor: 12_500, budgetMinor: 50_000, currency: "USD" },
      },
    ]);

    const peru = await cardFor("Peru");
    expect(within(peru).getByText(`${formatMoney(12_500, "USD")} planned of ${formatMoney(50_000, "USD")}`)).toBeTruthy();
    // The hero still reads its own trip; no grid card reads one.
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining(`/api/trips/${secondTripId}`));
  });

  it("says a trip with no budget has none, and draws no line for a trip the list has no figures for", async () => {
    renderGrid([
      { ...tripSummaryFixture(), unreadChat: 0, spend: null },
      {
        ...tripSummaryFixture({ tripId: secondTripId, name: "Peru" }),
        unreadChat: 0,
        spend: { totalMinor: 12_500, budgetMinor: null, currency: "USD" },
      },
      { ...tripSummaryFixture({ tripId: thirdTripId, name: "Chile" }), unreadChat: 0, spend: null },
    ]);

    expect(within(await cardFor("Peru")).getByText("No budget yet")).toBeTruthy();
    const chile = await cardFor("Chile");
    expect(within(chile).queryByText(/planned of/)).toBeNull();
    expect(within(chile).queryByText("No budget yet")).toBeNull();
  });
});

// Task 8.5: page head/rhythm — a date line above the title, and a real
// "All trips" heading + count above the grid.
describe("Home page head", () => {
  function renderHome(trips: TripSummary[] = [tripSummaryFixture()]) {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) return jsonResponse({ trips });
      if (/\/api\/trips\/[^/]+$/.test(url)) return jsonResponse({ trip: tripDetailFixture({ tripId }) });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    return render(<HomeScreen />);
  }

  it("heads the page with today's date above the title", () => {
    renderHome();
    expect(screen.getByTestId("page-date-line")).toBeTruthy();
  });

  // PR #384 review: the install card sat above the hero and appeared after
  // its effects ran, pushing the hero and the list down for a returning phone
  // reader. Under the trips, nothing the reader is looking at moves.
  it("puts the install card under the trips, where its arrival moves nothing", async () => {
    renderHome([tripSummaryFixture(), tripSummaryFixture({ tripId: "7e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f", name: "Peru" })]);
    const otherTrips = await screen.findByTestId("home-trip-sections");
    const slot = screen.getByTestId("install-nudge-slot");
    expect(otherTrips.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // CodeRabbit (PR #35): the date line used to compute `new Date()` inline
  // during render, which — since Next.js still server-renders a "use
  // client" component's initial HTML — could disagree with the browser's
  // own clock across a timezone boundary and either throw a hydration
  // mismatch or, worse, silently show the WRONG day until some unrelated
  // re-render happened to overwrite it. The fix moves the computation into
  // a client-only effect (`dateLabel` starts `null`, so there's nothing for
  // a server render to get wrong), which this test can't observe directly
  // — React Testing Library's `render` flushes a synchronous, no-async-work
  // effect like this one before returning, so there's no "still empty"
  // window to catch here. What the test DOES lock in, which is the actual
  // property that matters: the label reflects the VIEWER's local calendar
  // date, not a UTC one, at an instant deliberately chosen to fall on
  // different calendar days in UTC vs. a real negative-offset timezone.
  it("renders the viewer's local date, not a UTC-shifted one, across a day boundary", () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "Pacific/Honolulu"; // UTC-10, no DST -- far enough from UTC to guarantee a boundary crossing below
    try {
      vi.useFakeTimers();
      // 2026-03-02T05:00:00Z is already March 2nd in UTC, but still March
      // 1st in Honolulu -- exactly the class of instant where a
      // server-clock (often UTC) render and the viewer's own local render
      // would disagree if the date were computed eagerly.
      vi.setSystemTime(new Date("2026-03-02T05:00:00Z"));
      renderHome();
      const dateLine = screen.getByTestId("page-date-line");
      expect(dateLine.textContent).toMatch(/mar(ch)? 1, 2026/i);
      expect(dateLine.textContent).not.toMatch(/mar(ch)? 2, 2026/i);
      // The visible label is human-readable prose ("Sun, Mar 1, 2026"), but
      // <time> also wants a real machine-readable value alongside it
      // (CodeRabbit, PR #35) -- and that value must be the same LOCAL day
      // the label names, not a UTC one.
      expect(dateLine.getAttribute("datetime")).toBe("2026-03-01");
    } finally {
      vi.useRealTimers();
      process.env.TZ = originalTz;
    }
  });

  const PERU = tripSummaryFixture({ tripId: "0b9d4a1e-2c3f-4d5e-8f60-718293a4b5c6", name: "Peru" });

  it("labels the grid of the trips that are not the hero", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    expect(await screen.findByTestId("home-trip-sections")).toBeTruthy();
  });

  // SPEC §35.2: it was "All trips", and it drew the hero's trip a second time
  // directly under the hero. The list is newest-first and the hero is its
  // head, so the grid is everything after it.
  it("does not repeat the hero in Other trips, and counts only what the grid shows", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    await screen.findByTestId("home-trip-sections");

    const cards = screen.getAllByTestId("trip-card");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).getByRole("heading", { name: "Peru" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    expect(screen.getByText("1 trip")).toBeTruthy();
  });

  // 2026-12-16 (Mitchell): coming up, not scheduled, and past trips each in
  // their own section, past last, so the three are never mixed in one grid.
  it("splits the trips under the hero into coming up, not scheduled, and past, in that order", async () => {
    const SOON = tripSummaryFixture({ startDate: "2099-03-01", endDate: "2099-03-04" });
    const LATER = tripSummaryFixture({ tripId: "1c0e5b2f-3d4a-4e6f-9a71-8293a4b5c6d7", name: "Iceland", startDate: "2099-06-01", endDate: "2099-06-04" });
    const OVER = tripSummaryFixture({ tripId: "2d1f6c3a-4e5b-4f70-8b82-93a4b5c6d7e8", name: "Lisbon", startDate: "2001-01-01", endDate: "2001-01-03" });
    renderHome([OVER, PERU, LATER, SOON]);
    const sections = within(await screen.findByTestId("home-trip-sections"));
    expect(sections.getAllByRole("region").map((r) => r.getAttribute("data-testid"))).toEqual([
      "home-trips-coming",
      "home-trips-unscheduled",
      "home-trips-past",
    ]);
    expect(sections.getAllByRole("region").map((r) => within(r).getAllByRole("heading")[0]!.textContent)).toEqual([
      "Coming up",
      "Not scheduled yet",
      "Past trips",
    ]);
    const namesIn = (title: string) =>
      within(sections.getByRole("region", { name: title }))
        .getAllByTestId("trip-card")
        .map((c) => within(c).getByRole("heading").textContent);
    // Japan (soonest) is the hero, so it is in none of them.
    expect(namesIn("Coming up")).toEqual(["Iceland"]);
    expect(namesIn("Not scheduled yet")).toEqual(["Peru"]);
    expect(namesIn("Past trips")).toEqual(["Lisbon"]);
  });

  // **KI-034: the hero is the next trip by DATE, not the list's head.** The
  // list arrives newest-created first, so a trip made yesterday for next
  // spring sits ahead of one made last month for next week. Both dates are in
  // 2099 so "upcoming" does not depend on the day the suite runs.
  it("makes the soonest upcoming trip the hero, whatever order the list came in", async () => {
    const SPRING = tripSummaryFixture({
      tripId: "0b9d4a1e-2c3f-4d5e-8f60-718293a4b5c6",
      name: "Peru",
      startDate: "2099-04-01",
      createdAt: "2026-07-09T12:00:00.000Z",
    });
    const NEXT_WEEK = tripSummaryFixture({ startDate: "2099-03-01" });
    renderHome([SPRING, NEXT_WEEK]);

    expect(await screen.findByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    const cards = screen.getAllByTestId("trip-card");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).getByRole("heading", { name: "Peru" })).toBeTruthy();
  });

  // An undated trip outranks one that has already started: the hero says
  // "Next trip", and a trip in the past is not one.
  it("puts an undated trip ahead of a past one for the hero", async () => {
    const PAST = tripSummaryFixture({ startDate: "2001-01-01" });
    renderHome([PAST, PERU]);

    expect(await screen.findByRole("heading", { name: "Peru", level: 2 })).toBeTruthy();
  });

  // One trip is the hero and nothing else — a heading over an empty grid would
  // announce a list that is not there.
  it("draws no Other trips heading when the hero is the only trip", async () => {
    renderHome([tripSummaryFixture()]);
    await screen.findByRole("heading", { name: "Japan", level: 2 });
    expect(screen.queryByTestId("home-trip-sections")).toBeNull();
    expect(screen.queryByTestId("trip-card")).toBeNull();
  });

  // **Mitchell, PR #269 preview**: a one-trip Home ended at the hero's bottom
  // edge, and he asked for *"a larger call to action… 'Lets start planning your
  // next trip' and a secon button to start a new trip"* there. The button has
  // its own name because the head's "New trip" is still on the page, and it
  // opens THE new-trip sheet rather than a second one.
  it("invites a one-trip account to plan its next trip, through the same sheet as New trip", async () => {
    renderHome([tripSummaryFixture()]);
    const prompt = await screen.findByRole("region", { name: /start planning your next trip/i });
    // ONE button whose name contains "new trip" — a role query by name matches
    // substrings, and "Start a new trip" here made every e2e
    // `getByRole("button", { name: "New trip" })` hit two buttons on a one-trip
    // Home (m25's round trip failed in CI on PR #269).
    expect(screen.getAllByRole("button", { name: /new trip/i })).toHaveLength(1);

    await userEvent.click(within(prompt).getByRole("button", { name: "Start planning" }));

    expect(await screen.findByRole("dialog", { name: /new trip/i })).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  // M56 part 5 review: an assistant hand-off's "Start a new trip" on a page
  // without New trip reloaded the landing page. It links here now.
  // The URL as the address bar and the router both hold it.
  function arriveAt(path: string) {
    window.history.replaceState(null, "", path);
    searchParamsMock = new URLSearchParams(window.location.search);
  }

  it("opens New trip when it is arrived at to start one, and drops the ask from the address", async () => {
    arriveAt(NEW_TRIP_PATH);
    onTestFinished(() => arriveAt("/"));
    renderHome([tripSummaryFixture()]);
    expect(await screen.findByRole("dialog", { name: /new trip/i })).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  // M56 part 6 review: a Home with no trips left the hand-off in storage, and
  // it opened the sheet, prefilled, over the first trip they made later.
  it("takes a hand-off into the first run on a Home with no trips, and leaves none waiting", async () => {
    rememberNewTripHandOff({ prefill: { place: "Oaxaca", days: 14 }, asks: [] });
    arriveAt(NEW_TRIP_PATH);
    onTestFinished(() => arriveAt("/"));
    renderHome([]);
    const firstRun = await screen.findByTestId("first-trip-start");
    await waitFor(() => expect(within(firstRun).getByLabelText<HTMLInputElement>("Where are you going?").value).toBe("Oaxaca"));
    expect(screen.queryByRole("dialog", { name: /new trip/i })).toBeNull();
    expect(takeNewTripHandOff()).toBeNull();
  });

  // M56 part 6 review: on a phone the sheet sits under Home's rail, so a
  // hand-off can arrive while it is open, and its prefill was dropped.
  it("applies a hand-off taken while New trip is already open", async () => {
    renderHome([tripSummaryFixture()]);
    await userEvent.click(await screen.findByRole("button", { name: "New trip" }));
    const sheet = await screen.findByRole("dialog", { name: /new trip/i });
    rememberNewTripHandOff({ prefill: { place: "Oaxaca" }, asks: [] });
    act(() => void runPaletteCommand("new-trip"));
    expect(within(sheet).getByLabelText<HTMLInputElement>("Where are you going?").value).toBe("Oaxaca");
  });

  // M56 part 5 review: from a trip page's rail, the router commits the new
  // URL after Home has rendered, so a read of the address on the first render
  // saw the trip page's and New trip never opened.
  it("opens New trip when the router's URL arrives after Home has rendered", async () => {
    onTestFinished(() => arriveAt("/"));
    const { rerender } = renderHome([tripSummaryFixture()]);
    await screen.findByRole("heading", { name: tripSummaryFixture().name });
    arriveAt(NEW_TRIP_PATH);
    rerender(<HomeScreen />);
    expect(await screen.findByRole("dialog", { name: /new trip/i })).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("does not invite a next trip while there are other trips to show", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    await screen.findByTestId("home-trip-sections");
    expect(screen.queryByRole("region", { name: /start planning your next trip/i })).toBeNull();
  });

  // The list landed once, then a reload failed: the region error says so, and
  // an invitation under it would sit on top of a list the page now knows is
  // stale. Reached for real — delete Peru, Undo, and the reload 500s.
  it("does not invite a next trip while the list's reload has failed", async () => {
    let listReads = 0;
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes("/commands")) {
        return jsonResponse({ detail: tripDetailFixture({ tripId: PERU.tripId }), history: historyFixture(PERU.tripId) });
      }
      if (url.endsWith("/api/trips")) {
        listReads += 1;
        return listReads === 1 ? jsonResponse({ trips: [tripSummaryFixture(), PERU] }) : jsonResponse({ error: "boom" }, 500);
      }
      if (/\/api\/trips\/[^/]+$/.test(url)) return jsonResponse({ trip: tripDetailFixture({ tripId }) });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for peru/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    // With Peru gone, Japan is the only trip — the invitation's own state —
    // until the reload that Undo starts comes back failed.
    expect(await screen.findByRole("region", { name: /start planning your next trip/i })).toBeTruthy();
    const toast = (await screen.findAllByRole("status")).find((node) => /deleted "peru"/i.test(node.textContent ?? ""))!;
    await userEvent.click(within(toast).getByRole("button", { name: /undo/i }));

    await screen.findByTestId("home-trips-error");
    expect(screen.queryByRole("region", { name: /start planning your next trip/i })).toBeNull();
  });

  // **M27 D3.** The hero left the grid, and the grid's cards were the only
  // place a trip's lifecycle menu lived on Home. The single-trip fixtures in
  // "Home trip actions" above reach Delete and Duplicate through the hero's
  // menu for exactly this reason; this names the claim.
  it("gives the hero the same lifecycle menu a card has", async () => {
    renderHome([tripSummaryFixture()]);
    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    expect(screen.getByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });

  it("does not render the Other trips heading when there are no trips to show", async () => {
    renderHome([]);
    await screen.findByText(/A name is enough to start/i);
    expect(screen.queryByTestId("home-trip-sections")).toBeNull();
  });

  // **SPEC §35.2: the head is "New trip" and nothing else.** *Import a file*
  // and *Start from a Playbook* sat beside it; import is a quiet link now and
  // Playbooks are reached from the new-trip sheet's row and the empty state.
  // With trips and the sheet closed, neither is anywhere but that one link.
  it("heads the page with New trip only", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    await screen.findByTestId("home-trip-sections");
    expect(screen.getByRole("button", { name: "New trip" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /start from a playbook/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /import a file/i })).toBeNull();
  });

  // **One import control, and one picker, on either screen** (M25). It was in
  // the page head on both screens once, which at 375px pushed the first-run
  // composer out of the viewport (`responsive.spec.ts`). Asserted here rather
  // than left to the e2e lane because "two of them" and "none of them" are
  // both one edit away, and the browser walk would find either copy by name.
  //
  // With trips it is the phone's link under the grid (§35.2) — hidden above
  // `md` by CSS, which jsdom does not apply, so it is present here.
  it("puts one import link under the grid once there are trips", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    await screen.findByTestId("home-trip-sections");
    expect(screen.getAllByRole("button", { name: /import/i })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Import a trip file" })).toBeTruthy();
    expect(screen.getAllByTestId("trip-file-input")).toHaveLength(1);
    expect(screen.queryByTestId("first-trip-start")).toBeNull();
  });

  it("puts it on the first-run card instead when there are none, and only there", async () => {
    renderHome([]);
    const firstRun = await screen.findByTestId("first-trip-start");
    const all = screen.getAllByRole("button", { name: /import/i });
    expect(all).toHaveLength(1);
    expect(firstRun.contains(all[0]!)).toBe(true);
    expect(screen.getAllByTestId("trip-file-input")).toHaveLength(1);
  });

  // **The sheet's *import a trip file* opens the PAGE's picker** (§35.2). The
  // sheet closes on the click, which unmounts anything inside it, so the
  // picker and its refusal banner live on the page and the link reaches them.
  // Same click, because a browser only opens a file picker from a gesture.
  it("closes the sheet and opens the page's own picker from the sheet's import link", async () => {
    renderHome([tripSummaryFixture(), PERU]);
    await screen.findByTestId("home-trip-sections");
    const pickerClicked = vi.fn();
    screen.getByTestId("trip-file-input").addEventListener("click", pickerClicked);

    await userEvent.click(screen.getByRole("button", { name: "New trip" }));
    const sheet = await screen.findByRole("dialog", { name: /new trip/i });
    await userEvent.click(within(sheet).getByRole("button", { name: "import a trip file" }));

    expect(pickerClicked).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /new trip/i })).toBeNull());
  });
});

describe("Home first-run experience", () => {
  it("welcomes a signed-in user who has no trips yet", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    expect(await screen.findByText("Plan your first trip")).toBeDefined();
    expect(screen.getByText(/A name is enough to start/)).toBeDefined();
  });

  // SPEC §35.2: the empty state's import is one quiet line whose own words say
  // what it is for — *Have a trip file? Import it* — and the sentence §34.2
  // put under the old button ("A trip you downloaded from here…") is dropped.
  // *Start from a Playbook* stays as the one secondary route.
  it("offers import in the empty state as one quiet line, beside Start from a Playbook", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const firstRun = await screen.findByTestId("first-trip-start");
    expect(within(firstRun).getByRole("button", { name: "Have a trip file? Import it" })).toBeTruthy();
    expect(within(firstRun).getByRole("link", { name: "Start from a Playbook" })).toBeTruthy();
    expect(within(firstRun).queryByText(/comes back whole from its file/i)).toBeNull();
  });

  // The first-run screen promises "a name is enough to start", so it has to
  // offer somewhere to start. It used to do that with a "Name your trip"
  // button beside a numbered list of the four questions; **the conversation
  // itself is on the screen now** (SPEC §31, 2026-09-18), so the first thing a
  // new account sees is the first question, already answerable. Scoped to the
  // first-run card, so the page head cannot satisfy this by accident.
  it("puts the conversation itself in the first-run screen, already answerable", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const firstRun = await screen.findByTestId("first-trip-start");
    // The first page, and the search that answers it — no click-through.
    expect(within(firstRun).getByText("Step 1 of 5")).toBeTruthy();
    expect(within(firstRun).getByLabelText("Where are you going?")).toBeTruthy();
    // And the opening line, which states the nothing-made-yet contract (§31.2)
    // in Cass's voice (§35.8). No name to greet with here — the session read
    // below answers with no user — so she does not invent one.
    expect(
      within(firstRun).getByText(
        "Hi, I’m Cass. I plan trips here — five quick picks and I’ll set up your first one. Nothing is made until you say so.",
      ),
    ).toBeTruthy();
  });

  // §35.8: *"first run: Hi Sam, I'm Cass"* — by the first word of a real name,
  // read from the session, and never the "Traveler 4f2a91" handle.
  it("greets a first run by the reader's first name", async () => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/api/auth/session")
        ? jsonResponse({ user: { id: "google-123", name: "Sam Rivera" } })
        : jsonResponse({ trips: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const firstRun = await screen.findByTestId("first-trip-start");
    expect(await within(firstRun).findByText(/^Hi Sam, I’m Cass\./)).toBeTruthy();
  });

  // **One conversation on the screen, not two.** The page head's "New trip"
  // opens the sheet everywhere else; here the conversation is already inline,
  // so opening it would put two composers with the same accessible name on one
  // page — ambiguous to a screen reader, and a strict-mode violation for any
  // test addressing the field by its label. The button focuses the one that
  // exists instead.
  it("focuses the inline conversation rather than opening a second one", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await screen.findByTestId("first-trip-start");

    await userEvent.click(screen.getByRole("button", { name: "New trip" }));

    // Exactly one composer, and no sheet behind it.
    const composers = screen.getAllByLabelText("Where are you going?");
    expect(composers).toHaveLength(1);
    expect(screen.queryByRole("dialog", { name: /new trip/i })).toBeNull();

    // And the button really moved the cursor there: typing with no further
    // click lands in that field. Asserted through behaviour rather than
    // `document.activeElement`, which the testing-library rule forbids — and
    // which would pass on a field that is focused but not typeable.
    await userEvent.keyboard("Lisbon");
    expect((composers[0] as HTMLInputElement).value).toBe("Lisbon");
  });

  // Where's search exists only on the first page, so a button that aimed at it
  // did nothing once the inline flow had moved on.
  it("focuses the inline flow's current page once it is past Where", async () => {
    fetchMock = vi.fn(async (url: string) =>
      url.includes("/api/places")
        ? jsonResponse({ places: [{ kind: "country", countryCode: "JP", name: "Japan", days: 0, hasPlaybooks: false }] })
        : jsonResponse({ trips: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await screen.findByTestId("first-trip-start");
    await userEvent.type(screen.getByLabelText("Where are you going?"), "Japan");
    await userEvent.click(await screen.findByRole("button", { name: /^Japan/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    const notYet = screen.getByRole("radio", { name: "Not yet" });

    await userEvent.click(screen.getByRole("button", { name: "New trip" }));

    // `:focus` on what the query found: the wall bans `document.activeElement`.
    expect(notYet.matches(":focus")).toBe(true);
  });

  // "Building a trip from total scratch is a rough experience" (Mitchell,
  // 2026-09-01). The other two routes into the product already existed and were
  // reachable from everywhere EXCEPT the screen where somebody has nothing:
  // the library, and the example trip. Scoped to the first-run screen for the
  // same reason the CTA above is — the page head carries a Playbooks link too,
  // and it must not be what satisfies this.
  it("offers the library and the example trip as well as a blank name", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const firstRun = await screen.findByTestId("first-trip-start");
    expect(within(firstRun).getByRole("link", { name: "Start from a Playbook" })).toBeTruthy();
    expect(
      within(firstRun).getByRole("link", { name: "Look around an example trip" }),
    ).toHaveProperty("href", expect.stringContaining("/demo"));
  });

  // **The sheet a reader is typing into is not the one to take away.**
  //
  // Three shapes have stood here. Rendering the sheet beside the inline
  // conversation was the original defect — two fields with one accessible
  // name. CodeRabbit's round 2 produced `open={newTripOpen && !hasNoTrips}`
  // plus an effect that cleared the request, which fixed that and broke
  // something worse: a reader who pressed "New trip" while the list was still
  // loading, and typed, lost every keystroke the instant the empty list
  // resolved — the sheet vanished and an empty inline field took its place,
  // with "Create empty" disabled and no way to enable it. That is what hung
  // `createEmptyTripViaWizard` for its full 30s timeout (e2e, 2026-09-18).
  //
  // The sheet wins now and `FirstTripStart` yields its conversation. Both
  // halves of the original concern still hold, and both are asserted here.
  it("keeps the sheet and what was picked in it when the list lands empty", async () => {
    const newTripId = "1a2b3c4d-5e6f-4789-9abc-def012345678";
    let resolveList!: (response: Response) => void;
    const listPending = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    let listCallCount = 0;
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes("/api/places")) {
        return jsonResponse({ places: [{ kind: "city", city: "Osaka", days: 0, hasPlaybooks: false }] });
      }
      if (url.endsWith("/api/trips") && init?.method === "POST") {
        return jsonResponse({ tripId: newTripId }, 201);
      }
      if (url.endsWith("/api/trips")) {
        listCallCount += 1;
        // Held open on the first call so the click below lands while `trips`
        // is still null — the one window where the page-head button opens the
        // sheet rather than focusing the inline field.
        if (listCallCount === 1) return listPending;
        return jsonResponse({ trips: [tripSummaryFixture({ tripId: newTripId, name: "Osaka" })] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^new trip$/i }));
    const sheet = await screen.findByRole("dialog", { name: /new trip/i });

    // Picking starts before the list has resolved, which is the whole point.
    await userEvent.type(within(sheet).getByLabelText("Where are you going?"), "Osaka");
    await userEvent.click(await within(sheet).findByRole("button", { name: /^Osaka/ }));

    resolveList(jsonResponse({ trips: [] }));
    await screen.findByTestId("first-trip-start");

    // The sheet is still here, and so is what was picked in it.
    expect(screen.getByRole("dialog", { name: /new trip/i })).toBeTruthy();
    expect(within(sheet).getByTestId("new-trip-decided").textContent).toBe("Osaka");
    // Exactly one search: the first-run screen yielded its pages rather than
    // putting a second field with the same name on the page.
    expect(screen.getAllByLabelText("Where are you going?")).toHaveLength(1);
    expect(screen.queryByTestId("first-trip-conversation")).toBeNull();

    // And it still works: the picked place names the trip.
    await userEvent.click(within(sheet).getByRole("button", { name: /^create an empty one$/i }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/trips"),
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls.find((c) => c[1]?.method === "POST")?.[1]?.body),
    ) as { name: string };
    expect(body.name).toBe("Osaka");
  });

  // Mitchell, 2026-09-01: *"The 'New trip' side bar should be a full screen
  // experience when you have no trips"*. That is now satisfied more directly
  // than by a full-screen sheet — the conversation is the page. What has to
  // stay true is that the two routes which are not "start from nothing" are
  // still offered here, since this is the screen where a person has no trip.
  it("keeps the other two routes beside the conversation on a first run", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ trips: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    const firstRun = await screen.findByTestId("first-trip-start");
    expect(within(firstRun).getByTestId("first-trip-conversation")).toBeTruthy();
    expect(within(firstRun).getByRole("link", { name: "Start from a Playbook" })).toBeTruthy();
    expect(within(firstRun).getByRole("link", { name: "Look around an example trip" })).toBeTruthy();
  });

  // This is the evidence for a milestone exit-gate requirement (M15 decision
  // 3: "Create empty" from NewTripWizard's step 1 replaces the designed
  // one-field first-run screen — see the EmptyState comment above), so it
  // has to actually prove what it claims: that the *entered* name reaches
  // the POST, and that the trip that comes back really does replace the
  // first-run empty state. CodeRabbit (PR #56, finding 3): the previous
  // version only asserted that *some* POST to /api/trips happened, which a
  // POST with no name, or the wrong name, would also satisfy.
  it("creates a first trip from a picked place alone", async () => {
    const created = { tripId, name: "Japan" };
    let listCallCount = 0;
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/places")) {
        return jsonResponse({ places: [{ kind: "country", countryCode: "JP", name: "Japan", days: 0, hasPlaybooks: false }] });
      }
      if (url.endsWith("/api/trips") && init?.method === "POST") return jsonResponse(created, 201);
      if (url.endsWith("/api/trips")) {
        listCallCount += 1;
        // First GET (initial load) finds no trips, which is what puts Home
        // in the first-run empty state this test starts from; the reload
        // that *create an empty one* triggers (Home's onCreated -> load(), same
        // stay-on-list-and-refresh path "stays on the trip list and shows
        // the new trip after create an empty one" above exercises) finds the trip
        // that was just created.
        const trips = listCallCount === 1 ? [] : [tripSummaryFixture({ tripId, name: "Japan" })];
        return jsonResponse({ trips });
      }
      // Anything else (e.g. the per-card TripDetail fetch Home's
      // plannedOfBudget effect fires once the new trip renders) is
      // deliberately unmocked here, same as the other tests in this
      // describe block — Home already treats a failed detail fetch as
      // honest absence (no plannedOfBudget line), not an error.
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "New trip" }));
    await userEvent.type(screen.getByLabelText("Where are you going?"), "Japan");
    await userEvent.click(await screen.findByRole("button", { name: /^Japan/ }));

    // The first page — *create an empty one* works from the place alone, which is why
    // M15 needs no separate one-field first-run screen (decision 3).
    await userEvent.click(screen.getByRole("button", { name: "create an empty one" }));

    // **The body now carries a client-minted `tripId`** (KI-2026-09-12-e), so
    // this can no longer be an exact `JSON.stringify` match. It is the only
    // test that exercises the real wire format end to end — `createTrip` and
    // `fetch` are both real here — which makes it the right place to pin that
    // the id actually reaches the request rather than stopping at the module
    // boundary.
    // The POST, not call zero: the page loads its trip list first, and that GET
    // has no `init` at all — reading `.method` off it is a TypeError, not a
    // failed assertion.
    const createCall = () =>
      (fetchMock.mock.calls as [string, RequestInit | undefined][]).find(
        ([url, init]) => url.includes("/api/trips") && init?.method === "POST",
      );
    await waitFor(() => expect(createCall()).toBeDefined());
    const init = createCall()![1]!;
    expect(JSON.parse(String(init.body)) as { name: string; tripId: string; source: string }).toEqual({
      name: "Japan",
      // M65: "create an empty one" is the blank start, named on the wire.
      source: "blank",
      tripId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown as string,
    });

    // Post-create state: the first-run empty state is gone, the new trip is
    // showing in its place as the hero (its only trip), and *create an empty
    // one* never navigates (only the full wizard's dates/budget path does —
    // see "stays on the trip list and shows the new trip after create an
    // empty one" above).
    expect(await screen.findByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    expect(screen.queryByText("Plan your first trip")).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
  });
});

describe("Home unauthenticated visitor", () => {
  it("sends an unauthenticated visitor to the landing page, without the signed-in hint", async () => {
    fetchMock = vi.fn(async () => jsonResponse({ error: "unauthenticated" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    document.cookie = "tc_signed_in=1; Path=/";

    render(<HomeScreen />);

    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/"));
    // Left behind, the landing's script would send them straight back (ADR-078).
    expect(document.cookie).not.toContain("tc_signed_in");
  });
});

// The "Make this trip mine" intent, redeemed where the person actually lands.
//
// Mitchell walked every one of these on 2026-09-01 and arrived with no trip:
// *"after you sign up (whether or not you errored because you didnt have code,
// or you did have code, or if you already had account) you dont have the trip
// from the demo you tried to clone."* The `?callbackUrl=` the demo attaches
// only reaches `/signin`; a refusal round trip (`/signup?error=…`) is built
// server-side and cannot carry one, and the swap link dropped it too. So the
// intent is banked in the browser and redeemed HERE — the one page every
// successful sign-in reaches.
describe("Home finishing a demo clone", () => {
  const clonedTripId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";

  /** No trips, and a duplicate of the demo that answers with `clonedTripId`. */
  function stubEmptyListAndDuplicate(duplicateStatus = 201) {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      // Any demo's duplicate: which one was asked for is what a test asserts.
      if (/\/api\/trips\/[^/]+\/duplicate$/.test(url)) {
        return duplicateStatus === 201
          ? jsonResponse({ tripId: clonedTripId }, 201)
          : jsonResponse({ error: "boom" }, duplicateStatus);
      }
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [] });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const duplicateCalls = () =>
    fetchMock.mock.calls.filter(([input]) =>
      String(input).includes(`/api/trips/${DEMO_TRIP_ID}/duplicate`),
    );

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("copies the demo trip and opens it when the marker is set", async () => {
    rememberDemoClone(DEMO_TRIP_ID);
    stubEmptyListAndDuplicate();

    render(<HomeScreen />);

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${clonedTripId}`));
    expect(duplicateCalls()).toHaveLength(1);
  });

  // M42 D1: five demos. The marker names the one that was pressed, and this
  // page has nothing else to say which; copying Japan here would hand
  // somebody who asked for Iceland the wrong trip.
  it("copies the demo the marker names, not Japan", async () => {
    const iceland = DEMO_TRIPS.find((demo) => demo.slug === "iceland-ring-road")!.tripId;
    rememberDemoClone(iceland);
    stubEmptyListAndDuplicate();

    render(<HomeScreen />);

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${clonedTripId}`));
    const duplicated = fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.endsWith("/duplicate"));
    expect(duplicated).toEqual([expect.stringContaining(`/api/trips/${iceland}/duplicate`)]);
  });

  it("does nothing when no copy was ever asked for", async () => {
    stubEmptyListAndDuplicate();

    render(<HomeScreen />);

    await screen.findByTestId("first-trip-start");
    expect(duplicateCalls()).toHaveLength(0);
  });

  it("takes exactly one copy, however many times the effect runs", async () => {
    // `takeDemoClone` reads AND clears, which is what makes this true under
    // StrictMode's double-invoked effects. A second copy is a second trip in
    // somebody's list, from one button press.
    rememberDemoClone(DEMO_TRIP_ID);
    stubEmptyListAndDuplicate();

    const { rerender } = render(<HomeScreen />);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    rerender(<HomeScreen />);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
  });

  it("says so and stays put when the copy fails", async () => {
    // Not fatal: the trip list is a perfectly good place to be, and the demo is
    // one link away. What must not happen is a silent nothing.
    rememberDemoClone(DEMO_TRIP_ID);
    stubEmptyListAndDuplicate(500);

    render(<HomeScreen />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not take a copy");
    expect(pushMock).not.toHaveBeenCalled();
  });

  // CodeRabbit, pull request 104: submitting the wizard while the demo copy is still in
  // flight created a second, unwanted trip — the wizard's own `createTrip` has
  // no idea a copy is already headed for this same list. Holds the duplicate
  // response open (rather than letting `stubEmptyListAndDuplicate` resolve it
  // immediately) so there's a real window to observe both launchers — the
  // page-head "New trip" button and the first-run conversation's *create an empty one*,
  // which is what's on screen because an empty trip list is what "no trips
  // yet" and "the clone hasn't resolved yet" both look like — disabled.
  it("disables both wizard launchers while the demo copy is in flight", async () => {
    rememberDemoClone(DEMO_TRIP_ID);
    let resolveDuplicate!: (response: Response) => void;
    const duplicatePending = new Promise<Response>((resolve) => {
      resolveDuplicate = resolve;
    });
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${DEMO_TRIP_ID}/duplicate`)) return duplicatePending;
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [] });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const headButton = await screen.findByRole("button", { name: "New trip" });
    // **The first-run launcher is the conversation's own exit now** (SPEC §31):
    // the screen no longer carries a "Name your trip" button, it carries the
    // conversation, and *create an empty one* is the control that writes. That is what
    // must not race the in-flight duplicate.
    const createEmpty = within(await screen.findByTestId("first-trip-start")).getByRole("button", {
      name: "create an empty one",
    });
    await waitFor(() => {
      expect((headButton as HTMLButtonElement).disabled).toBe(true);
      expect((createEmpty as HTMLButtonElement).disabled).toBe(true);
    });

    // Let the pending request settle so the test doesn't leave a dangling
    // fetch behind it; the resulting navigation just confirms the clone
    // itself still finishes normally once unblocked.
    resolveDuplicate(jsonResponse({ tripId: clonedTripId }, 201));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${clonedTripId}`));
  });

  // The other half of the same fix: a wizard already open when the clone
  // starts must not be left sitting over a list that's about to be replaced
  // by a navigation — submitting it would still create the unwanted extra
  // trip the disabled-launcher test above guards against. The demo-clone
  // effect only fires once `/api/trips` resolves (it's gated on `trips !==
  // null`), so this holds THAT fetch open — not the duplicate one — to get a
  // real window where the page-head button is open for business (nothing has
  // decided yet whether this account has zero trips or a pending clone) and
  // a person can open the wizard before the clone claims it.
  it("closes an already-open wizard when the demo copy starts", async () => {
    rememberDemoClone(DEMO_TRIP_ID);
    let resolveList!: (response: Response) => void;
    const listPending = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes(`/api/trips/${DEMO_TRIP_ID}/duplicate`)) {
        return jsonResponse({ tripId: clonedTripId }, 201);
      }
      if (url.endsWith("/api/trips")) return listPending;
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    // `trips` is still null here, so `hasNoTrips` is false and `FirstTripStart`
    // hasn't rendered yet — the page-head button is the only launcher on
    // screen, and it's what a person who clicks before the list has loaded
    // actually has available.
    await userEvent.click(screen.getByRole("button", { name: "New trip" }));
    expect(await screen.findByLabelText("Where are you going?")).toBeTruthy();

    // Now let the list resolve empty: `takeDemoClone`'s effect fires, closing
    // the wizard out from under whatever was being typed into it.
    resolveList(jsonResponse({ trips: [] }));

    // **The SHEET closes** — that is what "out from under whatever was being
    // typed" means, and it is still true. What is new (SPEC §31) is that an
    // empty list renders the conversation inline, so a composer remains on the
    // page. It is a fresh one: the abandoned draft did not survive into it,
    // which is the property this test is really about.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /new trip/i })).toBeNull());
    const inline = within(await screen.findByTestId("first-trip-start")).getByLabelText(
      "Where are you going?",
    );
    expect((inline as HTMLInputElement).value).toBe("");
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${clonedTripId}`));
  });

  // ADR-061: a reader with no account pressed *Add* on a Playbook, and the
  // sign-up that followed lost its callbackUrl and landed here. The list sends
  // them back to the day; the day page spends the marker (a new trip for a new
  // account, the add dialog for one with trips).
  it("sends somebody back to the Playbook they pressed Add on, and leaves the marker for it", async () => {
    const day = "bb000000-0000-4000-8000-000000000001";
    rememberPlaybookAdd(day);
    stubEmptyListAndDuplicate();

    render(<HomeScreen />);

    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith(`/playbooks/day/${day}`));
    expect(window.localStorage.getItem("pending_playbook_add")).not.toBeNull();
  });

  it("stays on the list when no Playbook was waiting", async () => {
    stubEmptyListAndDuplicate();

    render(<HomeScreen />);

    await screen.findByTestId("first-trip-start");
    expect(replaceMock).not.toHaveBeenCalledWith(expect.stringContaining("/playbooks/day/"));
  });
});

// The third site of the class the 2026-08-28 review named (§1.1): a `load()`
// that handles 401 and nothing else. `trips` stays null on any other failure,
// and both render branches on this page are gated on `trips !== null`, so the
// page shows a title row and "New trip" and never says a word — while an
// unhandled rejection lands in the console. `TripProvider.load` got its
// try/catch then; this site did not (KI-2026-09-05-y / F-G03).
describe("Home trip list load failures", () => {
  it("says the list could not be loaded, and offers a retry, when /api/trips 500s with a non-JSON body", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) return new Response("boom", { status: 500 });
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not load your trips/i);
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
    // Not the first-run card: "your trips could not be read" and "you have no
    // trips" are different statements, and only one of them is true here.
    expect(screen.queryByText("Plan your first trip")).toBeNull();
    // And not the landing either — only a 401 means that (F-G03's "Do not").
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("says the same when the fetch itself rejects, and the retry reloads the list", async () => {
    let attempt = 0;
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) {
        attempt += 1;
        if (attempt === 1) throw new TypeError("Failed to fetch");
        return jsonResponse({ trips: [tripSummaryFixture({ tripId, name: "Japan" })] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not load your trips/i);

    await userEvent.click(screen.getByRole("button", { name: /try again/i }));

    // The only trip, so the hero's level-2 heading — not a card's (§35.2).
    expect(await screen.findByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// SPEC §32.2 — *"the phone gets the flow… full-screen conversation"*. M26 Wave
// 2, link 15.
//
// **There is deliberately no test here that the sheet is full-screen**, and the
// lint wall is why: "full screen" is a class swap (`max-w-measure` for
// `inset-x-0`), this file is not a `components/ui/**` primitive, and jsdom has
// neither layout nor media queries — so a `className` assertion here would be
// the second time in this wave I tried to make a paint claim at a layer that
// cannot hold one. It belongs to the `phone` Playwright project at 411px, which
// is link 16's work, and it is listed there.
//
// What this file still holds, unchanged above: that the conversation opens at
// all, that it is one conversation and not two, and every behaviour of the flow
// inside it. Those are the claims a unit test can actually make.

// M26 link 7, §3b. Home used to render its date line, its heading and its three
// buttons and then NOTHING while the list was in flight, and on failure one
// danger-coloured line at the top whose single *Try again* re-ran the whole
// page. Both are the dead screen §3b forbids.
describe("Home — the states between asked and answered", () => {
  it("paints its own shape while the list is still in flight", async () => {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/trips")) return new Promise<Response>(() => {});
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    // Both regions, by their own names — a single "Loading…" for a page that
    // is part-painted is what §3b is against.
    expect(await screen.findByRole("status", { name: "Loading your next trip" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading your trips" })).toBeTruthy();
    // Rule 1: the chrome is real from the first frame, not placeholdered.
    expect(screen.getByRole("button", { name: "New trip" })).toBeTruthy();
  });

  it("puts a failed list's retry in place, and keeps the rest of the page", async () => {
    let attempts = 0;
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) {
        attempts += 1;
        return attempts === 1 ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ trips: [tripSummaryFixture()] });
      }
      if (url.includes(`/api/trips/${tripId}`)) {
        return jsonResponse({ detail: tripDetailFixture({ tripId, name: "Japan" }), history: historyFixture(tripId) });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HomeScreen />);

    const failed = await screen.findByTestId("home-trips-error");
    expect(within(failed).getByText(/Could not load your trips/i)).toBeTruthy();
    // The sentence that makes this a REGION's failure rather than the page's.
    expect(within(failed).getByText(/Everything else on the page is current/i)).toBeTruthy();
    // And it is: the page head is untouched.
    expect(screen.getByRole("button", { name: "New trip" })).toBeTruthy();

    // No placeholder under a failure notice — a breathing outline promises an
    // arrival that is not coming.
    expect(screen.queryByRole("status", { name: "Loading your trips" })).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading your next trip" })).toBeNull();

    await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("link", { name: /japan/i })).toBeTruthy();
    expect(screen.queryByTestId("home-trips-error")).toBeNull();
  });
});

// M26 link 6b, SPEC §27: "a trip someone shared with you offers Leave this
// trip". Before this the menu offered Delete unconditionally, so a guest was
// shown a verb `MINIMUM_ROLE.DeleteTrip` refuses — a control that appears to do
// something and gives a silent nothing.
describe("Home — Delete or Leave, never the wrong one", () => {
  const GUEST_ID = "dev-bob";
  const shared = () =>
    tripSummaryFixture({
      name: "Kyoto",
      members: [
        tripSummaryMemberFactory.build({ userId: OWNER_ID, role: "owner" }),
        tripSummaryMemberFactory.build({ userId: GUEST_ID, role: "editor" }),
      ],
    });

  function stubTrips(trip: TripSummary, onLeave?: (url: string, init?: RequestInit) => Response) {
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // `useSessionUser` reads this endpoint directly now, so that a FAILED
      // session request stays distinguishable from a signed-out one
      // (CodeRabbit, PR #196). Each test still drives the session through
      // `getSessionMock` exactly as before; only the transport moved.
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.includes("/membership") && onLeave) return onLeave(url, init);
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [trip] });
      if (url.includes(`/api/trips/${tripId}`)) {
        return jsonResponse({ detail: tripDetailFixture({ tripId, name: trip.name }), history: historyFixture(tripId) });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  it("offers Delete on a trip you own", async () => {
    stubTrips(tripSummaryFixture());
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for japan/i }));
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /leave this trip/i })).toBeNull();
  });

  it("offers Leave this trip, and no Delete, on a trip shared with you", async () => {
    getSessionMock.mockResolvedValue({ user: { id: GUEST_ID } });
    stubTrips(shared());
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for kyoto/i }));
    expect(screen.getByRole("menuitem", { name: /leave this trip/i })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("leaving drops the card and calls the membership endpoint, not a command", async () => {
    getSessionMock.mockResolvedValue({ user: { id: GUEST_ID } });
    stubTrips(shared(), () => jsonResponse({ ok: true }));
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for kyoto/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /leave this trip/i }));

    await waitFor(() => expect(screen.queryByRole("link", { name: /kyoto/i })).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/trips/${tripId}/membership`),
      expect.objectContaining({ method: "DELETE" }),
    );
    // Leaving is not a planning command — no event, nothing in the trip's
    // history, nothing for the optimistic queue to predict (ADR-003).
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/commands"),
      expect.anything(),
    );
  });

  // The difference between the two verbs, not an omission: §27's toast exists
  // because Delete is destructive and `RestoreTrip` can undo it. Leaving
  // destroys nothing, and no verb puts you back on somebody else's trip — only
  // its owner can re-invite you. An Undo here could not keep its promise.
  it("offers no undo toast for leaving", async () => {
    getSessionMock.mockResolvedValue({ user: { id: GUEST_ID } });
    stubTrips(shared(), () => jsonResponse({ ok: true }));
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for kyoto/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /leave this trip/i }));

    await waitFor(() => expect(screen.queryByRole("link", { name: /kyoto/i })).toBeNull());
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  it("puts the card back and says why when the server refuses", async () => {
    getSessionMock.mockResolvedValue({ user: { id: GUEST_ID } });
    stubTrips(shared(), () => jsonResponse({ error: "You are not a member of this trip." }, 404));
    render(<HomeScreen />);

    await userEvent.click(await screen.findByRole("button", { name: /trip actions for kyoto/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /leave this trip/i }));

    expect(await screen.findByText("You are not a member of this trip.")).toBeTruthy();
    // The optimistic removal is undone — a card that vanished on a failed
    // request is a trip the reader now believes they are off.
    expect(screen.getByRole("link", { name: /kyoto/i })).toBeTruthy();
  });
});

// M45 D7, as Mitchell walked it on 2026-10-12: Home has an assistant of its
// own, answering across every trip through the account door, closed until
// asked for at every width, as the trip board's is.
describe("Home's assistant", () => {
  afterEach(() => window.localStorage.clear());

  /** Home with one trip, whose `/ask` replies with `reply` (or what `refuse` returns) and records each request. */
  function homeWithAsk(reply = "Kyoto, on 2 trips.", refuse?: () => Response) {
    const asked: string[] = [];
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/api/trips")) return jsonResponse({ trips: [tripSummaryFixture()] });
      if (/\/ask$/.test(url)) {
        asked.push(`${new URL(url, "http://localhost").pathname} ${String(init?.body)}`);
        if (refuse !== undefined) return refuse();
        return new Response(`data: ${JSON.stringify({ type: "text-delta", delta: reply })}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    return asked;
  }

  /** Home beside what the tab bar and ⌘K read of it: the entry it registers. */
  function homeWithTabBar() {
    const seen: { entry: ReturnType<typeof usePhoneAsk> } = { entry: null };
    function TabBar() {
      seen.entry = usePhoneAsk();
      return null;
    }
    render(
      <>
        <HomeScreen />
        <TabBar />
      </>,
    );
    return seen;
  }

  const rail = () => screen.queryByRole("complementary", { name: "Assistant" });
  const askButton = () => screen.findByRole("button", { name: "Ask" });

  it("starts closed at 1280px; Ask docks it, it asks the account door, and Hide closes it", async () => {
    const asked = homeWithAsk();
    render(<HomeScreen />);
    expect(await screen.findByRole("link", { name: /japan/i })).toBeTruthy();
    expect(rail()).toBeNull();

    await userEvent.click(await askButton());
    const open = await screen.findByRole("complementary", { name: "Assistant" });
    await userEvent.type(within(open).getByPlaceholderText("Ask about your trips…"), "which city have I been to most?{Enter}");
    expect(await within(open).findByText("Kyoto, on 2 trips.")).toBeTruthy();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^\/api\/ask /);
    expect(asked[0]).toContain('"scope":{"kind":"account"}');

    await userEvent.click(within(open).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(rail()).toBeNull());
  });

  it("keeps an unsent question through Hide and Ask again", async () => {
    homeWithAsk();
    // The draft is stored under the signed-in user, read from the layout's provider.
    render(
      <SessionUserProvider>
        <HomeScreen />
      </SessionUserProvider>,
    );
    await userEvent.click(await askButton());
    await userEvent.type(within(await screen.findByRole("complementary", { name: "Assistant" })).getByPlaceholderText("Ask about your trips…"), "where should I go next");
    await userEvent.click(within(rail()!).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(rail()).toBeNull());

    await userEvent.click(await askButton());
    const again = await screen.findByRole("complementary", { name: "Assistant" });
    await waitFor(() => expect((within(again).getByPlaceholderText("Ask about your trips…") as HTMLInputElement).value).toBe("where should I go next"));
  });

  // PR 426 review round 4, finding 2: a refused question went back in the box
  // on every open, not once, so a reopen put it over what was typed since.
  it("puts a refused question back once, not over a newer draft on the next open", async () => {
    homeWithAsk(undefined, () => jsonResponse({ error: "must be 4000 characters or fewer" }, 400));
    render(
      <SessionUserProvider>
        <HomeScreen />
      </SessionUserProvider>,
    );
    const box = () => within(rail()!).getByPlaceholderText("Ask about your trips…") as HTMLInputElement;
    await userEvent.click(await askButton());
    await screen.findByRole("complementary", { name: "Assistant" });
    await userEvent.type(box(), "the refused question{Enter}");
    await waitFor(() => expect(box().value).toBe("the refused question"));

    await userEvent.clear(box());
    await userEvent.type(box(), "a different draft");
    await userEvent.click(within(rail()!).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(rail()).toBeNull());
    await userEvent.click(await askButton());
    await screen.findByRole("complementary", { name: "Assistant" });
    await waitFor(() => expect(box().value).toBe("a different draft"));
  });

  // PR 426 review round 4, finding 3: docked, nothing moved focus. Ask left it
  // behind every trip card, and Hide dropped it to <body> with its button.
  // Read through the keyboard, as a keyboard user meets it: the keys go
  // wherever focus is.
  it("from 1100px moves focus to the composer on Ask, and back to Ask on Hide", async () => {
    homeWithAsk();
    render(<HomeScreen />);
    await userEvent.click(await askButton());
    const open = await screen.findByRole("complementary", { name: "Assistant" });
    await userEvent.keyboard("where next");
    expect((within(open).getByPlaceholderText("Ask about your trips…") as HTMLInputElement).value).toBe("where next");

    await userEvent.click(within(open).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(rail()).toBeNull());
    await userEvent.keyboard("{Enter}");
    expect(rail()).not.toBeNull();
  });

  // ⌘K's *Ask: <text>* reaches Home through the entry the tab bar reads
  // (`usePhoneAskEntry`); with the rail closed it has to open it, and ask once.
  it("opens a closed rail for ⌘K's Ask: and sends it once", async () => {
    const asked = homeWithAsk();
    const palette = homeWithTabBar();
    expect(await screen.findByRole("link", { name: /japan/i })).toBeTruthy();
    await waitFor(() => expect(palette.entry?.onAsk).toBeDefined());
    expect(rail()).toBeNull();

    act(() => palette.entry!.onAsk!("which city have I been to most?"));
    const open = await screen.findByRole("complementary", { name: "Assistant" });
    expect(await within(open).findByText("Kyoto, on 2 trips.")).toBeTruthy();
    expect(asked).toHaveLength(1);
  });

  it("below 1100px opens on Ask too, and closes on Hide", async () => {
    homeWithAsk();
    setViewportMatches({ "(min-width: 768px) and (max-width: 1099px)": true });
    try {
      render(<HomeScreen />);
      expect(await screen.findByRole("link", { name: /japan/i })).toBeTruthy();
      expect(rail()).toBeNull();
      await userEvent.click(await askButton());
      const open = await screen.findByRole("complementary", { name: "Assistant" });
      expect(within(open).getByPlaceholderText("Ask about your trips…")).toBeTruthy();
      await userEvent.click(within(open).getByRole("button", { name: "Hide" }));
      await waitFor(() => expect(rail()).toBeNull());
    } finally {
      setViewportMatches({});
    }
  });

  // PR 426 review, finding 7: on a phone the docked rail used to stay mounted,
  // hidden by CSS, beside the sheet: two composers on one stored draft. There
  // the tab bar's Ask opens the sheet.
  it("opens as the sheet on a phone, from the tab bar's Ask", async () => {
    homeWithAsk();
    setViewportMatches({ "(max-width: 767px)": true });
    try {
      const tabBar = homeWithTabBar();
      expect(await screen.findByRole("link", { name: /japan/i })).toBeTruthy();
      await waitFor(() => expect(tabBar.entry).not.toBeNull());
      act(() => tabBar.entry!.onOpen());
      expect(await screen.findByRole("complementary", { name: "Assistant" })).toBeTruthy();
      expect(screen.getByTestId("assistant-scrim")).toBeTruthy();
    } finally {
      setViewportMatches({});
    }
  });
});

// **The list in the first HTML** (2026-10-18). `(app)/home/page.tsx` reads the list
// on the server and hands it down as `initialTrips`, with the server's UTC date
// as `initialToday`. `renderToString` is the server's render: no effects run,
// so what it draws is what the HTML carries before hydration.
describe("Home with its list from the server", () => {
  const SERVER_TODAY = "2030-06-15";
  // The earliest start, and over before `SERVER_TODAY`: with no date to
  // compare against, `orderHomeTrips` would make it the hero.
  const OVER = ListedTripSummary.parse(
    tripSummaryFixture({
      tripId: "0b9d4a1e-2c3f-4d5e-8f60-718293a4b5c6",
      name: "Peru",
      startDate: "2030-06-01",
      endDate: "2030-06-05",
    }),
  );
  const NEXT = ListedTripSummary.parse(tripSummaryFixture({ startDate: "2030-07-01", endDate: "2030-07-04" }));

  /** The server's HTML for Home, mounted so it can be read by role. */
  function serverHtml(props: React.ComponentProps<typeof HomeScreen>) {
    const host = document.createElement("div");
    host.innerHTML = renderToString(<HomeScreen {...props} />);
    document.body.append(host);
    return host;
  }

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("draws the hero and the grid in the server's HTML, not their skeletons", () => {
    const html = within(serverHtml({ initialTrips: [OVER, NEXT], initialToday: SERVER_TODAY }));
    expect(html.getByTestId("next-trip-hero")).toBeTruthy();
    expect(html.getByTestId("home-trip-sections")).toBeTruthy();
    expect(html.queryByRole("status", { name: "Loading your next trip" })).toBeNull();
    expect(html.queryByRole("status", { name: "Loading your trips" })).toBeNull();
  });

  // The hero the HTML draws must be the one hydration draws, or the reader
  // watches a past trip swap out for the next one.
  it("picks the hero by the server's date, not the soonest start", () => {
    const html = within(serverHtml({ initialTrips: [OVER, NEXT], initialToday: SERVER_TODAY }));
    expect(html.getByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    expect(within(html.getByTestId("trip-card")).getByRole("heading", { name: "Peru" })).toBeTruthy();
  });

  /** `fetch` for a mounted Home whose own `/api/trips` read answers `trips`, or `status` with no list. */
  function serveMountRead(answer: { trips: ListedTripSummary[] } | { status: number }) {
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (/\/api\/trips\/[^/]+$/.test(url)) return jsonResponse({ trip: tripDetailFixture({ tripId }) });
      if (url.endsWith("/api/trips")) {
        return "trips" in answer ? jsonResponse(answer) : jsonResponse({ error: "boom" }, answer.status);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  // Stale while revalidate. Browser Back restores Home with the list the
  // server sent then, so the mount still reads it again and the answer wins —
  // a first trip created since, or one deleted, is drawn as it is now.
  it("paints the server's list with no skeleton, then takes the mount read's answer", async () => {
    serveMountRead({ trips: [OVER] });
    render(<HomeScreen initialTrips={[NEXT]} initialToday={SERVER_TODAY} />);

    expect(screen.getByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading your next trip" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Peru", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Japan", level: 2 })).toBeNull();
  });

  // A failed re-read says so, with its retry, and leaves the list it could not
  // refresh where it is: restored by Back, that list may be the old one.
  it("keeps the server's list and offers a retry when the mount read fails", async () => {
    serveMountRead({ status: 500 });
    render(<HomeScreen initialTrips={[NEXT]} initialToday={SERVER_TODAY} />);

    const failed = await screen.findByTestId("home-trips-error");
    expect(within(failed).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Japan", level: 2 })).toBeTruthy();
  });

  /**
   * `fetch` for a mounted Home whose first `/api/trips` read (the mount's) is
   * held until the returned function answers it; later reads answer `later`.
   */
  function holdMountRead(later: ListedTripSummary[] = []) {
    let answerRead: (response: Response) => void = () => {};
    let listReads = 0;
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/membership")) return jsonResponse({ ok: true });
      if (url.endsWith("/commands")) {
        const id = url.split("/").at(-2)!;
        return jsonResponse({ detail: tripDetailFixture({ tripId: id }), history: historyFixture(id) });
      }
      if (/\/api\/trips\/[^/]+$/.test(url)) return jsonResponse({ trip: tripDetailFixture({ tripId }) });
      if (url.endsWith("/api/trips")) {
        listReads += 1;
        if (listReads > 1) return jsonResponse({ trips: later });
        return new Promise<Response>((resolve) => {
          answerRead = resolve;
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    /** Answers the held read with `trips`, and returns once Home has handled it. */
    return async (trips: ListedTripSummary[]) => {
      await act(async () => {
        answerRead(jsonResponse({ trips }));
        const call = fetchMock.mock.calls.findIndex(([input]) => String(input).endsWith("/api/trips"));
        await fetchMock.mock.results[call]!.value;
      });
    };
  }

  /** Deletes `name` through its card's menu, and waits for the toast that says it went. */
  async function deleteFromMenu(name: string) {
    await userEvent.click(screen.getByRole("button", { name: `Trip actions for ${name}` }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /delete/i }));
    await screen.findByText(`Deleted "${name}"`);
  }

  // The mount read is sent before anyone can press Delete, so it can answer
  // after the delete has landed — with the list as it was.
  it("does not let a mount read sent before a delete bring the card back", async () => {
    const answerMountRead = holdMountRead();
    render(<HomeScreen initialTrips={[NEXT, OVER]} initialToday={SERVER_TODAY} />);

    await deleteFromMenu("Peru");
    await answerMountRead([NEXT, OVER]);

    expect(screen.queryByRole("heading", { name: "Peru" })).toBeNull();
  });

  // Back restored a list with Chile on it, which somebody has since deleted
  // elsewhere. The mount read says so; a delete here before it answers must
  // not cost the page that news.
  it("still takes the mount read's other news when a delete lands before it", async () => {
    const CHILE = ListedTripSummary.parse(
      tripSummaryFixture({ tripId: "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", name: "Chile", startDate: "2030-08-01" }),
    );
    const answerMountRead = holdMountRead();
    render(<HomeScreen initialTrips={[NEXT, OVER, CHILE]} initialToday={SERVER_TODAY} />);

    await deleteFromMenu("Peru");
    await answerMountRead([NEXT]);

    expect(screen.getByRole("heading", { name: "Japan" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Chile" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Peru" })).toBeNull();
  });

  // Leave, like Delete: a read sent before it must not put the trip back.
  it("does not let a mount read sent before leaving a trip bring it back", async () => {
    const SHARED = ListedTripSummary.parse(
      tripSummaryFixture({
        tripId: "2d3e4f5a-6b7c-4d8e-9fa0-b1c2d3e4f5a6",
        name: "Chile",
        startDate: "2030-08-01",
        members: [
          tripSummaryMemberFactory.build({ userId: "dev-bob", role: "owner" }),
          tripSummaryMemberFactory.build({ userId: OWNER_ID, role: "editor" }),
        ],
      }),
    );
    const answerMountRead = holdMountRead();
    render(<HomeScreen initialTrips={[NEXT, SHARED]} initialToday={SERVER_TODAY} />);

    await userEvent.click(screen.getByRole("button", { name: "Trip actions for Chile" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /leave this trip/i }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Chile" })).toBeNull());
    // Chile still listed, and Japan gone elsewhere: the read is taken, minus
    // the trip left here — not dropped, which would leave Japan drawn.
    await answerMountRead([SHARED]);

    expect(screen.queryByRole("heading", { name: "Chile" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Japan" })).toBeNull();
  });

  // Undo's read is in flight when a second delete lands. That read is the one
  // bringing the restored trip back, so it must still be taken — minus the
  // trip deleted after it was sent.
  it("brings an undone trip back even when another delete lands before its read answers", async () => {
    const CHILE = ListedTripSummary.parse(
      tripSummaryFixture({ tripId: "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", name: "Chile", startDate: "2030-08-01" }),
    );
    const heldReads: ((response: Response) => void)[] = [];
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return jsonResponse(await getSessionMock());
      if (url.endsWith("/commands")) {
        const id = url.split("/").at(-2)!;
        return jsonResponse({ detail: tripDetailFixture({ tripId: id }), history: historyFixture(id) });
      }
      if (/\/api\/trips\/[^/]+$/.test(url)) return jsonResponse({ trip: tripDetailFixture({ tripId }) });
      if (url.endsWith("/api/trips")) return new Promise<Response>((resolve) => heldReads.push(resolve));
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    /** Answers the `n`th `/api/trips` read with `trips`, and returns once Home has handled it. */
    async function answerRead(n: number, trips: ListedTripSummary[]) {
      await act(async () => {
        heldReads[n]!(jsonResponse({ trips }));
        const call = fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/api/trips"))[n];
        await fetchMock.mock.results[fetchMock.mock.calls.indexOf(call!)]!.value;
      });
    }
    render(<HomeScreen initialTrips={[NEXT, OVER, CHILE]} initialToday={SERVER_TODAY} />);

    await deleteFromMenu("Peru");
    await answerRead(0, [NEXT, OVER, CHILE]);
    const toast = (await screen.findAllByRole("status")).find((node) => /deleted "peru"/i.test(node.textContent ?? ""))!;
    await userEvent.click(within(toast).getByRole("button", { name: /undo/i }));
    await waitFor(() => expect(heldReads).toHaveLength(2));
    await deleteFromMenu("Chile");
    await answerRead(1, [NEXT, OVER, CHILE]);

    expect(screen.getByRole("heading", { name: "Peru" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Chile" })).toBeNull();
  });

  // Undo restores the trip, so the read after it must be allowed to draw it.
  it("brings a deleted trip back on Undo", async () => {
    const answerMountRead = holdMountRead([NEXT, OVER]);
    render(<HomeScreen initialTrips={[NEXT, OVER]} initialToday={SERVER_TODAY} />);

    await deleteFromMenu("Peru");
    await answerMountRead([NEXT, OVER]);
    const toast = (await screen.findAllByRole("status")).find((node) => /deleted "peru"/i.test(node.textContent ?? ""))!;
    await userEvent.click(within(toast).getByRole("button", { name: /undo/i }));

    expect(await screen.findByRole("heading", { name: "Peru" })).toBeTruthy();
  });
});
