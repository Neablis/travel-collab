import { randomUUID } from "node:crypto";
import type { BatchableCommand, SetTripStyle, TripDetail, TripLineage, TripRole } from "@tc/contracts";
import { decideTripCommand, diffTripStates, evolveTrip, hydrate, type TripState } from "@tc/domain";
import { executeTripCreation, type CommandResult } from "./commands";
import { redactActivitiesFor } from "../access/bookingRedaction";
import { tripAccessFor, type TripAccessDenial } from "../access/trip-access";
import { readShareForClone } from "../access/shares";
import { demoTripDetail, demoTripHeadSeq } from "./demoTrip";
import { isDemoTripId } from "@/lib/demoTrip";
import { getTripHead } from "./history";
import { getTripDetail } from "./projections";

// Every day and activity id is remapped to a fresh UUID. Reusing source ids
// across streams is the KI-1 hazard (its post-mortem notes fork-with-lineage
// will want to preserve day ids — that is M11's decision to make, not a
// precedent this should set), and it keeps the two streams fully independent.
//
// M11 link 5 made that decision, and it is: NO, ids are not preserved. KI-1's
// own "reachability while it was open" note says preserving day ids across a
// clone is "the obvious implementation" and is exactly what would have made
// that latent diff bug active. The lineage pointer records the relationship
// instead — which is what the relationship actually is, and it costs nothing
// to carry.
function remapIds(state: TripState, tripId: string): TripState {
  const dayIds = new Map(state.days.map((d) => [d.dayId, randomUUID()]));
  const activityIds = new Map(Object.keys(state.activities).map((id) => [id, randomUUID()]));
  const remap = (m: Map<string, string>, id: string): string => m.get(id) ?? id;
  return {
    ...state,
    tripId,
    days: state.days.map((d) => ({
      dayId: remap(dayIds, d.dayId),
      activityIds: d.activityIds.map((id) => remap(activityIds, id)),
    })),
    backlog: state.backlog.map((id) => remap(activityIds, id)),
    activities: Object.fromEntries(
      Object.entries(state.activities).map(([id, a]) => [remap(activityIds, id), a]),
    ),
    // Dismissals are OCCURRENCE-scoped (KI-14) and a fresh trip has had no
    // occurrences; conflict ids also embed the old day/activity ids.
    dismissedConflictIds: [],
    // A copy starts with no "From Day N": the origins name the source's days.
    parkedFrom: {},
  };
}

/**
 * Copy a trip's planning state into a fresh stream owned by `actorId`.
 *
 * `source` is the state to copy — the CURRENT projection when duplicating your
 * own trip, or a REPLAY at the share's pinned seq when cloning a share link.
 * `lineage` is the pointer recorded at genesis: which trip, at which history
 * point, called what at the time (ADR-028).
 */
