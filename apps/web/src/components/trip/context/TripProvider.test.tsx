import { useEffect, useState } from "react";
import { cleanup, render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { tripDetailFixture, historyFixture } from "@tc/factories";
import { PRESENCE_WINDOW_MS } from "@tc/contracts";

const sendTripCommandMock = vi.fn();
const sendTripCommandBatchMock = vi.fn();
const sendTripUnitsMock = vi.fn();
const fetchTripAccessMock = vi.fn();
// Settable, like the others: one test needs a trip whose own state refuses
// every command, to prove a predicted rejection is reported rather than eaten.
const fetchTripDetailMock = vi.fn();
// M13 link 2: settable so one suite can make the poll report a remote edit,
// and the refetch that follows return the trip the server now has.
const fetchTripHistoryMock = vi.fn();
const fetchTripEventsMock = vi.fn();

function oneDayTripDetailFixture() {
  return tripDetailFixture({
    days: [{ dayId: "d1", activityIds: [], date: null, costSubtotal: 0 }],
  });
}

/**
 * Lets a read still out at unmount answer with `window` gone, as a test
 * file's teardown takes it, and returns what that answer threw. The provider's
 * background reads are `void`ed, so a state update landing then is not a
 * rejection any caller sees: React reads `window.event` to price it, the
 * ReferenceError rejects the voided promise, and the unit job fails after
 * every file passed (KI-2026-10-25-w, KI-2026-10-28-d).
 */
async function lateAnswerErrors(release: () => void): Promise<unknown[]> {
  const errors: unknown[] = [];
  const record = (reason: unknown) => errors.push(reason);
  process.on("unhandledRejection", record);
  const page = globalThis as { window?: unknown };
  const saved = page.window;
  delete page.window;
  try {
    release();
    // Long enough for the answer's continuation to run and Node to report
    // what it rejected with.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    page.window = saved;
    process.off("unhandledRejection", record);
  }
  return errors;
}

// The device copy `warmTrip` fills, in place of the one the app shell opens.
const deviceStoreMock = vi.fn();
vi.mock("@/lib/offline/device", () => ({
  browserCopy: () => null,
  deviceStore: () => deviceStoreMock(),
  attachedAccount: () => null,
  deviceCopy: { subscribe: () => () => undefined, getVersion: () => 0 },
}));

vi.mock("@/lib/apiClient", async (orig) => {
  const actual = await orig<typeof import("@/lib/apiClient")>();
  return {
    ...actual,
    fetchTripDetail: (...args: unknown[]) => fetchTripDetailMock(...args),
    fetchTripHistory: (...args: unknown[]) => fetchTripHistoryMock(...args),
    fetchTripEvents: (...args: unknown[]) => fetchTripEventsMock(...args),
    fetchTripDetailAt: vi.fn(),
    fetchTripAccess: (...args: unknown[]) => fetchTripAccessMock(...args),
    sendTripCommand: (...args: unknown[]) => sendTripCommandMock(...args),
    sendTripCommandBatch: (...args: unknown[]) => sendTripCommandBatchMock(...args),
    sendTripUnits: (...args: unknown[]) => sendTripUnitsMock(...args),
    // The suggestion list's read (`useTripSuggestions`). Unmocked, the spread
    // above sends it to jsdom's own origin, which the network guard refuses in
    // this lane (KI-2026-10-28-d).
    fetchTripSuggestions: vi.fn(async () => ({ ok: true as const, value: { changes: [], rev: "0" } })),
  };
});

import { TripProvider, useTrip } from "./TripProvider";
import { attachDeviceStore, beginWrite, clearQueryCache, endWrite } from "@/lib/queryCache";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { useTripSeed } from "./tripSeed";
import { tripFirstDataFixture } from "@/test-support/tripFirstData";
import { seedFrom } from "@/lib/tripFirstData";
import { headSeqOf, POLL_INTERVAL_MS } from "./broadcast";
import { resetQueueDrains } from "./queueDrain";

const accessAs = (myRole: "owner" | "editor" | "viewer") => ({
  ok: true as const,
  value: { tripId: "x", myRole, members: [], invites: [], guests: [] },
});

beforeEach(() => {
  deviceStoreMock.mockReset().mockResolvedValue(null);
  resetQueueDrains();
  sendTripCommandMock.mockReset();
  sendTripCommandBatchMock.mockReset();
  sendTripUnitsMock.mockReset();
  // Owner by default: every pre-existing test in this file was written
  // against a board its user can fully edit.
  fetchTripAccessMock.mockReset().mockResolvedValue(accessAs("owner"));
  fetchTripDetailMock.mockReset().mockResolvedValue({ ok: true, value: oneDayTripDetailFixture() });
  fetchTripHistoryMock.mockReset().mockResolvedValue({ ok: true, value: historyFixture("x") });
  // Default: nothing has happened. Every pre-existing test in this file uses a
  // one-member trip, so the broadcast interval is disabled for them anyway —
  // this keeps the mock total rather than relying on that.
  fetchTripEventsMock.mockReset().mockResolvedValue({
    ok: true,
    value: { headSeq: 0, events: [], resync: false },
  });
});

function Probe() {
  const { activeTrip, error, dispatch, accessUnknown } = useTrip();
  return (
    <div>
      <span data-testid="trip">{activeTrip?.name}</span>
      <span data-testid="error">{error ?? "none"}</span>
      <span data-testid="accessUnknown">{String(accessUnknown)}</span>
      <button
        onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d9" } as never)}
      >
        dispatch
      </button>
    </div>
  );
}

describe("TripProvider dispatch — no-op command results (#7HuQy)", () => {
  it("does not set error for a no-op result and leaves error null", async () => {
    sendTripCommandMock.mockResolvedValue({
      ok: false,
      error: { status: 409, message: "This change would have no effect.", code: "no-op" },
    });

    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("trip").textContent).toBe("Rome 2027"));

    fireEvent.click(screen.getByRole("button", { name: "dispatch" }));

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalled());

    // Give any (incorrect) error-setting behavior a chance to flush before asserting.
    await waitFor(() => expect(screen.getByTestId("error").textContent).toBe("none"));
  });

  it("still surfaces a non-no-op error message", async () => {
    sendTripCommandMock.mockResolvedValue({
      ok: false,
      error: { status: 500, message: "Something went wrong.", code: "server-error" },
    });

    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("trip").textContent).toBe("Rome 2027"));

    fireEvent.click(screen.getByRole("button", { name: "dispatch" }));

    await waitFor(() => expect(screen.getByTestId("error").textContent).toBe("Something went wrong."));
  });
});

// ADR-098 decision 2 and D4: with no signal the board is read-only, and the one
// answer a board control gives is the table's: Reconnect to edit.
describe("TripProvider — offline", () => {
  const setOnLine = (value: boolean) => {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
    act(() => void window.dispatchEvent(new Event(value ? "online" : "offline")));
  };
  function ReadOnlyProbe() {
    const { readOnly, canEditBoard, offlineReason, error, dispatch, dispatchBatch } = useTrip();
    const [batch, setBatch] = useState("unsent");
    return (
      <div>
        <span data-testid="readOnly">{String(readOnly)}</span>
        <span data-testid="canEdit">{String(canEditBoard)}</span>
        <span data-testid="offlineReason">{String(offlineReason)}</span>
        <span data-testid="error">{error ?? "none"}</span>
        <button onClick={() => void dispatch({ type: "AddDay", tripId: "x", dayId: "d9" } as never)}>dispatch</button>
        {/* Undo takes its own gate: history is not a queued edit. */}
        <button onClick={() => void dispatch({ type: "UndoLastChange", tripId: "x" } as never)}>undo</button>
        <span data-testid="batch">{batch}</span>
        <button onClick={() => void dispatchBatch([{ type: "AddDay", tripId: "x", dayId: "d9" } as never]).then((r) => setBatch(r.ok ? "sent" : r.message))}>batch</button>
      </div>
    );
  }
  afterEach(() => setOnLine(true));

  it("folds into readOnly and refuses a board edit with Reconnect to edit, sending nothing", async () => {
    render(
      <TripProvider tripId="x">
        <ReadOnlyProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("readOnly").textContent).toBe("false"));
    setOnLine(false);
    expect(screen.getByTestId("readOnly").textContent).toBe("true");
    expect(screen.getByTestId("canEdit").textContent).toBe("false");
    expect(screen.getByTestId("offlineReason").textContent).toBe("Reconnect to edit");

    fireEvent.click(screen.getByRole("button", { name: "undo" }));
    expect(screen.getByTestId("error").textContent).toBe("Reconnect to edit");
    fireEvent.click(screen.getByRole("button", { name: "dispatch" }));
    expect(screen.getByTestId("error").textContent).toBe("Reconnect to edit");
    fireEvent.click(screen.getByRole("button", { name: "batch" }));
    await waitFor(() => expect(screen.getByTestId("batch").textContent).toBe("Reconnect to edit"));
    expect(sendTripCommandMock).not.toHaveBeenCalled();
    expect(sendTripUnitsMock).not.toHaveBeenCalled();
  });

  it("is editable again when the signal returns", async () => {
    render(
      <TripProvider tripId="x">
        <ReadOnlyProbe />
      </TripProvider>,
    );
    setOnLine(false);
    setOnLine(true);
    await waitFor(() => expect(screen.getByTestId("readOnly").textContent).toBe("false"));
    expect(screen.getByTestId("canEdit").textContent).toBe("true");
  });
});

function OptimisticProbe() {
  const { activeTrip, error, dispatch } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="error">{error ?? "none"}</span>
      <button onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d-new" } as never)}>add-day</button>
    </div>
  );
}
function twoDayDetail() {
  const d = oneDayTripDetailFixture();
  return { ...d, days: [...d.days, { dayId: "d-new", activityIds: [], date: null, costSubtotal: 0 }] };
}

function SeqProbe() {
  const { activeTrip, confirmedSeq, dispatch } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="confirmedSeq">{confirmedSeq}</span>
      <button onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d-new" } as never)}>add-day</button>
    </div>
  );
}

