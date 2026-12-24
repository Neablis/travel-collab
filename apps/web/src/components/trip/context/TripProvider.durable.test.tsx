import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse, type JsonBodyType } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { historyFixture, tripDetailFixture } from "@tc/factories";
import { makeTripHandlers } from "@/mocks/handlers";
import { clearSendFailures } from "@/lib/net";
import { attachAccount, deviceStore, detachAccount } from "@/lib/offline/device";
import { outbox } from "@/lib/offline/outbox";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { clearQueryCache } from "@/lib/queryCache";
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
/** What the next single-command send gets. */
let single: () => Response | Promise<Response>;

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "bypass" }));
afterAll(() => server.close());

let adapter = memoryAdapter();
const keptUnits = async () => (await adapter.keys()).filter((key) => key.startsWith("outbox:unit:"));

beforeEach(async () => {
  writes = [];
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
});

function Probe() {
  const { trip, dispatch, draft, boardMode } = useTrip();
  if (!trip) return null;
  return (
    <>
      <output>{`${boardMode} ${draft?.count ?? 0}`}</output>
      <button onClick={() => void dispatch({ type: "AddDay", tripId, dayId: crypto.randomUUID() } as never)}>add</button>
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
});
