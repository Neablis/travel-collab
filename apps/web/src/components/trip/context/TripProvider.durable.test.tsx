import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse, type JsonBodyType } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { historyFixture, tripDetailFixture } from "@tc/factories";
import { makeTripHandlers } from "@/mocks/handlers";
import { clearSendFailures, getSendFailures, replayOutbox } from "@/lib/net";
import * as device from "@/lib/offline/device";
import { attachAccount, deviceStore, detachAccount } from "@/lib/offline/device";
import { outbox } from "@/lib/offline/outbox";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { SaveLightMark, SaveLightProvider } from "@/components/SaveLight";
import { resetQueueDrains } from "./queueDrain";
import { TripProvider, useTrip } from "./TripProvider";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// ADR-100 decision 1, with the real client, outbox and provider against mock routes: what is on the
// device while a board edit is on its way, and what is sent when its page can no longer send it.

const detail = tripDetailFixture({ name: "Kept", members: [{ userId: "dev-alice", role: "owner" }] });
const tripId = detail.tripId;
const outcome = { detail, history: historyFixture(tripId) };

/** Every write that reached the server: which route, and the unit keys it carried. */
let writes: { route: "one" | "batch"; keys: string[] }[] = [];
/** Set while the batch route is to fail. */
let batchDown = false;
/** What the next single-command send gets. */
let single: () => Response | Promise<Response>;

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "bypass" }));
afterAll(() => server.close());

let adapter = memoryAdapter();
/** The days the kept units add, in the order the outbox would send them. */
const keptOrder = async () => {
  const rows = await Promise.all((await keptUnits()).map((key) => adapter.get(key)));
  return rows
    .map((row) => row!.value as { seq: number; request: { body: string } })
    .sort((a, b) => a.seq - b.seq)
    .map((e) => (JSON.parse(e.request.body) as { units: { commands: { dayId: string }[] }[] }).units[0]!.commands[0]!.dayId);
};
const keptUnits = async () => (await adapter.keys()).filter((key) => key.startsWith("outbox:unit:"));

beforeEach(async () => {
  writes = [];
  days = [];
  batchDown = false;
  single = () => HttpResponse.json(outcome as unknown as JsonBodyType);
  server.use(
    http.get("/api/auth/session", () => HttpResponse.json({ user: { id: "acct" } })),
    http.get("/api/trips/:tripId/events", () => HttpResponse.error()),
    http.get("/api/trips/:tripId/suggestions", () => HttpResponse.error()),
    http.post("/api/trips/:tripId/commands", ({ request }) => {
      writes.push({ route: "one", keys: [request.headers.get("idempotency-key")!] });
      return single();
    }),
    http.post("/api/trips/:tripId/commands/batch", async ({ request }) => {
      const body = (await request.json()) as { units: { key: string }[] };
      writes.push({ route: "batch", keys: body.units.map((u) => u.key) });
      if (batchDown) return HttpResponse.json({ error: "down" }, { status: 500 });
      return HttpResponse.json(outcome as unknown as JsonBodyType);
    }),
    ...makeTripHandlers(detail),
  );
  adapter = memoryAdapter();
  attachAccount("acct", (key) => openDeviceStore(key, adapter));
  await deviceStore();
  await outbox.hydrate();
});

afterEach(async () => {
  cleanup();
  resetQueueDrains();
  clearSendFailures();
  clearQueryCache();
  detachAccount();
  await outbox.hydrate();
  server.resetHandlers();
  vi.restoreAllMocks();
});

/** The days added, in the order they were asked for. */
let days: string[] = [];

function Probe() {
  const { trip, dispatch, draft, boardMode, sync } = useTrip();
  if (!trip) return null;
  return (
    <>
      <output>{`${boardMode} ${draft?.count ?? 0}`}</output>
      <button onClick={sync.retry}>retry</button>
      <button onClick={() => draft?.discard()}>discard</button>
      <button
        onClick={() => {
          const dayId = crypto.randomUUID();
          days.push(dayId);
          void dispatch({ type: "AddDay", tripId, dayId } as never);
        }}
      >
        add
      </button>
    </>
  );
}

async function board() {
  const view = render(
    <TripProvider tripId={tripId}>
      <Probe />
    </TripProvider>,
  );
  await screen.findByRole("button", { name: "add" });
  return view;
}
const add = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "add" })));

/** A send the test answers itself. */
function held() {
  let answer!: (res: Response) => void;
  single = () => new Promise<Response>((resolve) => (answer = resolve));
  return (res: Response) => act(async () => answer(res));
}

