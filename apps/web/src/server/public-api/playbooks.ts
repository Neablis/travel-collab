import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { AddActivity, SavedDay, SavedDayVisibility, SavedStop } from "@tc/contracts";
import {
  bundleKeyFor,
  PlaybookExportBundle,
  PlaybookImportBundle,
  playbookToBundle,
  toSavedSequence,
} from "@tc/fixtures";
import {
  captureDays,
  readableSavedDay,
  storeSavedDay,
  updatePlaybookContent,
  withoutDateAnchors,
  type RemovedDateAnchor,
} from "@/server/library/savedDays";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { dayPath } from "@/lib/playbookUrls";
import { db } from "@/server/db/client";
import { tripSummaries } from "@/server/db/schema";
import type { Actor } from "./actor";
import { PublicApiError } from "./commands";
import { nameMismatchWarnings, PlaybookWarning, sourceTrip, warningsFor } from "./library";
import type { HandlerContext, ResourceDef } from "./route";

// **What `/v1/playbooks` does that `/v1/library` does not** (ADR-050, Pass A):
// compose a Playbook from part of a trip or from the request body, edit its
// content under a version precondition, and read somebody else's published one.
// The declarations the two trees still share are in `library.ts`.

/**
 * At most this many stops in one Playbook written over `v1`. The day bound is
 * `CreateSavedDayInput`'s 366; this is the stop bound beside it, so an inline
 * body cannot be a 366-day, 50,000-stop document. The app's keep has no such
 * limit, and a trip-sourced keep here is held to it after the trip is read.
 */
export const MAX_PLAYBOOK_STOPS = 500;

/**
 * 2 MB — the ceiling an inline Playbook body declares, matching the import
 * endpoints'. 500 stops at the 2,000-character notes bound is ~1.1 MB before
 * titles and locations, so the wrapper's 1 MB default would refuse a
 * legitimate maximal Playbook; 2 MB is the same refusal line the file-shaped
 * version of the same document already has.
 */
const MAX_PLAYBOOK_BODY_BYTES = 2_000_000;

/**
 * **The two shapes a Playbook has, said where a caller reads them** (ADR-048,
 * ADR-050). An external consumer wrote grouped `days[].stops[]`, read back flat
 * `stops[]`, and went looking for an `id` that is spelled `savedDayId`. Both are
 * deliberate — a Playbook IS a saved day, stored as one ordered stop list — so
 * the reference says so on every operation that shows either shape.
 */
export const PLAYBOOK_SHAPE_DOC =
  "A Playbook is a view over saved days: the record is the same one `/v1/library` serves, and its id key " +
  "is `savedDayId` (that value is the `playbookId` in these paths). Every Playbook record here also " +
  "carries `playbookId`, the same value, so either key works. Writes take stops grouped by day, " +
  "`days[].stops[]`; reads return them flat, `stops[]` in order with a 0-based `dayIndex` on each, plus " +
  "`dayCount` — deliberately (ADR-048, ADR-050). Group by `dayIndex` to get days back. `sourceKind` says " +
  "what `sourceTripId` is: `trip` for a Playbook kept from a trip, `inline` for one written in a request or " +
  "imported from a file, whose `sourceTripId` is minted and names no trip; `sourceName` is the credit either way.";

/**
 * **A Playbook as `/v1/playbooks` answers it: the saved-day record plus
 * `playbookId`** (Mitchell, 2026-09-30). A consumer reading
 * `/v1/playbooks/{playbookId}` looks for the key the path named; `savedDayId`
 * stays, so this is additive. The alias lives here, at the v1 boundary, rather
 * than in `SavedDay`: that contract is the app's too, `/v1/library` serves it
 * frozen, and neither has a Playbook to name.
 */
export const Playbook = SavedDay.extend({
  playbookId: SavedDay.shape.savedDayId.describe(
    "The same value as `savedDayId`: the id in `/v1/playbooks/{playbookId}`.",
  ),
  url: z.string().describe("Where the Playbook lives in the app: its public page once published, yours alone before."),
  sourceName: SavedDay.shape.sourceTripName.describe("The same value as `sourceTripName`: what the Playbook credits as its source."),
  sourceKind: z
    .enum(["trip", "inline"])
    .describe("`trip`: `sourceTripId` is a trip kept from. `inline`: written in a request or imported, and `sourceTripId` names no trip."),
});
export type Playbook = z.infer<typeof Playbook>;

