import { describe, expect, it } from "vitest";
import { createConflicts, type ConflictRecord } from "@/lib/offline/conflicts";
import { memoryAdapter } from "@/lib/offline/store";

const record = (key: string, mine: unknown = { content: "mine" }): ConflictRecord => ({
  key,
  kind: "changed",
  mine,
  base: "2026-12-20T10:00:00.000Z",
  message: "This page changed since you opened it.",
  at: "2026-12-20T10:05:00.000Z",
  adopted: false,
});

describe("the conflict record", () => {
  it("is kept on the device, so a fresh load finds what was typed", async () => {
    const adapter = memoryAdapter();
    expect(await createConflicts(async () => adapter).record(record("page:a"))).toBe(true);

    const reloaded = createConflicts(async () => adapter);
    expect(reloaded.getSnapshot()).toEqual([]);
    await reloaded.hydrate();
    expect(reloaded.getSnapshot()).toEqual([expect.objectContaining(record("page:a"))]);
  });

  // A second refusal was typed on their version and does not hold the first one's words.
  it("keeps an unresolved record beside a later refusal for the same page, oldest first", async () => {
    const adapter = memoryAdapter();
    const store = createConflicts(async () => adapter);
    await store.record(record("page:a", { content: "first" }));
    await store.record(record("page:a", { title: "second" }));
    expect(store.getSnapshot().map((r) => r.mine)).toEqual([{ content: "first" }, { title: "second" }]);

    const reloaded = createConflicts(async () => adapter);
    await reloaded.hydrate();
    expect(reloaded.getSnapshot().map((r) => r.mine)).toEqual([{ content: "first" }, { title: "second" }]);
  });

  it("holds the same refused words once", async () => {
    const store = createConflicts(async () => memoryAdapter());
    await store.record(record("page:a", { content: "first" }));
    await store.record(record("page:a", { content: "first" }));
    expect(store.getSnapshot()).toHaveLength(1);
  });

  it("shows at once, and says plainly when the device could not keep it", async () => {
    const store = createConflicts(async () => null);
    expect(await store.record(record("page:a"))).toBe(false);
    expect(store.getSnapshot()).toHaveLength(1);
  });

  it("goes from the device when the person chooses, not before", async () => {
    const adapter = memoryAdapter();
    const store = createConflicts(async () => adapter);
    await store.record(record("page:a"));
    await store.markAdopted(store.getSnapshot()[0]!.id!);
    expect(store.getSnapshot()[0]?.adopted).toBe(true);

    await store.resolve(store.getSnapshot()[0]!.id!);
    expect(store.getSnapshot()).toEqual([]);
    expect(await adapter.keys()).toEqual([]);
  });
});