/** The board is live, then turns out to be a suggester's at the next access read. */
function demoteLater() {
  // Unreadable at first, so the board is live (W21); read again when a replayed unit lands. Only the
  // access read is the suggester's: the command routes stay this file's.
  const access = makeTripHandlers(detail, { myRole: "suggester" }).filter((h) => String(h.info.header).endsWith("/access"));
  server.use(...access);
  server.use(http.get("/api/trips/:tripId/access", () => HttpResponse.error(), { once: true }));
}
/** A unit an earlier page left lands, which has the board read its trip and role again. */
async function leaveBehindAndLand() {
  await outbox.enqueue(
    `unit:${tripId}:other`,
    { path: `/api/trips/${tripId}/commands/batch`, method: "POST", headers: {}, body: JSON.stringify({ units: [{ key: "other", commands: [] }] }) },
    { account: "acct", family: "units", scope: tripKeys.all(tripId) },
  );
  act(() => void window.dispatchEvent(new Event("online")));
}

describe("a board edit on its way", () => {
  it.each([
    ["confirms", () => HttpResponse.json(outcome as unknown as JsonBodyType)],
    ["refuses", () => HttpResponse.json({ error: "Not a member of this trip.", code: "forbidden" }, { status: 403 })],
  ])("is on the device until the server %s it", async (_name, reply) => {
    const answer = held();
    await board();
    await add();
    await waitFor(async () => expect(await keptUnits()).toHaveLength(1));
    await waitFor(() => expect(writes).toHaveLength(1));
    await answer(reply());
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
  });

  it("stays when no answer comes, and is sent once through the batch route when the board has gone", async () => {
    single = () => HttpResponse.error();
    const view = await board();
    await add();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(await keptUnits()).toHaveLength(1);
    view.unmount();
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
    expect(writes).toEqual([writes[0], { route: "batch", keys: writes[0]!.keys }]);
  });

  it("is never kept when it is a suggester's draft", async () => {
    server.use(...makeTripHandlers(detail, { myRole: "suggester" }));
    await board();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("suggest 0"));
    await add();
    // The witness: the edit is in the draft, so it had its chance to be kept.
    expect(screen.getByRole("status").textContent).toBe("suggest 1");
    await expect(waitFor(async () => expect(await keptUnits()).not.toEqual([]), { timeout: 200 })).rejects.toThrow();
  });

  it("is not overtaken by the ones behind it when the board is left and it gets no answer", async () => {
    const answer = held();
    const view = await board();
    await add();
    await add();
    await waitFor(async () => expect(await keptUnits()).toHaveLength(2));
    await waitFor(() => expect(writes).toHaveLength(1));
    view.unmount();
    single = () => HttpResponse.error();
    await answer(HttpResponse.error());
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
    // The drain sent nothing of its own: both went by the replay, oldest first.
    const [first, ...replayed] = writes;
    expect(replayed.map((w) => w.route)).toEqual(["batch", "batch"]);
    expect(replayed[0]!.keys).toEqual(first!.keys);
  });

  it("waits for a unit an earlier page left behind, which goes first", async () => {
    await outbox.enqueue(
      `unit:${tripId}:old`,
      { path: `/api/trips/${tripId}/commands/batch`, method: "POST", headers: {}, body: JSON.stringify({ units: [{ key: "old", commands: [] }] }) },
      { account: "acct", family: "units", group: `unit:${tripId}:` },
    );
    await board();
    await add();
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[0]).toEqual({ route: "batch", keys: ["old"] });
  });

  const leftBehind = () =>
    outbox.enqueue(
      `unit:${tripId}:old`,
      { path: `/api/trips/${tripId}/commands/batch`, method: "POST", headers: {}, body: JSON.stringify({ units: [{ key: "old", commands: [] }] }) },
      { account: "acct", family: "units", group: `unit:${tripId}:` },
    );
  /** The sender has had its chance to send. */
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

  it("sends nothing past one left behind that the server has not answered, even as the page goes", async () => {
    batchDown = true;
    await leftBehind();
    await board();
    await add();
    await waitFor(() => expect(writes).not.toEqual([]));
    await settle();
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await settle();
    expect(writes.filter((w) => w.route === "one" || !w.keys.includes("old"))).toEqual([]);
    // The server is back: the old one first, then the new one.
    batchDown = false;
    writes = [];
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[0]).toEqual({ route: "batch", keys: ["old"] });
  });

  it("is not sent past one left behind when the board is left while it waits", async () => {
    batchDown = true;
    await leftBehind();
    const view = await board();
    await add();
    await waitFor(() => expect(writes).not.toEqual([]));
    await settle();
    view.unmount();
    await settle();
    expect(writes.filter((w) => w.route === "one" || !w.keys.includes("old"))).toEqual([]);
  });

  it("takes the ones behind it off the device when the server refuses it, and a retry keeps them in order", async () => {
    const answer = held();
    await board();
    await add();
    await add();
    await add();
    await waitFor(async () => expect(await keptUnits()).toHaveLength(3));
    await waitFor(() => expect(writes).toHaveLength(1));
    await answer(HttpResponse.json({ error: "Not a member of this trip.", code: "forbidden" }, { status: 403 }));
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
    // A further edit on the stuck board is not kept either: it sits behind the refused one.
    await add();
    await settle();
    expect(await keptUnits()).toEqual([]);
    held();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "retry" })));
    await waitFor(async () => expect(await keptUnits()).toHaveLength(4));
    expect(await keptOrder()).toEqual(days);
  });

  describe("refused while the board is up", () => {
    const lost = async () => {
      const rows = await Promise.all((await adapter.keys()).filter((key) => key.startsWith("lost:")).map((key) => adapter.get(key)));
      return rows.map((row) => (row!.value as { message: string }).message);
    };
    const refuse = () => HttpResponse.json({ error: "Not a member of this trip.", code: "forbidden" }, { status: 403 });
    /** A page opened again, or another screen: nothing in memory, the outbox read off the device. */
    const said = async () => {
      await act(async () => replayOutbox());
      return getSendFailures().map((f) => f.message);
    };

    // KI-2026-12-24: held in memory only, a reload lost it with nothing said.
    it("is recorded on the device with what waits behind it, and said once by the board", async () => {
      single = refuse;
      await board();
      await add();
      await waitFor(async () => expect(await lost()).toEqual(["“Added Day 1” was not saved: Not a member of this trip."]));
      await add();
      await add();
      await waitFor(async () => expect(await lost()).toEqual(["“Added Day 1” was not saved (nor the 2 edits made after it): Not a member of this trip."]));
      // The board is saying it, with its Retry: the light does not list it a second time.
      expect(await said()).toEqual([]);
    });

    it("is said by the light once the board has gone", async () => {
      single = refuse;
      const view = await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      view.unmount();
      await waitFor(() => expect(getSendFailures().map((f) => f.message)).toEqual(["“Added Day 1” was not saved: Not a member of this trip."]));
    });

    it("is said when the refusal comes after the board has gone", async () => {
      const answer = held();
      const view = await board();
      await add();
      await waitFor(() => expect(writes).toHaveLength(1));
      view.unmount();
      await answer(refuse());
      await waitFor(() => expect(getSendFailures().map((f) => f.message)).toEqual(["“Added Day 1” was not saved: Not a member of this trip."]));
    });

    it("is said for each edit the server refuses after the board has gone, and leaves a new board's own to it", async () => {
      const first = held();
      const view = await board();
      await add();
      await add();
      await waitFor(() => expect(writes).toHaveLength(1));
      view.unmount();
      const second = held();
      await first(HttpResponse.json(outcome as unknown as JsonBodyType));
      await waitFor(() => expect(writes).toHaveLength(2));
      single = refuse;
      await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      await second(refuse());
      await waitFor(() => expect(getSendFailures()).toHaveLength(1));
      await settle();
      expect(await lost()).toHaveLength(2);
      expect(getSendFailures()).toHaveLength(1);
    });

    it("is not said while a Retry waits on the device, and goes when the outbox lands it", async () => {
      single = refuse;
      const view = await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      single = () => HttpResponse.error();
      batchDown = true;
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "retry" })));
      await waitFor(() => expect(writes).toHaveLength(2));
      view.unmount();
      await waitFor(() => expect(writes.length).toBeGreaterThan(2));
      await settle();
      expect(await lost()).toHaveLength(1);
      expect(getSendFailures().filter((f) => f.message.includes("Not a member"))).toEqual([]);
      batchDown = false;
      await act(async () => replayOutbox());
      await waitFor(async () => expect(await lost()).toEqual([]));
      expect(getSendFailures()).toEqual([]);
    });

    it("is recorded once the account is known, when it was refused before", async () => {
      detachAccount();
      single = refuse;
      await board();
      await add();
      await waitFor(() => expect(writes).toHaveLength(1));
      await settle();
      expect(await lost()).toEqual([]);
      await act(async () => attachAccount("acct", (key) => openDeviceStore(key, adapter)));
      await waitFor(async () => expect(await lost()).toHaveLength(1));
    });

    it("stays while a Retry the device could not keep has no answer, and goes once it lands", async () => {
      single = refuse;
      await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      const put = adapter.put;
      adapter.put = async (entry, account) => (entry.key.startsWith("outbox:") ? false : put(entry, account));
      const answer = held();
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "retry" })));
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(await keptUnits()).toEqual([]);
      expect(await lost()).toHaveLength(1);
      await answer(HttpResponse.json(outcome as unknown as JsonBodyType));
      await waitFor(async () => expect(await lost()).toEqual([]));
    });

    it("goes when the edit is thrown away, a draft by then", async () => {
      demoteLater();
      single = refuse;
      const view = await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      await leaveBehindAndLand();
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("suggest 1"));
      await add();
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "discard" })));
      view.unmount();
      expect(await said()).toEqual([]);
      expect(await lost()).toEqual([]);
    });

    it("is forgotten when Retry sends it", async () => {
      single = refuse;
      const view = await board();
      await add();
      await waitFor(async () => expect(await lost()).toHaveLength(1));
      single = () => HttpResponse.json(outcome as unknown as JsonBodyType);
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "retry" })));
      await waitFor(() => expect(writes).toHaveLength(2));
      await waitFor(async () => expect(await lost()).toEqual([]));
      view.unmount();
      expect(await said()).toEqual([]);
    });
  });

  it("keeps an edit made before the copy attached, ahead of the ones made after", async () => {
    detachAccount();
    held();
    await board();
    await add();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    await act(async () => attachAccount("acct", async (key) => (await gate, openDeviceStore(key, adapter))));
    await add();
    await act(async () => open());
    await waitFor(async () => expect(await keptUnits()).toHaveLength(2));
    await settle();
    expect(await keptOrder()).toEqual(days);
  });

  it("keeps an edit made before the copy attached once it has", async () => {
    detachAccount();
    held();
    await board();
    await add();
    await settle();
    expect(await keptUnits()).toEqual([]);
    await act(async () => attachAccount("acct", (key) => openDeviceStore(key, adapter)));
    await waitFor(async () => expect(await keptUnits()).toHaveLength(1));
  });

  it("never keeps one account's edit under another's", async () => {
    held();
    await board();
    await act(async () => detachAccount());
    await add();
    await act(async () => attachAccount("other", (key) => openDeviceStore(key, adapter)));
    await settle();
    expect(await keptUnits()).toEqual([]);
  });

  it("drops what was kept when the role turns out to be a suggester's", async () => {
    demoteLater();
    held();
    await board();
    await add();
    await waitFor(async () => expect(await keptUnits()).toHaveLength(1));
    await leaveBehindAndLand();
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
  });

  /** The board under the save light, which is where a person reads and presses. */
  async function lit() {
    const view = render(
      <SaveLightProvider>
        <SaveLightMark />
        <TripProvider tripId={tripId}>
          <Probe />
        </TripProvider>
      </SaveLightProvider>,
    );
    await screen.findByRole("button", { name: "add" });
    return view;
  }
  const press = async (name: RegExp) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => void fireEvent.click(button));
  };
  const light = () => screen.getAllByRole("status").map((el) => el.getAttribute("aria-label")).find(Boolean)!;
  /** The batch route answers 500 to the unit left behind, every time, and takes anything else. */
  const poisoned = () =>
    server.use(
      http.post("/api/trips/:tripId/commands/batch", async ({ request }) => {
        const keys = ((await request.json()) as { units: { key: string }[] }).units.map((u) => u.key);
        writes.push({ route: "batch", keys });
        if (keys.includes("old")) return HttpResponse.json({ error: "down" }, { status: 500 });
        return HttpResponse.json(outcome as unknown as JsonBodyType);
      }),
    );

  it("says a kept unit the server keeps failing is not saved, and lets it be discarded so later edits save", async () => {
    poisoned();
    await leftBehind();
    await lit();
    await add();
    await screen.findByRole("button", { name: /^Retry saving/ });
    expect(light()).toMatch(/Couldn't save/);
    const tries = writes.length;
    await press(/^Retry saving/);
    await waitFor(() => expect(writes.length).toBeGreaterThan(tries));
    await press(/^Discard 1 unsent change$/);
    await press(/^Discard$/);
    await waitFor(() => expect(writes.filter((w) => !w.keys.includes("old"))).toHaveLength(1));
    await waitFor(async () => expect(await keptUnits()).toEqual([]));
    await waitFor(() => expect(light()).toBe("All changes saved"));
  });

  /** An edit left behind that has been retried once and faulted again: the mark now offers to discard it. */
  const faultedTwice = async () => {
    poisoned();
    await leftBehind();
    await lit();
    await add();
    await screen.findByRole("button", { name: /^Retry saving/ });
    const tries = writes.length;
    await press(/^Retry saving/);
    await waitFor(() => expect(writes.length).toBeGreaterThan(tries));
    await screen.findByRole("button", { name: /^Discard 1 unsent change$/ });
  };

  it("asks before the second press of the red mark discards an edit, and keeping it leaves Retry", async () => {
    await faultedTwice();
    await press(/^Discard 1 unsent change$/);
    await settle();
    expect(await keptUnits()).toHaveLength(2);
    expect(screen.getByRole("dialog", { name: "Discard this unsent change?" }).textContent).toContain("“An edit” has not been saved");
    await press(/^Keep it$/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await keptUnits()).toHaveLength(2);
    expect(screen.getByRole("button", { name: /^Retry saving/ })).toBeTruthy();
    // Back up, so nothing is still on its way when the test ends.
    server.use(http.post("/api/trips/:tripId/commands/batch", () => HttpResponse.json(outcome as unknown as JsonBodyType)));
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(light()).toBe("All changes saved"));
  });

  it("still offers the discard while the board's own send is failing", async () => {
    poisoned();
    await leftBehind();
    vi.spyOn(adapter, "put").mockImplementation(async (entry) => !entry.key.startsWith("outbox:unit:"));
    await lit();
    await add();
    await screen.findByRole("button", { name: /^Retry saving 2 changes$/ });
    const tries = writes.length;
    await press(/^Retry saving/);
    await waitFor(() => expect(writes.length).toBeGreaterThan(tries));
    await press(/^Discard 1 unsent change$/);
    expect(screen.getByRole("dialog", { name: "Discard this unsent change?" })).toBeTruthy();
  });

  it("sends an edit it could not keep, retried and then left while the older ones are asked for", async () => {
    single = () => HttpResponse.error();
    const view = await board();
    vi.spyOn(adapter, "put").mockImplementation(async (entry) => !entry.key.startsWith("outbox:unit:"));
    await add();
    await settle();
    expect(writes).toHaveLength(1);
    single = () => HttpResponse.json(outcome as unknown as JsonBodyType);
    act(() => void fireEvent.click(screen.getByRole("button", { name: "retry" })));
    view.unmount();
    await waitFor(() => expect(writes).toHaveLength(2));
  });

  it("does not read as Saving while an edit waits behind one that got no answer", async () => {
    server.use(http.post("/api/trips/:tripId/commands/batch", () => HttpResponse.error()));
    await leftBehind();
    await lit();
    await add();
    await settle();
    expect(light()).toBe("Saved on this device");
    // Back up, so nothing is still on its way when the test ends.
    server.use(http.post("/api/trips/:tripId/commands/batch", () => HttpResponse.json(outcome as unknown as JsonBodyType)));
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(light()).toBe("All changes saved"));
  });

  /** The page a reload draws before the session has answered: a unit is on the device, and nothing is attached. */
  const beforeSession = async () => {
    await leftBehind();
    detachAccount();
    vi.spyOn(device, "browserCopy").mockReturnValue(adapter);
  };

  it("sends one left behind ahead of an edit made before the session answers", async () => {
    await beforeSession();
    await board();
    await add();
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[0]).toEqual({ route: "batch", keys: ["old"] });
  });

  it("sends nothing past one left behind while the session cannot be read, even as the page goes", async () => {
    server.use(http.get("/api/auth/session", () => HttpResponse.error()));
    await beforeSession();
    await lit();
    await add();
    await screen.findByRole("button", { name: /^Retry saving/ });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await settle();
    expect(writes).toEqual([]);
  });

  it("sends an edit the device could not keep when the board is left while the older ones are being asked for", async () => {
    let answer!: (res: Response) => void;
    server.use(
      http.post("/api/trips/:tripId/commands/batch", async () => new Promise<Response>((resolve) => (answer = resolve)), { once: true }),
    );
    await leftBehind();
    const view = await board();
    vi.spyOn(adapter, "put").mockImplementation(async (entry) => !entry.key.startsWith("outbox:unit:"));
    await add();
    await waitFor(() => expect(answer).toBeDefined());
    view.unmount();
    await act(async () => answer(HttpResponse.json({ error: "down" }, { status: 500 })));
    await waitFor(() => expect(writes.filter((w) => w.route === "one")).toHaveLength(1));
  });
});