/** A Playbook as `GET /v1/playbooks?view=summary` lists it: everything but the stops, plus `createdAt` for the cursor. */
export const PlaybookSummary = z.object({
  savedDayId: Playbook.shape.savedDayId,
  playbookId: Playbook.shape.playbookId,
  name: SavedDay.shape.name,
  visibility: SavedDayVisibility,
  dayCount: SavedDay.shape.dayCount,
  cities: SavedDay.shape.cities,
  version: SavedDay.shape.version,
  url: Playbook.shape.url,
  // The keyset cursor's position; the list is newest first on it.
  createdAt: SavedDay.shape.createdAt,
});
export type PlaybookSummary = z.infer<typeof PlaybookSummary>;

/** Where a Playbook lives in the app, from the one function the app's links use. */
function urlOf(day: SavedDay): string {
  return `${deploymentOrigin()}${dayPath(day)}`;
}

/**
 * Saved days, answered as Playbooks.
 *
 * `sourceKind` is derived, with no column: an inline write and a file import
 * mint `sourceTripId`, and a keep names a trip, so a source id with a trip
 * behind it is `trip`. A kept-from trip that has since been deleted still reads
 * `trip`: a delete is soft (`TripDeleted` sets `status`), so its summary row stays.
 * One query for the lot.
 */
export async function asPlaybooks(days: readonly SavedDay[]): Promise<Playbook[]> {
  const ids = [...new Set(days.map((d) => d.sourceTripId))];
  const real =
    ids.length === 0
      ? []
      : await db.select({ id: tripSummaries.tripId }).from(tripSummaries).where(inArray(tripSummaries.tripId, ids));
  const trips = new Set(real.map((r) => r.id));
  return days.map((day) => ({
    ...day,
    playbookId: day.savedDayId,
    url: urlOf(day),
    sourceName: day.sourceTripName,
    sourceKind: trips.has(day.sourceTripId) ? "trip" : "inline",
  }));
}

/** A saved day, answered as a Playbook. */
export async function asPlaybook(day: SavedDay): Promise<Playbook> {
  return (await asPlaybooks([day]))[0]!;
}

/** A Playbook as `view=summary` lists it: everything but the stops. */
export function asSummary(playbook: Playbook): PlaybookSummary {
  const { savedDayId, playbookId, name, visibility, dayCount, cities, version, url, createdAt } = playbook;
  return { savedDayId, playbookId, name, visibility, dayCount, cities, version, url, createdAt };
}

/** 1..366 — the bound `CreateSavedDayInput.dayIds` already chose, and why is written there. */
const MAX_DAYS = 366;

/**
 * **One stop written inline: a `SavedStop` without its `dayIndex`.** The index
 * is the position of the day it is written in, so a caller cannot send one
 * that disagrees with where they put it. Derived from the contract rather than
 * copied, so a field `SavedStop` gains is a field this accepts.
 *
 * **`title` and `notes` take `AddActivity`'s bounds**, because `SavedStop`'s
 * are unbounded (it parses stored bytes) and a stop this accepts must be one
 * an apply can write: an empty or 201-character title would be stored here
 * and then refused by every apply and every export.
 */
const StopInput = SavedStop.omit({ dayIndex: true }).extend({
  title: AddActivity.shape.title,
  notes: AddActivity.shape.notes.unwrap().nullable().default(null),
  // Defaulted, so the served input schema lists them as optional (M66 D8): a
  // stop needs a `title` and, to be useful, a `location`; the rest is empty.
  timeWindow: SavedStop.shape.timeWindow.default(null),
  location: SavedStop.shape.location.default(null),
  cost: SavedStop.shape.cost.default(null),
  anchors: SavedStop.shape.anchors.default([]),
  tags: SavedStop.shape.tags.default([]),
  kind: SavedStop.shape.kind.default("planned"),
});

/** The days of an inline Playbook, in order. A day with no stops is a rest day. */
const InlineDays = z
  .array(z.object({ stops: z.array(StopInput) }))
  .min(1)
  .max(MAX_DAYS)
  .superRefine((days, ctx) => {
    const total = days.reduce((n, d) => n + d.stops.length, 0);
    if (total === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A Playbook needs at least one stop." });
    }
    if (total > MAX_PLAYBOOK_STOPS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `A Playbook may hold at most ${MAX_PLAYBOOK_STOPS} stops; these days hold ${total}.`,
      });
    }
  });

