import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gte, isNull, lt } from "drizzle-orm";
import {
  PageContent,
  PageDoc,
  SavedNotebookVisibility,
  serializePageDoc,
  type Page,
  type SavedNotebook,
  type SavedNotebookSummary,
  type TripDetail,
} from "@tc/contracts";
import { instantiateTemplate } from "@tc/pages";
import { db } from "../db/client";
import { savedNotebooks, users } from "../db/schema";
import { isUuid } from "../platform/ids";
import { getPage } from "./pages";
import { executePageCommand } from "./pageCommands";
import type { AccessResult } from "../access/invites";

// Saved notebooks (M14 link 10): a person's notebook kept as a template. CRUD,
// owned by a person rather than by a trip, and not event-sourced — ADR-029's
// answers for saved days, reused rather than re-decided. **This is the only
// module that writes `saved_notebooks`**, and `savedNotebooks.soleWriter.test.ts`
// fails the build on a second.
//
// Authorization of the TRIP is not decided here, `savedDays.ts`' split: saving
// reads a trip (the route checks `viewer`), instantiating writes one (the route
// checks `editor`, and `executePageCommand` checks again). This module owns the
// library rows, and scopes every one of them to its owner in the WHERE clause.

type SavedNotebookRow = typeof savedNotebooks.$inferSelect;

function toSummary(row: SavedNotebookRow): SavedNotebookSummary {
  return {
    savedNotebookId: row.id,
    ownerId: row.ownerId,
    title: row.title,
    docVersion: row.docVersion,
    visibility: SavedNotebookVisibility.enum.private,
    provenance: {
      sourceTripId: row.sourceTripId,
      sourceTripName: row.sourceTripName,
      sourcePageId: row.sourcePageId,
      savedAt: row.createdAt.toISOString(),
    },
  };
}

// Permissive on the way out (`PageContent`), for `Page.content`'s reason: a
// snapshot this build would not write must still reach its owner, who can
// delete it. `instantiateTemplate` is where the strict parse refuses.
function toDto(row: SavedNotebookRow): SavedNotebook {
  return { ...toSummary(row), content: PageContent.parse(row.content) };
}

const mine = (ownerId: string) => and(eq(savedNotebooks.ownerId, ownerId), isNull(savedNotebooks.deletedAt));

/**
 * Keep one of a trip's notebooks as a template: a snapshot of the document the
 * page's projection holds NOW, at the version it was stored in (ADR-040's
 * snapshot with provenance; ADR-038's version recorded, never migrated here).
 *
 * **Parsed before it is kept.** A document this build cannot parse is one it
 * could never instantiate, so it is refused at save rather than stored as a
 * template that fails the moment somebody picks it. Parsing is not migrating:
 * the `PageDoc` schema reads any version's shape and `serializePageDoc` writes
 * it back canonically with its own `v` — which is what gate box 2 then carries
 * forward on instantiate.
 */
export async function saveNotebook(
  input: { pageId: string; title?: string },
  detail: TripDetail,
  ownerId: string,
  now: string = new Date().toISOString(),
): Promise<AccessResult<SavedNotebook>> {
  const page = await getPage(input.pageId);
  // Another trip's page is "not in this trip", which is the answer the caller
  // can act on and the one that discloses nothing about the other trip.
  if (page === null || page.tripId !== detail.tripId) {
    return { ok: false, error: { code: "not-found", message: "That notebook is not in this trip." } };
  }
  const doc = PageDoc.safeParse(page.content);
  if (!doc.success) {
    return {
      ok: false,
      error: { code: "invalid", message: "This notebook has content this version of the app cannot save as a template." },
    };
  }
  const row: typeof savedNotebooks.$inferInsert = {
    id: randomUUID(),
    ownerId,
    title: input.title ?? page.title,
    content: serializePageDoc(doc.data) as PageContent,
    docVersion: doc.data.v,
    dateScope: page.context.dateScope ?? null,
    sourceTripId: detail.tripId,
    sourceTripName: detail.name,
    sourcePageId: page.id,
    createdAt: new Date(now),
  };
  const [inserted] = await db.insert(savedNotebooks).values(row).returning();
  return { ok: true, value: toDto(inserted!) };
}

/**
 * The signed-in person's templates, newest first. `id` breaks a same-instant
 * tie so the order is total (`listSavedDays`' reason).
 */
export async function listSavedNotebooks(ownerId: string): Promise<SavedNotebookSummary[]> {
  const rows = await db.select().from(savedNotebooks).where(mine(ownerId));
  return rows
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map(toSummary);
}

/**
 * Owner-scoped in the WHERE clause: somebody else's template is "no row",
 * indistinguishable from one that never existed — `getSavedDay`'s rule.
 */
export async function getSavedNotebook(savedNotebookId: string, ownerId: string): Promise<SavedNotebook | null> {
  const row = await mineById(savedNotebookId, ownerId);
  return row === null ? null : toDto(row);
}

async function mineById(savedNotebookId: string, ownerId: string): Promise<SavedNotebookRow | null> {
  // A non-uuid would reach a uuid column and raise 22P02 (KI-2026-09-05-x).
  if (!isUuid(savedNotebookId)) return null;
  const [row] = await db
    .select()
    .from(savedNotebooks)
    .where(and(eq(savedNotebooks.id, savedNotebookId), mine(ownerId)));
  return row ?? null;
}

/**
 * Delete one of your own templates — a SOFT delete, `deleteSavedDay`'s rule.
 * Notebooks already made from it are untouched: they are pages in their own
 * trips' streams, with nothing pointing back here. `false` for a template that
 * is not yours, was deleted already, or never existed — one answer for all
 * three.
 */