// #223 review: the Overview's globals are keyed on this, so it has to move
// when your own command lands — and NOT while it is only predicted, or the
// re-read would race the write and fetch the globals from before it.
describe("TripProvider confirmedSeq", () => {
  it("advances when a local command is confirmed, not while it is optimistic", async () => {
    let resolveSend: (v: unknown) => void = () => {};
    sendTripCommandMock.mockReturnValue(new Promise((res) => (resolveSend = res)));
    render(
      <TripProvider tripId="x">
        <SeqProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("confirmedSeq").textContent).toBe("2"));

    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
    expect(screen.getByTestId("confirmedSeq").textContent).toBe("2");

    const before = historyFixture("x");
    const head = { ...before.entries[0]!, batchId: "9a0c4e1f-5b9c-4d8f-9f5b-4d3c7e0f9a99", fromSeq: 3, toSeq: 3 };
    resolveSend({ ok: true, value: { detail: twoDayDetail(), history: { ...before, entries: [head, ...before.entries] } } });
    await waitFor(() => expect(screen.getByTestId("confirmedSeq").textContent).toBe("3"));
  });
});

// The trip page's first data (`server/tripFirstData.ts`): with it the provider
// starts from the server's answer — ready on its first render, so the board is
// in the server's HTML — and makes none of `load`'s three reads. Without it,
// or with an answer this document has already adopted (a page the router
// replayed on Back), it reads as before.
describe("TripProvider — the server's first data", () => {
  function StatusProbe() {
    const { status, activeTrip, myRole } = useTrip();
    return (
      <span data-testid="first">
        {status}:{activeTrip?.name ?? "none"}:{myRole ?? "none"}
      </span>
    );
  }
  const settle = () => act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  const reads = () => [fetchTripDetailMock, fetchTripHistoryMock, fetchTripAccessMock].map((m) => m.mock.calls.length);

  it("is ready on its first render and reads nothing on mount", async () => {
    const first = tripFirstDataFixture();
    render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    expect(screen.getByTestId("first").textContent).toBe("ready:Rome 2027:owner");
    await settle();
    expect(reads()).toEqual([0, 0, 0]);
  });

  // A write that landed after the server read the seed — KI-5's `pagehide`
  // flush, a reload straight after an edit — is caught by one events read from
  // the seed's head, and the trip is read again.
  it("reads the trip again when the log has moved past the seed", async () => {
    const first = tripFirstDataFixture();
    const seedHead = headSeqOf(first.history.history);
    fetchTripEventsMock.mockResolvedValue({ ok: true, value: { headSeq: seedHead + 1, events: [], resync: false } });
    render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalledTimes(1));
    expect(fetchTripEventsMock).toHaveBeenCalledWith(first.trip.trip.tripId, seedHead);
  });

  it("reads nothing more when the log is where the seed left it", async () => {
    const first = tripFirstDataFixture();
    const seedHead = headSeqOf(first.history.history);
    fetchTripEventsMock.mockResolvedValue({ ok: true, value: { headSeq: seedHead, events: [], resync: false } });
    render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalledWith(first.trip.trip.tripId, seedHead));
    await settle();
    expect(reads()).toEqual([0, 0, 0]);
  });

  // A command of yours confirmed while the catch-up read is out has moved the
  // head itself: answering with that head is not news, and re-reading for it
  // could briefly undo a second edit.
  it("does not count your own confirmed command as news", async () => {
    const first = tripFirstDataFixture();
    const seedHead = headSeqOf(first.history.history);
    let answer: (value: unknown) => void = () => {};
    fetchTripEventsMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const before = first.history.history;
    const head = { ...before.entries[0]!, batchId: "9a0c4e1f-5b9c-4d8f-9f5b-4d3c7e0f9a99", fromSeq: seedHead + 1, toSeq: seedHead + 1 };
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: first.trip.trip, history: { ...before, entries: [head, ...before.entries] } },
    });
    render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <SeedProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    await waitFor(() => expect(screen.getByTestId("seed").textContent).toBe("none"));
    await act(async () => answer({ ok: true, value: { headSeq: seedHead + 1, events: [], resync: false } }));
    await settle();
    expect(fetchTripDetailMock).not.toHaveBeenCalled();
  });

  it("does not read the trip again once unmounted", async () => {
    const first = tripFirstDataFixture();
    const seedHead = headSeqOf(first.history.history);
    let answer: (value: unknown) => void = () => {};
    fetchTripEventsMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { unmount } = render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalled());
    unmount();
    await act(async () => answer({ ok: true, value: { headSeq: seedHead + 5, events: [], resync: false } }));
    await settle();
    expect(fetchTripDetailMock).not.toHaveBeenCalled();
  });

  // The refetch the poll asked for is still out at unmount: its answer must
  // set nothing (KI-2026-10-28-d).
  it("sets nothing when a remote change's refetch answers after the page is gone", async () => {
    const first = tripFirstDataFixture();
    const seedHead = headSeqOf(first.history.history);
    fetchTripEventsMock.mockResolvedValue({ ok: true, value: { headSeq: seedHead + 1, events: [], resync: false } });
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    fetchTripDetailMock.mockImplementation(async () => {
      await held;
      return { ok: true, value: first.trip.trip };
    });
    const { unmount } = render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalledTimes(1));
    unmount();

    expect(await lateAnswerErrors(answer)).toEqual([]);
  });

  it("reads all three on mount without it", async () => {
    render(
      <TripProvider tripId="x">
        <StatusProbe />
      </TripProvider>,
    );
    expect(screen.getByTestId("first").textContent).toBe("loading:none:none");
    await waitFor(() => expect(screen.getByTestId("first").textContent).toBe("ready:Rome 2027:owner"));
    expect(reads()).toEqual([1, 1, 1]);
  });

  // A write to the trip still open at mount (the previous board's last edit,
  // KI-5's unmount flush): the server may have read before it landed, and the
  // cache may store nothing under an open write scope. The seed is refused and
  // the provider reads for itself, as it did before first data existed.
  it("reads for itself when a write to the trip is still open", async () => {
    const first = tripFirstDataFixture();
    const tripId = first.trip.trip.tripId;
    beginWrite(tripKeys.all(tripId));
    render(
      <TripProvider tripId={tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    expect(screen.getByTestId("first").textContent).toBe("loading:none:none");
    await waitFor(() => expect(reads()).toEqual([1, 1, 1]));
    endWrite(tripKeys.all(tripId));
  });

  // A write that opens after the seeded render but before the provider's own
  // effect — a child's effect runs first — is caught by the mount's
  // `writesSettled` re-read: once it closes, the trip is read again.
  it("re-reads once a write opened during its mount has closed", async () => {
    const first = tripFirstDataFixture();
    const tripId = first.trip.trip.tripId;
    function OpensAWrite() {
      useEffect(() => beginWrite(tripKeys.all(tripId)), []);
      return null;
    }
    render(
      <TripProvider tripId={tripId} initial={first}>
        <StatusProbe />
        <OpensAWrite />
      </TripProvider>,
    );
    expect(screen.getByTestId("first").textContent).toBe("ready:Rome 2027:owner");
    await settle();
    expect(reads()[0]).toBe(0);
    act(() => endWrite(tripKeys.all(tripId)));
    await waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalledTimes(1));
  });

  // The seed is offered to readers that mount later (the Overview lens on a
  // tab switch) only while the trip is still what the server sent. After a
  // command of yours is confirmed, or a co-traveller's change arrives, a new
  // reader must start from its own read, not from the trip as it was.
  function SeedProbe() {
    const { dispatch, tripId } = useTrip();
    return (
      <div>
        <span data-testid="seed">{useTripSeed() === null ? "none" : "seeded"}</span>
        <button onClick={() => void dispatch({ type: "AddDay", tripId, dayId: "d-new" } as never)}>add-day</button>
      </div>
    );
  }

  it("withdraws the seed once a command of yours is confirmed", async () => {
    const first = tripFirstDataFixture();
    const before = first.history.history;
    const head = { ...before.entries[0]!, batchId: "9a0c4e1f-5b9c-4d8f-9f5b-4d3c7e0f9a99", fromSeq: 3, toSeq: 3 };
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: first.trip.trip, history: { ...before, entries: [head, ...before.entries] } },
    });
    render(
      <TripProvider tripId={first.trip.trip.tripId} initial={first}>
        <SeedProbe />
      </TripProvider>,
    );
    expect(screen.getByTestId("seed").textContent).toBe("seeded");
    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("seed").textContent).toBe("none"));
  });

  it("withdraws the seed once a co-traveller's change arrives", async () => {
    const listening = vi.spyOn(document, "addEventListener");
    try {
      const first = tripFirstDataFixture();
      render(
        <TripProvider tripId={first.trip.trip.tripId} initial={first}>
          <SeedProbe />
        </TripProvider>,
      );
      expect(screen.getByTestId("seed").textContent).toBe("seeded");
      await waitFor(() => expect(listening).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      fetchTripEventsMock.mockResolvedValue({ ok: true, value: { headSeq: 99, events: [], resync: false } });
      becomeVisible();
      await waitFor(() => expect(screen.getByTestId("seed").textContent).toBe("none"));
    } finally {
      listening.mockRestore();
    }
  });

  it("reads for itself when handed an answer it has already adopted", async () => {
    const first = tripFirstDataFixture();
    const tripId = first.trip.trip.tripId;
    const { unmount } = render(
      <TripProvider tripId={tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    await settle();
    unmount();
    clearQueryCache();
    render(
      <TripProvider tripId={tripId} initial={first}>
        <StatusProbe />
      </TripProvider>,
    );
    expect(screen.getByTestId("first").textContent).toBe("loading:none:none");
    await waitFor(() => expect(reads()).toEqual([1, 1, 1]));
  });
});

describe("TripProvider optimistic overlay (M6)", () => {
  it("renders the optimistic change before the server responds", async () => {
    let resolveSend: (v: unknown) => void = () => {};
    sendTripCommandMock.mockReturnValue(
      new Promise((res) => {
        resolveSend = res;
      }),
    );

    render(
      <TripProvider tripId="x">
        <OptimisticProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    // Applied instantly, before we resolve the send.
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));

    resolveSend({ ok: true, value: { detail: twoDayDetail(), history: historyFixture("x") } });
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
  });

  // KI-36 changed this deliberately. This test used to be "rolls back the
  // optimistic change on a server failure" and asserted `dayCount` returned
  // to 1 — i.e. the failed edit was thrown away. That assertion was not
  // wrong about the code, it was wrong about the product: `failHead` threw
  // away the whole queue, not just the rejected command, and the user was
  // told only what the server said about the one command it named. A failed
  // send now RETAINS the queue and offers a retry, so the edit staying
  // visible is the point, not a regression.
  it("keeps the optimistic change visible on a server failure, and reports the error", async () => {
    sendTripCommandMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom", code: "server-error" } });

    render(
      <TripProvider tripId="x">
        <OptimisticProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    await waitFor(() => expect(screen.getByTestId("error").textContent).toBe("boom"));
    // Retained, not reverted: the change is unsent, not undone.
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
  });
});

// ---------------------------------------------------------------------------
// KI-36: a failed send retains its queue, gates further sending on an explicit
// failure, and resumes only on a manual retry.
// ---------------------------------------------------------------------------

function SyncProbe() {
  const { activeTrip, error, sync, dispatch } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="error">{error ?? "none"}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <span data-testid="failedAt">{sync.failure?.at ?? "none"}</span>
      <span data-testid="failureMessage">{sync.failure?.message ?? "none"}</span>
      <button onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d-a" } as never)}>add-a</button>
      <button onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d-b" } as never)}>add-b</button>
      <button onClick={() => sync.retry()}>retry</button>
    </div>
  );
}