const Name = SavedDay.shape.name;
/** Optional on the way in, where the DTO's default would invent a value nobody sent. */
const Summary = SavedDay.shape.summary.removeDefault();

const FromTrip = z
  .object({
    name: Name,
    summary: Summary.optional(),
    source: z.object({
      tripId: z.string().guid(),
      days: z
        .array(
          z.object({
            dayId: z.string().guid(),
            activityIds: z
              .array(z.string().guid())
              .optional()
              .describe(
                "Keep only these activities of the day, in the trip's order (not this list's). Omitted = the whole day; [] = keep the day, empty.",
              ),
          }),
        )
        .min(1)
        .max(MAX_DAYS)
        .describe("The days to keep, in the order the Playbook will run them."),
    }),
  })
  .strict();

const Inline = z
  .object({
    name: Name,
    summary: Summary.optional(),
    sourceName: SavedDay.shape.sourceTripName
      .optional()
      .describe("Credited as the Playbook's source. Defaults to `name`."),
    days: InlineDays,
  })
  .strict();

/**
 * **Exactly one of two bodies.** Both objects are strict, so a body carrying
 * `source` AND `days` matches neither and is a 400 — the union is exclusive in
 * behaviour. The generator (`openapi.ts`, over zod's `z.toJSONSchema`) renders
 * a plain union as `anyOf`, and says so in the description rather than claiming
 * a `oneOf` it did not emit.
 */
export const CreatePlaybookBody = z
  .union([FromTrip, Inline])
  .describe(
    "Exactly one of: `{ name, summary?, source: { tripId, days } }` to keep days (or some of their activities) of a trip you can see, or `{ name, summary?, sourceName?, days: [{ stops }] }` to write one inline. Unknown fields are refused, so a body matching both shapes matches neither.",
  );
type CreatePlaybookBody = z.infer<typeof CreatePlaybookBody>;

/** An import said `public`; the Playbook it made is private until a `PATCH` publishes it. */
const VisibilityResetWarning = z.object({
  code: z.literal("visibility-reset"),
  message: z.string(),
});

/** What a create or an edit answers: the Playbook as stored, and what was changed on the way in. */
export const PlaybookWritten = z.object({ playbook: Playbook, warnings: z.array(PlaybookWarning) });
type PlaybookWritten = z.infer<typeof PlaybookWritten>;

export const PatchPlaybookBody = z
  .object({
    name: Name.optional(),
    summary: Summary.optional().describe("null clears it."),
    visibility: SavedDayVisibility.optional(),
    days: InlineDays.optional().describe(
      "Replaces every day and stop. Only while the Playbook is private.",
    ),
    expectedVersion: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("The `version` you read. Required to change `name`, `summary` or `days`."),
  })
  .strict()
  .superRefine((body, ctx) => {
    const content = body.name !== undefined || body.summary !== undefined || body.days !== undefined;
    if (!content && body.visibility === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Send at least one of name, summary, visibility or days.",
      });
    }
    if (content && body.expectedVersion === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedVersion"],
        message: "Changing name, summary or days needs the expectedVersion you read.",
      });
    }
  });
type PatchPlaybookBody = z.infer<typeof PatchPlaybookBody>;

/** Inline days → one indexed sequence. A day's position is its `dayIndex`; an empty day leaves a gap (ADR-048). */
function inlineStops(days: z.infer<typeof InlineDays>): SavedStop[] {
  return days.flatMap((day, dayIndex) => day.stops.map((stop) => ({ ...stop, dayIndex })));
}

/** Trimmed, and blank means none — how every writer here stores an authored summary. */
function summaryOf(summary: string | null | undefined): string | null {
  return summary === undefined || summary === null || summary.trim() === "" ? null : summary.trim();
}

/**
 * Keep part of a trip, or write a Playbook inline — either way one new
 * `saved_days` row, private, version 1.
 *
 * **An inline Playbook has no source trip, and the row needs one.**
 * `source_trip_id` is NOT NULL and has never been a foreign key: it is a
 * snapshot of where a Playbook came from (ADR-028/029), and the content
 * importer already stores a declared id that names no row
 * (`packages/fixtures/src/bundle/toPlaybooks.ts`). An inline Playbook gets a
 * freshly minted id there, so two inline Playbooks never claim a common
 * source, and `sourceTripName` is the caller's `sourceName`, or the Playbook's
 * own name when they gave none.
 */
