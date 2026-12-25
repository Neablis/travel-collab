import { afterEach, describe, expect, it, vi } from "vitest";
import { countUnsentChanges, createOutbox, unitKey, type Delivery, type OutboxEntry, type QueuedRequest } from "@/lib/offline/outbox";
import { memoryAdapter } from "@/lib/offline/store";

const request = (body: string, path = "/api/p"): QueuedRequest => ({ path, method: "PATCH", headers: {}, body });
const sent = (): Delivery => ({ kind: "sent", body: null });
const extra = {};

function outboxOver(adapter = memoryAdapter()) {
  return { adapter, box: createOutbox(async () => adapter) };
}

afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
});

describe("countUnsentChanges", () => {
  // Sign-out wipes refused words waiting on a choice, and refused changes not yet read, as it does the queue.
  it("counts what was refused and kept, beside what is queued", async () => {
    const keys = async () => ["outbox:a", "conflict:b", "lost:c", "trip:1:detail"];
    expect(await countUnsentChanges({ keys })).toBe(3);
  });
});

describe("enqueue: one entry a key", () => {
  it("replaces the older write with the newer under one key, keeping its place and the merge's say", async () => {
    const { box } = outboxOver();
    await box.enqueue("page:a", request("a1"), extra);
    await box.enqueue("page:b", request("b1"), extra);
    await box.enqueue("page:a", request("a2"), extra, (older, newer) => ({ ...newer, body: `${older.body}>${newer.body}` }));

    const order: string[] = [];
    await box.replay(async (entry) => (order.push(`${entry.key}=${entry.request.body}`), sent()), async () => true);
    // `a` was queued first, so it is still sent first, and it is sent once.
    expect(order).toEqual(["page:a=a1>a2", "page:b=b1"]);
  });

  it("loses neither of two writes queued under one key at the same moment", async () => {
    const { box } = outboxOver();
    const join = (older: QueuedRequest, newer: QueuedRequest) => ({ ...newer, body: `${older.body}+${newer.body}` });
    await Promise.all([box.enqueue("page:a", request("content"), extra, join), box.enqueue("page:a", request("title"), extra, join)]);
    const bodies: string[] = [];
    await box.replay(async (entry) => (bodies.push(entry.request.body), sent()), async () => true);
    expect(bodies).toEqual(["content+title"]);
  });

  it("says it could not keep a write when there is no copy to keep it in", async () => {
    const box = createOutbox(async () => null);
    expect(await box.enqueue("page:a", request("a"), extra)).toBe(false);
    expect(box.getSnapshot().pending).toEqual([]);
  });
});

describe("a queue that cannot be read", () => {
  it("is not taken for an empty one", async () => {
    const adapter = memoryAdapter();
    let broken = false;
    const box = createOutbox(async () => ({
      ...adapter,
      keys: async () => {
        if (broken) throw new DOMException("tc-device did not answer", "TimeoutError");
        return adapter.keys();
      },
    }));
    await box.enqueue("page:a", request("a1"), extra);
    await box.hydrate();
    broken = true;
    await box.hydrate();
    expect(box.getSnapshot().pending).toEqual(["page:a"]);
  });

  it("makes a unit wait, since an older one may be in it", async () => {
    const box = createOutbox(async () => ({
      ...memoryAdapter(),
      keys: async () => {
        throw new DOMException("tc-device did not answer", "TimeoutError");
      },
    }));
    expect(await box.stranded("t1", unitKey("t1", "u1"))).toBe(true);
    expect(box.isHydrated()).toBe(false);
  });
});

