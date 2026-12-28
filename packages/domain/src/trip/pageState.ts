import type { EventEnvelope, PageCommand, PageContext, PageDoc, PageEvent, PageKind } from "@tc/contracts";
import { OVERVIEW_KIND, PageEvent as PageEventSchema, SYSTEM_ACTOR_ID, isPageEventType, pageContextOf, pageKindOf, seedKeyOf } from "@tc/contracts";

/**
 * The page aggregate: notebook pages folded from the trip's own stream.
 *
 * `pageEvents.ts` in `@tc/contracts` carries the argument for why this folds
 * separately from `TripState` instead of joining it. The short version:
 * `TripDetail` is a superset of `TripState` and is refetched on every poll, so
 * putting documents in `TripState` puts every notebook on the hot path.
 */

/**
 * One page, as the log says it is.
 *
 * `createdAt`/`updatedAt` are deliberately ABSENT. They are facts about when
 * rows were written, which the envelope already records (`occurredAt`), and a
 * fold that invented them would have to choose between the original write and
 * the replay — a choice with no right answer and a property test waiting to
 * catch it. The `pages` table keeps its own timestamps; this is the state the
 * log determines.
 */
export type PageState = {
  title: string;
  context: PageContext;
  content: PageDoc;
  /** The page's OWNER, not whoever wrote the last event. See `PageCreatedV1`. */
  actorId: string;
  /** Which default notebook this page is the trip's seed of, or `null`. No edit moves it. */
  seedKey: string | null;
  /**
   * The key this page's `PageCreated` IMPLIED, on a page created by an event
   * written before keys existed (`seedKeyOf`); absent on every other page. It
   * is what lets the page inherit that key when the page holding it is deleted
   * (`passSeedKeyOn`). An event that names a key, `null` included, never sets it.
   */
  legacySeedKey?: string;
};

/** Every page of a trip, keyed by page id. */
export type PagesState = Record<string, PageState>;

export function evolvePages(state: PagesState, event: PageEvent): PagesState {
  switch (event.type) {
    case "PageCreated": {
      const { pageId, title, content, actorId } = event.payload;
      const context = pageContextOf(event.payload);
      const { key, derived } = seedKeyOf(event.payload);
      // Re-inserted rather than overwritten, so the page sits AFTER every live
      // page: key order is genesis order (a page id is a uuid, never an
      // integer-like key), which is the "oldest" `passSeedKeyOn` picks by.
      const rest = withoutPage(state, pageId);
      const held = key !== null && Object.values(rest).some((p) => p.seedKey === key);
      const page: PageState = {
        title,
        context,
        content,
        actorId,
        // A key read off an old event is not granted twice: the oldest live
        // page implying it holds it. A NAMED key is the log saying which page
        // is the seed, so it takes the key from whoever holds it (an undo
        // bringing a deleted seed back after its heir inherited), and that
        // page waits again. The `pages` projection does both to its rows.
        seedKey: derived && held ? null : key,
        ...(derived && key !== null ? { legacySeedKey: key } : {}),
      };
      return { ...(derived || !held || key === null ? rest : demote(rest, key)), [pageId]: page };
    }
    case "PageEdited": {
      const current = state[event.payload.pageId];
      // An edit to a page the fold has never seen created. Unlike the trip
      // aggregate's `requireDay`, this ABSORBS rather than throws — and the
      // difference is the backfill. Streams that predate page events carry
      // rows whose genesis is the migration, and a trip whose backfill is
      // incomplete must still fold. A dropped edit is recoverable; a trip that
      // will not load is not.
      if (current === undefined) return state;
      return {
        ...state,
        [event.payload.pageId]: {
          ...current,
          ...(event.payload.title === undefined ? {} : { title: event.payload.title }),
          ...(event.payload.content === undefined ? {} : { content: event.payload.content }),
        },
      };
    }
    case "PageDeleted": {
      const gone = state[event.payload.pageId];
      if (gone === undefined) return state;
      return passSeedKeyOn(withoutPage(state, event.payload.pageId), gone.seedKey);
    }
  }
}

function withoutPage(state: PagesState, pageId: string): PagesState {
  if (state[pageId] === undefined) return state;
  const next = { ...state };
  delete next[pageId];
  return next;
}

function demote(state: PagesState, key: string): PagesState {
  return Object.fromEntries(
    Object.entries(state).map(([id, p]) => [id, p.seedKey === key ? { ...p, seedKey: null } : p]),
  );
}

/**
 * A deleted seed's key, handed to its heir: the OLDEST live page (by genesis,
 * which is key order here) whose pre-key `PageCreated` implied that key and
 * which holds none. Whichever way the deleted page held the key, named or
 * implied, the heir is always such a legacy page; a page whose create named a
 * key, `null` included, never inherits one.
 *
 * This is what makes a replay give the keys migration 0032 backfilled. The
 * backfill saw only the live rows and keyed the oldest page implying each key;
 * a replay meets the first holder alive, so the later page is keyless until
 * that holder is deleted, and this is where it gets the key. `applyPageEvents`
 * does the same to the `pages` rows (`passSeedKeyOnRows`).
 */