const rejection = { ok: false, error: { status: 500, message: "Server rejected: AddDay d-a", code: "server-error" } };

describe("TripProvider failed-send queue (KI-36)", () => {
  it("does not re-send the failed head on a loop — the failure gates the sender", async () => {
    // THE REGRESSION THIS FILE EXISTS FOR. `pending.length === 0` used to be
    // the only thing stopping the sequential sender, so simply retaining the
    // queue (KI-36's stated fix path) re-fired the effect and re-sent the same
    // rejected command without bound — measured at 41 sends in 300ms before
    // the gate was added. If the `optimistic.failure` clause is ever dropped
    // from the sender's early return, this test hangs on the count.
    sendTripCommandMock.mockResolvedValue(rejection);

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));

    // Give a runaway loop several hundred milliseconds of room to run away in.
    await new Promise((r) => setTimeout(r, 300));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
  });

  it("retains the edit queued BEHIND the failed one instead of discarding it", async () => {
    // The KI's actual symptom: d-b was never sent, never rejected, and never
    // mentioned — it just vanished with an alert that only named d-a.
    let settleFirst: (v: unknown) => void = () => {};
    sendTripCommandMock.mockImplementationOnce(() => new Promise((res) => { settleFirst = res; }));

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "add-b" })); // queues behind the in-flight head
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("3"));

    await act(async () => { settleFirst(rejection); });
    await waitFor(() => expect(screen.getByTestId("error").textContent).toMatch(/Server rejected/));

    // Both edits are still here, and the count of unsent work is real.
    expect(screen.getByTestId("dayCount").textContent).toBe("3");
    expect(screen.getByTestId("unsent").textContent).toBe("2");
  });

  it("exposes a real failure timestamp and the server's message", async () => {
    sendTripCommandMock.mockResolvedValue(rejection);
    const before = Date.now();

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));

    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));
    const at = Date.parse(screen.getByTestId("failedAt").textContent!);
    expect(Number.isNaN(at)).toBe(false);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(screen.getByTestId("failureMessage").textContent).toBe("Server rejected: AddDay d-a");
  });

  it("retry re-sends the retained head, then drains the rest of the queue", async () => {
    let settleFirst: (v: unknown) => void = () => {};
    sendTripCommandMock.mockImplementationOnce(() => new Promise((res) => { settleFirst = res; }));

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "add-b" }));
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("3"));

    await act(async () => { settleFirst(rejection); });
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("2"));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1); // gated: nothing re-sent on its own

    // Both retried sends now succeed.
    sendTripCommandMock.mockResolvedValue({ ok: true, value: { detail: twoDayDetail(), history: historyFixture("x") } });
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("0"));
    // The head went again AND the edit queued behind it finally reached the
    // server — it was never discarded, so there was something left to send.
    expect(sendTripCommandMock).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("failedAt").textContent).toBe("none");
    expect(screen.getByTestId("error").textContent).toBe("none");
    // ADR-066: a retry is the same unit, so it goes under the same key, and a
    // failure that had in fact landed is answered rather than applied twice.
    // The unit behind it has a key of its own.
    const keys = sendTripCommandMock.mock.calls.map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("keeps the failure recorded when the user makes further edits (the page alert does not)", async () => {
    sendTripCommandMock.mockResolvedValue(rejection);

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));

    // A fresh dispatch clears the transient page alert...
    fireEvent.click(screen.getByRole("button", { name: "add-b" }));
    await waitFor(() => expect(screen.getByTestId("error").textContent).toBe("none"));
    // ...but the queue is still unsent and still failed, and stays gated.
    expect(screen.getByTestId("failedAt").textContent).not.toBe("none");
    expect(screen.getByTestId("unsent").textContent).toBe("2");
    await new Promise((r) => setTimeout(r, 100));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
  });
});

// The AI planning batch is decided server-side, so the client never held its
// commands to predict from — it reconciles by dropping the authoritative
// { detail, history } straight into confirmed state (no send, no refetch).
function ApplyOutcomeProbe() {
  const { activeTrip, applyOutcome } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <button onClick={() => applyOutcome({ detail: twoDayDetail(), history: historyFixture("x") })}>
        apply-outcome
      </button>
    </div>
  );
}

describe("TripProvider applyOutcome (AI plan reconciliation)", () => {
  it("replaces confirmed state from the outcome without sending a command", async () => {
    render(
      <TripProvider tripId="x">
        <ApplyOutcomeProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "apply-outcome" }));

    // Board reflects the server-decided outcome directly...
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
    // ...and nothing was sent to the command endpoints (no optimistic round-trip).
    expect(sendTripCommandMock).not.toHaveBeenCalled();
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();
  });
});


// M11 link 3. The server refuses a viewer's writes regardless
// (accessPolicy.ts + access/invites.int.test.ts); this stops the optimistic
// queue predicting a change that is about to be refused, which is what would
// otherwise make a card visibly move and then jump back.
describe("TripProvider — a viewer's board is read-only", () => {
  it("sends nothing and explains why", async () => {
    fetchTripAccessMock.mockResolvedValue(accessAs("viewer"));
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    fireEvent.click(screen.getByText("dispatch"));

    await waitFor(() =>
      expect(screen.getByTestId("error").textContent).toBe("You have view-only access to this trip."),
    );
    expect(sendTripCommandMock).not.toHaveBeenCalled();
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();
  });

  it("lets an editor through", async () => {
    fetchTripAccessMock.mockResolvedValue(accessAs("editor"));
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
    });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    fireEvent.click(screen.getByText("dispatch"));

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
  });

  // The client is not the security boundary: if the role read fails, the
  // board behaves exactly as it did before roles existed and the server
  // still decides.
  it("does not lock the board when the role read fails", async () => {
    fetchTripAccessMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom" } });
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
    });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    fireEvent.click(screen.getByText("dispatch"));

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
  });
});

// The bug this pins: `runDispatch` used to assign its rejection message inside
// a `setOptimistic` updater and read it on the very next line. React runs
// updaters in the render phase, not synchronously, so that read always saw
// `null` — every CLIENT-PREDICTED rejection was silent. No request, no
// message, a button that did nothing.
//
// Mitchell hit it walking the #71 preview and could only tell me "I don't
// think it's even sending the api request". He was right, and the product had
// no way to say why.
//
// A deleted trip is the sharpest fixture for it: `decideCommand` refuses every
// command on one wholesale, so the rejection is total and deterministic rather
// than depending on the particular command.
describe("TripProvider — a client-predicted rejection says so", () => {
  it("surfaces the reason and sends nothing", async () => {
    fetchTripDetailMock.mockResolvedValue({
      ok: true,
      value: { ...oneDayTripDetailFixture(), status: "deleted" },
    });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    fireEvent.click(screen.getByText("dispatch"));

    // The message decide() actually gave, not silence.
    await waitFor(() =>
      expect(screen.getByTestId("error").textContent).toBe("This trip has been deleted."),
    );
    // …and it never reached the network, which is correct — the point is that
    // the user is TOLD, not that the request goes out.
    expect(sendTripCommandMock).not.toHaveBeenCalled();
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();
  });

  it("stays quiet for a command that predicts cleanly", async () => {
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
    });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    fireEvent.click(screen.getByText("dispatch"));

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalled());
    expect(screen.getByTestId("error").textContent).toBe("none");
  });
});

// ---------------------------------------------------------------------------
// KI-42: a unit `confirmHead` can no longer predict is RETAINED, and the whole
// point of retaining it is that the sender still sends it — the server, not
// this client's re-prediction, decides its fate.
//
// `optimistic.test.ts` can only show the retained unit is *eligible* to be
// sent (queued, in order, with no `failure` gating the sender); it never
// invokes the sender, so a sender regression would leave it green. This is
// that claim enforced end to end, per CodeRabbit's review of PR #73 and
// AGENTS.md's rule that an asserted invariant needs a test or it is a lie
// with a timer on it (the KI-1 / KI-14 class — and the exact class KI-42
// itself was, since the comment it replaced claimed a `failHead` report that
// could never happen).
// ---------------------------------------------------------------------------

function RetainProbe() {
  const { activeTrip, sync, dispatch } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <button onClick={() => dispatch({ type: "AddDay", tripId: "x", dayId: "d-a" } as never)}>add-day</button>
      <button
        onClick={() =>
          dispatch({
            type: "AddActivity",
            tripId: "x",
            activityId: "act-1",
            dayId: "d-a",
            title: "Colosseum tour",
          } as never)
        }
      >
        add-activity
      </button>
    </div>
  );
}