describe("replay", () => {
  it("sends oldest first, one at a time, and empties the queue", async () => {
    const { box } = outboxOver();
    for (const key of ["c", "a", "b"]) await box.enqueue(key, request(key), extra);
    let inFlight = 0;
    let overlapped = false;
    const order: string[] = [];
    await box.replay(async (entry) => {
      overlapped ||= inFlight++ > 0;
      await Promise.resolve();
      order.push(entry.key);
      inFlight--;
      return sent();
    }, async () => true);
    expect(order).toEqual(["c", "a", "b"]);
    expect(overlapped).toBe(false);
    expect(box.getSnapshot().pending).toEqual([]);
  });

  it("stops at the first that cannot be sent yet and keeps it and what follows", async () => {
    const { box } = outboxOver();
    for (const key of ["a", "b", "c"]) await box.enqueue(key, request(key), extra);
    const tried: string[] = [];
    await box.replay(async (entry) => (tried.push(entry.key), entry.key === "b" ? { kind: "retry" } : sent()), async () => true);
    expect(tried).toEqual(["a", "b"]);
    expect(box.getSnapshot().pending).toEqual(["b", "c"]);
  });

  it("keeps an entry whose delivery threw", async () => {
    const { box } = outboxOver();
    await box.enqueue("a", request("a"), extra);
    await box.replay(async () => Promise.reject(new Error("no signal")), async () => true);
    expect(box.getSnapshot().pending).toEqual(["a"]);
  });

  it("tells whoever waits on a key what the server answered", async () => {
    const { box } = outboxOver();
    const heard = vi.fn();
    box.onDelivered("a", heard);
    await box.enqueue("a", request("a"), extra);
    await box.replay(async () => ({ kind: "sent", body: { page: 1 } }), async () => true);
    expect(heard).toHaveBeenCalledWith({ page: 1 }, { body: "a", lineage: undefined });
  });

  it("does not remove a newer write merged into an entry while the older one was in flight", async () => {
    const { box } = outboxOver();
    await box.enqueue("a", request("first"), extra);
    let merged = false;
    const bodies: string[] = [];
    await box.replay(async (entry) => {
      bodies.push(entry.request.body);
      if (!merged) {
        merged = true;
        await box.enqueue("a", request("second"), extra);
      }
      return sent();
    }, async () => true);
    expect(bodies).toEqual(["first", "second"]);
    expect(box.getSnapshot().pending).toEqual([]);
  });
});

describe("two tabs", () => {
  it("tells the tab that did not send it that a write was delivered", async () => {
    const adapter = memoryAdapter();
    const typing = createOutbox(async () => adapter);
    const sending = createOutbox(async () => adapter);
    const heard = vi.fn();
    typing.onDelivered("a", heard);
    await typing.enqueue("a", request("words"), { lineage: "typing" });
    await sending.replay(async () => ({ kind: "sent", body: { page: 1 } }), async () => true);
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith({ page: 1 }, { body: "words", lineage: "typing" }));
  });
});

describe("a refusal is never dropped silently", () => {
  const refused: Delivery = { kind: "refused", status: 409, code: "page-changed", message: "changed" };

  it("removes a permanently refused write only once the refusal is kept", async () => {
    const { box } = outboxOver();
    await box.enqueue("a", request("mine"), extra);
    const kept: OutboxEntry[] = [];
    await box.replay(async () => refused, async (entry) => (kept.push(entry), true));
    expect(kept.map((entry) => entry.request.body)).toEqual(["mine"]);
    expect(box.getSnapshot().pending).toEqual([]);
  });

  it("leaves the write queued when the refusal could not be kept, or its keeping threw", async () => {
    const { box } = outboxOver();
    await box.enqueue("a", request("mine"), extra);
    await box.replay(async () => refused, async () => false);
    expect(box.getSnapshot().pending).toEqual(["a"]);
    await box.replay(async () => refused, async () => Promise.reject(new Error("disk full")));
    expect(box.getSnapshot().pending).toEqual(["a"]);
  });
});

describe("one tab replays", () => {
  /** Web Locks as one browser has them: a held lock refuses a second `ifAvailable` request. */
  function shareLocks() {
    let held = false;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async (_name: string, _opts: unknown, work: (lock: object | null) => Promise<void>) => {
          if (held) return work(null);
          held = true;
          try {
            await work({});
          } finally {
            held = false;
          }
        },
      },
    });
  }

  it("sends nothing from a tab that does not hold the lock", async () => {
    shareLocks();
    const adapter = memoryAdapter();
    const one = createOutbox(async () => adapter);
    const two = createOutbox(async () => adapter);
    await one.enqueue("a", request("a"), extra);
    const sentBy: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = one.replay(async () => (sentBy.push("one"), await gate, sent()), async () => true);
    await vi.waitFor(() => expect(sentBy).toEqual(["one"]));
    await two.replay(async () => (sentBy.push("two"), sent()), async () => true);
    release();
    await first;
    expect(sentBy).toEqual(["one"]);
  });
});

