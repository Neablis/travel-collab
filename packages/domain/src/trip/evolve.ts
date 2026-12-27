import type { EventEnvelope, Money, TripEvent } from "@tc/contracts";
import type { TripState } from "./state";

// Off every list, and so off `parkedFrom` too: a stop that is not parked has
// no origin to name. A move back onto the rack writes it again.
function removeEverywhere(state: TripState, activityId: string): TripState {
  const { [activityId]: _origin, ...parkedFrom } = state.parkedFrom ?? {};
  void _origin;
  return {
    ...state,
    parkedFrom,
    backlog: state.backlog.filter((id) => id !== activityId),
    days: state.days.map((d) => ({
      ...d,
      activityIds: d.activityIds.filter((id) => id !== activityId),
    })),
  };
}

function withoutDay(parkedFrom: Record<string, string>, dayId: string): Record<string, string> {
  return Object.fromEntries(Object.entries(parkedFrom).filter(([, from]) => from !== dayId));
}

function insertAt(list: string[], id: string, position: number): string[] {
  const next = [...list];
  next.splice(Math.max(0, Math.min(position, next.length)), 0, id);
  return next;
}

// Replay totality guard, same contract as the TripCreated check below: an
// activity event naming a day the state doesn't have cannot be interpreted.
// Absorbing it silently (the old behavior) left the activity in `activities`
// but in no list at all — invisible, unreachable, undeletable. A stream that
// cannot be interpreted must fail loudly, not fold to a plausible wrong state.
// `decideTripCommand` rejects these before they can be written, so reaching
// this means the log itself is corrupt.
function requireDay(state: TripState, dayId: string, eventType: string): void {
  if (!state.days.some((d) => d.dayId === dayId)) {
    throw new Error(`${eventType} references unknown day ${dayId} — corrupt stream`);
  }
}

/**
 * The trip in its new currency. The budget and the prices that were in the old one keep their numbers
 * under the new code (ADR-008: there is no rate to convert by); a price in any other currency was set
 * so on purpose, and stays.
 */
function inCurrency(state: TripState, currency: string): TripState {
  const follow = (money: Money): Money => (money.currency === state.currency ? { ...money, currency } : money);
  return {
    ...state,
    currency,
    budget: state.budget && follow(state.budget),
    activities: Object.fromEntries(
      Object.entries(state.activities).map(([id, a]) => [id, a.cost ? { ...a, cost: follow(a.cost) } : a]),
    ),
  };
}

