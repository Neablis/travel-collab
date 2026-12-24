// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import * as savedNotebooksModule from "@/lib/savedNotebooksClient";
import {
  deleteSavedNotebook,
  fetchSavedNotebooks,
  instantiateSavedNotebook,
  saveNotebookAsTemplate,
} from "@/lib/savedNotebooksClient";
import { cachedRead, clearQueryCache, writesOpen } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { makeSavedNotebookHandlers } from "@/mocks/handlers";

const TRIP_ID = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";
const PAGE_ID = "7f0b3dae-4a8b-4c7f-8e4a-3c2b6d9e8f70";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => clearQueryCache());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("savedNotebooksClient", () => {
  it("saves a notebook as a template, lists it without its document, and deletes it", async () => {
    server.use(...makeSavedNotebookHandlers([]));
    const saved = await saveNotebookAsTemplate({ tripId: TRIP_ID, pageId: PAGE_ID, title: "Packing" });
    if (!saved.ok) throw new Error("expected ok");
    expect(saved.value.title).toBe("Packing");

    const listed = await fetchSavedNotebooks();
    if (!listed.ok) throw new Error("expected ok");
    expect(listed.value.map((s) => s.savedNotebookId)).toEqual([saved.value.savedNotebookId]);
    expect(listed.value[0]).not.toHaveProperty("content");

    expect(await deleteSavedNotebook(saved.value.savedNotebookId)).toEqual({ ok: true, value: { ok: true } });
    const after = await fetchSavedNotebooks();
    if (!after.ok) throw new Error("expected ok");
    expect(after.value).toEqual([]);
  });

  it("makes a notebook in the trip from a template, and refuses an unknown one with its status", async () => {
    server.use(...makeSavedNotebookHandlers([]));
    const saved = await saveNotebookAsTemplate({ tripId: TRIP_ID, pageId: PAGE_ID });
    if (!saved.ok) throw new Error("expected ok");
    const made = await instantiateSavedNotebook(TRIP_ID, saved.value.savedNotebookId);
    if (!made.ok) throw new Error("expected ok");
    expect(made.value.tripId).toBe(TRIP_ID);

    const missing = await instantiateSavedNotebook(TRIP_ID, "00000000-0000-4000-8000-000000000000");
    expect(missing).toEqual({ ok: false, error: { status: 404, message: "not-found" } });
  });

  // Only instantiate changes a trip, so only it opens the trip's write scope: a notebook
  // list read before it must not survive it.
  it("clears the trip's cached reads when it instantiates, and for nothing else", async () => {
    server.use(...makeSavedNotebookHandlers([]));
    const key = tripKeys.pages(TRIP_ID);
    const saved = await saveNotebookAsTemplate({ tripId: TRIP_ID, pageId: PAGE_ID });
    if (!saved.ok) throw new Error("expected ok");
    let reads = 0;
    const read = async () => {
      reads += 1;
      return { ok: true as const, value: reads };
    };
    await cachedRead(key, read);
    await deleteSavedNotebook("00000000-0000-4000-8000-000000000000");
    await cachedRead(key, read);
    expect(reads).toBe(1);
    await instantiateSavedNotebook(TRIP_ID, saved.value.savedNotebookId);
    await cachedRead(key, read);
    expect(reads).toBe(2);
    expect(writesOpen(tripKeys.all(TRIP_ID))).toBe(false);
  });

  // The invariant this module states: a helper resolves, whatever the network does.
  it.each([
    ["fetchSavedNotebooks", () => fetchSavedNotebooks()],
    ["saveNotebookAsTemplate", () => saveNotebookAsTemplate({ tripId: TRIP_ID, pageId: PAGE_ID })],
    ["deleteSavedNotebook", () => deleteSavedNotebook(PAGE_ID)],
    ["instantiateSavedNotebook", () => instantiateSavedNotebook(TRIP_ID, PAGE_ID)],
  ] as const)("%s resolves { ok: false, status: 0 } when the request never answers", async (_name, call) => {
    server.use(http.all("*", () => HttpResponse.error()));
    const result = await call();
    expect(result).toMatchObject({ ok: false, error: { status: 0 } });
  });

  it("exports nothing this file does not exercise", () => {
    expect(Object.keys(savedNotebooksModule).sort()).toEqual([
      "deleteSavedNotebook",
      "fetchSavedNotebooks",
      "instantiateSavedNotebook",
      "saveNotebookAsTemplate",
    ]);
  });
});