export async function deleteSavedNotebook(
  savedNotebookId: string,
  ownerId: string,
  now: string = new Date().toISOString(),
): Promise<boolean> {
  if (!isUuid(savedNotebookId)) return false;
  const deleted = await db
    .update(savedNotebooks)
    .set({ deletedAt: new Date(now) })
    .where(and(eq(savedNotebooks.id, savedNotebookId), mine(ownerId)))
    .returning({ id: savedNotebooks.id });
  return deleted.length > 0;
}

export type InstantiateResult =
  | { ok: true; page: Page }
  | { ok: false; error: { code: string; message: string } };

/**
 * Make a new notebook in `detail`'s trip from one of `actorId`'s templates.
 *
 * **Through the page command path, never into the table** (AGENTS.md
 * invariant 1, ADR-036 as amended): the new page is a `CreatePage` command on
 * the target trip's stream, so it gets its `PageCreated` event, its history
 * entry and its projection row exactly as a gallery seed does. This function
 * writes nothing of its own — the template row is read, not touched.
 *
 * `instantiateTemplate` does the rest: migrate the snapshot forward, re-bind
 * any day pinned by an id the target trip lacks, and give the page the target
 * trip's context with the template's date scope.
 */
export async function instantiateSavedNotebook(
  savedNotebookId: string,
  detail: TripDetail,
  actorId: string,
): Promise<InstantiateResult> {
  // The row, not the DTO: the date scope is the page's, and the library's
  // contract does not carry it.
  const template = await mineById(savedNotebookId, actorId);
  if (template === null) return { ok: false, error: { code: "not-found", message: "That template is not in your library." } };

  const made = instantiateTemplate(
    template.content,
    { tripId: detail.tripId, dayIds: detail.days.map((d) => d.dayId) },
    template.dateScope ?? undefined,
  );
  if (!made.ok) return { ok: false, error: { code: "invalid-page", message: made.message } };

  // The wire form, not the parse output: `executePageCommand` parses again, and
  // a node wrapped as `unknown` twice is the KI-2026-09-05-g defect.
  const result = await executePageCommand(
    {
      type: "CreatePage",
      tripId: detail.tripId,
      pageId: randomUUID(),
      title: template.title,
      context: made.context,
      content: serializePageDoc(made.content),
    },
    actorId,
  );
  if (!result.ok) return result;
  if (result.page === null) return { ok: false, error: { code: "not-found", message: "The notebook was not created." } };
  return { ok: true, page: result.page };
}

/** How far back *+N in 30 days* on the Library tab's tile reaches. */
export const ADMIN_NOTEBOOK_WINDOW_DAYS = 30;
/** How many rows the Library tab's notebook table shows. */
export const ADMIN_NOTEBOOK_ROWS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One row of the Library tab's notebook table — the columns with a source (M36 D5). */
export interface AdminNotebookRow {
  savedNotebookId: string;
  title: string;
  ownerId: string;
  /** `null` for an owner with no `users` row — ADR-025 keeps no foreign key. */
  ownerEmail: string | null;
  savedAt: string;
}

/** What the Library tab's notebooks section reads. */
export interface AdminNotebooksReport {
  windowDays: number;
  /** Saved to a library and not deleted, all time up to `now`. */
  saved: number;
  /** Of those, saved in the trailing window. */
  savedInWindow: number;
  /** The newest saves, newest first. */
  recent: AdminNotebookRow[];
}

/**
 * **The operator console's notebook read** (M36 link 5), across every owner —
 * the one read in this module that is not scoped to one, which is why it is
 * called only behind `/admin`'s gate.
 *
 * **Only what has a source** (M36 D5, DRIFT D21). A row here is one page kept
 * as a template, so there is no page count to report; nothing records a share
 * or a trip started from one, so neither is counted. The table is the newest
 * saves rather than the design's *start the most trips*, which is the ordering
 * a missing ledger would have supplied.
 *
 * Saves are counted as of `now` — a row stamped at or after it is not yet
 * saved. Deletion is read as it stands, not as of `now`: production always
 * passes the real time, where the two are the same.
 */
export async function adminNotebooks(now: Date = new Date()): Promise<AdminNotebooksReport> {
  const since = new Date(now.getTime() - ADMIN_NOTEBOOK_WINDOW_DAYS * DAY_MS);
  const kept = and(isNull(savedNotebooks.deletedAt), lt(savedNotebooks.createdAt, now));
  const [[all], [inWindow], rows] = await Promise.all([
    db.select({ n: count() }).from(savedNotebooks).where(kept),
    db
      .select({ n: count() })
      .from(savedNotebooks)
      .where(and(kept, gte(savedNotebooks.createdAt, since))),
    db
      .select({
        id: savedNotebooks.id,
        title: savedNotebooks.title,
        ownerId: savedNotebooks.ownerId,
        ownerEmail: users.email,
        createdAt: savedNotebooks.createdAt,
      })
      .from(savedNotebooks)
      .leftJoin(users, eq(users.id, savedNotebooks.ownerId))
      .where(kept)
      // `id` breaks a same-instant tie so the order is total (`listSavedNotebooks`).
      .orderBy(desc(savedNotebooks.createdAt), desc(savedNotebooks.id))
      .limit(ADMIN_NOTEBOOK_ROWS),
  ]);
  return {
    windowDays: ADMIN_NOTEBOOK_WINDOW_DAYS,
    saved: all?.n ?? 0,
    savedInWindow: inWindow?.n ?? 0,
    recent: rows.map((row) => ({
      savedNotebookId: row.id,
      title: row.title,
      ownerId: row.ownerId,
      ownerEmail: row.ownerEmail,
      savedAt: row.createdAt.toISOString(),
    })),
  };
}
