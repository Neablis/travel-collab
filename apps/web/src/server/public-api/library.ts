import { z } from "zod";
import { SavedDay, SavedDayVisibility, type Location, type TripDetail } from "@tc/contracts";
import { titleNameVerdict } from "@/server/ai/geocodeNameMatch";
import {
  captureDays,
  deleteSavedDay,
  getSavedDay,
  listSavedDays,
  setSavedDayVisibility,
  storeSavedDay,
  withoutDateAnchors,
  type RemovedDateAnchor,
} from "@/server/library/savedDays";
import { PublicApiError } from "./commands";
import { foldToSlug } from "@/lib/playbookUrls";
import {
  decodeKeyedCursor,
  keyedCursor,
  type CollectionDef,
  type CollectionItem,
  type HandlerContext,
  type ResourceDef,
} from "./route";

// **The declarations `/v1/library` and `/v1/playbooks` share** (ADR-050).
//
// Both are views over the same `saved_days` rows — ADR-048 made a Playbook a
// saved day, and refused a second publishable object type — so the two URL
// trees are two spellings of one set of handlers, not two implementations that
// agree today. `/v1/library` is published and frozen: what lives here was moved
// out of its route files byte for byte, and its `openapi.json` entries are the
// check that it stayed that way.

/**
 * **A saved day as `/v1/library` publishes it: `SavedDay` without `version` and
 * `summary`.** Both arrived with ADR-050's Pass A, for `/v1/playbooks`; the
 * library is published and frozen, so its answers and its `openapi.json`
 * entries stay what they were. Derived by `.omit` rather than copied, so every
 * other field still moves with the contract. The wrapper answers a resource's
 * `shape.data`, which strips the two keys; the collection below parses each
 * item through this for the same effect.
 */
export const LibraryDay = SavedDay.omit({ version: true, summary: true });

/**
 * `?visibility=`, `?q=` and `?view=` on `GET /v1/playbooks` (ADR-050, Pass A;
 * M66 D9). The library's list takes no query.
 */
const PlaybookListQuery = z.object({
  visibility: SavedDayVisibility.optional(),
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Only Playbooks whose name or a city contains this text, ignoring case and accents."),
  view: z
    .enum(["full", "summary"])
    .optional()
    .describe("`summary` answers each Playbook without its stops: id, name, visibility, day count, cities, version and url."),
});

/**
 * `GET` over your saved days, newest first, keyset-paged. `summary` is the only
 * difference — plus, for `/v1/playbooks` alone, an optional `?visibility=`
 * filter. `/v1/library` does not pass `filterable`, so it declares no query and
 * its `openapi.json` entry does not move.
 */
export function savedDayCollection(
  summary: string,
  options: {
    readonly filterable?: boolean;
    readonly item?: z.ZodType<{ savedDayId: string; createdAt: string }>;
    /**
     * The records a page of stored days is answered as, before `item` parses
     * them. `/v1/playbooks` passes `asPlaybooks`, which adds the keys its
     * `item` requires; omitted, each day is parsed as it is stored. `summary`
     * is what `?view=summary` makes of each record.
     */
    readonly view?: (days: z.infer<typeof SavedDay>[]) => Promise<unknown[]>;
    readonly summary?: (record: never) => unknown;
  } = {},
): CollectionDef<CollectionItem> {
  const item = options.item ?? SavedDay;
  const view = options.view ?? (async (days: z.infer<typeof SavedDay>[]) => days);
  return {
    summary,
    scope: "library:read",
    // `current:read` carries the library wholesale: a token that may read the
    // current trips may also read the saved days and Playbooks.
    orScope: "current:read",
    ...(options.filterable === true ? { query: PlaybookListQuery } : {}),
    collection: {
      item,
      cursorOf: (day: z.infer<typeof LibraryDay>) => keyedCursor(day.createdAt, day.savedDayId),
    },
    handle: async ({ actor, page, query }) => {
      const { visibility, q, view: shown } = (query as z.infer<typeof PlaybookListQuery> | undefined) ?? {};
      // Folded the way Discover matches a city (`foldToSlug`, KI-2026-10-05-d),
      // so "sao paulo" finds "São Paulo"; the lowercase comparison always
      // applies too. A q holding a character the fold would drop ("東京 trip",
      // "C++") is not folded, or it would match on its ASCII part alone.
      const needle = q?.toLowerCase();
      const folded = q !== undefined && /^[\p{Script=Latin}\p{N}\s-]+$/u.test(q) ? foldToSlug(q) : "";
      const hits = (text: string) =>
        text.toLowerCase().includes(needle!) || (folded !== "" && foldToSlug(text).includes(folded));
      // Filtered before paging, so a page is `limit` matching items and the
      // cursor stays a position in the filtered list.
      const all = (await listSavedDays(actor.userId)).filter(
        (d) =>
          (visibility === undefined || d.visibility === visibility) &&
          (needle === undefined || hits(d.name) || d.cities.some(hits)),
      );
      const after = decodeKeyedCursor(page.after);
      // `listSavedDays` is newest first with `savedDayId` breaking ties, so
      // "after" is strictly lower on that pair.
      const pageOf =
        after === null
          ? all.slice(0, page.limit)
          : all
              .filter(
                (d) =>
                  d.createdAt < after.sortKey ||
                  (d.createdAt === after.sortKey && d.savedDayId < after.id),
              )
              .slice(0, page.limit);
      const records = await view(pageOf);
      const answer = shown === "summary" && options.summary !== undefined ? options.summary : (r: unknown) => r;
      return records.map((r) => item.parse((answer as (r: unknown) => unknown)(r)));
    },
  };
}

