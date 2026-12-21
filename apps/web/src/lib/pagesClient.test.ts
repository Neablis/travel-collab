import { newPageDoc } from "@tc/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import * as pagesClientModule from "@/lib/pagesClient";
import { instantiateDefaults } from "@tc/pages";
import {
  addMissingDefaultNotebooks,
  createPage,
  createPageShare,
  deletePage,
  fetchPage,
  fetchPageShares,
  fetchPageView,
  fetchPages,
  fetchPublishPreview,
  fetchTripPageShares,
  resetPageToDefault,
  revokePageShare,
  restorePageVersion,
  updatePage,
} from "@/lib/pagesClient";
import { pageFixture } from "@tc/factories";
import { cachedRead, clearQueryCache, peekCached, primeCached } from "@/lib/queryCache";
import { clearSendFailures } from "@/lib/net";
import { tripKeys } from "@/lib/queryKeys";
import { makePagesHandlers } from "@/mocks/handlers";

const TRIP_ID = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("pagesClient", () => {
  it("fetches and schema-validates a page summary list", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));
    const result = await fetchPages(TRIP_ID);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.pages).toHaveLength(1);
    expect(result.value.pages[0]!.title).toBe(page.title);
    // PageSummary must not carry `content` — confirms Zod parsing, not passthrough of raw JSON.
    expect((result.value.pages[0] as unknown as { content?: unknown }).content).toBeUndefined();
  });

  it("creates a page and round-trips a full Page", async () => {
    server.use(...makePagesHandlers([]));
    const [input] = instantiateDefaults(TRIP_ID, () => crypto.randomUUID());
    const result = await createPage(TRIP_ID, input!);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.tripId).toBe(TRIP_ID);
    expect(result.value.title).toBe(input!.title);
    expect(result.value.id).toBeTruthy();
    expect(result.value.createdAt).toBeTruthy();
  });

  // An unload write rides `send()` with `keepalive` (ADR-099), unless the patch is past the
  // 64 KiB cap, where `keepalive` would make the browser reject it outright.
  it("updatePage sends with keepalive only when asked and the patch fits", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    const seen: boolean[] = [];
    server.use(
      http.patch("*/api/trips/:tripId/pages/:pageId", ({ request }) => {
        seen.push(request.keepalive);
        return HttpResponse.json({ page });
      }),
    );
    await updatePage(TRIP_ID, page.id, { title: "Renamed" }, { keepalive: true });
    await updatePage(TRIP_ID, page.id, { title: "Renamed" });
    await updatePage(TRIP_ID, page.id, { title: "x".repeat(70_000) }, { keepalive: true });
    expect(seen).toEqual([true, false, false]);
  });

  it("fetches a single page by id, and 404s for an unknown id", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));
    const found = await fetchPage(TRIP_ID, page.id);
    if (!found.ok) throw new Error("expected ok");
    expect(found.value.id).toBe(page.id);
    const missing = await fetchPage(TRIP_ID, "00000000-0000-4000-8000-000000000000");
    if (missing.ok) throw new Error("expected error");
    expect(missing.error.status).toBe(404);
  });

  it("updates a page and returns the patched Page", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));
    const result = await updatePage(TRIP_ID, page.id, { title: "Renamed" });
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.title).toBe("Renamed");
  });

  // The editor tells a stale-save refusal from any other 409 by its code, so
  // the code has to survive the trip through `refusal`.
  it("sends expectedUpdatedAt, and reports a stale save by its code", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));
    const stale = await updatePage(TRIP_ID, page.id, { title: "Renamed", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" });
    expect(stale).toEqual({
      ok: false,
      error: { status: 409, message: "This page changed since you opened it.", code: "page-changed" },
    });
    const current = await updatePage(TRIP_ID, page.id, { title: "Renamed", expectedUpdatedAt: page.updatedAt });
    expect(current.ok).toBe(true);
  });

  it("deletes a page", async () => {
    const page = pageFixture({ tripId: TRIP_ID });
    server.use(...makePagesHandlers([page]));
    const result = await deletePage(TRIP_ID, page.id);
    expect(result.ok).toBe(true);
    const after = await fetchPage(TRIP_ID, page.id);
    if (after.ok) throw new Error("expected error");
    expect(after.error.status).toBe(404);
  });
});