describe("TripProvider retained-unit sender (KI-42)", () => {
  it("sends a unit confirmHead retained without a prediction", async () => {
    // Head (AddDay d-a) is held in flight so the second edit queues behind it.
    let settleFirst: (v: unknown) => void = () => {};
    sendTripCommandMock.mockImplementationOnce(() => new Promise((res) => { settleFirst = res; }));

    render(
      <TripProvider tripId="x">
        <RetainProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "add-day" }));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
    // Predicts cleanly against the head's prediction, which has d-a in it.
    fireEvent.click(screen.getByRole("button", { name: "add-activity" }));
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("2"));
    // Pin that the second unit has NOT been sent yet. Without this, a sender
    // that fired queued units concurrently would reach two calls without the
    // retention ever happening, and the assertion below would pass for the
    // wrong reason — the test would no longer be about KI-42 at all.
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);

    // The head SUCCEEDS, but the authoritative outcome has no d-a — the state
    // the queued AddActivity predicted against is gone (a concurrent removal).
    // Before KI-42 this dropped the AddActivity silently and it was never sent.
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
    });
    await act(async () => {
      settleFirst({ ok: true, value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") } });
    });

    // The retained unit reaches the server: that is the claim, and this is the
    // only place it is enforced.
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(2));
    expect(sendTripCommandMock.mock.calls[1]![0]).toMatchObject({
      type: "AddActivity",
      activityId: "act-1",
      dayId: "d-a",
    });
  });
});

// ---------------------------------------------------------------------------
// The send-queue wedge (docs/reviews/2026-08-28-project-review.md §1.1).
//
// `inFlight` used to be reset on the line AFTER an unprotected `await`, so a
// throw anywhere in the send path skipped it and the sequential sender was
// gated for the life of the page: no failure recorded, no retry offered, the
// header saying "Saving…" forever and every queued edit lost on navigation.
// apiClient's helpers all resolve rather than reject now (its own totality
// suite pins that), so this is the second line of defence — and the one that
// matters, because it is the only place the cost of being wrong is silent
// data loss rather than a visible error.
// ---------------------------------------------------------------------------

describe("TripProvider sender — a throw in the send path never gates the queue", () => {
  it("records the throw as an ordinary failed send, and retry still drains", async () => {
    sendTripCommandMock.mockRejectedValueOnce(new Error("Failed to fetch"));

    render(
      <TripProvider tripId="x">
        <SyncProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));

    // Reported through KI-36's existing surface rather than vanishing: the
    // edit is retained, the failure is dated, and the user is told.
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));
    expect(screen.getByTestId("failureMessage").textContent).toBe("Failed to fetch");
    expect(screen.getByTestId("unsent").textContent).toBe("1");
    expect(screen.getByTestId("dayCount").textContent).toBe("2");

    // The load-bearing assertion. If `inFlight` leaked, the sender's effect
    // returns early forever and this retry sends nothing — `unsent` would
    // stay at 1 and the call count at 1.
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: twoDayDetail(), history: historyFixture("x") },
    });
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("0"));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("failedAt").textContent).toBe("none");
  });
});

// The same class at the other site: a throwing initial read used to leave
// `status` on "loading" forever — a permanent spinner with nothing on screen
// to say why (project review §1.1, second site).
function StatusProbe() {
  const { status, error } = useTrip();
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="error">{error ?? "none"}</span>
    </div>
  );
}

describe("TripProvider load — a throwing read is an error state, not a spinner", () => {
  it("leaves status on error with the reason, not on loading", async () => {
    fetchTripDetailMock.mockRejectedValue(new Error("Failed to fetch"));

    render(
      <TripProvider tripId="x">
        <StatusProbe />
      </TripProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("error"));
    expect(screen.getByTestId("error").textContent).toBe("Failed to fetch");
  });
});

// docs/reviews/2026-08-28-m11-pr71-review.md §5's PLAUSIBLE edge: a failed
// access read leaves `myRole` null, so a real VIEWER gets a fully live board
// and every send 403s into a retained queue whose retry can never succeed.
// The decision (reasoned in `load`) is to keep the failure non-fatal — a false
// "view only" would lock an OWNER out of their own trip over one 500 on a
// secondary read, which is both worse and commoner — and to stop it being
// SILENT instead. `accessUnknown` is what the header says out loud.
describe("TripProvider — an access read that fails is surfaced, not acted on", () => {
  it("reports accessUnknown and still lets the board through", async () => {
    fetchTripAccessMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom" } });
    sendTripCommandMock.mockResolvedValue({
      ok: true,
      value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
    });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    await waitFor(() => expect(screen.getByTestId("accessUnknown").textContent).toBe("true"));
    // Deliberately NOT read-only: the server is the boundary, and this is the
    // half of the decision that would be silently wrong if it flipped.
    fireEvent.click(screen.getByText("dispatch"));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
  });

  it("stays false when the read succeeds", async () => {
    fetchTripAccessMock.mockResolvedValue(accessAs("viewer"));
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await screen.findByText(tripDetailFixture().name);

    await waitFor(() => expect(screen.getByTestId("accessUnknown").textContent).toBe("false"));
  });
});

// ---------------------------------------------------------------------------
// KI-70. `dispatch`'s history branch refuses to run while anything is pending —
// "don't interleave undo/redo/revert with unconfirmed optimistic edits" — and
// it reconciles with `{ confirmed, pending: [] }`, which is only safe BECAUSE
// of that refusal. The guard used to read the render-time `pending`, so two
// actions inside one React tick saw the PRE-enqueue value: the guard passed and
// the reconcile threw away the unit queued a moment earlier. One user edit,
// gone, with no error.
//
// `runDispatch` already solved this three lines away, and says so:
// `optimisticRef.current` is advanced synchronously "so anything dispatched
// later in this same tick predicts against this result rather than the
// pre-dispatch queue". The history branch now reads the same value.
// ---------------------------------------------------------------------------

// All three members of `HISTORY_TYPES`, because the guard is keyed on set
// membership and not on the command: a regression reachable through Redo or
// Revert but not Undo would otherwise pass (CodeRabbit, PR #85). `RevertToState`
// carries a `toSeq`; the other two are bare.
const HISTORY_COMMANDS = [
  { type: "UndoLastChange", tripId: "x" },
  { type: "RedoChange", tripId: "x" },
  { type: "RevertToState", tripId: "x", toSeq: 1 },
] as const;

function SameTickProbe({ command }: { command: (typeof HISTORY_COMMANDS)[number] }) {
  const { activeTrip, dispatch } = useTrip();
  const [historyResult, setHistoryResult] = useState("none");
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="historyResult">{historyResult}</span>
      <button
        // ONE handler, so both dispatches land in one React tick and the second
        // closes over the same render's `pending`. This is the race, not a
        // simulation of it: no timers, no fake scheduler.
        onClick={() => {
          void dispatch({ type: "AddDay", tripId: "x", dayId: "d-race" } as never);
          void dispatch(command as never).then((result) => setHistoryResult(result.ok ? "ok" : "refused"));
        }}
      >
        edit-then-history
      </button>
      <button onClick={() => void dispatch(command as never)}>history-alone</button>
    </div>
  );
}

describe.each(HISTORY_COMMANDS)(
  "TripProvider $type dispatched in the same tick as an enqueue (KI-70)",
  (command) => {
    it("refuses the history command instead of discarding the just-queued edit", async () => {
      // The AddDay send is held in flight, so the queued unit is unambiguously
      // still pending when the history command is decided.
      sendTripCommandMock.mockImplementation(() => new Promise(() => {}));

      render(
        <TripProvider tripId="x">
          <SameTickProbe command={command} />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

      fireEvent.click(screen.getByRole("button", { name: "edit-then-history" }));

      // Settled, then asserted: a guard that merely DELAYS the command is not a
      // guard, so this waits out every microtask rather than sampling early.
      // eslint-disable-next-line testing-library/no-unnecessary-act -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      await act(async () => {});
      const sentTypes = sendTripCommandMock.mock.calls.map(
        (call) => (call[0] as { type: string }).type,
      );
      expect(sentTypes).toEqual(["AddDay"]);
      // And it SAYS it was refused (CodeRabbit, PR #269): `ok: true` here would
      // tell a caller that closes on success that an ignored command landed.
      expect(screen.getByTestId("historyResult").textContent).toBe("refused");
    });

    it("keeps the optimistic edit on screen (it used to vanish with no error)", async () => {
      // The history command, if it is allowed through, succeeds and reconciles
      // to a trip with one day — which is what silently ate the queued second.
      sendTripCommandMock.mockImplementation(async (sent: { type: string }) =>
        sent.type === command.type
          ? { ok: true, value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") } }
          : new Promise(() => {}),
      );

      render(
        <TripProvider tripId="x">
          <SameTickProbe command={command} />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

      fireEvent.click(screen.getByRole("button", { name: "edit-then-history" }));

      // Two days: the confirmed one plus the optimistic d-race. Asserted after a
      // settled microtask queue, so a reconcile that clears `pending` has had
      // every chance to land.
      // eslint-disable-next-line testing-library/no-unnecessary-act -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      await act(async () => {});
      expect(screen.getByTestId("dayCount").textContent).toBe("2");
    });

    it("still lets the same command through once nothing is pending", async () => {
      sendTripCommandMock.mockResolvedValue({
        ok: true,
        value: { detail: oneDayTripDetailFixture(), history: historyFixture("x") },
      });

      render(
        <TripProvider tripId="x">
          <SameTickProbe command={command} />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

      // On its own, with an empty queue: not racing anything. Without this case
      // the two above would pass against a provider that simply never sends a
      // history command at all.
      fireEvent.click(screen.getByRole("button", { name: "history-alone" }));

      await waitFor(() => {
        const sentTypes = sendTripCommandMock.mock.calls.map(
          (call) => (call[0] as { type: string }).type,
        );
        expect(sentTypes).toContain(command.type);
      });
    });
  },
);

// ---------------------------------------------------------------------------
// KI-90 — the same reconcile, one `await` further down (M13 link 3).
//
// KI-70 (above) closed the SAME-TICK window: a history command fired in the
// same tick as an enqueue used to read a pre-enqueue `pending` and reconcile
// the unit away. The guard now reads `optimisticRef.current`, so that is shut.
//
// This is the window the guard cannot reach. It runs BEFORE `await
// sendTripCommand`, so it is answering a question about the queue as it was at
// the start of the round trip. Nothing stops the user editing during the round
// trip — `runDispatch` has no gate of its own — and the reconcile that landed
// afterwards was `{ confirmed: result.value, pending: [] }`, which discarded
// whatever had arrived in the meantime. A window measured in network latency
// rather than in one React tick.
//
// The fix is not a third guard: it is that the reconcile re-predicts the queue
// onto the authoritative outcome (`adoptOutcome`) instead of clearing it, so
// there is no longer a window to guard. The history result here is a DIFFERENT
// trip from the one the edit was predicted against, so these assert the unit
// was RE-PREDICTED onto the new base — merely preserving it with its stale
// prediction would show two days, not three.
// ---------------------------------------------------------------------------

function InFlightProbe({ command }: { command: (typeof HISTORY_COMMANDS)[number] }) {
  const { activeTrip, dispatch, sync } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <button onClick={() => void dispatch(command as never)}>history</button>
      <button
        onClick={() => void dispatch({ type: "AddDay", tripId: "x", dayId: "d-inflight" } as never)}
      >
        edit
      </button>
    </div>
  );
}

describe.each(HISTORY_COMMANDS)(
  "TripProvider $type with an edit queued while it is IN FLIGHT (KI-90)",
  (command) => {
    // Holds the history send open so the edit lands mid-round-trip, and keeps
    // the AddDay send unresolved so its unit is unambiguously still pending
    // when the history result arrives.
    function renderWithHeldHistory() {
      let settleHistory!: (value: unknown) => void;
      sendTripCommandMock.mockImplementation((sent: { type: string }) =>
        sent.type === command.type
          ? new Promise((res) => {
              settleHistory = res;
            })
          : new Promise(() => {}),
      );
      render(
        <TripProvider tripId="x">
          <InFlightProbe command={command} />
        </TripProvider>,
      );
      return () => settleHistory;
    }

    it("keeps the edit that was queued during the round trip", async () => {
      const held = renderWithHeldHistory();
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

      fireEvent.click(screen.getByRole("button", { name: "history" }));
      await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));

      // The edit arrives while the history command is still in flight.
      fireEvent.click(screen.getByRole("button", { name: "edit" }));
      await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("1"));

      await act(async () => {
        held()({ ok: true, value: { detail: twoDayDetail(), history: historyFixture("x") } });
      });

      // Three: the two the history command decided, plus the edit re-predicted
      // on top of them. It used to be two — the edit silently gone.
      expect(screen.getByTestId("dayCount").textContent).toBe("3");
      // And it is still queued work, not something quietly folded into
      // confirmed state: the server has not accepted it.
      expect(screen.getByTestId("unsent").textContent).toBe("1");
    });

    it("adopts the authoritative outcome rather than keeping the pre-command trip", async () => {
      const held = renderWithHeldHistory();
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

      fireEvent.click(screen.getByRole("button", { name: "history" }));
      await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "edit" }));
      await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("1"));

      await act(async () => {
        held()({ ok: true, value: { detail: twoDayDetail(), history: historyFixture("x") } });
      });

      // The day the history command produced is on the board, so this is a real
      // reconcile and not a refusal that happened to preserve the edit.
      expect(screen.getByTestId("dayCount").textContent).toBe("3");
    });
  },
);