async function createPlaybook(ctx: HandlerContext): Promise<PlaybookWritten> {
  const { actor } = ctx;
  const body = ctx.body as CreatePlaybookBody;
  let stops: SavedStop[];
  let source: { dayCount: number; tripId: string; tripName: string };
  if ("source" in body) {
    const detail = sourceTrip(ctx);
    const dayIds = body.source.days.map((d) => d.dayId);
    const keepOnly = new Map(
      body.source.days.flatMap((d) => (d.activityIds === undefined ? [] : [[d.dayId, d.activityIds] as const])),
    );
    const captured = captureDays(detail, dayIds, keepOnly);
    if (!captured.ok) throw new PublicApiError(400, captured.error.message);
    stops = captured.value;
    source = { dayCount: dayIds.length, tripId: detail.tripId, tripName: detail.name };
    // Only knowable after the trip is read; an inline body is refused by its schema.
    if (stops.length > MAX_PLAYBOOK_STOPS) {
      throw new PublicApiError(
        400,
        `A Playbook may hold at most ${MAX_PLAYBOOK_STOPS} stops; those days hold ${stops.length}.`,
      );
    }
  } else {
    stops = inlineStops(body.days);
    source = { dayCount: body.days.length, tripId: randomUUID(), tripName: body.sourceName ?? body.name.trim() };
  }

  const stripped = withoutDateAnchors(stops);
  const saved = await storeSavedDay({
    ownerId: actor.userId,
    name: body.name,
    summary: summaryOf(body.summary),
    stops: stripped.stops,
    dayCount: source.dayCount,
    sourceTripId: source.tripId,
    sourceTripName: source.tripName,
    now: new Date().toISOString(),
    context: { route: "POST /v1/playbooks", tripId: "source" in body ? source.tripId : null },
  });
  if (!saved.ok) throw new PublicApiError(400, saved.error.message);
  return {
    playbook: await asPlaybook(saved.value),
    warnings: [
      ...warningsFor(stripped.removed),
      // Only a pin the caller wrote: a kept trip's stops carry the titles and
      // places its owner chose, which are not the agent's search to check.
      ...("source" in body ? [] : nameMismatchWarnings(stripped.stops)),
    ],
  };
}

export const createPlaybookDef: ResourceDef = {
  summary: "Create a Playbook — from days (or some activities) of a trip you can see, or written inline",
  description: PLAYBOOK_SHAPE_DOC,
  scope: "library:write",
  body: CreatePlaybookBody,
  maxBodyBytes: MAX_PLAYBOOK_BODY_BYTES,
  // A keep names its source trip in the body and is gated on it there; an
  // inline body names none, so it runs tripless and a trip-confined token is
  // refused on it (KI-2026-09-24-a).
  trip: {
    body: (body) => {
      const parsed = body as CreatePlaybookBody;
      return "source" in parsed ? parsed.source.tripId : null;
    },
  },
  role: "viewer",
  response: PlaybookWritten,
  // A dropped connection after a create leaves the caller unable to tell
  // whether it landed; a retry without a key keeps the Playbook twice (ADR-051).
  idempotent: true,
  handle: createPlaybook,
};

const playbookId = ({ params }: HandlerContext) => params["playbookId"]!;
const MISSING = "No such playbook.";

/**
 * **Yours, or anybody's published one** — `readableSavedDay`, the read rule the
 * public library and the apply already rest on. Somebody else's private
 * Playbook is the same 404 as one that does not exist.
 */
export const getPlaybookDef: ResourceDef = {
  summary: "Get a Playbook — yours, or anyone's published one — every day and stop in order",
  description: PLAYBOOK_SHAPE_DOC,
  scope: "library:read",
  // `current:read` carries the library wholesale, as on the Playbook list.
  orScope: "current:read",
  response: Playbook,
  handle: async (ctx) => {
    const day = await readableSavedDay(playbookId(ctx), ctx.actor.userId);
    if (day === null) throw new PublicApiError(404, MISSING);
    return asPlaybook(day);
  },
};

