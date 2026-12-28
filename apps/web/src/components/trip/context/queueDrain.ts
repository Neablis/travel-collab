import {
  sendTripCommand,
  sendTripUnits,
  type ApiResult,
  type BoardCommand,
  type CommandOutcome,
} from "@/lib/apiClient";
import { forgetLoss, holdLoss, leaveLosses, replayOutbox, unitsAhead, unitsUnseen } from "@/lib/net";
import { attachedAccount } from "@/lib/offline/device";
import { outbox, unitKey } from "@/lib/offline/outbox";
import { keepsUnsent } from "@/lib/offline/rules";
import { beginWrite, endWrite } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import type { PendingUnit } from "./optimistic";
import { unloadFlushAfterHead } from "./unloadFlush";

/**
 * Send one queued unit the way the sequential sender does: a single command
 * through the single-command endpoint, anything larger as one batch. Either
 * way it carries the unit's id as its key (ADR-066), so the server applies it
 * once however many times it is sent: by the sender, a retry, or the unload
 * flush.
 */
export function sendUnit(tripId: string, unit: PendingUnit): Promise<ApiResult<CommandOutcome>> {
  return unit.commands.length === 1
    ? sendTripCommand(unit.commands[0]! as BoardCommand, { idempotencyKey: unit.id })
    : sendTripUnits(tripId, [{ key: unit.id, commands: unit.commands }]);
}

const batchRequest = (tripId: string, unit: PendingUnit) => ({
  path: `/api/trips/${tripId}/commands/batch`,
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ units: [{ key: unit.id, commands: unit.commands }] }),
});

/**
 * Keeps a unit on the device until the server answers it (ADR-100 decision 1), as the request the
 * outbox will send if this page never gets that answer. With no device copy it does nothing, nor
 * under an account other than `madeBy`, whose board the edit was made on.
 */
export function keepUnit(tripId: string, unit: PendingUnit, madeBy: string | null): void {
  const account = attachedAccount();
  const key = unitKey(tripId, unit.id);
  if (account === null || account !== madeBy || !keepsUnsent("units") || outbox.holds(key)) return;
  void outbox.keep(
    key,
    batchRequest(tripId, unit),
    { account, family: "units", scope: tripKeys.all(tripId), group: unitKey(tripId, ""), label: unit.description },
  );
}

/**
 * Keeps whatever of a queue is not on the device. From the first one missing, the later ones are
 * kept again, so the device's order stays the queue's.
 */
export function keepUnits(tripId: string, units: readonly PendingUnit[], madeBy: string | null): void {
  if (attachedAccount() === null || attachedAccount() !== madeBy) return;
  const first = units.findIndex((unit) => !outbox.holds(unitKey(tripId, unit.id)));
  if (first === -1) return;
  const rest = units.slice(first);
  for (const unit of rest) void outbox.drop(unitKey(tripId, unit.id));
  for (const unit of rest) keepUnit(tripId, unit, madeBy);
}

/** The refusal a board on screen is showing: the unit refused, which stays at the head of its queue. */
export type RefusedHead = { unit: PendingUnit; reason: string; at: number };

/** Says on the device what was refused and how many edits wait behind it (KI-2026-12-24). Asked again as more are made. */
export function recordRefusal(tripId: string, { unit, reason, at }: RefusedHead, behind: number, madeBy: string | null): void {
  const entry = { id: unitKey(tripId, unit.id), request: batchRequest(tripId, unit), queuedAt: at, label: unit.description };
  if (madeBy !== null) holdLoss({ ...entry, account: madeBy }, behind, reason);
}

/** The board has gone: the save light says what it was refused. */
export function leaveRefusals(tripId: string): void {
  leaveLosses(unitKey(tripId, ""));
}

/** A refusal with no board left to show it. */
export function sayRefused(tripId: string, unit: PendingUnit, reason: string, madeBy: string | null): void {
  recordRefusal(tripId, { unit, reason, at: Date.now() }, 0, madeBy);
  // This one alone: a board opened again meanwhile may be showing another.
  leaveLosses(unitKey(tripId, unit.id));
}