// KI-5's ledger row "applyOutcome clearing a non-empty queue from an ungated
// caller". It was closed in 2026-08-28 by making both callers gate their own
// affordance, which left the rule itself unenforced — a third caller would
// have inherited it by reading a comment. Since M13 link 3 the reducer is
// non-lossy, so the precondition is a UX preference rather than the only thing
// between a caller and the user's unsent work.
function ApplyOutcomeWithQueueProbe() {
  const { activeTrip, applyOutcome, dispatch, sync } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <button
        onClick={() => void dispatch({ type: "AddDay", tripId: "x", dayId: "d-queued" } as never)}
      >
        edit
      </button>
      <button onClick={() => applyOutcome({ detail: twoDayDetail(), history: historyFixture("x") })}>
        apply-outcome
      </button>
    </div>
  );
}

describe("TripProvider applyOutcome with unsent work queued (KI-5)", () => {
  it("re-predicts the queue onto the outcome instead of discarding it", async () => {
    // Held open, so the queued unit is unambiguously still unsent when the
    // outcome is applied.
    sendTripCommandMock.mockImplementation(() => new Promise(() => {}));
    render(
      <TripProvider tripId="x">
        <ApplyOutcomeWithQueueProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "apply-outcome" }));

    // Three: the outcome's two days plus the queued edit re-predicted on top.
    // It used to be two, with the edit gone and nothing said.
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("3"));
    expect(screen.getByTestId("unsent").textContent).toBe("1");
  });
});

// ---------------------------------------------------------------------------
// M13 link 2 — a co-traveller's edit arrives.
//
// The poll only says "the trip moved"; the authoritative detail comes from a
// refetch of the server's own projection. These drive the poll through the
// visibility path rather than the interval, so there are no fake timers and no
// wall-clock waiting: becoming visible polls immediately, which is the same
// code path an interval tick takes.
// ---------------------------------------------------------------------------

function twoMemberDetail(days = 1) {
  const d = tripDetailFixture({
    members: [
      { userId: "dev-alice", role: "owner" },
      { userId: "dev-bob", role: "editor" },
    ],
    days: Array.from({ length: days }, (_, i) => ({
      dayId: `d${i + 1}`,
      activityIds: [],
      date: null,
      costSubtotal: 0,
    })),
  });
  return d;
}

// Seeds a history whose newest entry's toSeq is `head`, which is what
// `headSeqOf` reads as the client's cursor.
function historyAtSeq(head: number) {
  const h = historyFixture("x");
  return {
    ...h,
    entries: [
      {
        batchId: "22222222-2222-4222-8222-222222222222",
        fromSeq: head,
        toSeq: head,
        actorId: "dev-bob",
        occurredAt: "2026-09-22T00:00:00.000Z",
        origin: { kind: "user" as const },
        description: "Bob added a day",
        undone: false,
      },
    ],
  };
}

function becomeVisible() {
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

// KI-2026-09-22-e. **A rendered trip is not an armed broadcast.** The commit
// that puts `dayCount` = 1 on screen and the passive effect in
// `useTripBroadcast` that attaches the `visibilitychange` listener are two
// separate steps: React runs that effect in a later Scheduler task, and
// `waitFor` hands control back on a `setTimeout(0)`. On an idle machine the
// effect wins; stall the thread for a few ms after the commit (a loaded runner
// does exactly that) and the timer wins, `becomeVisible()` dispatches to no
// listener, and the next poll is a whole `POLL_INTERVAL_MS` away — past
// `waitFor`'s budget. That was the CI failure in three different tests of
// this block. So wait for the listener itself, which is the precondition every
// test below actually depends on. Nothing else in `src` listens for
// `visibilitychange`, so the call is unambiguous.
let addDocumentListener: MockInstance<Document["addEventListener"]>;
async function broadcastArmed() {
  await waitFor(() =>
    expect(addDocumentListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function)),
  );
}

function RemoteProbe() {
  const { activeTrip, dispatch, sync, remoteRevision, accessLost } = useTrip();
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="accessLost">{String(accessLost)}</span>
      <span data-testid="remoteRevision">{remoteRevision}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <button
        onClick={() => void dispatch({ type: "AddDay", tripId: "x", dayId: "d-mine" } as never)}
      >
        edit
      </button>
    </div>
  );
}

