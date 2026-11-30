"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TripAccess } from "@tc/contracts";
import { useOptionalTrip } from "@/components/trip/context/TripProvider";
import { fetchTripAccess } from "@/lib/apiClient";
import { cachedRead, invalidate } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { NO_ONE, PeopleContext, namesOf, personasOf } from "./peopleCore";

// The names, the personas and the context live in `./peopleCore`, zod-free,
// so a surface that only needs people somebody already has — the homepage's
// panels — imports from there without this file's typed-client read. This
// file keeps the live provider, whose read is the cache, and re-exports the
// core so every existing import keeps working.
export {
  FixedPeopleProvider,
  namesOf,
  peopleNamesOf,
  personasOf,
  useGuests,
  usePeople,
  usePeopleRecheck,
  usePersonas,
} from "./peopleCore";
export type { People, Persona } from "./peopleCore";

/**
 * The newer of two access reads, by `accessRev`; `held` on a tie or when
 * either carries none. The rev is a per-trip counter (`TripAccess.accessRev`).
 */
function newerAccess(held: TripAccess | null, other: TripAccess | null): TripAccess | null {
  if (held === null) return other;
  if (other === null) return held;
  return Number(other.accessRev) > Number(held.accessRev) ? other : held;
}

/**
 * Hands every widget under it the trip's member names. `null` until the access
 * read lands, and if it fails — a widget then says "Traveler 2", which beats a
 * notebook that will not open over a name.
 *
 * **Inside the trip's own `TripProvider`, its live `access` is the source**
 * (self-review of pull request 359). This provider's read is the cached one at
 * mount, and nothing re-made it: a role change, a join or a colour the trip
 * re-resolved moved the People section and the header's avatars and left
 * every History row and suggestion chip on the mount's answer. `TripProvider`
 * re-reads access whenever the poll's `accessRev` moves, so following it is
 * what keeps the chips with the rest. Its own read stays, for a notebook
 * rendered outside a trip and for `recheck` below; whichever read is newer by
 * `accessRev` wins.
 */
export function PeopleProvider({ tripId, children }: { tripId: string; children: ReactNode }) {
  const trip = useOptionalTrip();
  const live = trip !== null && trip.tripId === tripId ? trip.access : null;
  const [read, setRead] = useState<TripAccess | null>(null);
  const [rechecked, setRechecked] = useState<ReadonlySet<string>>(NO_ONE);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    let cancelled = false;
    void cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)).then((access) => {
      if (!cancelled && access.ok) setRead(access.value);
    });
    return () => {
      cancelled = true;
    };
  }, [tripId]);

  // The read above is the cached one, so a member who joined after it is not
  // in it (review of #311, 3.1: a new suggester's change said "a former
  // traveler"). Asked about by id, it is read again past the cache — once per
  // id, however often it renders. A failed read marks nothing: the member is
  // not called gone on a network error, and is no longer counted as asked, so
  // the next change of authors asks again (review of #311, CodeRabbit).
  const recheck = useCallback(
    (userId: string) => {
      if (asked.current.has(userId)) return;
      asked.current.add(userId);
      invalidate(tripKeys.access(tripId));
      void cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)).then((access) => {
        if (!access.ok) {
          asked.current.delete(userId);
          return;
        }
        setRead(access.value);
        setRechecked((prev) => new Set(prev).add(userId));
      });
    },
    [tripId],
  );

  // Derived, so the names and the personas can never come from different reads.
  const access = newerAccess(live, read);
  const personas = useMemo(() => (access === null ? null : personasOf(access.members)), [access]);
  const names = useMemo(() => (personas === null ? null : namesOf(personas)), [personas]);
  // The trip's guests ride on `TripAccess` itself (guests spec P1): no
  // separate read. `access` above is the newer of the live and cached reads,
  // and the trip provider re-reads access when the poll's `accessRev` moves
  // (every guest write bumps it — server/access/guests.ts), so a guest added
  // while the notebook is open reaches the widgets on the next read, without
  // this provider polling. `null` until the access read lands, the way the
  // members' names are.
  const guests = access === null ? null : access.guests;
  const value = useMemo(() => ({ names, personas, guests, rechecked, recheck }), [names, personas, guests, rechecked, recheck]);
  return <PeopleContext.Provider value={value}>{children}</PeopleContext.Provider>;
}
