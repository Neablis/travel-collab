import type { ActivityView, BatchableCommand, SuggestionChange, SuggestionVia, TripDetail } from "@tc/contracts";
import { predictBatch } from "@tc/predict";

// Spec W5: ghosts are a pure client overlay. Each pending change is predicted
// with the optimistic queue's own `predictBatch` on the confirmed trip, plus
// the pending changes it depends on, then diffed against that base. It skips a
// no-op sub-command as accepting will (W51), so a change is stale only when
// accepting it would be refused, a change already true throughout included. Nothing
// here is planning state — the server holds no projection of an unaccepted
// change (ADR-064), and neither does this.

export type GhostKind = "add" | "update" | "move" | "remove";

/** One thing a pending change would do, as the board draws it. */
export type Ghost = {
  changeId: string;
  suggestionId: string;
  authorId: string;
  description: string;
  kind: GhostKind;
  /** The stop this ghost is about; absent on trip-level and stale ghosts. */
  activityId?: string;
  /** The stop as it would be — for add, update and move. */
  activity?: ActivityView;
  /**
   * Where it lands (add, move, update) or the day it leaves (remove). `null` is
   * the unscheduled rack, as in `MoveActivity.toDayId`.
   */
  dayId?: string | null;
  dependsOn: string[];
  /** `assistant` when an editor's assistant turn stored it (ADR-067); absent for a person's own draft. */
  via?: SuggestionVia;
  /** The `dependsOn` changes still pending: this one cannot be accepted first (spec §2.7). */
  blockedBy: string[];
  /**
   * On a move: later updates to the same stop from the same suggestion, already
   * applied to `activity`, so the stop lands as it would end up (W79).
   */
  layered?: Ghost[];
  /** On an update shown on a move (`layered`): that move's change. */
  layeredOnto?: string;
};

/** Every pending change, filed by where the board shows it. */
export type SuggestionOverlay = {
  /** Every ghost about a stop, keyed by that stop — including stops a change adds. */
  byActivity: Map<string, Ghost[]>;
  /** Added stops, keyed by the day they land in; `null` is the rack. */
  byDay: Map<string | null, Ghost[]>;
  /**
   * One ghost per change with no stop on the board to sit on: trip fields,
   * days, and a change whose every stop is itself still only suggested. The
   * header chip lists these (spec §2.4).
   */
  tripLevel: Ghost[];
  /** One ghost per change that no longer predicts: "no longer applies" (§2.7). */
  stale: Ghost[];
  /**
   * One ghost per day a change adds, `dayId` the new day, in creation order —
   * the order they would be appended in. The board draws each as a ghost day.
   */
  newDays: Ghost[];
};

const ACCEPT_LIKE = { skipNoOps: true };

// Commands that change the trip rather than a stop. AddDay is not here: a new
// day is drawn as a ghost day, which its stops and its header sit on
// (`newDays`). SetTripDates can add days too, but it is a range edit and stays
// in the chip, its days with it.
const TRIP_LEVEL = new Set<BatchableCommand["type"]>([
  "SetTripName",
  "SetTripDates",
  "SetTripStartDate",
  "SetTripCurrency",
  "SetTripBudget",
  "RemoveDay",
]);

/**
 * Where each pending change in `changes` would show on `confirmed`. Pure: it
 * reads `confirmed` and never writes to it. Changes are taken in creation
 * order; anything not pending is ignored.
 */