/**
 * The source trip of a save, as the wrapper's gates delivered it.
 *
 * **The trip is in the body, and `route()` gates it there** (`trip: { body }`,
 * KI-2026-09-24-a) — confinement first, then the role, the same two gates a
 * `/trips/:id` path gets. This used to be a by-hand copy of them, and a
 * confined token never reached it.
 */
export function sourceTrip({ trip }: HandlerContext): TripDetail {
  // A declaration error if it ever fires: the route declared no body trip, or
  // its body schema lets the trip id be absent.
  if (trip === undefined) throw new Error("sourceTrip on a request the wrapper did not gate a trip for");
  return trip;
}

/**
 * One calendar-date anchor a write removed (ADR-050 decision 8). Every keep over
 * `v1` answers these — `/v1/playbooks`' creates, edits and imports, and since
 * API 1.26.0 `POST /v1/library` (KI-2026-09-25-b).
 */
export const PlaybookWarning = z.object({
  code: z.enum(["date-anchor-removed", "name-mismatch"]),
  /** The stop's index in `stops`. */
  stopIndex: z.number().int().nonnegative(),
  title: z.string(),
  message: z.string(),
});

/** What `withoutDateAnchors` removed, as the warnings a write answers with. */
export function warningsFor(removed: readonly RemovedDateAnchor[]): z.infer<typeof PlaybookWarning>[] {
  return removed.map((r) => ({
    code: "date-anchor-removed" as const,
    stopIndex: r.stopIndex,
    title: r.title,
    message: `"${r.title}" was anchored to ${r.from} to ${r.to}. A Playbook has no dates, so that anchor was removed; its other anchors were kept.`,
  }));
}

/**
 * One warning per stop whose `location` is named for a different place than its
 * `title` (D12): a pin from the wrong search, such as Manarola on "Riomaggiore".
 * Warn, never refuse — a `not-comparable` name (a local-script one, or a title
 * that names no place) passes silently, and the stop is saved as sent. Judged by
 * `titleNameVerdict`: a title is prose, so it is not held to the all-words rule
 * the place search's `nameMatch` uses.
 *
 * `previous`, an edit's stored stops, limits this to what the caller changed: a
 * stop with the same title and pin at the same index is resent, not re-pinned.
 */
export function nameMismatchWarnings(
  stops: readonly { title: string; location?: Location | null }[],
  previous: readonly { title: string; location?: Location | null }[] = [],
): z.infer<typeof PlaybookWarning>[] {
  return stops.flatMap((stop, stopIndex) => {
    const before = previous[stopIndex];
    const unchanged =
      before !== undefined &&
      before.title === stop.title &&
      before.location?.name === stop.location?.name &&
      // The pin backfill adds coordinates to a stored stop written as a name and
      // city, so a resent name-only stop differs in lat/lng without being changed.
      (stop.location?.lat === undefined && stop.location?.lng === undefined
        ? true
        : before.location?.lat === stop.location?.lat && before.location?.lng === stop.location?.lng);
    if (unchanged || stop.location == null || titleNameVerdict(stop.title, stop.location.name) !== "mismatch") return [];
    return [
      {
        code: "name-mismatch" as const,
        stopIndex,
        title: stop.title,
        message: `"${stop.title}" is pinned to "${stop.location.name}", which looks like a different place. It was saved as sent; search_places for the right pin and update the stop.`,
      },
    ];
  });
}

/**
 * `POST /v1/library`'s answer: the saved day as the library publishes it, plus
 * the anchors the keep removed. The field is on the create's answer only — the
 * day as stored, read back by `GET`, has no `warnings`.
 */
