import { describe, expect, it } from "vitest";
import { createConflicts, type ConflictRecord } from "@/lib/offline/conflicts";
import { detachAccount } from "@/lib/offline/device";
import { memoryAdapter, SCHEMA_VERSION } from "@/lib/offline/store";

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

  // PR 902 review: a browser with no IndexedDB holds the copy in memory, which a reload loses.
  it("does not count a memory-only copy as kept, and says so on the record", async () => {
    const store = createConflicts(async () => ({ ...memoryAdapter(), volatile: true }));
    expect(await store.record(record("page:a"))).toBe(false);
    expect(store.getSnapshot()).toEqual([expect.objectContaining({ unkept: true })]);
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

  // Another tab signed in as someone else and took the copy: these words are not written into it.
  it("never writes a record into another account's copy, nor reads one from it", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct-a");
    const tabA = createConflicts(async () => adapter);
    expect(await tabA.record({ ...record("page:a"), account: "acct-a" })).toBe(true);
    await adapter.clear();
    await adapter.setAccount("acct-b");

    await tabA.markAdopted(tabA.getSnapshot()[0]!.id!);
    expect(await tabA.record({ ...record("page:a", { content: "more" }), account: "acct-a" })).toBe(false);
    expect(await adapter.keys()).toEqual([]);

    await adapter.put({ key: "conflict:left", value: { ...record("page:a"), account: "acct-a" }, savedAt: 1, schemaVersion: SCHEMA_VERSION });
    const tabB = createConflicts(async () => adapter);
    await tabB.hydrate();
    expect(tabB.getSnapshot()).toEqual([]);
  });

  it("lets go of a record that was resolved in another tab", async () => {
    const adapter = memoryAdapter();
    const one = createConflicts(async () => adapter);
    const two = createConflicts(async () => adapter);
    await one.record(record("page:a"));
    await two.hydrate();
    await two.resolve(two.getSnapshot()[0]!.id!);
    await one.hydrate();
    expect(one.getSnapshot()).toEqual([]);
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

  // PR 902 review: this tab is still attached as A when another tab takes the copy for B.
  it("reads nothing from a copy that belongs to an account this tab is not attached to", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct-b");
    await createConflicts(async () => adapter, () => "acct-b").record({ ...record("page:a"), account: "acct-b" });
    const tabA = createConflicts(async () => adapter, () => "acct-a");
    await tabA.hydrate();
    expect(tabA.getSnapshot()).toEqual([]);
  });

  it("drops what it was reading when the copy is let go meanwhile", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct-a");
    await createConflicts(async () => adapter, () => "acct-a").record({ ...record("page:a"), account: "acct-a" });
    const slow = { ...adapter, keys: async () => (detachAccount(), adapter.keys()) };
    const store = createConflicts(async () => slow, () => "acct-a");
    await store.hydrate();
    expect(store.getSnapshot()).toEqual([]);
  });
});
