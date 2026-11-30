"use client";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { travellerIds } from "@tc/contracts/costs";
import type { Guest, TripMemberProfile } from "@tc/contracts";
import { displayNameFor } from "@/lib/displayName";
import type { Persona } from "@/lib/persona";

// What a notebook widget calls each member (`WidgetContext.people`, M19 part 2).
//
// **Not a new read.** The names are the People section's own join —
// `TripAccess.members`, which `PageScreen` and `TripProvider` already fetch
// under `tripKeys.access` — so the provider asks the cache for the
// response those surfaces share, and `displayNameFor` is the one rule that
// turns a member into a name.
//
// **Never an email.** `displayNameFor` falls back to one, and a notebook is a
// shared document that a collaborator reads: the invite landing resolves names
// the same way, with `email: null`, and `attribute`'s `account.name` states the
// rule for a page. A member with no name reads as their handle instead.
//
// This file is the zod-free core of `people.tsx`: the names, the personas and
// the context they ride on, without the live provider's read (the typed
// client, which imports zod and the contracts barrel). A surface that only
// needs the names — the homepage's panels, which hand the widgets people
// somebody already has — imports from here and stays zod-free.

export type { Persona } from "@/lib/persona";

/** userId → their persona, for every member `TripAccess` lists. */
export function personasOf(members: readonly TripMemberProfile[]): Readonly<Record<string, Persona>> {
  // `travellerIds` holds the one reading of an absent `travelling` (D2).
  const going = new Set(travellerIds(members));
  return Object.fromEntries(
    members.map((m) => [
      m.userId,
      {
        name: displayNameFor({ userId: m.userId, displayName: m.displayName, name: m.name, email: null }),
        avatar: m.avatar,
        color: m.color,
        colorShifted: m.colorShifted,
        travelling: going.has(m.userId),
      },
    ]),
  );
}

/** userId → what to call them, for every member `TripAccess` lists. */
export function peopleNamesOf(members: readonly TripMemberProfile[]): Readonly<Record<string, string>> {
  return namesOf(personasOf(members));
}

/** userId → the persona's name, for every persona handed down. */
export function namesOf(personas: Readonly<Record<string, Persona>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(personas).map(([userId, p]) => [userId, p.name]));
}

export type People = {
  names: Readonly<Record<string, string>> | null;
  /** The same members as `names`, with what a chip draws for each (M38). */
  personas: Readonly<Record<string, Persona>> | null;
  /**
   * The trip's named guests (guests spec P4), oldest first — what
   * `personNames` calls a `guest_<uuid>` id (`WidgetContext.guests`). `null`
   * until the read lands; absent is fine, and a widget then falls back the
   * way it does for an unnamed non-member.
   */
  guests: readonly Guest[] | null;
  /** Ids a fresh read was made for, and answered: one still missing has left. */
  rechecked: ReadonlySet<string>;
  /** Read the members again, once per id, for one the names do not hold. */
  recheck: (userId: string) => void;
};

/** No member has been rechecked yet: the empty set the context starts with. */
export const NO_ONE: ReadonlySet<string> = new Set();

/** The member names, personas, guests and recheck the providers hand down. */
export const PeopleContext = createContext<People>({ names: null, personas: null, guests: null, rechecked: NO_ONE, recheck: () => {} });

/**
 * Hands the widgets under it people somebody already has — the invite preview's
 * (M38), whose holder may not read `TripAccess` — rather than reading them.
 */
export function FixedPeopleProvider({ personas, children }: { personas: Readonly<Record<string, Persona>>; children: ReactNode }) {
  const value = useMemo(
    () => ({ names: namesOf(personas), personas, guests: null, rechecked: NO_ONE, recheck: () => {} }),
    [personas],
  );
  return <PeopleContext.Provider value={value}>{children}</PeopleContext.Provider>;
}

/** The member names `PeopleProvider` handed down; `null` outside one or before they land. */
export function usePeople(): Readonly<Record<string, string>> | null {
  return useContext(PeopleContext).names;
}

/**
 * The trip's guest records `PeopleProvider` handed down (guests spec P4);
 * `null` outside one, or before the read lands.
 */
export function useGuests(): readonly Guest[] | null {
  return useContext(PeopleContext).guests;
}

/** Each member's persona by userId (M38); `null` outside a `PeopleProvider` or before it lands. */
export function usePersonas(): Readonly<Record<string, Persona>> | null {
  return useContext(PeopleContext).personas;
}

/** The names, plus the means to ask about a member they do not hold yet. */
export function usePeopleRecheck(): People {
  return useContext(PeopleContext);
}
