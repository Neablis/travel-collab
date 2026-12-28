import {
  KIND_DETAIL_FIELDS,
  kindDetailFieldsOffKind,
  type ActivityKind,
  type CreateTrip,
  type TripCommand,
  type TripEvent,
} from "@tc/contracts";
import { detectConflicts, overBudgetConflicts } from "./conflicts";
import { rollupCosts } from "./costs";
import { daySpan, isCalendarDate } from "./dates";
import { tripStatesEqual } from "./equality";
import { evolveTrip } from "./evolve";
import type { ActivityState, TripState } from "./state";

export type Rejection = { code: string; message: string };
export type Decision =
  | { ok: true; events: TripEvent[] }
  | { ok: false; rejection: Rejection };

/**
 * `travellerCount` is the EFFECTIVE traveller count the server's read overlay
 * costs the trip for (ADR-060; travellers spec D1) — the log holds only its own
 * members, and not who of them is travelling, so the decider cannot know it.
 * Absent, the log's members decide, which is what replay and a caller with no
 * Access data (the demo trip, `predict`) want.
 */
export type DecideContext = { actorId: string; travellerCount?: number };

function ok(events: TripEvent[]): Decision {
  return { ok: true, events };
}

function reject(code: string, message: string): Decision {
  return { ok: false, rejection: { code, message } };
}

// M24, generalised by ADR-055. The command unions already refuse a command
// that STATES the contradiction; this is the half they cannot see — an update
// whose result would leave a `mode`/`endLocation` on a stop that is no longer
// transit, or a `pendingReason` on one that is no longer pending. Refused
// rather than silently cleared: dropping a field the caller did not mention is
// the silent-drop class KI-2026-09-05-o is about, and the fix is one explicit
// `mode: null` / `pendingReason: null` in the same command. Replay never
// reaches this: it is the decider, not `evolveTrip`.
//
// One code per kind the stray field belongs to, so M24's
// `travel-leg-off-transit` keeps meaning exactly what it meant.
const OFF_KIND_CODE: Partial<Record<ActivityKind, string>> = {
  transit: "travel-leg-off-transit",
  pending: "pending-reason-off-pending",
};

function kindDetailRejection(stop: Parameters<typeof kindDetailFieldsOffKind>[0]): Decision | null {
  const off = kindDetailFieldsOffKind(stop);
  if (off.length === 0) return null;
  const owner = KIND_DETAIL_FIELDS[off[0]!];
  const same = off.filter((field) => KIND_DETAIL_FIELDS[field] === owner);
  const others = off.length > same.length ? " (and more fields that belong to another kind)" : "";
  return reject(
    OFF_KIND_CODE[owner] ?? "field-off-kind",
    `Only a ${owner} stop can have ${same.join(" or ")}${others} — clear ${off.length > 1 ? "them" : "it"}, or keep the stop's kind as ${owner}.`,
  );
}