export const LibraryKept = LibraryDay.extend({ warnings: z.array(PlaybookWarning) });

/**
 * Keep `dayIds` of the gated source trip as one saved day, or throw the refusal.
 *
 * **Calendar-date anchors are stripped and reported**, as every other keep does
 * (`/v1/playbooks`, and the app's `POST /api/saved-days`): a saved day has no
 * dates, so "only 3–5 May" kept as-is would conflict in every other month
 * (KI-2026-09-25-b, ADR-050 decision 8).
 */
export async function keepDays(
  ctx: HandlerContext,
  input: { name: string; dayIds: readonly string[] },
): Promise<z.infer<typeof LibraryKept>> {
  const { actor } = ctx;
  const detail = sourceTrip(ctx);
  const captured = captureDays(detail, input.dayIds);
  if (!captured.ok) throw new PublicApiError(400, captured.error.message);
  const stripped = withoutDateAnchors(captured.value);
  const saved = await storeSavedDay({
    ownerId: actor.userId,
    name: input.name,
    stops: stripped.stops,
    dayCount: input.dayIds.length,
    sourceTripId: detail.tripId,
    sourceTripName: detail.name,
    now: new Date().toISOString(),
    context: { tripId: detail.tripId, dayIds: input.dayIds },
  });
  if (!saved.ok) throw new PublicApiError(400, saved.error.message);
  return LibraryKept.parse({ ...saved.value, warnings: warningsFor(stripped.removed) });
}

/**
 * `GET`, `PATCH` (visibility) and `DELETE` on one saved day, addressed by the
 * path segment `param`. The words are the caller's, so each tree says them in
 * its own noun; everything else is shared.
 *
 * **Publishing is a `PATCH` of a two-state field, not two verbs.** *"A patch is
 * a patch"* — the API does not need `/publish` and `/unpublish` endpoints to
 * express one boolean, and inventing them would leak how the UI happens to
 * present it.
 *
 * **Only `/v1/library` takes all three now.** `/v1/playbooks/{playbookId}` has
 * its own `GET` (published Playbooks are readable by anyone) and `PATCH`
 * (content edits, versioned) since ADR-050's Pass A, and shares `DELETE` alone
 * — so the library's `PATCH` still accepts exactly `{ visibility }`.
 */
export function savedDayItem(words: {
  readonly param: string;
  readonly summaries: { readonly get: string; readonly patch: string; readonly delete: string };
  readonly missing: string;
  readonly published: string;
}): { GET: ResourceDef; PATCH: ResourceDef; DELETE: ResourceDef } {
  const id = ({ params }: HandlerContext) => params[words.param]!;
  return {
    GET: {
      summary: words.summaries.get,
      scope: "library:read",
      // `current:read` carries the library wholesale, as on the list above.
      orScope: "current:read",
      response: LibraryDay,
      handle: async (ctx) => {
        const day = await getSavedDay(id(ctx), ctx.actor.userId);
        if (day === null) throw new PublicApiError(404, words.missing);
        return day;
      },
    },
    PATCH: {
      summary: words.summaries.patch,
      scope: "library:write",
      body: z.object({ visibility: SavedDayVisibility }),
      response: LibraryDay,
      handle: async (ctx) => {
        const updated = await setSavedDayVisibility(
          id(ctx),
          ctx.actor.userId,
          (ctx.body as { visibility: z.infer<typeof SavedDayVisibility> }).visibility,
        );
        if (updated === null) throw new PublicApiError(404, words.missing);
        return updated;
      },
    },
    DELETE: savedDayDelete({ ...words, summary: words.summaries.delete }),
  };
}

/** `DELETE` on one saved day — soft, and refused (409) while it is published. */
export function savedDayDelete(words: {
  readonly param: string;
  readonly summary: string;
  readonly missing: string;
  readonly published: string;
}): ResourceDef {
  const id = ({ params }: HandlerContext) => params[words.param]!;
  return {
    summary: words.summary,
    errors: [409],
    scope: "library:write",
    response: z.object({ savedDayId: z.string(), deleted: z.literal(true) }),
    handle: async (ctx) => {
      const outcome = await deleteSavedDay(id(ctx), ctx.actor.userId);
      if (outcome === "not-found") throw new PublicApiError(404, words.missing);
      if (outcome === "published") {
        // It exists and you own it; it is published, so unpublish it first.
        // 409, because the caller can fix this and the fix is one PATCH away.
        throw new PublicApiError(409, words.published, "invalid-request");
      }
      return { savedDayId: id(ctx), deleted: true as const };
    },
  };
}