describe("TripProvider broadcast (M13 link 2)", () => {
  beforeEach(() => {
    addDocumentListener = vi.spyOn(document, "addEventListener");
  });
  afterEach(() => {
    addDocumentListener.mockRestore();
  });

  it("adopts a co-traveller's edit without a reload", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();

    // Bob commits a day: the poll reports a head past the client's cursor, and
    // the refetch that follows returns the trip the server now has.
    fetchTripEventsMock.mockResolvedValue({
      ok: true,
      value: { headSeq: 2, events: [], resync: false },
    });
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(2) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(2) });

    becomeVisible();
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
  });

  // **The signal the notebook surfaces read.** `trip` and `history` are
  // refetched by the provider itself, so anything reading those re-renders
  // without help — but a notebook page lives in its own table and its own
  // read, and since page writes became events they move `headSeq` like
  // anything else. Nothing covered the bump, and removing it failed no test
  // until this one existed.
  it("bumps remoteRevision so readers of its own tables can re-read", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();
    expect(screen.getByTestId("remoteRevision").textContent).toBe("0");

    fetchTripEventsMock.mockResolvedValue({
      ok: true,
      value: { headSeq: 2, events: [], resync: false },
    });
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(2) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(2) });

    becomeVisible();
    await waitFor(() => expect(screen.getByTestId("remoteRevision").textContent).toBe("1"));
  });

  // The other half: a poll that finds nothing must not bump, or every reader
  // re-reads its tables every interval forever.
  it("does not bump when the poll finds nothing", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();

    // The head is exactly where the client already is.
    fetchTripEventsMock.mockResolvedValue({
      ok: true,
      value: { headSeq: 1, events: [], resync: false },
    });
    becomeVisible();
    // eslint-disable-next-line testing-library/no-unnecessary-act -- settling the microtask queue, same as the KI-70 suite above
    await act(async () => {});
    // **Witness first.** Without this the test passes when the poll never runs
    // at all — a false `enabled` gate or an unattached visibility listener
    // would make "did not bump" true for the wrong reason, and this test
    // would go on reporting that it covers the poll's no-change path.
    await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalled());
    expect(screen.getByTestId("remoteRevision").textContent).toBe("0");
  });

  // M46 D2: a removed member's poll is refused, and it is the only call their
  // open page still makes, so the refusal is the news that they were removed.
  it("reports access lost when the poll is refused with a 403", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();
    expect(screen.getByTestId("accessLost").textContent).toBe("false");

    fetchTripEventsMock.mockResolvedValue({ ok: false, error: { status: 403, message: "Forbidden" } });
    becomeVisible();
    await waitFor(() => expect(screen.getByTestId("accessLost").textContent).toBe("true"));
  });

  // M46 D7. Polling stops under a history preview, and a poll whose presence
  // read failed carries no `online`, so the last answer is all the board has.
  // It must not outlive the server's own window.
  it("drops who was online once the last answer is older than the presence window", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: oneDayTripDetailFixture() });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    function OnlineProbe() {
      return <span data-testid="online">{[...useTrip().online].join(",")}</span>;
    }
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
        <OnlineProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();

    // A solo trip runs no interval, so the one regain poll is the last answer.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchTripEventsMock.mockResolvedValue({
        ok: true,
        value: { headSeq: 1, events: [], resync: false, online: ["dev-bob"] },
      });
      becomeVisible();
      await waitFor(() => expect(screen.getByTestId("online").textContent).toBe("dev-bob"));

      act(() => {
        vi.advanceTimersByTime(PRESENCE_WINDOW_MS - 1000);
      });
      expect(screen.getByTestId("online").textContent).toBe("dev-bob");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByTestId("online").textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  // ADR-049 Decision 2: a solo trip runs no timer, and the visibility-regain
  // poll "runs regardless, because one person in two tabs is a real case". This
  // test used to assert the opposite — no poll at all — which is how a solo
  // trip's board and notebook both stayed stale after an edit in another tab
  // (KI-2026-09-05-i item 5).
  it("adopts an edit from the same person's other tab when a solo trip's tab comes back", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: oneDayTripDetailFixture() });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();

    fetchTripEventsMock.mockResolvedValue({
      ok: true,
      value: { headSeq: 2, events: [], resync: false },
    });
    const twoDays = oneDayTripDetailFixture();
    fetchTripDetailMock.mockResolvedValue({
      ok: true,
      value: { ...twoDays, days: [...twoDays.days, { ...twoDays.days[0]!, dayId: "d-other-tab" }] },
    });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(2) });

    becomeVisible();
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
    // Exactly the one regain poll: a solo trip still runs no timer.
    expect(fetchTripEventsMock).toHaveBeenCalledTimes(1);
  });

  // Mitchell's production test, 2026-10-04 (W73, amending ADR-049 Decision 2):
  // the owner's board was open before the suggester accepted the invite, so it
  // read one member, ran no timer, and showed the suggestion only on a reload.
  // An invite out is someone who can arrive at any moment, so it counts.
  describe("the timer, and who counts as a second person", () => {
    let setIntervalSpy: MockInstance<typeof setInterval>;
    let clearIntervalSpy: MockInstance<typeof clearInterval>;
    beforeEach(() => {
      setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    });
    afterEach(() => {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });
    const pollTimers = () => setIntervalSpy.mock.calls.filter(([, ms]) => ms === POLL_INTERVAL_MS).length;
    // Started and not yet cleared.
    const runningPollTimers = () => {
      const cleared = new Set(clearIntervalSpy.mock.calls.map(([id]) => id));
      return setIntervalSpy.mock.calls.filter(([, ms], i) => ms === POLL_INTERVAL_MS && !cleared.has(setIntervalSpy.mock.results[i]!.value)).length;
    };
    const pendingInvite = { inviteId: "i1", tripId: "x", role: "suggester", status: "pending" };

    function InviteProbe() {
      const { activeTrip, noteInvites } = useTrip();
      return (
        <div>
          <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
          <button onClick={() => noteInvites(true)}>invited</button>
          <button onClick={() => noteInvites(false)}>none-out</button>
        </div>
      );
    }
    async function mountSolo() {
      render(
        <TripProvider tripId="x">
          <InviteProbe />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
      await broadcastArmed();
    }

    it("runs none on a solo trip with no invite out", async () => {
      await mountSolo();
      expect(pollTimers()).toBe(0);
    });

    it("runs one for an owner whose only co-traveller so far is an invite", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: { ...accessAs("owner").value, invites: [pendingInvite, { ...pendingInvite, inviteId: "i0", status: "revoked" }] },
      });
      await mountSolo();
      await waitFor(() => expect(pollTimers()).toBe(1));
    });

    it("runs none for an invite that is no longer out", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: { ...accessAs("owner").value, invites: [{ ...pendingInvite, status: "revoked" }] },
      });
      await mountSolo();
      expect(pollTimers()).toBe(0);
    });

    it("starts one when an invite is made from this page", async () => {
      await mountSolo();
      expect(pollTimers()).toBe(0);
      fireEvent.click(screen.getByRole("button", { name: "invited" }));
      await waitFor(() => expect(pollTimers()).toBe(1));
    });

    // CodeRabbit on #314: `inviteOut` only ever went true, so a solo trip whose
    // last invite was revoked from this page polled until it was closed.
    it("stops it once the last invite out is revoked from this page", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: { ...accessAs("owner").value, invites: [pendingInvite] } });
      await mountSolo();
      await waitFor(() => expect(runningPollTimers()).toBe(1));

      fireEvent.click(screen.getByRole("button", { name: "none-out" }));
      await waitFor(() => expect(runningPollTimers()).toBe(0));
    });

    it("keeps it on a trip with a second member, whatever the invites", async () => {
      fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
      await mountSolo();
      await waitFor(() => expect(runningPollTimers()).toBe(1));

      // An invite out, then none: a real change of invite state (CodeRabbit on #314).
      fireEvent.click(screen.getByRole("button", { name: "invited" }));
      fireEvent.click(screen.getByRole("button", { name: "none-out" }));
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(runningPollTimers()).toBe(1);
    });
  });

  // Travellers D11, and KI-2026-10-04-b. Accepting an invite or toggling who
  // travels writes no event, so `headSeq` never moves for it; `accessRev` is
  // the only news there is, and the totals in the detail move with it.
  describe("who is on the trip moved (accessRev)", () => {
    function AccessProbe() {
      const { activeTrip, access, refreshAccess } = useTrip();
      return (
        <div>
          <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
          <span data-testid="accessRole">{access?.myRole ?? "none"}</span>
          <button onClick={refreshAccess}>refresh-access</button>
        </div>
      );
    }
    const poll = (accessRev: string) =>
      fetchTripEventsMock.mockResolvedValue({ ok: true, value: { headSeq: 1, events: [], resync: false, accessRev } });

    async function mountAt(accessRev: string) {
      fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
      fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
      poll(accessRev);
      render(
        <TripProvider tripId="x">
          <AccessProbe />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("owner"));
      await broadcastArmed();
      // The first rev seen.
      becomeVisible();
      await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalledTimes(1));
      // eslint-disable-next-line testing-library/no-unnecessary-act -- settling the microtask queue, same as the KI-70 suite above
      await act(async () => {});
    }

    // An access re-read still out at unmount: its answer must set nothing
    // (KI-2026-10-28-d).
    it("sets nothing when an access re-read answers after the page is gone", async () => {
      await mountAt("7");
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      fetchTripAccessMock.mockImplementation(async () => {
        await held;
        return { ok: true, value: { ...accessAs("editor").value, accessRev: "8" } };
      });
      fireEvent.click(screen.getByRole("button", { name: "refresh-access" }));
      await waitFor(() => expect(fetchTripAccessMock).toHaveBeenCalledTimes(2));
      // The detail refetch it starts beside the access read has landed.
      // eslint-disable-next-line testing-library/no-unnecessary-act -- settling the microtask queue, as `mountAt` does
      await act(async () => {});
      cleanup();

      expect(await lateAnswerErrors(answer)).toEqual([]);
    });

    it("takes the first revision it sees as the baseline, and re-reads nothing for it", async () => {
      await mountAt("7");
      // Witness: the poll ran and carried a revision, so "nothing re-read" is
      // about the revision and not about a poll that never happened.
      expect(fetchTripEventsMock).toHaveBeenCalledTimes(1);
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(1);
      expect(fetchTripDetailMock).toHaveBeenCalledTimes(1);
    });

    // KI-2026-10-05-g. The baseline is the rev the load's own access read
    // carried, so an Access write landing between that read and the first
    // poll (an invite accepted inside the first 2s interval) is news, not
    // baseline. The fallback above still holds for a read with no rev.
    it("re-reads when the first poll's revision differs from the one the load read", async () => {
      // The load reads rev "1"; the invite is accepted; the re-read sees "2".
      fetchTripAccessMock
        .mockResolvedValueOnce({ ok: true, value: { ...accessAs("owner").value, accessRev: "1" } })
        .mockResolvedValue({ ok: true, value: { ...accessAs("editor").value, accessRev: "2" } });
      fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
      fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
      poll("2");
      render(
        <TripProvider tripId="x">
          <AccessProbe />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("owner"));
      await broadcastArmed();

      becomeVisible();
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("editor"));
      expect(fetchTripEventsMock).toHaveBeenCalledTimes(1);
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);
    });

    // W22, for a local write: its re-read carries the rev it was read at, so
    // the poll reporting that same rev afterwards is not news.
    it("takes a local write's re-read revision as seen, and re-reads nothing for it on the poll", async () => {
      await mountAt("7");
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: { ...accessAs("editor").value, accessRev: "8" } });
      fireEvent.click(screen.getByRole("button", { name: "refresh-access" }));
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("editor"));
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);

      poll("8");
      becomeVisible();
      await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalledTimes(2));
      // eslint-disable-next-line testing-library/no-unnecessary-act -- settling the microtask queue, same as the KI-70 suite above
      await act(async () => {});
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);
    });

    it("re-reads access and the trip when the revision moves", async () => {
      await mountAt("7");
      fetchTripAccessMock.mockResolvedValue(accessAs("editor"));
      // The recost: the detail the server serves now is a different trip.
      fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(2) });
      poll("8");

      becomeVisible();
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("editor"));
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);
      expect(fetchTripDetailMock).toHaveBeenCalledTimes(2);

      // The same revision again is not news.
      becomeVisible();
      await waitFor(() => expect(fetchTripEventsMock).toHaveBeenCalledTimes(3));
      // eslint-disable-next-line testing-library/no-unnecessary-act -- settling the microtask queue, same as the KI-70 suite above
      await act(async () => {});
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);
    });

    it("asks again on the next poll when the re-read failed", async () => {
      await mountAt("7");
      fetchTripAccessMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom" } });
      poll("8");
      becomeVisible();
      await waitFor(() => expect(fetchTripAccessMock).toHaveBeenCalledTimes(2));

      fetchTripAccessMock.mockResolvedValue(accessAs("editor"));
      becomeVisible();
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("editor"));
    });

    // W15: a member write made on this page. A solo trip runs no interval, so
    // waiting for the poll would mean waiting for the tab to be refocused.
    it("re-reads access and the trip on refreshAccess, without a poll", async () => {
      await mountAt("7");
      fetchTripAccessMock.mockResolvedValue(accessAs("editor"));
      fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(2) });

      fireEvent.click(screen.getByRole("button", { name: "refresh-access" }));
      await waitFor(() => expect(screen.getByTestId("accessRole").textContent).toBe("editor"));
      await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("2"));
      expect(fetchTripEventsMock).toHaveBeenCalledTimes(1);
    });
  });

  // The whole reason link 3 had to land first. A remote edit arriving while the
  // user has unsent work is the same problem as a local outcome arriving then:
  // adopt the authoritative state, re-predict what is queued. Assigning
  // `{ confirmed, pending: [] }` here would have made remote edits a fourth
  // member of the KI-5/KI-90 loss class.
  it("keeps the user's unsent work and re-predicts it onto the remote edit", async () => {
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(1) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(1) });
    // Held open, so the user's edit is unambiguously still queued when the
    // remote change lands.
    sendTripCommandMock.mockImplementation(() => new Promise(() => {}));

    render(
      <TripProvider tripId="x">
        <RemoteProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    await broadcastArmed();

    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("1"));
    expect(screen.getByTestId("dayCount").textContent).toBe("2"); // 1 confirmed + 1 predicted

    fetchTripEventsMock.mockResolvedValue({
      ok: true,
      value: { headSeq: 2, events: [], resync: false },
    });
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: twoMemberDetail(2) });
    fetchTripHistoryMock.mockResolvedValue({ ok: true, value: historyAtSeq(2) });

    becomeVisible();

    // Three: Bob's two days, plus the user's queued day re-predicted on top.
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("3"));
    // Still unsent — adopting a remote edit does not mean the server accepted
    // anything of the user's.
    expect(screen.getByTestId("unsent").textContent).toBe("1");
  });
});