/** Whether a unit must not be sent from here: an earlier one of its trip waits with no sender. */
export function behindStranded(tripId: string, unit: PendingUnit): boolean {
  return unitsUnseen(tripId) || outbox.strandedAhead(tripId, unitKey(tripId, unit.id));
}

/**
 * Takes units off the device: the server answered them, or they were undone. The record of an earlier
 * refusal goes too; for a new refusal, record it after this.
 */
export function dropKeptUnits(tripId: string, units: readonly PendingUnit[]): void {
  for (const unit of units) {
    const key = unitKey(tripId, unit.id);
    void outbox.drop(key);
    forgetLoss(key);
  }
}

/** This page stops sending these units: the outbox's replay sends the kept ones. */
export function releaseUnits(tripId: string, units: readonly PendingUnit[]): void {
  const kept = units.map((unit) => unitKey(tripId, unit.id)).filter((key) => outbox.holds(key));
  if (kept.length === 0) return;
  for (const key of kept) outbox.release(key);
  void replayOutbox();
}

/**
 * Whether the server has decided a send: applied it, found nothing to change, or refused it for
 * good. No signal, a fault, a lost race, a rate limit and an ended session decide nothing.
 */
export function answered(result: { ok: true } | { ok: false; error: { status: number; code?: string } }): boolean {
  if (result.ok || result.error.code === "no-op") return true;
  const { status } = result.error;
  return status >= 400 && status < 500 && ![401, 408, 409, 429].includes(status);
}

/** The drain still running for each trip, so a second one queues behind it. */
const drains = new Map<string, Promise<void>>();

/**
 * Per trip, every unit a drain still holds, oldest first: the first may be on
 * the wire. What a `pagehide` during the drain flushes (KI-5 window 6).
 */
const held = new Map<string, PendingUnit[]>();
/** Per trip, the units a `pagehide` flush took, each to whether it was applied. */
const flushed = new Map<string, Map<string, Promise<boolean>>>();
/** Per trip, the `pagehide` listener installed while its drain holds anything. */
const listeners = new Map<string, () => void>();

/**
 * Forget every drain, held unit and listener. A test seam only: this state is
 * module-level and outlives a provider by design, so a test whose unit in
 * flight never answers would otherwise leave its `pagehide` guard armed for
 * the next test. Nothing in the app calls it.
 */
export function resetQueueDrains(): void {
  for (const listener of listeners.values()) window.removeEventListener("pagehide", listener);
  listeners.clear();
  held.clear();
  flushed.clear();
  drains.clear();
}

function hold(tripId: string, units: readonly PendingUnit[]): void {
  held.set(tripId, [...(held.get(tripId) ?? []), ...units]);
  if (listeners.has(tripId)) return;
  const listener = () => flushHeld(tripId);
  listeners.set(tripId, listener);
  window.addEventListener("pagehide", listener);
}

function release(tripId: string, unit: PendingUnit): void {
  const rest = (held.get(tripId) ?? []).filter((u) => u.id !== unit.id);
  if (rest.length > 0) {
    held.set(tripId, rest);
    return;
  }
  held.delete(tripId);
  const listener = listeners.get(tripId);
  if (listener) window.removeEventListener("pagehide", listener);
  listeners.delete(tripId);
}

// The provider's own `pagehide` flush, for a queue the provider no longer
// owns: one keepalive batch of what the drain still holds, the unit on the
// wire first under the key it was sent with (ADR-066), so the server leaves it
// out if it landed and applies it first if it did not. What persists is a
// prefix of what the person did; past the keepalive budget the rest is
// window 4's loss, as on the provider's path.
function flushHeld(tripId: string): void {
  const units = held.get(tripId) ?? [];
  // Nothing goes past one with no sender: what is kept is left to the replay, in order.
  if (units[0] !== undefined && behindStranded(tripId, units[0])) return;
  const flush = unloadFlushAfterHead(units, { headSent: true });
  if (!flush) return;
  const answer = sendTripUnits(tripId, flush.body, { keepalive: flush.keepalive }).then(
    (result) => {
      const applied = result.ok || result.error.code === "no-op";
      if (applied) dropKeptUnits(tripId, flush.units);
      return applied;
    },
    () => false,
  );
  const taken = flushed.get(tripId) ?? new Map<string, Promise<boolean>>();
  for (const unit of flush.units) taken.set(unit.id, answer);
  flushed.set(tripId, taken);
}