// A booking with none of its parts is no booking (M44 decision 1): store null,
// never `{}`, so "has a booking" is one check and clearing all three equals clearing.
function normalizeBooking(booking: ActivityState["booking"] | undefined): ActivityState["booking"] {
  if (booking === undefined || booking === null) return null;
  const { confirmation, provider, url } = booking;
  if (confirmation === undefined && provider === undefined && url === undefined) return null;
  return {
    ...(confirmation !== undefined ? { confirmation } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

/** What moves with the trip's currency: the budget and prices now in it. A price in any other was set so on purpose. */
function followers(state: TripState): { budget: boolean; activityIds: string[] } {
  return {
    budget: state.budget?.currency === state.currency,
    activityIds: Object.keys(state.activities).filter((id) => state.activities[id]!.cost?.currency === state.currency),
  };
}

function okUnlessNoOp(state: TripState, events: TripEvent[]): Decision {
  let next = state;
  for (const event of events) next = evolveTrip(next, event);
  if (tripStatesEqual(next, state)) {
    return reject("no-op", "This change would have no effect.");
  }
  return ok(events);
}

export function decideCreateTrip(
  state: TripState | null,
  command: CreateTrip,
  ctx: DecideContext,
): Decision {
  if (state !== null) {
    return reject("trip-already-exists", "A trip with this id already exists.");
  }
  return ok([
    {
      type: "TripCreated",
      version: 1,
      payload: {
        tripId: command.tripId,
        name: command.name,
        createdBy: ctx.actorId,
        // Passed through, never derived: the domain is pure and has no way to
        // know whether the ancestor exists or what it was called. The server's
        // clone path is the only caller that sets it and the only thing that
        // can check (server/planning/cloneTrip.ts).
        forkedFrom: command.forkedFrom,
      },
    },
  ]);
}

// KI-14. A dismissal is OCCURRENCE-scoped: "this instance is fine; if it comes
// back, tell me again." Conflict ids are content-derived, so an append-only
// `dismissedConflictIds` let a dismissal outlive the thing it dismissed —
// resolve an overlap, re-create it later, and the identical id was regenerated
// and silently filtered out, hiding a real current problem with no signal.
//
// So every command that stops a dismissed conflict from being detected also
// emits the matching `ConflictUndismissed`, keeping the invariant that
// `dismissedConflictIds` only ever holds ids of currently-detected conflicts.
// This lives in decide (not evolve) for two reasons: the log must carry the
// lapse or a replay resurrects the stale id, and running the conflict engine
// inside the reducer would make every projection rebuild O(events × activities²).
// The `length === 0` early-out means the overwhelmingly common case — no
// dismissals at all — costs nothing.
function lapsedDismissals(state: TripState, events: TripEvent[], ctx: DecideContext): TripEvent[] {
  if (state.dismissedConflictIds.length === 0) return [];
  let next = state;
  for (const event of events) next = evolveTrip(next, event);
  if (next.dismissedConflictIds.length === 0) return [];

  const live = new Set(liveConflictIds(next, ctx));
  return next.dismissedConflictIds
    .filter((id) => !live.has(id))
    .map((conflictId) => ({
      type: "ConflictUndismissed" as const,
      version: 1 as const,
      payload: { tripId: next.tripId, conflictId },
    }));
}

// The conflicts a reader is shown, which is what a dismissal is about. The
// over-budget one is recosted for `ctx.travellerCount` exactly as `recostDetail`
// recosts it at read time; judged on the log's members instead, a conflict the
// reader could see was refused as `conflict-not-found`, and a dismissed one
// lapsed on the next unrelated command (PR #289 review).
function liveConflictIds(state: TripState, ctx: DecideContext): string[] {
  const conflicts = detectConflicts(state);
  if (ctx.travellerCount === undefined) return conflicts.map((c) => c.id);
  return [
    ...conflicts.filter((c) => c.kind !== "over-budget"),
    ...overBudgetConflicts(state, rollupCosts(state, ctx.travellerCount).tripCostTotal),
  ].map((c) => c.id);
}

export function decideTripCommand(
  state: TripState | null,
  command: TripCommand,
  ctx: DecideContext,
): Decision {
  const decision = decideCommand(state, command, ctx);
  // `state === null` only survives decideCommand for CreateTrip, which has no
  // dismissals to lapse.
  if (!decision.ok || state === null) return decision;

  const lapsed = lapsedDismissals(state, decision.events, ctx);
  return lapsed.length === 0 ? decision : ok([...decision.events, ...lapsed]);
}

function decideCommand(
  state: TripState | null,
  command: TripCommand,
  ctx: DecideContext,
): Decision {
  if (command.type === "CreateTrip") return decideCreateTrip(state, command, ctx);
  if (state === null) return reject("trip-not-found", "This trip does not exist.");

  // A deleted trip accepts exactly one command: its own inverse. Everything
  // else is rejected rather than silently mutating a trip the user removed.
  if (state.status === "deleted" && command.type !== "RestoreTrip") {
    return reject("trip-deleted", "This trip has been deleted.");
  }

  if (
    command.type === "UndoLastChange" ||
    command.type === "RedoChange" ||
    command.type === "RevertToState"
  ) {
    return reject("history-command", "History commands are decided by decideHistoryCommand.");
  }

  switch (command.type) {
    case "AddDay":
      if (state.days.some((d) => d.dayId === command.dayId)) {
        return reject("day-already-exists", "A day with this id already exists.");
      }
      return ok([
        { type: "DayAdded", version: 1, payload: { tripId: command.tripId, dayId: command.dayId } },
      ]);
    case "RemoveDay":
      if (!state.days.some((d) => d.dayId === command.dayId)) {
        return reject("day-not-found", "This day does not exist.");
      }
      return ok([
        { type: "DayRemoved", version: 1, payload: { tripId: command.tripId, dayId: command.dayId } },
      ]);
    case "SetTripStartDate":
      // KI-77: `TripDate` checks shape, not the calendar, so "2026-02-30"
      // arrives here fully parsed. Reject it rather than emitting the event —
      // a persisted impossible start date makes `deriveDayDates` throw on
      // every subsequent projection, i.e. a trip that can never be read back.
      if (command.startDate !== null && !isCalendarDate(command.startDate)) {
        return reject("invalid-dates", "That is not a date on the calendar.");
      }
      return okUnlessNoOp(state, [
        {
          type: "TripStartDateSet",
          version: 1,
          payload: { tripId: command.tripId, startDate: command.startDate },
        },
      ]);
    case "SetTripDates": {
      const { startDate, endDate } = command;
      if (startDate === null && endDate !== null) {
        return reject("invalid-dates", "An end date needs a start date.");
      }
      // KI-77, same reason as SetTripStartDate above — and this path has a
      // second way to bite: `daySpan` below THROWS on a non-calendar date,
      // which would escape past this decider's own rejection contract.
      if (
        (startDate !== null && !isCalendarDate(startDate)) ||
        (endDate !== null && !isCalendarDate(endDate))
      ) {
        return reject("invalid-dates", "That is not a date on the calendar.");
      }
      const events: TripEvent[] = [];
      if (state.startDate !== startDate) {
        events.push({
          type: "TripStartDateSet",
          version: 1,
          payload: { tripId: command.tripId, startDate },
        });
      }
      // A null endDate means "set the start only" — day count is untouched.
      if (startDate !== null && endDate !== null) {
        const target = daySpan(startDate, endDate);
        if (target < 1) {
          return reject("invalid-dates", "The end date cannot be before the start date.");
        }
        const current = state.days.length;
        if (target > current) {
          const needed = target - current;
          if (command.newDayIds.length < needed) {
            return reject(
              "not-enough-day-ids",
              `This range needs ${needed} more day(s); ${command.newDayIds.length} id(s) were supplied.`,
            );
          }
          for (const dayId of command.newDayIds.slice(0, needed)) {
            events.push({ type: "DayAdded", version: 1, payload: { tripId: command.tripId, dayId } });
          }
        } else if (target < current) {
          // Remove from the TAIL: day 1 stays pinned to startDate, so no
          // surviving day is silently redated (a day's ordinal IS its date).
          for (const day of state.days.slice(target)) {
            events.push({ type: "DayRemoved", version: 1, payload: { tripId: command.tripId, dayId: day.dayId } });
          }
        }
      }
      return okUnlessNoOp(state, events);
    }
    case "SetTripCurrency":
      return okUnlessNoOp(state, [
        { type: "TripCurrencySet", version: 1, payload: { tripId: command.tripId, currency: command.currency, repriced: followers(state) } },
      ]);
    case "SetTripBudget":
      return okUnlessNoOp(state, [
        { type: "TripBudgetSet", version: 1, payload: { tripId: command.tripId, budget: command.budget } },
      ]);
    case "SetTripStyle":
      return okUnlessNoOp(state, [
        { type: "TripStyleSet", version: 1, payload: { tripId: command.tripId, pace: command.pace, tags: command.tags } },
      ]);
    case "AddActivity": {
      if (state.activities[command.activityId] !== undefined) {
        return reject("activity-already-exists", "An activity with this id already exists.");
      }
      if (command.dayId !== undefined && !state.days.some((d) => d.dayId === command.dayId)) {
        return reject("day-not-found", "This day does not exist.");
      }
      const offKind = kindDetailRejection({ ...command, kind: command.kind ?? "planned" });
      if (offKind) return offKind;
      return ok([
        {
          type: "ActivityAdded",
          version: 1,
          payload: {
            tripId: command.tripId,
            activityId: command.activityId,
            dayId: command.dayId ?? null,
            title: command.title,
            timeWindow: command.timeWindow ?? null,
            location: command.location ?? null,
            notes: command.notes ?? null,
            anchors: command.anchors ?? [],
            kind: command.kind ?? "planned",
            tags: command.tags ?? [],
            cost: command.cost ?? null,
            bookedBy: command.bookedBy ?? null,
            participants: command.participants ?? [],
            mode: command.mode ?? null,
            endLocation: command.endLocation ?? null,
            pendingReason: command.pendingReason ?? null,
            flightNumber: command.flightNumber ?? null,
            booking: normalizeBooking(command.booking),
          },
        },
      ]);
    }
    case "UpdateActivity": {
      const current = state.activities[command.activityId];
      if (current === undefined) {
        return reject("activity-not-found", "This activity does not exist.");
      }
      // Omitted = unchanged, null = cleared; the event snapshots the result.
      const kind = command.kind ?? current.kind;
      const mode = command.mode === undefined ? current.mode : command.mode;
      const endLocation = command.endLocation === undefined ? current.endLocation : command.endLocation;
      const pendingReason = command.pendingReason === undefined ? current.pendingReason : command.pendingReason;
      const flightNumber = command.flightNumber === undefined ? current.flightNumber : command.flightNumber;
      const offKind = kindDetailRejection({ kind, mode, endLocation, pendingReason, flightNumber });
      if (offKind) return offKind;
      return okUnlessNoOp(state, [
        {
          type: "ActivityUpdated",
          version: 1,
          payload: {
            tripId: command.tripId,
            activityId: command.activityId,
            title: command.title ?? current.title,
            timeWindow: command.timeWindow === undefined ? current.timeWindow : command.timeWindow,
            location: command.location === undefined ? current.location : command.location,
            notes: command.notes === undefined ? current.notes : command.notes,
            anchors: command.anchors === undefined ? current.anchors : command.anchors,
            kind,
            tags: command.tags ?? current.tags,
            cost: command.cost === undefined ? current.cost : command.cost,
            // `=== undefined`, not `??`: `bookedBy: null` is "nobody booked
            // this after all" and must clear, where `?? current` would read it
            // as "unchanged" and silently refuse the edit.
            bookedBy: command.bookedBy === undefined ? current.bookedBy : command.bookedBy,
            participants: command.participants ?? current.participants,
            mode,
            endLocation,
            pendingReason,
            flightNumber,
            booking: command.booking === undefined ? current.booking : normalizeBooking(command.booking),
          },
        },
      ]);
    }
    case "MoveActivity":
      if (state.activities[command.activityId] === undefined) {
        return reject("activity-not-found", "This activity does not exist.");
      }
      if (command.toDayId !== null && !state.days.some((d) => d.dayId === command.toDayId)) {
        return reject("day-not-found", "This day does not exist.");
      }
      return okUnlessNoOp(state, [
        {
          type: "ActivityMoved",
          version: 1,
          payload: {
            tripId: command.tripId,
            activityId: command.activityId,
            toDayId: command.toDayId,
            position: command.position,
            // From state, never the client (M41 D6), so it cannot name a day
            // the stop was not on. A stop already parked carries the day it
            // left before, so a reorder inside the rack keeps it.
            fromDayId:
              state.days.find((d) => d.activityIds.includes(command.activityId))?.dayId ??
              state.parkedFrom?.[command.activityId] ??
              null,
          },
        },
      ]);
    case "RemoveActivity":
      if (state.activities[command.activityId] === undefined) {
        return reject("activity-not-found", "This activity does not exist.");
      }
      return ok([
        {
          type: "ActivityRemoved",
          version: 1,
          payload: { tripId: command.tripId, activityId: command.activityId },
        },
      ]);
    case "DismissConflict": {
      if (!liveConflictIds(state, ctx).includes(command.conflictId)) {
        return reject("conflict-not-found", "This conflict is not currently active.");
      }
      if (state.dismissedConflictIds.includes(command.conflictId)) {
        return reject("conflict-already-dismissed", "This conflict is already dismissed.");
      }
      return ok([
        {
          type: "ConflictDismissed",
          version: 1,
          payload: { tripId: command.tripId, conflictId: command.conflictId },
        },
      ]);
    }
    case "SetTripName":
      return okUnlessNoOp(state, [
        { type: "TripNameSet", version: 1, payload: { tripId: command.tripId, name: command.name } },
      ]);
    case "DeleteTrip":
      return ok([{ type: "TripDeleted", version: 1, payload: { tripId: command.tripId } }]);
    case "RestoreTrip":
      if (state.status !== "deleted") {
        return reject("trip-not-deleted", "This trip is not deleted.");
      }
      return ok([{ type: "TripRestored", version: 1, payload: { tripId: command.tripId } }]);
  }
}