export const patchPlaybookDef: ResourceDef = {
  summary: "Edit one of your Playbooks — rename it, summarise it, replace its days, or publish it",
  errors: [409],
  description: PLAYBOOK_SHAPE_DOC,
  scope: "library:write",
  body: PatchPlaybookBody,
  maxBodyBytes: MAX_PLAYBOOK_BODY_BYTES,
  response: PlaybookWritten,
  handle: async (ctx) => {
    const body = ctx.body as PatchPlaybookBody;
    let days: { stops: SavedStop[]; dayCount: number } | undefined;
    let removed: RemovedDateAnchor[] = [];
    let mismatched: ReturnType<typeof nameMismatchWarnings> = [];
    if (body.days !== undefined) {
      const stripped = withoutDateAnchors(inlineStops(body.days));
      days = { stops: stripped.stops, dayCount: body.days.length };
      removed = stripped.removed;
      // Days are replaced whole, so every kept stop arrives again; only a new or
      // re-pinned one is the caller's own search to check.
      const stored = await readableSavedDay(playbookId(ctx), ctx.actor.userId);
      mismatched = nameMismatchWarnings(stripped.stops, stored?.stops);
    }
    const outcome = await updatePlaybookContent(playbookId(ctx), ctx.actor.userId, {
      name: body.name,
      summary: body.summary,
      days,
      visibility: body.visibility,
      expectedVersion: body.expectedVersion,
    });
    if (outcome.ok) return { playbook: await asPlaybook(outcome.value), warnings: [...warningsFor(removed), ...mismatched] };
    switch (outcome.reason) {
      case "not-found":
        throw new PublicApiError(404, "No such playbook of yours.");
      case "invalid":
        throw new PublicApiError(400, outcome.message);
      case "stale":
        throw new PublicApiError(
          409,
          `This playbook is at version ${outcome.currentVersion}. Read it again and resend your change.`,
          "conflict",
          { currentVersion: outcome.currentVersion },
        );
      case "published":
        // Reviews rate the published content, so its days do not change under them.
        throw new PublicApiError(409, "This playbook is published. Unpublish it before editing its days.", "conflict");
    }
  },
};

// ---------------------------------------------------------------------------
// A Playbook as a file (ADR-050, Pass C)
// ---------------------------------------------------------------------------

/**
 * `GET /v1/playbooks/{playbookId}/export` — the Playbook as a one-playbook
 * `content-bundle/v1` file, readable on `GET`'s terms (yours, or published).
 *
 * The body is built by `playbookToBundle` in `@tc/fixtures`, beside the
 * importer's own conversion, so the round trip is testable without a database.
 * What the file leaves out (the adds ledger, reviews, the source trip's id) is
 * listed there.
 */
export const exportPlaybookDef: ResourceDef = {
  summary: "Download a Playbook — yours, or anyone's published one — as a content-bundle file you can re-import",
  errors: [409],
  scope: "library:read",
  // `current:read` carries the library wholesale, as on the Playbook list.
  orScope: "current:read",
  response: PlaybookExportBundle,
  responseHeaders: {
    "Content-Disposition": "Names the download. The filename is the Playbook's name, slugified.",
  },
  handle: async (ctx) => {
    const day = await readableSavedDay(playbookId(ctx), ctx.actor.userId);
    if (day === null) throw new PublicApiError(404, MISSING);
    const file = PlaybookExportBundle.safeParse(playbookToBundle(day, { generatedAt: new Date().toISOString() }));
    if (!file.success) {
      // A stop the format cannot say: `SavedStop`'s title and notes are
      // unbounded, `BundleStop`'s are `AddActivity`'s. Refused rather than
      // trimmed — a file that silently shortened a stop is not a copy — and
      // 409 because the fix is an edit to the Playbook, not to this request.
      const issue = file.error.issues[0]!;
      throw new PublicApiError(
        409,
        `This playbook cannot be written as a file: ${issue.path.slice(1).join(".")} — ${issue.message}. Edit that stop and export again.`,
        "invalid-request",
        { path: issue.path },
      );
    }
    ctx.responseHeaders.set(
      "Content-Disposition",
      `attachment; filename="${bundleKeyFor({ tripId: day.savedDayId, name: day.name })}.json"`,
    );
    return file.data;
  },
};