async function cloneFrom(
  source: TripDetail,
  lineage: TripLineage,
  actorId: string,
  name: string,
  // The cloner's role ON THE SOURCE, null when they hold no seat there (a share
  // link, the demo). Below editor, a booking's code and link stay behind.
  sourceRole: TripRole | null,
  // **M26 link 6c — SPEC §27: "Duplicate lands a real card named '(copy)' with
  // dates and travellers cleared — a copy is a starting point, not a
  // commitment."**
  //
  // An option rather than an unconditional rule, and the milestone said to
  // check before making it one: all three copies share this function, and the
  // sentence is about DUPLICATE. "Make this trip mine" from `/demo` is somebody's
  // first trip, and a demo whose dates were stripped on the way in is a worse
  // example than one that keeps them; "Make this my trip" from a share link is
  // a copy of a particular state the holder chose to take, and its dates are
  // part of what they saw. Only `duplicateTrip` passes `true`.
  //
  // **Travellers need no clearing — they were never copied.** `diff.ts` does not
  // diff `members` ("tripId and members never differ between two states of one
  // trip"), so the copy's membership is whatever `CreateTrip` gave it: the
  // cloner, as owner, and nobody else. Stated here because §27 names both halves
  // and a reader checking the second one would otherwise go looking for code
  // that should not exist.
  { clearDates = false }: { clearDates?: boolean } = {},
): Promise<CommandResult> {
  const tripId = randomUUID();
  const create = { type: "CreateTrip", tripId, name, forkedFrom: lineage } as const;
  // Planning state only. The source's Notebook pages are NOT copied: pages are
  // a separate CRUD module referencing trips by id (ADR-014), and cloning prose
  // is template machinery, which is link 6's bet.

  // diffTripStates was built for exactly this transformation: given an empty
  // state and a target, emit the events that produce the target. Turning those
  // events back into commands keeps the copy inside the normal pipeline.
  //
  // The empty state is the copy's genesis, folded here rather than read back
  // after a write: the commands have to exist BEFORE anything is written so the
  // creation and the contents can be one transaction (below). It is the same
  // decide + evolve the pipeline runs on `CreateTrip`, so it is the state the
  // follow-up will be decided against.
  //
  // The target's name must be the COPY's name, not the source's. CreateTrip
  // already sets it; if the target still carried the source name the diff
  // would emit a TripNameSet stripping the change straight back off — the copy
  // would silently end up sharing the original's name.
  //
  // `forkedFrom` is taken from the copy's own genesis state for the same
  // reason: the source's lineage (if it was itself a clone) is not this trip's,
  // and lineage is not diffable anyway — no command changes it.
  const genesis = decideTripCommand(null, create, { actorId });
  if (!genesis.ok) return { ok: false, error: genesis.rejection };
  const empty = genesis.events.reduce<TripState | null>(evolveTrip, null)!;
  const target = {
    ...remapIds(hydrate({ ...source, activities: redactActivitiesFor(sourceRole, source.activities) }), tripId),
    name,
    forkedFrom: empty.forkedFrom,
    // The DAYS stay and only their anchor goes: the shape of the trip is what
    // was worth copying, and an undated day is this build's ordinary state
    // (`startDate` is what gives days their dates — see `dates.ts`). Clearing
    // the days too would make Duplicate a rename of an empty trip.
    ...(clearDates ? { startDate: null } : {}),
  };
  // `eventToCommand` is total over what an empty→target diff can emit, and
  // throws by construction if that ever stops being true — before any write.
  const commands = diffTripStates(empty, target).map((e) => eventToCommand(e, tripId));

  // **Creation and contents are ONE transaction** (KI-2026-09-25-h). The copy
  // used to be `CreateTrip` in its own transaction, then the batch, then a
  // compensating `DeleteTrip` if the batch failed — and when that delete failed
  // too, a bare "<name> (copy)" stayed live in the cloner's list with none of
  // the plan in it. `executeTripCreation` rolls the genesis back with the
  // contents on a refusal or a throw alike, so a failed copy leaves no stream.
  // Two appends inside it, so the copy's history reads "created", then the
  // copied plan, exactly as before.
  return executeTripCreation(create, commands, actorId);
}

/** What `duplicateTrip` answers each access denial with; the route maps the code to a status. */
const DUPLICATE_DENIALS: Record<TripAccessDenial, { code: string; message: string }> = {
  "not-found": { code: "not-found", message: "This trip does not exist." },
  forbidden: { code: "forbidden", message: "Not a member of this trip." },
  "malformed-trip": { code: "malformed-trip", message: "This trip could not be read." },
};

/**
 * "Duplicate trip" — a copy of a trip you can already see, at its current
 * history point.
 *
 * **A viewer may duplicate, and that is a deliberate decision** (ADR-028), not
 * inherited from the membership-only check this replaced. Cloning creates a
 * NEW stream owned by the cloner; it takes nothing from the source and grants
 * nothing on it. A viewer can already read every stop, day and cost through
 * the board, so refusing them a copy protects nothing and only makes the
 * product feel arbitrary.
 */
export async function duplicateTrip(sourceTripId: string, actorId: string): Promise<CommandResult> {
  // "Make this trip mine", from a demo at `/demo/<slug>`, is this same endpoint
  // (ADR-031). It has to branch before the membership check below rather than
  // satisfy it: the demo grants every visitor `viewer` at the access seam, but
  // its member list names invented people, so `tripAccessFor` would refuse a real
  // account. Everything after this line — the id remap, the diff, the one
  // transaction that creates and fills the copy — is the path any other copy
  // takes.
  if (isDemoTripId(sourceTripId)) return cloneDemoTrip(sourceTripId, actorId);
  // The access seam first, so a stranger is answered as for a healthy trip
  // even when the stored doc will not parse, and only a member is told it is
  // broken (KI-2026-10-28-c).
  const access = await tripAccessFor(actorId, sourceTripId, "viewer");
  if (!access.ok) return { ok: false, error: DUPLICATE_DENIALS[access.denial] };
  // The projection itself, not the seam's overlaid detail: the copy is of the
  // planning state, and its members and recosted totals are not part of that.
  const source = await getTripDetail(sourceTripId);
  if (source === null) {
    return { ok: false, error: DUPLICATE_DENIALS["not-found"] };
  }
  if (source.status === "deleted") {
    return { ok: false, error: { code: "trip-deleted", message: "This trip has been deleted." } };
  }
  const atSeq = await getTripHead(sourceTripId);
  if (atSeq === null) {
    return { ok: false, error: DUPLICATE_DENIALS["not-found"] };
  }
  return cloneFrom(
    source,
    { tripId: sourceTripId, atSeq, name: source.name },
    actorId,
    `${source.name} (copy)`,
    access.role,
    { clearDates: true },
  );
}