function passSeedKeyOn(state: PagesState, key: string | null): PagesState {
  if (key === null) return state;
  const heir = Object.keys(state).find((id) => state[id]!.seedKey === null && state[id]!.legacySeedKey === key);
  if (heir === undefined) return state;
  return { ...state, [heir]: { ...state[heir]!, seedKey: key } };
}

/**
 * Every page of this stream as of `toSeq`, or as of the head.
 *
 * The mirror of `foldEnvelopes`, and it skips the trip's events exactly as
 * that one now skips these. Both filter BY NAME: an envelope belonging to
 * neither aggregate is a corrupt stream, and each fold leaves it for the other
 * to refuse rather than silently tolerating it here.
 */
export function foldPages(envelopes: EventEnvelope[], toSeq?: number): PagesState {
  let state: PagesState = {};
  for (const env of envelopes) {
    if (toSeq !== undefined && env.seq > toSeq) break;
    if (!isPageEventType(env.type)) continue;
    state = evolvePages(
      state,
      PageEventSchema.parse({ type: env.type, version: env.version, payload: env.payload }),
    );
  }
  return state;
}

/**
 * Structural equality for two stored documents.
 *
 * **Not `JSON.stringify`.** Two documents that differ only in key order are the
 * same document, and stringify calls them different — which here would mean an
 * undo emitting a `PageEdited` that changes nothing, forever, because the next
 * comparison disagrees again. A ProseMirror document is plain JSON (no dates,
 * no undefined, no cycles — `PageDoc` parses it), so a recursive walk is total.
 */
function docsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => docsEqual(item, b[i]));
  }
  const ax = a as Record<string, unknown>;
  const bx = b as Record<string, unknown>;
  const aKeys = Object.keys(ax);
  if (aKeys.length !== Object.keys(bx).length) return false;
  return aKeys.every(
    (k) => Object.prototype.hasOwnProperty.call(bx, k) && docsEqual(ax[k], bx[k]),
  );
}

/** Whether two page states are the same page, field for field. */
export function pageStatesEqual(a: PageState, b: PageState): boolean {
  return (
    a.title === b.title &&
    a.actorId === b.actorId &&
    a.seedKey === b.seedKey &&
    a.context.tripId === b.context.tripId &&
    // Absent is "all" (`PageContext.dateScope`), and `{ date }` is an object.
    docsEqual(a.context.dateScope ?? "all", b.context.dateScope ?? "all") &&
    docsEqual(a.content, b.content)
  );
}

/**
 * The page events that turn `current` into `target`.
 *
 * **This is what makes undo, redo and revert cover notebooks**, and it is the
 * page half of `diffTripStates`. `decideHistoryCommand` folds the stream to a
 * target seq and asks both aggregates for the forward events that get there;
 * history in this codebase has always moved FORWARD to an earlier state rather
 * than rewinding the log (ADR-005), and a page is no different.
 *
 * Deterministic order — created, edited, deleted, each by page id — so the same
 * undo produces the same batch twice and a test can assert on it.
 */
export function diffPageStates(current: PagesState, target: PagesState, tripId: string): PageEvent[] {
  const created: PageEvent[] = [];
  const edited: PageEvent[] = [];
  const deleted: PageEvent[] = [];

  for (const pageId of Object.keys(target).sort()) {
    const want = target[pageId]!;
    const have = current[pageId];
    if (have === undefined) {
      created.push({
        type: "PageCreated",
        version: 1,
        // The key is written out, `null` included, so a page brought back by
        // an undo is the seed it was, whatever its title is by then.
        payload: {
          tripId,
          pageId,
          title: want.title,
          context: want.context,
          content: want.content,
          actorId: want.actorId,
          seedKey: want.seedKey,
        },
      });
      continue;
    }
    if (pageStatesEqual(have, want)) continue;
    // A whole-page edit rather than a minimal one: `PageEdited` carries the
    // fields that CHANGED, and sending both when either moved would be a
    // smaller diff to compute and a larger one to store. Title and content are
    // the only two an edit can touch — `seedKey` is identity (no command moves
    // it) and `actorId` is ownership, so a page whose only
    // difference is one of those cannot be reached by any command and is a
    // corrupt target rather than an edit.
    edited.push({
      type: "PageEdited",
      version: 1,
      payload: {
        tripId,
        pageId,
        ...(have.title === want.title ? {} : { title: want.title }),
        ...(docsEqual(have.content, want.content) ? {} : { content: want.content }),
      },
    });
  }

  for (const pageId of Object.keys(current).sort()) {
    if (target[pageId] === undefined) {
      deleted.push({ type: "PageDeleted", version: 1, payload: { tripId, pageId } });
    }
  }

  // An "edit" that changed neither field is a page differing only in a field no
  // command can write — dropped rather than emitted, so an undo cannot produce
  // a no-op event that the next comparison will ask for again.
  const realEdits = edited.filter(
    (e) => e.type === "PageEdited" && (e.payload.title !== undefined || e.payload.content !== undefined),
  );
  return [...created, ...realEdits, ...deleted];
}