/** 2 MB, `POST /v1/trips/import`'s ceiling: 500 stops is well under it, and a refusal past it is ours. */
const MAX_IMPORT_BYTES = 2_000_000;

export const PlaybookImported = z.object({
  playbook: Playbook,
  warnings: z.array(z.union([PlaybookWarning, VisibilityResetWarning])),
  sourceVersion: z
    .number()
    .int()
    .min(1)
    .nullable()
    .describe("The `version` the file said it was at, echoed and not trusted: the new Playbook is version 1."),
});
type PlaybookImported = z.infer<typeof PlaybookImported>;

/**
 * A file becomes a new Playbook of yours.
 *
 * **The file is content, never authority.** Its `ownerId` is ignored (the
 * caller owns what they import), its `visibility` is ignored (private; a
 * `public` file says so in a warning, and publishing is a `PATCH`), its
 * `version` is echoed back rather than stored, and its `sourceTrip.id` and
 * adds ledger are ignored — a fresh id names no row, as an inline Playbook's
 * does. Its `origin` IS kept: it only ever says who wrote the words.
 *
 * The stops take the content importer's conversion (`toSavedSequence`) and then
 * the same path `POST /v1/playbooks` does — date anchors stripped with a
 * warning, `storeSavedDay`'s write-path validation, `newSavedDayRow`'s one
 * construction of the row — so nothing here builds a row of its own.
 */
async function importPlaybook(actor: Actor, bundle: PlaybookImportBundle): Promise<PlaybookImported> {
  if (bundle.trips.length > 0) {
    throw new PublicApiError(
      400,
      `This file contains ${bundle.trips.length} ${bundle.trips.length === 1 ? "trip" : "trips"}. A playbook file carries one playbook and no trips; import a trip at POST /v1/trips/import.`,
    );
  }
  if (bundle.playbooks.length === 0) throw new PublicApiError(400, "This file contains no playbook to import.");
  if (bundle.playbooks.length > 1) {
    throw new PublicApiError(
      400,
      `This file contains ${bundle.playbooks.length} playbooks. Import takes one at a time.`,
    );
  }
  const file = bundle.playbooks[0]!;
  const { stops, dayCount } = toSavedSequence(file);
  if (dayCount > MAX_DAYS) {
    throw new PublicApiError(400, `That playbook has ${dayCount} days. The limit is ${MAX_DAYS}.`);
  }
  if (stops.length > MAX_PLAYBOOK_STOPS) {
    throw new PublicApiError(400, `That playbook has ${stops.length} stops. The limit is ${MAX_PLAYBOOK_STOPS}.`);
  }

  const stripped = withoutDateAnchors(stops);
  const saved = await storeSavedDay({
    ownerId: actor.userId,
    name: file.name,
    summary: summaryOf(file.summary),
    stops: stripped.stops,
    dayCount,
    sourceTripId: randomUUID(),
    sourceTripName: file.sourceTrip.name,
    authorKind: file.origin ?? bundle.bundle.origin,
    now: new Date().toISOString(),
    context: { route: "POST /v1/playbooks/import", bundle: bundle.bundle.id },
  });
  if (!saved.ok) throw new PublicApiError(400, saved.error.message);

  // Unlike an edit, every stop of an import is new to the caller, and a file an
  // agent wrote carries the same wrong pins an inline create does, so it is judged.
  const warnings: PlaybookImported["warnings"] = [...warningsFor(stripped.removed), ...nameMismatchWarnings(stripped.stops)];
  if (file.visibility === SavedDayVisibility.enum.public) {
    warnings.push({
      code: "visibility-reset",
      message: "The file said this playbook is public. An imported playbook starts private; publish it with PATCH { visibility: \"public\" }.",
    });
  }
  return { playbook: await asPlaybook(saved.value), warnings, sourceVersion: file.version ?? null };
}

export const importPlaybookDef: ResourceDef = {
  summary: "Create a Playbook of yours from a content-bundle file with one playbook in it (the format export produces)",
  operationId: "importPlaybook",
  scope: "library:write",
  body: PlaybookImportBundle,
  maxBodyBytes: MAX_IMPORT_BYTES,
  response: PlaybookImported,
  idempotent: true,
  handle: ({ actor, body }) => importPlaybook(actor, body as PlaybookImportBundle),
};