// ---------------------------------------------------------------------------
// KI-5: work still queued when the page goes is sent, once, as one batch; when
// only the provider goes (an in-app navigation) it is drained unit by unit.
// ---------------------------------------------------------------------------

function FlushProbe() {
  const { activeTrip, sync, dispatch } = useTrip();
  const add = (dayId: string) => () => dispatch({ type: "AddDay", tripId: "x", dayId } as never);
  return (
    <div>
      <span data-testid="dayCount">{activeTrip?.days.length ?? 0}</span>
      <span data-testid="unsent">{sync.unsent}</span>
      <span data-testid="failedAt">{sync.failure?.at ?? "none"}</span>
      <button onClick={add("d-a")}>add-a</button>
      <button onClick={add("d-b")}>add-b</button>
      <button onClick={add("d-c")}>add-c</button>
    </div>
  );
}

const addDayCommand = (dayId: string) => ({ type: "AddDay", tripId: "x", dayId });
const confirmedOutcome = () => ({ ok: true, value: { detail: twoDayDetail(), history: historyFixture("x") } });

/** The key the sender sent the first unit under (ADR-066). */
const headKey = () => (sendTripCommandMock.mock.calls[0]![1] as { idempotencyKey: string }).idempotencyKey;

/** Renders, then queues d-a (held in flight) with d-b and d-c behind it. */
async function queueBehindAnInFlightHead() {
  let settleHead: (v: unknown) => void = () => {};
  sendTripCommandMock.mockImplementationOnce(() => new Promise((res) => { settleHead = res; }));
  const view = render(
    <TripProvider tripId="x">
      <FlushProbe />
    </TripProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
  fireEvent.click(screen.getByRole("button", { name: "add-a" }));
  await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "add-b" }));
  fireEvent.click(screen.getByRole("button", { name: "add-c" }));
  await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("3"));
  return { view, settleHead: (v: unknown) => settleHead(v) };
}

describe("TripProvider unload flush (KI-5)", () => {
  it("on pagehide, sends the whole queue as one keepalive batch, the unit in flight included, each unit with its key", async () => {
    sendTripUnitsMock.mockReturnValue(new Promise(() => {})); // the page is gone; nothing answers
    await queueBehindAnInFlightHead();

    act(() => { window.dispatchEvent(new Event("pagehide")); });

    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
    const [tripId, units, options] = sendTripUnitsMock.mock.calls[0]!;
    expect(tripId).toBe("x");
    expect(options).toEqual({ keepalive: true });
    expect(units.map((u: { commands: unknown[] }) => u.commands)).toEqual([
      [addDayCommand("d-a")],
      [addDayCommand("d-b")],
      [addDayCommand("d-c")],
    ]);
    // The head goes under the key the sender already sent it with (ADR-066),
    // so the server leaves it out if it landed. Without the key, a head that
    // landed would refuse the whole batch.
    expect(units[0].key).toBe(headKey());
    expect(new Set(units.map((u: { key: string }) => u.key)).size).toBe(3);
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
  });

  // The CI failure on PR #234. A reload cancels the unit in flight, and from
  // Chromium 151 on its fetch rejects just before `pagehide` is dispatched, so
  // the sender's answer — "Failed to fetch", `status: 0` — is in before the
  // flush runs, and before React has rendered the failure. That request had
  // already reached the server, which applied it. Counting it as unsent put it
  // in the flush a second time; the batch is atomic, so its duplicate refused
  // the whole of it, and everything behind the head was lost.
  it("on pagehide, still carries a unit in flight whose fetch failed as the page went, by its key", async () => {
    sendTripUnitsMock.mockReturnValue(new Promise(() => {}));
    const { settleHead } = await queueBehindAnInFlightHead();

    // Not inside `act`: the page is going, so no render happens between the
    // sender's answer and the event.
    settleHead({ ok: false, error: { status: 0, message: "Failed to fetch" } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    window.dispatchEvent(new Event("pagehide"));

    const [, units] = sendTripUnitsMock.mock.calls[0]!;
    expect(units.map((u: { key: string }) => u.key)[0]).toBe(headKey());
    expect(units).toHaveLength(3);
    // Were the page to survive, the failure still reaches the user (KI-36).
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));
  });

  // An in-app navigation unmounts the provider but the page lives on, so the
  // queue can be drained properly: after the unit in flight, one unit at a
  // time, in order, each its own history entry — not one batch racing it.
  it("on an in-app navigation, waits for the unit in flight, then sends the rest one at a time in order", async () => {
    const answers: ((v: unknown) => void)[] = [];
    const { view, settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock.mockImplementation(() => new Promise((res) => answers.push(res)));

    view.unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripUnitsMock).not.toHaveBeenCalled();
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1); // only the head, still in flight

    await act(async () => { settleHead(confirmedOutcome()); });
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(2));
    expect(sendTripCommandMock).toHaveBeenLastCalledWith(addDayCommand("d-b"), { idempotencyKey: expect.any(String) });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(2); // d-c waits for d-b's answer

    await act(async () => { answers[0]!(confirmedOutcome()); });
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(3));
    expect(sendTripCommandMock).toHaveBeenLastCalledWith(addDayCommand("d-c"), { idempotencyKey: expect.any(String) });
    await act(async () => { answers[1]!(confirmedOutcome()); });
    expect(sendTripUnitsMock).not.toHaveBeenCalled();
  });

  // KI-5 window 6: the tab closes while that drain is still running. The
  // provider took its `pagehide` listener with it, and the drain's sends are
  // ordinary fetches, so the unit on the wire could be cancelled and the ones
  // behind it were never sent. The drain now flushes what it still holds, as
  // the provider would have: one keepalive batch, the unit on the wire first,
  // under the key it was sent with (ADR-066).
  it("on pagehide during an in-app drain, sends what the drain still holds as one keepalive batch, by key", async () => {
    let answerFlush: (v: unknown) => void = () => {};
    sendTripUnitsMock.mockImplementationOnce(() => new Promise((res) => { answerFlush = res; }));
    const { view, settleHead } = await queueBehindAnInFlightHead();
    view.unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    window.dispatchEvent(new Event("pagehide"));

    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
    const [tripId, units, options] = sendTripUnitsMock.mock.calls[0]!;
    expect(tripId).toBe("x");
    expect(options).toEqual({ keepalive: true });
    expect(units.map((u: { commands: unknown[] }) => u.commands)).toEqual([
      [addDayCommand("d-a")],
      [addDayCommand("d-b")],
      [addDayCommand("d-c")],
    ]);
    expect(units[0].key).toBe(headKey());
    // The drain is module-level and outlives this test: let it end, so the
    // next test's drain of the same trip is not queued behind it.
    await act(async () => { settleHead(confirmedOutcome()); });
    await act(async () => { answerFlush(confirmedOutcome()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
  });

  it("on pagehide part-way through an in-app drain, flushes from the unit on the wire, and the drain does not send a flushed unit again", async () => {
    let answerFlush: (v: unknown) => void = () => {};
    sendTripUnitsMock.mockImplementationOnce(() => new Promise((res) => { answerFlush = res; }));
    const answers: ((v: unknown) => void)[] = [];
    const { view, settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock.mockImplementation(() => new Promise((res) => answers.push(res)));
    view.unmount();
    await act(async () => { settleHead(confirmedOutcome()); });
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(2)); // d-b on the wire
    const onWireKey = (sendTripCommandMock.mock.calls[1]![1] as { idempotencyKey: string }).idempotencyKey;

    window.dispatchEvent(new Event("pagehide"));

    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
    const [, units, options] = sendTripUnitsMock.mock.calls[0]!;
    expect(options).toEqual({ keepalive: true });
    expect(units.map((u: { commands: unknown[] }) => u.commands)).toEqual([[addDayCommand("d-b")], [addDayCommand("d-c")]]);
    expect(units[0].key).toBe(onWireKey);
    // The page survived (the back/forward cache). d-b answers; d-c is the
    // flush's now, so the drain waits for the batch, which applied it.
    await act(async () => { answers[0]!(confirmedOutcome()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(2);
    await act(async () => { answerFlush(confirmedOutcome()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(2);
  });

  it("sends what a refused pagehide batch held one unit at a time, if the page survives the drain's flush", async () => {
    sendTripUnitsMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 409, message: "Someone else changed this trip. Retry.", code: "concurrency-conflict" },
    });
    const { view, settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock.mockResolvedValue(confirmedOutcome());
    view.unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    window.dispatchEvent(new Event("pagehide"));

    await act(async () => { settleHead(confirmedOutcome()); });

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(3));
    expect(sendTripCommandMock.mock.calls.slice(1).map(([c]) => c)).toEqual([addDayCommand("d-b"), addDayCommand("d-c")]);
  });

  // PR 568 review: a lone unit in flight, with nothing queued behind it, was
  // not handed to the drain at all, so the tab closing before it answered
  // flushed nothing.
  it("on pagehide after an in-app navigation with one unit in flight and nothing behind it, flushes that unit by key", async () => {
    let settleHead: (v: unknown) => void = () => {};
    let answerFlush: (v: unknown) => void = () => {};
    sendTripCommandMock.mockImplementationOnce(() => new Promise((res) => { settleHead = res; }));
    sendTripUnitsMock.mockImplementationOnce(() => new Promise((res) => { answerFlush = res; }));
    const view = render(
      <TripProvider tripId="x">
        <FlushProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    window.dispatchEvent(new Event("pagehide"));

    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
    const [, units, options] = sendTripUnitsMock.mock.calls[0]!;
    expect(options).toEqual({ keepalive: true });
    expect(units.map((u: { commands: unknown[] }) => u.commands)).toEqual([[addDayCommand("d-a")]]);
    expect(units[0].key).toBe(headKey());
    // The page survived: the head answers, nothing is sent a second time, and
    // the drain ends so the next test's drain of this trip is not behind it.
    await act(async () => { settleHead(confirmedOutcome()); });
    await act(async () => { answerFlush(confirmedOutcome()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
  });

  it("a finished drain flushes nothing on a later pagehide", async () => {
    const { view, settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock.mockResolvedValue(confirmedOutcome());
    view.unmount();
    await act(async () => { settleHead(confirmedOutcome()); });
    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(3));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    window.dispatchEvent(new Event("pagehide"));

    expect(sendTripUnitsMock).not.toHaveBeenCalled();
  });

  it("on an in-app navigation, a unit the server refuses does not stop the ones behind it", async () => {
    const { view, settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock
      .mockResolvedValueOnce({ ok: false, error: { status: 400, message: "No such day.", code: "day-not-found" } })
      .mockResolvedValue(confirmedOutcome());

    view.unmount();
    await act(async () => { settleHead(confirmedOutcome()); });

    await waitFor(() => expect(sendTripCommandMock).toHaveBeenCalledTimes(3));
    expect(sendTripCommandMock.mock.calls.slice(1).map(([c]) => c)).toEqual([
      addDayCommand("d-b"),
      addDayCommand("d-c"),
    ]);
  });

  it("on an in-app navigation, does not send a queue whose head the server already refused", async () => {
    sendTripCommandMock.mockResolvedValue(rejection);
    const view = render(
      <TripProvider tripId="x">
        <FlushProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));
    fireEvent.click(screen.getByRole("button", { name: "add-b" }));
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("2"));

    view.unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
    expect(sendTripUnitsMock).not.toHaveBeenCalled();
  });

  it("never lets the sender send a flushed unit as well", async () => {
    let answerFlush: (v: unknown) => void = () => {};
    sendTripUnitsMock.mockImplementationOnce(() => new Promise((res) => { answerFlush = res; }));
    const { settleHead } = await queueBehindAnInFlightHead();
    act(() => { window.dispatchEvent(new Event("pagehide")); });

    // The page survived (the back/forward cache). The head confirms, and the
    // units behind it belong to the flush now, so the sender waits for it.
    sendTripCommandMock.mockResolvedValue(confirmedOutcome());
    await act(async () => { settleHead(confirmedOutcome()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);

    await act(async () => { answerFlush(confirmedOutcome()); });
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("0"));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(1);
  });

  it("hands a refused flush back to the sender, which sends it unit by unit", async () => {
    sendTripUnitsMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 409, message: "Someone else changed this trip. Retry.", code: "concurrency-conflict" },
    });
    const { settleHead } = await queueBehindAnInFlightHead();
    sendTripCommandMock.mockResolvedValue(confirmedOutcome());
    act(() => { window.dispatchEvent(new Event("pagehide")); });

    await act(async () => { settleHead(confirmedOutcome()); });
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("0"));
    expect(sendTripCommandMock).toHaveBeenCalledTimes(3);
  });

  // PR #345's review. The cancelled fetch's failure has been rendered before
  // `pagehide` this time. It refused nothing, and the flush resends the head
  // under its key, so the queue must not be held back by it.
  it("on pagehide, still flushes a queue whose head failed with no answer from the server", async () => {
    sendTripUnitsMock.mockReturnValue(new Promise(() => {}));
    const { settleHead } = await queueBehindAnInFlightHead();
    await act(async () => { settleHead({ ok: false, error: { status: 0, message: "Failed to fetch" } }); });
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));

    act(() => { window.dispatchEvent(new Event("pagehide")); });

    expect(sendTripUnitsMock).toHaveBeenCalledTimes(1);
    const [, units] = sendTripUnitsMock.mock.calls[0]!;
    expect(units.map((u: { key: string }) => u.key)[0]).toBe(headKey());
    expect(units).toHaveLength(3);
  });

  it("does not send a queue whose head the server refused: leaving is not a retry", async () => {
    sendTripCommandMock.mockResolvedValue(rejection);
    render(
      <TripProvider tripId="x">
        <FlushProbe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("dayCount").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "add-a" }));
    await waitFor(() => expect(screen.getByTestId("failedAt").textContent).not.toBe("none"));
    fireEvent.click(screen.getByRole("button", { name: "add-b" }));
    await waitFor(() => expect(screen.getByTestId("unsent").textContent).toBe("2"));

    act(() => { window.dispatchEvent(new Event("pagehide")); });

    expect(sendTripUnitsMock).not.toHaveBeenCalled();
  });
});