// Mirrors `apiClient.test.ts`'s totality suite, for the same invariant and the
// same reason. This module claimed nothing of the sort until 2026-09-03 — every
// helper `await`ed `fetch` bare, so an offline or DNS failure REJECTED instead
// of resolving an error result, and the `.then(...)` a caller hangs its state
// on never ran. `NotebooksMenu` spun on "Loading…" and disabled its create
// button for the session. Found by CodeRabbit on PR #126.
describe("pagesClient totality — no helper ever rejects", () => {
  const PAGE_ID = "7f8a9b0c-1d2e-4f3a-8b4c-5d6e7f8a9b0c";
  const CALLS: Record<string, () => Promise<{ ok: boolean; error?: { status: number; message: string } }>> = {
    fetchPages: () => fetchPages(TRIP_ID),
    fetchPage: () => fetchPage(TRIP_ID, PAGE_ID),
    fetchPageView: () => fetchPageView(TRIP_ID, PAGE_ID),
    fetchPublishPreview: () => fetchPublishPreview(TRIP_ID, PAGE_ID),
    fetchPageShares: () => fetchPageShares(TRIP_ID, PAGE_ID),
    fetchTripPageShares: () => fetchTripPageShares(TRIP_ID),
    createPageShare: () => createPageShare(TRIP_ID, PAGE_ID),
    revokePageShare: () => revokePageShare(TRIP_ID, PAGE_ID, PAGE_ID),
    createPage: () =>
      createPage(TRIP_ID, { title: "T", context: { tripId: TRIP_ID }, content: newPageDoc() }),
    updatePage: () => updatePage(TRIP_ID, PAGE_ID, { title: "T" }),
    deletePage: () => deletePage(TRIP_ID, PAGE_ID),
    addMissingDefaultNotebooks: () => addMissingDefaultNotebooks(TRIP_ID),
    resetPageToDefault: () => resetPageToDefault(TRIP_ID, PAGE_ID, {}),
    restorePageVersion: () => restorePageVersion(TRIP_ID, PAGE_ID, { toSeq: 1 }),
  };

  // The witness: asserts nothing about behaviour, only that the table above is
  // the WHOLE module. Without it a helper added tomorrow is simply missing from
  // the table and the it.each below stays green while covering less.
  it("covers every helper the module exports", () => {
    const exported = Object.entries(pagesClientModule)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name);
    expect(exported.filter((name) => !(name in CALLS))).toEqual([]);
    expect(exported.length).toBe(Object.keys(CALLS).length);
  });

  // Pins the mechanism the suite depends on. If `HttpResponse.error()` ever
  // degraded to a plain non-ok response, every assertion below would stay green
  // while exercising the ordinary HTTP-error path this file already covers —
  // the bug would be back and nothing would say so.
  it("HttpResponse.error() makes a bare fetch reject, not resolve", async () => {
    server.use(http.all("*", () => HttpResponse.error()));
    await expect(fetch("/api/trips/x/pages")).rejects.toThrow();
  });

  it.each(Object.keys(CALLS))("%s resolves { ok: false, status: 0 } when the fetch rejects", async (name) => {
    server.use(http.all("*", () => HttpResponse.error()));
    const result = await CALLS[name]!();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // status 0 is "no response at all", distinct from any HTTP status, so a
    // caller can tell a network failure from a refusal.
    expect(result.error?.status).toBe(0);
    expect(typeof result.error?.message).toBe("string");
  });
});

// The notebook half of ADR-046's second invariant — see the matching block in
// `apiClient.test.ts` for why it is asserted against a FAILING write.
//
// This one has teeth the trip-command half does not: `PageScreen` autosaves
// through `updatePage` while you type, and the Overview tab caches the very
// document being typed into (`tripKeys.page`). A page write that did not
// invalidate would show the Overview tab a version of the page the author had
// already moved past.
describe("notebook writes invalidate the trip's cached reads", () => {
  beforeEach(() => clearQueryCache());
  afterEach(() => clearQueryCache());

  const PAGE_ID = "9f8e7d6c-5b4a-4938-8271-615243342516";

  const WRITERS: Record<string, () => Promise<{ ok: boolean }>> = {
    createPage: () => createPage(TRIP_ID, instantiateDefaults(TRIP_ID, () => crypto.randomUUID())[0]!),
    updatePage: () => updatePage(TRIP_ID, PAGE_ID, { title: "Renamed" }),
    deletePage: () => deletePage(TRIP_ID, PAGE_ID),
    addMissingDefaultNotebooks: () => addMissingDefaultNotebooks(TRIP_ID),
    resetPageToDefault: () => resetPageToDefault(TRIP_ID, PAGE_ID, {}),
    restorePageVersion: () => restorePageVersion(TRIP_ID, PAGE_ID, { toSeq: 1 }),
  };

  async function seed(): Promise<void> {
    await cachedRead(tripKeys.pages(TRIP_ID), async () => ({ ok: true, value: "stale" }));
  }

  async function cached(): Promise<unknown> {
    const result = await cachedRead(tripKeys.pages(TRIP_ID), async () => ({ ok: true, value: "fresh" }));
    return result.ok ? result.value : null;
  }

  it("the seed really is served from cache — otherwise every case below is vacuous", async () => {
    await seed();
    expect(await cached()).toBe("stale");
  });

  it.each(Object.keys(WRITERS))("%s clears the trip's cache even when it fails", async (name) => {
    server.use(http.all("*", () => HttpResponse.error()));
    await seed();

    const result = await WRITERS[name]!();

    // The write really did take the failure path (CodeRabbit, PR #175). Without
    // this the case is vacuous the day a handler stops matching: the writer
    // would SUCCEED, invalidate for that reason, and the test would still pass
    // while covering nothing it claims to.
    expect(result).toMatchObject({ ok: false });
    expect(await cached()).toBe("fresh");
  });

  // The case that makes `finally` the right place and "clear it first" the
  // wrong one. Clearing before the request passes every assertion above and
  // still loses this: a read that starts after that clear and lands before the
  // write's response caches a pre-write answer, and nothing afterwards clears
  // it — the page you just saved, missing from the list until the window ends.
  //
  // Without the `finally` this test is the only thing that goes red, which is
  // exactly why it is here: the mutation was tried, and the other four cases
  // stayed green.
  it("clears a read that landed WHILE the write was in flight, not just before it", async () => {
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch("*", async () => {
        await inFlight;
        return HttpResponse.error();
      }),
    );

    const write = updatePage(TRIP_ID, PAGE_ID, { title: "Renamed" });
    // Lands mid-write, and caches an answer that the write is about to falsify.
    await cachedRead(tripKeys.pages(TRIP_ID), async () => ({ ok: true, value: "read during the write" }));
    release();
    await write;

    expect(await cached()).toBe("fresh");
  });
});