// PR 902 review: what the device cannot keep is not said to be saved on it.
describe("the outbox and the copy it writes to", () => {
  const request = { path: "/api/x", method: "PATCH", headers: {}, body: "{}" };

  it("keeps nothing on a copy that would not survive a reload", async () => {
    const box = createOutbox(async () => ({ ...memoryAdapter(), volatile: true }));
    expect(await box.enqueue("page:a", request, {})).toBe(false);
  });

  // Another tab claims the copy between the owner check and the write.
  it("says the write was not kept when the copy changed hands under it", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct-a");
    const taken = {
      ...adapter,
      put: async (entry: Parameters<typeof adapter.put>[0], account?: string) => {
        await adapter.setAccount("acct-b");
        return adapter.put(entry, account);
      },
    };
    expect(await createOutbox(async () => taken).enqueue("page:a", request, { account: "acct-a" })).toBe(false);
    expect(await adapter.keys()).toEqual([]);
  });
});

// ADR-100 decision 1: a board unit is kept under a key of its own while the page that made it sends it.
describe("a board unit", () => {
  const unit = (id: string) => unitKey("t", id);
  const group = { group: unitKey("t", "") };
  const replayed = async (box: ReturnType<typeof createOutbox>, outcome: (entry: OutboxEntry) => Delivery = sent) => {
    const tried: string[] = [];
    await box.replay(async (entry) => (tried.push(entry.request.body), outcome(entry)), async () => true);
    return tried;
  };

  it("is not replayed while its page holds it, nor is anything behind it in its trip", async () => {
    const { box } = outboxOver();
    await box.keep(unit("a"), request("a"), group);
    await box.enqueue(unit("b"), request("b"), group);
    await box.enqueue("page:p", request("p"), extra);
    expect(await replayed(box)).toEqual(["p"]);
    box.release(unit("a"));
    expect(await replayed(box)).toEqual(["a", "b"]);
  });

  it("is not replayed by another tab while the page that holds it is open", async () => {
    const adapter = memoryAdapter();
    const mine = createOutbox(async () => adapter, "one");
    const other = createOutbox(async () => adapter, "two");
    let open = true;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        query: async () => ({ held: open ? [{ name: "tc-page:one" }] : [] }),
        request: async (_name: string, _options: unknown, work?: (lock: unknown) => unknown) => work?.({}),
      },
    });
    await mine.keep(unit("a"), request("a"), group);
    expect(await replayed(other)).toEqual([]);
    open = false;
    expect(await replayed(other)).toEqual(["a"]);
  });

  it("holds back the rest of its trip when it has a fault of its own", async () => {
    const { box } = outboxOver();
    await box.enqueue(unit("a"), request("a"), group);
    await box.enqueue(unit("b"), request("b"), group);
    expect(await replayed(box, () => ({ kind: "retry", only: "key" }))).toEqual(["a"]);
  });

  it("is gone once dropped, though its keeping was still under way", async () => {
    const { box, adapter } = outboxOver();
    const keeping = box.keep(unit("a"), request("a"), group);
    await box.drop(unit("a"));
    await keeping;
    expect(await adapter.keys()).toEqual([]);
  });

  it("takes what its page queued behind it when it is refused, and only that", async () => {
    const { box, adapter } = outboxOver();
    await box.enqueue(unit("a"), request("a"), { ...group, owner: "gone" });
    await box.enqueue(unit("b"), request("b"), { ...group, owner: "gone" });
    await box.enqueue(unit("c"), request("c"), { ...group, owner: "later" });
    const tried = await replayed(box, (entry) => (entry.request.body === "a" ? { kind: "refused", status: 403, message: "No." } : sent()));
    expect(tried).toEqual(["a", "c"]);
    expect(await adapter.keys()).toEqual([]);
  });
});