export function suggestionOverlay(confirmed: TripDetail, changes: SuggestionChange[]): SuggestionOverlay {
  const overlay: SuggestionOverlay = { byActivity: new Map(), byDay: new Map(), tripLevel: [], stale: [], newDays: [] };
  // Stable sort: the server already orders by creation and position, and a
  // tie on `createdAt` (one suggestion's changes share it) keeps that order.
  const pending = changes
    .map((c, i) => [c, i] as const)
    .filter(([c]) => c.status === "pending")
    .sort(([a, i], [b, j]) => a.createdAt.localeCompare(b.createdAt) || i - j)
    .map(([c]) => c);
  const order = new Map(pending.map((c, i) => [c.id, i]));
  const byId = new Map(pending.map((c) => [c.id, c]));
  const confirmedPlacement = placements(confirmed);
  // Days a pending change adds. A change that lands on one depends on the change
  // that adds it (W9), which is older, so the day is here by the time it asks.
  const suggestedDays = new Set<string>();
  // Per change, in creation order: its ancestors sorted oldest first, and the
  // trip once it and all of them are applied (`null` if any is stale). Every
  // ancestor is older than its dependent (W9), so both are known by the time a
  // dependent asks.
  const lineage = new Map<string, string[]>();
  const outcome = new Map<string, TripDetail | null>();
  const ghostsOf = new Map<string, Ghost[]>();

  for (const change of pending) {
    const common = {
      changeId: change.id,
      suggestionId: change.suggestionId,
      authorId: change.authorId,
      description: change.description,
      dependsOn: change.dependsOn,
      blockedBy: change.dependsOn.filter((id) => byId.has(id)),
      ...(change.via === undefined ? {} : { via: change.via }),
    };

    // The base this change was drafted on: confirmed, plus every pending change
    // it depends on, transitively, in the order they were made. A dependency
    // that is no longer pending is accepted (so already in confirmed) or was
    // resolved away with its dependents (so not here either).
    const line = [...ancestors(change, byId)].sort((a, b) => order.get(a)! - order.get(b)!);
    lineage.set(change.id, line);
    // Start from the latest ancestor whose own lineage is exactly the ones
    // before it in `line`: its outcome is this base so far, already predicted.
    // A chain always reuses its parent, so it costs one prediction per change,
    // not one per ancestor (review of #311). Only what follows is replayed.
    let base: TripDetail | null = confirmed;
    let from = 0;
    for (let i = line.length; i > 0; i--) {
      if (lineage.get(line[i - 1]!)!.length === i - 1) {
        base = outcome.get(line[i - 1]!)!;
        from = i;
        break;
      }
    }
    for (const id of line.slice(from)) {
      if (base === null) break;
      const step = predictBatch(base, byId.get(id)!.commands, ACCEPT_LIKE);
      base = step.ok ? step.detail : null;
    }
    const predicted = base === null ? null : predictBatch(base, change.commands, ACCEPT_LIKE);
    outcome.set(change.id, predicted?.ok ? predicted.detail : null);
    if (base === null || predicted === null || !predicted.ok) {
      overlay.stale.push({ ...common, kind: guessKind(change.commands) });
      continue;
    }

    const ghosts = diff(base, predicted.detail, change.commands).map((g): Ghost => ({ ...common, ...g }));
    ghostsOf.set(change.id, ghosts);
    const tripLevel = change.commands.some((c) => TRIP_LEVEL.has(c.type));
    const baseDays = new Set(base.days.map((d) => d.dayId));
    const newDays = change.commands.some((c) => c.type === "AddDay") && !tripLevel
      ? predicted.detail.days.filter((d) => !baseDays.has(d.dayId)).map((d): Ghost => ({ ...common, kind: "add", dayId: d.dayId }))
      : [];
    for (const day of newDays) {
      overlay.newDays.push(day);
      suggestedDays.add(day.dayId!);
    }
    for (const ghost of ghosts) {
      push(overlay.byActivity, ghost.activityId!, ghost);
      if (ghost.kind === "add") push(overlay.byDay, ghost.dayId ?? null, ghost);
    }
    // "Anchored" means a stop or a day the reviewer can see on the board now,
    // a suggested day included: it is drawn, and so is the change that adds it.
    const anchored =
      newDays.length > 0 ||
      ghosts.some((g) =>
        g.kind === "add"
          ? g.dayId === null || confirmedPlacement.days.has(g.dayId!) || suggestedDays.has(g.dayId!)
          : confirmedPlacement.of.has(g.activityId!),
      );
    if (!anchored || tripLevel) {
      overlay.tripLevel.push({ ...common, kind: tripKind(change.commands) });
    }
  }
  layerUpdatesOntoMoves(pending, ghostsOf, outcome, lineage);
  return overlay;
}