/**
 * Finish sending a queue whose provider has unmounted while the page lives on —
 * an in-app navigation away from the trip (KI-5).
 *
 * Waits for `inFlight` (the unit the sender already had on the wire) and for
 * any earlier drain of the same trip, then sends `units` **one at a time, in
 * queue order**, each its own request and so its own history entry. Nothing is
 * sent until the one before it has answered, so no unit can overtake another,
 * and a unit the server refuses is simply not applied — the ones behind it are
 * still sent, each decided on its own against the trip as it then stands.
 *
 * **If the page goes while it runs** (KI-5 window 6), the provider's
 * `pagehide` listener went with the provider, so the drain listens itself and
 * flushes everything it still holds as one keepalive batch (`flushHeld`). It
 * then sends none of those units on its own; should the page survive (the
 * back/forward cache), it waits for the batch's answer and sends only what the
 * batch did not apply.
 *
 * It holds one write scope on the trip for its whole length. Each send opens
 * and closes its own, and between one unit's answer and the next unit's send
 * none would be open: a board that mounted meanwhile would take its
 * KI-2026-09-14-e re-read in that gap and then miss every later unit.
 *
 * Module-level on purpose: the provider that owned the queue is gone, and this
 * has to outlive it. Resolves, never rejects.
 */
export function drainAfter(
  tripId: string,
  inFlight: { send: Promise<unknown>; unit: PendingUnit | null } | null,
  units: readonly PendingUnit[],
  madeBy: string | null = attachedAccount(),
): Promise<void> {
  const scope = tripKeys.all(tripId);
  beginWrite(scope);
  const onWire = inFlight?.unit ?? null;
  hold(tripId, onWire === null ? units : [onWire, ...units]);
  const inFlightDone = (inFlight?.send ?? Promise.resolve()).catch(() => {}).finally(() => {
    if (onWire !== null) release(tripId, onWire);
  });
  const before = [(drains.get(tripId) ?? Promise.resolve()).catch(() => {}), inFlightDone];
  const run: Promise<void> = Promise.all(before)
    .then(async () => {
      // Once one kept unit goes unanswered, the kept ones behind it are left to the outbox, which
      // sends them after it. Still held here means the sender's own unit got no answer.
      let stranded = onWire !== null && outbox.holds(unitKey(tripId, onWire.id));
      const left: PendingUnit[] = stranded ? [onWire!] : [];
      for (const unit of units) {
        const taken = flushed.get(tripId)?.get(unit.id);
        const key = unitKey(tripId, unit.id);
        if (stranded && outbox.holds(key)) left.push(unit);
        else if (taken === undefined || !(await taken)) {
          // Asked of the device: an earlier drain, or an earlier page, may have left one ahead.
          // One the device could not keep has nowhere to wait, so it goes after they have been asked for.
          if ((await unitsAhead(tripId, unit.id)) && outbox.holds(key)) {
            stranded = true;
            left.push(unit);
            release(tripId, unit);
            continue;
          }
          // `sendUnit` resolves rather than rejects (apiClient's invariant); the
          // catch keeps one bad unit from ending the drain if that ever breaks.
          const result = await sendUnit(tripId, unit).catch(() => null);
          if (result !== null && answered(result)) {
            dropKeptUnits(tripId, [unit]);
            if (!result.ok && result.error.code !== "no-op") sayRefused(tripId, unit, result.error.message, madeBy);
          } else if (outbox.holds(unitKey(tripId, unit.id))) {
            stranded = true;
            left.push(unit);
          }
        }
        release(tripId, unit);
      }
      releaseUnits(tripId, left);
    })
    .finally(() => {
      if (drains.get(tripId) === run) {
        drains.delete(tripId);
        flushed.delete(tripId);
      }
      endWrite(scope);
    });
  drains.set(tripId, run);
  return run;
}