// M69 part 6 (ADR-099): a page save and a page delete show on the cached reads before the
// server answers; the unload flush, which has no page left to show it on, does not.
describe("optimistic page writes", () => {
  const page = pageFixture({ tripId: TRIP_ID, title: "Packing" });
  const other = pageFixture({ tripId: TRIP_ID, title: "Plans", id: "8a9b0c1d-2e3f-4a4b-9c5d-6e7f8a9b0c1d" });

  afterEach(() => {
    clearQueryCache();
    clearSendFailures();
  });

  function held(status = 200) {
    let release!: () => void;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      release,
      respond: async () => (await open, HttpResponse.json(status === 200 ? { page: { ...page, title: "Renamed" } } : { error: "no" }, { status })),
    };
  }

  it("shows the saved title on the cached page at once, without the guard field the patch carries", async () => {
    primeCached(tripKeys.page(TRIP_ID, page.id), page);
    const gate = held();
    server.use(http.patch("*/api/trips/:tripId/pages/:pageId", gate.respond));
    const saving = updatePage(TRIP_ID, page.id, { title: "Renamed", expectedUpdatedAt: page.updatedAt });
    expect(peekCached(tripKeys.page(TRIP_ID, page.id))).toEqual({ ...page, title: "Renamed" });
    gate.release();
    expect(await saving).toMatchObject({ ok: true });
  });

  it("puts the page back when the save is refused", async () => {
    primeCached(tripKeys.page(TRIP_ID, page.id), page);
    server.use(http.patch("*/api/trips/:tripId/pages/:pageId", () => HttpResponse.json({ error: "no" }, { status: 403 })));
    expect(await updatePage(TRIP_ID, page.id, { title: "Renamed" })).toMatchObject({ ok: false });
    // The write scope then clears the trip's reads, so what is left is gone, not the edited page.
    expect(peekCached(tripKeys.page(TRIP_ID, page.id))).not.toMatchObject({ title: "Renamed" });
  });

  it("does not show a flush from pagehide: it is sent, and the cache is left alone", async () => {
    primeCached(tripKeys.page(TRIP_ID, page.id), page);
    const gate = held();
    server.use(http.patch("*/api/trips/:tripId/pages/:pageId", gate.respond));
    const flushing = updatePage(TRIP_ID, page.id, { title: "Renamed" }, { keepalive: true });
    // The trip's reads are cleared as the write opens, as for any write; what must not be there is the edit.
    expect(peekCached(tripKeys.page(TRIP_ID, page.id))).not.toMatchObject({ title: "Renamed" });
    gate.release();
    await flushing;
  });

  it("takes a deleted page off the cached list at once, and back on if the delete is refused", async () => {
    const list = { pages: [page, other].map(({ id, title }) => ({ id, title })), viewerId: null };
    primeCached(tripKeys.pages(TRIP_ID), list);
    const gate = held(500);
    server.use(http.delete("*/api/trips/:tripId/pages/:pageId", gate.respond));
    const deleting = deletePage(TRIP_ID, page.id);
    expect(peekCached<typeof list>(tripKeys.pages(TRIP_ID))?.pages.map((p) => p.title)).toEqual(["Plans"]);
    gate.release();
    expect(await deleting).toMatchObject({ ok: false });
  });
});