export function evolveTrip(state: TripState | null, event: TripEvent): TripState {
  if (event.type === "TripCreated") {
    return {
      tripId: event.payload.tripId,
      name: event.payload.name,
      members: [{ userId: event.payload.createdBy, role: "owner" }],
      forkedFrom: event.payload.forkedFrom,
      startDate: null,
      days: [],
      backlog: [],
      activities: {},
      dismissedConflictIds: [],
      currency: "USD",
      budget: null,
      status: "active",
    };
  }

  // Replay totality guard: a well-formed stream always starts with TripCreated.
  if (state === null) {
    throw new Error(`event ${event.type} arrived before TripCreated — corrupt stream`);
  }

  switch (event.type) {
    case "DayAdded":
      return {
        ...state,
        days: [...state.days, { dayId: event.payload.dayId, activityIds: [] }],
      };
    case "DayRemoved": {
      const day = state.days.find((d) => d.dayId === event.payload.dayId);
      return {
        ...state,
        days: state.days.filter((d) => d.dayId !== event.payload.dayId),
        backlog: [...state.backlog, ...(day?.activityIds ?? [])],
        // A day that is gone is no origin to name (M41 D6): neither for the
        // stops it held, parked here, nor for any parked from it earlier.
        parkedFrom: withoutDay(state.parkedFrom ?? {}, event.payload.dayId),
      };
    }
    case "TripStartDateSet":
      return { ...state, startDate: event.payload.startDate };
    case "TripCurrencySet":
      return inCurrency(state, event.payload.currency);
    case "TripBudgetSet":
      return { ...state, budget: event.payload.budget };
    case "TripStyleSet":
      return { ...state, pace: event.payload.pace, tags: [...event.payload.tags] };
    case "ActivityAdded": {
      const { activityId, dayId, title, timeWindow, location, notes, anchors, kind, tags, cost, bookedBy, participants, mode, endLocation, pendingReason, flightNumber, booking } =
        event.payload;
      const next: TripState = {
        ...state,
        activities: {
          ...state.activities,
          [activityId]: { title, timeWindow, location, notes, anchors, kind, tags, cost, bookedBy, participants, mode, endLocation, pendingReason, flightNumber, booking },
        },
      };
      if (dayId === null) return { ...next, backlog: [...next.backlog, activityId] };
      requireDay(state, dayId, "ActivityAdded");
      return {
        ...next,
        days: next.days.map((d) =>
          d.dayId === dayId ? { ...d, activityIds: [...d.activityIds, activityId] } : d,
        ),
      };
    }
    case "ActivityUpdated": {
      const { activityId, title, timeWindow, location, notes, anchors, kind, tags, cost, bookedBy, participants, mode, endLocation, pendingReason, flightNumber, booking } =
        event.payload;
      return {
        ...state,
        activities: {
          ...state.activities,
          [activityId]: { title, timeWindow, location, notes, anchors, kind, tags, cost, bookedBy, participants, mode, endLocation, pendingReason, flightNumber, booking },
        },
      };
    }
    case "ActivityMoved": {
      const { activityId, toDayId, position, fromDayId } = event.payload;
      const removed = removeEverywhere(state, activityId);
      if (toDayId === null) {
        // The day it left (M41 D6), exactly as the event says: the decider
        // carries a parked stop's origin through a reorder, and the diff
        // writes the target's, so `null` or an absent field (a move written
        // before M41) means none, and clears one.
        return {
          ...removed,
          backlog: insertAt(removed.backlog, activityId, position),
          parkedFrom: fromDayId == null ? removed.parkedFrom : { ...removed.parkedFrom, [activityId]: fromDayId },
        };
      }
      requireDay(state, toDayId, "ActivityMoved");
      return {
        ...removed,
        days: removed.days.map((d) =>
          d.dayId === toDayId
            ? { ...d, activityIds: insertAt(d.activityIds, activityId, position) }
            : d,
        ),
      };
    }
    case "ActivityRemoved": {
      const removed = removeEverywhere(state, event.payload.activityId);
      const activities = { ...removed.activities };
      delete activities[event.payload.activityId];
      return { ...removed, activities };
    }
    case "ConflictDismissed": {
      const id = event.payload.conflictId;
      if (state.dismissedConflictIds.includes(id)) return state;
      return { ...state, dismissedConflictIds: [...state.dismissedConflictIds, id].sort() };
    }
    case "ConflictUndismissed":
      return {
        ...state,
        dismissedConflictIds: state.dismissedConflictIds.filter((id) => id !== event.payload.conflictId),
      };
    case "TripNameSet":
      return { ...state, name: event.payload.name };
    case "TripDeleted":
      return { ...state, status: "deleted" };
    case "TripRestored":
      return { ...state, status: "active" };
  }
}

/**
 * `evolveTrip` for an event read from the log, where the envelope says who
 * issued it. The add's actor is recorded as the stop's `addedBy`; that is the
 * only use of the envelope. The live fold (`foldEnvelopes`) and the rebuild
 * (`projectTripDetails`) both step through here, so they agree.
 *
 * An accepted suggestion credits the person who suggested it, not the
 * reviewer who is the envelope's actor (Mitchell's call on PR 508). So does a
 * batch accept (`suggestions`) whose changes all have one author. A batch
 * mixing authors does not say which change made which stop, so it keeps the
 * actor (KI-2026-10-20-b).
 */
export function evolveTripEnvelope(
  state: TripState | null,
  event: TripEvent,
  envelope: Pick<EventEnvelope, "actorId"> & Partial<Pick<EventEnvelope, "origin">>,
): TripState {
  const next = evolveTrip(state, event);
  if (event.type === "ActivityAdded") {
    const origin = envelope.origin;
    const adder =
      origin?.kind === "suggestion" ? origin.authorId
      : origin?.kind === "suggestions" && origin.authorIds.length === 1 ? origin.authorIds[0]!
      : envelope.actorId;
    return { ...next, addedBy: { ...next.addedBy, [event.payload.activityId]: adder } };
  }
  if (event.type === "ActivityRemoved" && next.addedBy?.[event.payload.activityId] !== undefined) {
    const { [event.payload.activityId]: _gone, ...addedBy } = next.addedBy;
    void _gone;
    return { ...next, addedBy };
  }
  return next;
}