// W79, Mitchell's walk, 2026-10-09: one suggestion moved "Flight home" to a
// new day and, as a separate change that depends on nothing, retimed it. Each
// change is predicted on its own base (W5), so the moved ghost carried the old
// time and the flight "isn't in the right place". For display only, a move
// takes every later update to the same stop from the same suggestion, predicted
// on top of the move's outcome, in order. Neither change's prediction, staleness
// nor acceptance moves: the update is still its own change.
function layerUpdatesOntoMoves(
  pending: SuggestionChange[],
  ghostsOf: Map<string, Ghost[]>,
  outcome: Map<string, TripDetail | null>,
  lineage: Map<string, string[]>,
): void {
  pending.forEach((change, i) => {
    for (const move of ghostsOf.get(change.id) ?? []) {
      if (move.kind !== "move") continue;
      let shown = outcome.get(change.id)!;
      for (const later of pending.slice(i + 1)) {
        // A descendant was already predicted on top of the move.
        if (later.suggestionId !== change.suggestionId || lineage.get(later.id)!.includes(change.id)) continue;
        const update = ghostsOf.get(later.id)?.find((g) => g.activityId === move.activityId);
        if (update?.kind !== "update" || update.layeredOnto !== undefined) continue;
        const step = predictBatch(shown, later.commands, ACCEPT_LIKE);
        const activity = step.ok ? step.detail.activities[move.activityId!] : undefined;
        if (!step.ok || activity === undefined) continue;
        shown = step.detail;
        move.activity = activity;
        (move.layered ??= []).push(update);
        update.layeredOnto = change.id;
      }
    }
  });
}

type Placement = { of: Map<string, { dayId: string | null; index: number }>; days: Set<string> };

function placements(detail: TripDetail): Placement {
  const of = new Map<string, { dayId: string | null; index: number }>();
  for (const day of detail.days) day.activityIds.forEach((id, index) => of.set(id, { dayId: day.dayId, index }));
  detail.backlog.forEach((id, index) => of.set(id, { dayId: null, index }));
  return { of, days: new Set(detail.days.map((d) => d.dayId)) };
}

// Classified by the outcome, not the command names, so a unit of several
// commands (W1) shows what it does to each stop. A position change counts as a
// move only for a stop the unit itself moved: removing or adding a stop shifts
// every later neighbour's index, and those neighbours were not suggested.
function diff(base: TripDetail, predicted: TripDetail, commands: BatchableCommand[]): Omit<Ghost, keyof GhostCommon>[] {
  const before = placements(base).of;
  const after = placements(predicted).of;
  const movedByUnit = new Set(commands.flatMap((c) => (c.type === "MoveActivity" ? [c.activityId] : [])));
  const out: Omit<Ghost, keyof GhostCommon>[] = [];
  const ids = new Set([...Object.keys(base.activities), ...Object.keys(predicted.activities)]);
  for (const activityId of ids) {
    const was = base.activities[activityId];
    const now = predicted.activities[activityId];
    const from = before.get(activityId);
    const to = after.get(activityId);
    if (!was && now) {
      out.push({ kind: "add", activityId, activity: now, dayId: to?.dayId ?? null });
    } else if (was && !now) {
      out.push({ kind: "remove", activityId, dayId: from?.dayId ?? null });
    } else if (was && now) {
      const moved =
        (from?.dayId ?? null) !== (to?.dayId ?? null) || (movedByUnit.has(activityId) && from?.index !== to?.index);
      if (moved) out.push({ kind: "move", activityId, activity: now, dayId: to?.dayId ?? null });
      else if (!deepEqual(was, now)) out.push({ kind: "update", activityId, activity: now, dayId: to?.dayId ?? null });
    }
  }
  return out;
}

type GhostCommon = Pick<Ghost, "changeId" | "suggestionId" | "authorId" | "description" | "dependsOn" | "blockedBy" | "via">;