/**
 * "Make this my trip" — a copy taken from a share link, by someone who may be
 * no relation to the trip at all.
 *
 * The copy is of the PINNED state, not the current one: the link showed a
 * particular point in history and that is what its holder chose to take. Any
 * other answer means the button copies something the person never saw.
 */
export async function cloneSharedTrip(token: string, actorId: string): Promise<CommandResult> {
  const shared = await readShareForClone(token);
  if (!shared.ok) {
    const code = shared.error.code === "not-found" ? "not-found" : "share-unavailable";
    return { ok: false, error: { code, message: shared.error.message } };
  }
  const { detail, tripId, atSeq, name } = shared.value;
  return cloneFrom(detail, { tripId, atSeq, name }, actorId, `${name} (copy)`, null);
}

/**
 * A demo trip, copied into a real one the visitor owns.
 *
 * The same `cloneFrom` every other copy goes through, handed a `TripDetail`
 * that was folded in memory instead of read out of Postgres (ADR-031). What
 * lands in their list is an ordinary trip built by the ordinary command
 * pipeline; nothing about it remembers it came from a fixture except the
 * lineage pointer.
 *
 * **Not `<name> (copy)`.** Every other clone is a copy of something the person
 * can already see in their own list, and needs telling apart from it. This is
 * somebody's first trip, and it is theirs — naming it "(copy)" would frame the
 * demo as the real one.
 *
 * The lineage names the demo's id (`lib/demoTrip.ts`), a real UUID naming no row. `forkedFrom` is
 * display-only text today ("Copied from …, as it was at change N"), and this is
 * the trade the demo is worth: the alternative, `forkedFrom: null`, tells the
 * person who just copied the demo that their trip came from nowhere.
 */
async function cloneDemoTrip(demoTripId: string, actorId: string): Promise<CommandResult> {
  const detail = demoTripDetail(demoTripId);
  return cloneFrom(
    detail,
    { tripId: detail.tripId, atSeq: demoTripHeadSeq(demoTripId), name: detail.name },
    actorId,
    detail.name,
    null,
  );
}

// The diff emits the same event set the batchable commands produce, plus the
// trip's style, so the mapping is total over what diffTripStates can return
// for an empty→target run.
function eventToCommand(
  event: ReturnType<typeof diffTripStates>[number],
  tripId: string,
): BatchableCommand | SetTripStyle {
  switch (event.type) {
    case "DayAdded":
      return { type: "AddDay", tripId, dayId: event.payload.dayId };
    case "TripStartDateSet":
      return { type: "SetTripDates", tripId, startDate: event.payload.startDate, endDate: null, newDayIds: [] };
    case "TripCurrencySet":
      return { type: "SetTripCurrency", tripId, currency: event.payload.currency };
    case "TripBudgetSet":
      return { type: "SetTripBudget", tripId, budget: event.payload.budget };
    case "TripNameSet":
      return { type: "SetTripName", tripId, name: event.payload.name };
    case "TripStyleSet":
      return { type: "SetTripStyle", tripId, pace: event.payload.pace, tags: event.payload.tags };
    case "ActivityAdded":
      // ActivityAdded event payloads use explicit null for "unset" fields
      // (they're stored as jsonb forever); AddActivity the command uses
      // .optional() rather than .nullable() for the same fields, so null
      // must be normalized to undefined before it will pass validation.
      return {
        type: "AddActivity", tripId,
        activityId: event.payload.activityId,
        dayId: event.payload.dayId ?? undefined,
        title: event.payload.title,
        timeWindow: event.payload.timeWindow ?? undefined,
        location: event.payload.location ?? undefined,
        notes: event.payload.notes ?? undefined,
        anchors: event.payload.anchors,
        kind: event.payload.kind,
        tags: event.payload.tags,
        cost: event.payload.cost ?? undefined,
        mode: event.payload.mode ?? undefined,
        endLocation: event.payload.endLocation ?? undefined,
        pendingReason: event.payload.pendingReason ?? undefined,
        flightNumber: event.payload.flightNumber ?? undefined,
        // A copy of a redacted read has no null provider to carry over.
        booking: event.payload.booking ? { ...event.payload.booking, provider: event.payload.booking.provider ?? undefined } : undefined,
      };
    case "ActivityMoved":
      return {
        type: "MoveActivity", tripId,
        activityId: event.payload.activityId,
        toDayId: event.payload.toDayId,
        position: event.payload.position,
      };
    default:
      throw new Error(`cloneTrip: unexpected event ${event.type} from an empty-state diff`);
  }
}