export type PageDecision =
  | { ok: true; events: PageEvent[] }
  | { ok: false; rejection: { code: string; message: string } };

export const OVERVIEW_UNDELETABLE =
  "The Overview comes with the trip and cannot be deleted. You can empty it instead.";

/**
 * Today's seed key (M52; `TODAY_SEED_KEY` in `@tc/pages`, which this package
 * cannot import). Today is undeletable by its key rather than a `kind`: a
 * key no edit moves is identity enough.
 * `apps/web/src/server/undeletablePages.contract.test.ts` fails if this rule
 * and `isUndeletablePage` disagree.
 */
const TODAY_SEED_KEY = "today";

export const TODAY_UNDELETABLE =
  "Today comes with the trip and cannot be deleted. You can reset it to its default instead.";

/** The refusal for deleting this page, or `null` for a page that may go. */
export function undeletableReason(page: { kind?: PageKind | null | undefined; seedKey: string | null }): string | null {
  if (page.kind === OVERVIEW_KIND) return OVERVIEW_UNDELETABLE;
  if (page.seedKey === TODAY_SEED_KEY) return TODAY_UNDELETABLE;
  return null;
}

/**
 * A page command against the page aggregate.
 *
 * The refusals mirror `deletePage`'s in `server/planning/pages.ts`, which is where they
 * lived when the table was the only source of truth — same wording, so the
 * message a reader sees does not depend on which path refused them.
 */
export function decidePageCommand(
  state: PagesState,
  command: PageCommand,
  /**
   * Who is running this command, used as the OWNER of a page it creates.
   *
   * Passed in rather than read off the command, for the reason AGENTS.md
   * invariant 6c gives: the planning domain never reads identity from a
   * request. The server knows the actor and hands it down, exactly as it does
   * when stamping the envelope.
   */
  actorId: string,
): PageDecision {
  switch (command.type) {
    case "CreatePage": {
      if (state[command.pageId] !== undefined) {
        return { ok: false, rejection: { code: "page-exists", message: "That page already exists." } };
      }
      // A seed key is what makes a notebook one of the trip's defaults, so only
      // the seeder may write one, never a person's create.
      if (command.seedKey !== undefined && actorId !== SYSTEM_ACTOR_ID) {
        return { ok: false, rejection: { code: "seed-key-reserved", message: "Only a trip's default notebooks carry a seed key." } };
      }
      return {
        ok: true,
        events: [
          {
            type: "PageCreated",
            version: 1,
            payload: {
              tripId: command.tripId,
              pageId: command.pageId,
              title: command.title,
              context: command.context,
              content: command.content,
              // A page created through a command belongs to whoever ran it.
              // The seeded defaults carry `SYSTEM_ACTOR_ID` instead — they are
              // written by the backfill and the lazy seeder, never through
              // here, which is what keeps SPEC §7's "Comes with your trip"
              // line telling the truth.
              actorId,
              ...(command.seedKey === undefined ? {} : { seedKey: command.seedKey }),
            },
          },
        ],
      };
    }
    case "EditPage": {
      const current = state[command.pageId];
      if (current === undefined) {
        return { ok: false, rejection: { code: "page-not-found", message: "No such page." } };
      }
      const title = command.title !== undefined && command.title !== current.title ? command.title : undefined;
      const content =
        command.content !== undefined && !docsEqual(command.content, current.content)
          ? command.content
          : undefined;
      // **Nothing changed is not an error, and not an event either.** An
      // edit session can end where it began, and more than one of its commit
      // triggers can fire (leaving Editing, then `pagehide`) — writing that
      // would put a no-op entry in the history panel (ADR-036 decision 5).
      if (title === undefined && content === undefined) return { ok: true, events: [] };
      return {
        ok: true,
        events: [
          {
            type: "PageEdited",
            version: 1,
            payload: {
              tripId: command.tripId,
              pageId: command.pageId,
              ...(title === undefined ? {} : { title }),
              ...(content === undefined ? {} : { content }),
            },
          },
        ],
      };
    }
    case "DeletePage": {
      const current = state[command.pageId];
      if (current === undefined) {
        return { ok: false, rejection: { code: "page-not-found", message: "No such page." } };
      }
      // The fold keeps no kind of its own: it is the seed key's (`pageKindOf`),
      // as the `pages.kind` column is.
      const undeletable = undeletableReason({ kind: pageKindOf(current.seedKey), seedKey: current.seedKey });
      if (undeletable !== null) {
        return { ok: false, rejection: { code: "page-undeletable", message: undeletable } };
      }
      return {
        ok: true,
        events: [{ type: "PageDeleted", version: 1, payload: { tripId: command.tripId, pageId: command.pageId } }],
      };
    }
  }
}