function ancestors(change: SuggestionChange, byId: Map<string, SuggestionChange>): Set<string> {
  const seen = new Set<string>();
  const walk = (c: SuggestionChange) => {
    for (const id of c.dependsOn) {
      const parent = byId.get(id);
      if (!parent || seen.has(id)) continue;
      seen.add(id);
      walk(parent);
    }
  };
  walk(change);
  return seen;
}

// A stale change has no outcome to diff, so its kind is read off what it asked
// for — enough for the chip to say "remove" rather than "change".
function guessKind(commands: BatchableCommand[]): GhostKind {
  const first = commands[0]?.type;
  if (first === "AddActivity" || first === "AddDay") return "add";
  if (first === "RemoveActivity" || first === "RemoveDay") return "remove";
  if (first === "MoveActivity") return "move";
  return "update";
}

function tripKind(commands: BatchableCommand[]): GhostKind {
  if (commands.some((c) => c.type === "RemoveDay")) return "remove";
  if (commands.some((c) => c.type === "AddDay")) return "add";
  return "update";
}

function push<K>(map: Map<K, Ghost[]>, key: K, ghost: Ghost): void {
  const list = map.get(key);
  if (list) list.push(ghost);
  else map.set(key, [ghost]);
}

// Structural, and blind to key order and to a key that is present but
// `undefined`: the confirmed stop came over the wire, the predicted one out of
// the reducer, and neither difference is a change anyone made.
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bs = b as unknown[];
    return a.length === bs.length && a.every((x, i) => deepEqual(x, bs[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of keys) if (!deepEqual(ao[k], bo[k])) return false;
  return true;
}

/** Where every pending change shows: on the board, or in the header chip. */
export type SuggestionGhosts = {
  /** Ghosts by the day they land on and by the stop they mark — `Board`'s `suggestions`, less its review slot. */
  board: {
    days: Map<string, Ghost[]>;
    stops: Map<string, Ghost[]>;
    /**
     * A stop a pending change moves to ANOTHER day, drawn as a block there:
     * the day it goes to (Mitchell's preview comment, 2026-10-10). The stop
     * stays solid where it is — it is still on the confirmed plan — and says
     * where it is going, so it never reads as the suggestion itself.
     */
    movingTo: Map<string, string>;
  };
  /**
   * One ghost per change the board does draw, in creation order — the first it
   * was drawn by, so `dayId` is a day on the board. The header chip lists these
   * too (W74): a ghost is where a change is seen, not the only place it is decided.
   */
  onBoard: Ghost[];
  /** One ghost per change the board cannot draw — trip fields, days, the rack, untimed stops. */
  offBoard: Ghost[];
  /** One ghost per change that no longer applies. */
  stale: Ghost[];
  /**
   * One ghost per day a pending change adds, in the order they would be
   * appended after the trip's days. Each is drawn as a read-only ghost day,
   * its header carrying that change's actions.
   */
  newDays: Ghost[];
  /** The stops with no time that land on each of `newDays`. The river draws stops by time, so it draws none of these. */
  untimed: Map<string, Set<string>>;
  /** Every pending change this reader may see. */
  pending: SuggestionChange[];
};

// The board draws a change only where it can sit on a river, and everything
// else goes to the chip, so every pending change is reachable once (W42).
/**
 * The trip's pending suggestions, placed (spec §2.4). `TripProvider` runs it
 * once per list and trip, and the board and the header chip both read that
 * one result.
 *
 * Every change is PREDICTED on `trip`, the confirmed trip — a suggester's
 * unsent draft is already their optimistic board, and is not a ghost, and a
 * suggestion is never predicted on top of edits nobody has accepted (W5). It
 * is PLACED on `shown`, the trip the board draws, which carries the reader's
 * own unconfirmed edits (KI-2026-10-04-a): a marker can only sit on a stop the
 * board draws, so a change to a stop the reader has removed or taken off the
 * river is listed in the chip, not left on a marker nobody can see (W42).
 */
export function placeGhosts(trip: TripDetail, changes: SuggestionChange[], shown: TripDetail = trip): SuggestionGhosts {
  const overlay = suggestionOverlay(trip, changes);
  const tripLevel = new Set(overlay.tripLevel.map((g) => g.changeId));
  const days = new Map<string, Ghost[]>();
  const stops = new Map<string, Ghost[]>();
  const drawn = new Set<string>();
  // A suggested day is somewhere to land, as a day on the trip is.
  const dayIds = new Set([...shown.days.map((d) => d.dayId), ...overlay.newDays.map((g) => g.dayId!)]);
  const onRiver = new Set(shown.days.flatMap((d) => d.activityIds.filter((id) => shown.activities[id]?.timeWindow)));
  const first = new Map<string, Ghost>();
  // The ghost each drawn change was first drawn by: a move is a marker where
  // the stop is and a block where it lands, and the chip lists it once.
  const drawnBy = new Map<string, Ghost>();
  // Where each move drawn as a block landed, keyed `changeId activityId`: an
  // update shown on it (W79) is drawn there, not as a marker on the stop it
  // only moves away from.
  const landedAt = new Map<string, string>();
  const dayOf = new Map(shown.days.flatMap((d) => d.activityIds.map((id) => [id, d.dayId] as const)));
  const movingTo = new Map<string, string>();
  const untimed = new Map(overlay.newDays.map((g) => [g.dayId!, new Set<string>()]));
  for (const day of overlay.newDays) {
    drawn.add(day.changeId);
    if (!drawnBy.has(day.changeId)) drawnBy.set(day.changeId, day);
  }

  for (const [activityId, ghosts] of overlay.byActivity) {
    for (const ghost of ghosts) {
      if (!first.has(ghost.changeId)) first.set(ghost.changeId, ghost);
      // A change the overlay files as trip-level — a removed day, whose stops
      // it also moves to the rack — is shown only in the chip, not as markers too.
      if (tripLevel.has(ghost.changeId)) continue;
      // A timed stop landing on a day that is there now: a ghost block.
      const lands = (ghost.kind === "add" || ghost.kind === "move") && ghost.activity?.timeWindow;
      if (lands && typeof ghost.dayId === "string" && dayIds.has(ghost.dayId)) {
        push(days, ghost.dayId, ghost);
        drawn.add(ghost.changeId);
        if (!drawnBy.has(ghost.changeId)) drawnBy.set(ghost.changeId, ghost);
        if (ghost.kind === "move") {
          landedAt.set(`${ghost.changeId} ${activityId}`, ghost.dayId);
          if (dayOf.get(activityId) !== ghost.dayId && !movingTo.has(activityId)) movingTo.set(activityId, ghost.dayId);
        }
      }
      if ((ghost.kind === "add" || ghost.kind === "move") && !lands && typeof ghost.dayId === "string") {
        untimed.get(ghost.dayId)?.add(activityId);
      }
      // An update shown on a move's block: reviewed there, listed by its day.
      const host = ghost.layeredOnto === undefined ? undefined : landedAt.get(`${ghost.layeredOnto} ${activityId}`);
      if (host !== undefined) {
        drawn.add(ghost.changeId);
        if (!drawnBy.has(ghost.changeId)) drawnBy.set(ghost.changeId, { ...ghost, dayId: host });
        continue;
      }
      // A timed stop that is there now: a marker on it.
      if (ghost.kind !== "add" && onRiver.has(activityId)) {
        push(stops, activityId, ghost);
        drawn.add(ghost.changeId);
        if (!drawnBy.has(ghost.changeId)) drawnBy.set(ghost.changeId, ghost);
      }
    }
  }

  // Everything not drawn above: trip-level changes, then the rest in the
  // order their first ghost came.
  const offBoard = [
    ...overlay.tripLevel,
    ...[...first.values()].filter((g) => !drawn.has(g.changeId) && !tripLevel.has(g.changeId)),
  ];
  const order = new Map(changes.map((c, i) => [c.id, i]));
  return {
    board: { days, stops, movingTo },
    onBoard: [...drawnBy.values()].sort((a, b) => (order.get(a.changeId) ?? 0) - (order.get(b.changeId) ?? 0)),
    offBoard,
    stale: overlay.stale,
    newDays: overlay.newDays,
    untimed,
    pending: changes.filter((c) => c.status === "pending"),
  };
}
