import { Page, SavedNotebook, SavedNotebookListResponse, type SavedNotebookSummary } from "@tc/contracts";
import { networkError, OPT_OUT_REASON, refusal, send, type ApiResult } from "@/lib/net";
import { tripKeys } from "@/lib/queryKeys";

// The signed-in person's saved notebooks (M14 link 10). `pagesClient.ts`' two
// invariants hold here too: every helper RESOLVES an `ApiResult` and never
// rejects, and a write that changes a trip's notebooks opens that trip's write
// scope so the cached notebook list is cleared on the way out. Saving or
// deleting a template changes no trip, so only instantiate opens one.

/** The signed-in person's saved notebooks, without their documents. */
export async function fetchSavedNotebooks(): Promise<ApiResult<SavedNotebookSummary[]>> {
  try {
    const res = await send({ path: "/api/saved-notebooks" });
    if (!res.ok) return await refusal(res);
    return { ok: true, value: SavedNotebookListResponse.parse(await res.json()).savedNotebooks };
  } catch (err) {
    return networkError(err);
  }
}

/** Keep a trip's notebook as a template. The server snapshots what it has stored. */
export async function saveNotebookAsTemplate(input: {
  tripId: string;
  pageId: string;
  title?: string;
}): Promise<ApiResult<SavedNotebook>> {
  try {
    const res = await send(
      {
        path: "/api/saved-notebooks",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "notebook", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    const data = (await res.json()) as { savedNotebook: unknown };
    return { ok: true, value: SavedNotebook.parse(data.savedNotebook) };
  } catch (err) {
    return networkError(err);
  }
}

/** Remove one of your templates. Notebooks already made from it are untouched. */
export async function deleteSavedNotebook(savedNotebookId: string): Promise<ApiResult<{ ok: true }>> {
  try {
    const res = await send(
      { path: `/api/saved-notebooks/${savedNotebookId}`, method: "DELETE" },
      { family: "notebook", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: { ok: true } };
  } catch (err) {
    return networkError(err);
  }
}

/** A new notebook in `tripId`, made from one of your templates. */
export async function instantiateSavedNotebook(tripId: string, savedNotebookId: string): Promise<ApiResult<Page>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/saved-notebooks/${savedNotebookId}`, method: "POST" },
      { family: "notebook", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID, scope },
    );
    if (!res.ok) return await refusal(res);
    const data = (await res.json()) as { page: unknown };
    return { ok: true, value: Page.parse(data.page) };
  } catch (err) {
    return networkError(err);
  }
}