// M69 part 8: a trip that has loaded is filled onto the device when it is in the
// window (D3). The window and the filling are `warmTrip`'s; this is that the
// provider asks, once it is ready, and not before and not with no signal.
describe("TripProvider fills the device copy", () => {
  const underway = () =>
    tripDetailFixture({
      tripId: "x",
      days: [{ dayId: "d1", activityIds: [], date: "2027-06-11", costSubtotal: 0 }],
    });
  // Attached as well as handed to the warm, as the app shell's is: the warm stops writing to a copy that is no longer the attached one.
  const copy = () => {
    const store = {
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      tripIds: vi.fn(async () => []),
      keys: vi.fn(async () => []),
      dropTrip: vi.fn(async () => undefined),
      dropUnder: vi.fn(async () => undefined),
    };
    attachDeviceStore(store);
    return store;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-06-11T12:00:00Z"));
    clearQueryCache();
    // `send` is not mocked here, so the notebook and globals reads warm makes
    // reach this, and a 500 is an answer the cache never stores.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  });
  afterEach(() => {
    attachDeviceStore(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps a trip in the window once the board has loaded", async () => {
    const store = copy();
    deviceStoreMock.mockResolvedValue(store);
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: underway() });
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await waitFor(() => expect(store.write).toHaveBeenCalledWith(tripKeys.detail("x"), expect.objectContaining({ tripId: "x" })));
    expect(deviceStoreMock).toHaveBeenCalled();
    expect(store.dropTrip).not.toHaveBeenCalled();
  });

  it("drops the copy of a trip outside the window instead", async () => {
    const store = copy();
    deviceStoreMock.mockResolvedValue(store);
    // The window is judged in the trip's zone, so the globals must have been read.
    const { globals } = seedFrom(tripFirstDataFixture());
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).endsWith("/globals") ? Response.json({ globals }) : new Response("", { status: 500 }))));
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await waitFor(() => expect(store.dropTrip).toHaveBeenCalledWith("x"));
    expect(store.write).not.toHaveBeenCalled();
  });

  it("waits for the board to load before it looks at the device", async () => {
    fetchTripDetailMock.mockReturnValue(new Promise(() => undefined));
    render(
      <TripProvider tripId="x">
        <Probe />
      </TripProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(deviceStoreMock).not.toHaveBeenCalled();
  });

  it("does nothing while the browser has no signal, and fills the copy when the signal returns", async () => {
    const onLine = (value: boolean) => {
      Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
      window.dispatchEvent(new Event(value ? "online" : "offline"));
    };
    const store = copy();
    deviceStoreMock.mockResolvedValue(store);
    fetchTripDetailMock.mockResolvedValue({ ok: true, value: underway() });
    onLine(false);
    try {
      render(
        <TripProvider tripId="x">
          <Probe />
        </TripProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("trip").textContent).toBe("Rome 2027"));
      expect(deviceStoreMock).not.toHaveBeenCalled();
      act(() => onLine(true));
      // The warm's own ask for the copy: the trip's read writes to it without the warm too.
      await waitFor(() => expect(deviceStoreMock).toHaveBeenCalled());
      await waitFor(() => expect(store.write).toHaveBeenCalledWith(tripKeys.detail("x"), expect.objectContaining({ tripId: "x" })));
    } finally {
      onLine(true);
    }
  });
});

// M69 part 9: the offline router draws the board with `initial={null}`, since the server's first
// reads are not there. The provider then reads for itself, through the cache, and with no network
// that answers from the device copy: this is what holds the board to that.
describe("TripProvider with no first data and no signal", () => {
  // A real id: the device copy re-parses what it kept with the contract's schemas.
  const DEVICE_TRIP = "11111111-1111-4111-8111-111111111111";
  const networkDown = () => Promise.resolve({ ok: false as const, error: { status: 0, message: "Network error" } });

  beforeEach(async () => {
    clearQueryCache();
    const store = await openDeviceStore("acct-a", memoryAdapter(), () => Date.now());
    await store.write(tripKeys.detail(DEVICE_TRIP), tripDetailFixture({ tripId: DEVICE_TRIP, name: "Saved on the device" }));
    await store.write(tripKeys.history(DEVICE_TRIP), historyFixture(DEVICE_TRIP));
    await store.write(tripKeys.access(DEVICE_TRIP), { ...accessAs("owner").value, tripId: DEVICE_TRIP });
    attachDeviceStore(store);
    fetchTripDetailMock.mockImplementation(networkDown);
    fetchTripHistoryMock.mockImplementation(networkDown);
    fetchTripAccessMock.mockImplementation(networkDown);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  });
  afterEach(() => {
    attachDeviceStore(null);
    vi.unstubAllGlobals();
  });

  it("is the board the device kept, not an error", async () => {
    render(
      <TripProvider tripId={DEVICE_TRIP} initial={null}>
        <Probe />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("trip").textContent).toBe("Saved on the device"));
    expect(screen.getByTestId("error").textContent).toBe("none");
  });
});
