import { z } from "zod";
import { ActivityTag } from "./activity.ts";
import { OtherCosts } from "./detail.ts";
import { described, describedCollection, type ValueKind } from "./valueKind.ts";

// The trip's addressable collections — ADR-037 open question 4's "trip globals",
// and the prerequisite that makes half the widget catalogue cheap.
//
// Mitchell, 2026-09-03:
//
// > I'm hoping we have some list of project level objects that can be
// > generically rendered […] a trip attribute widget, and it would have all
// > those trip globals, including all the cities
//
// **Why it is a contract rather than a function widgets call.** `trip.cities` is
// not stored: cities are derived per-activity from `location.city`, by
// `citiesOfDay` in `@tc/domain` — and AGENTS.md's module map makes
// `apps/web/src/server/**` the ONLY code that may import `@tc/domain`. Three
// files in `apps/web/src/lib` (`time.ts`, `geo.ts`, `dates.ts`) each reimplement
// domain-free math rather than breach that wall, so routing around it to reach
// one function would be the odd one out, and it would put domain code in the
// browser bundle through a side door.
//
// So this follows the path `TripDetail` itself already takes: **derived on the
// server where domain is allowed, described here, delivered to the client.**
// That is also what makes ADR-037 open question 4's settled answer possible —
// the attribute manifest is built by inverting THIS schema, and a projection
// computed in the browser would have no schema to invert.
//
// Every readable field goes through `described(kind, label, schema)` rather
// than a bare `.describe()`. Two things ride on that one line: the human label
// the picker shows, and the VALUE KIND that tells a generic widget how to
// render it (ADR-037 open question 4 — *"'how to serialize them' becomes a
// small closed set of value kinds — money, date, count, text, duration — each
// with one formatter"*).
//
// The kind was missing until Copilot pointed it out on PR 134: with label only,
// `costSubtotal` was indistinguishable from `activityCount`, so the manifest
// could name a field and still not say how to print it — which is most of what
// it exists to do.
//
// For an array the kind names the ELEMENT, and the manifest adds `list: true`
// from the schema itself — so `cities` below is `text`, not a list-kind. The
// collections on `TripGlobals` take `describedCollection(label, …)`: a
// collection is walked for its members' fields and never printed, so a kind on
// it has nothing to mean. All three were once `described("text", …)`, a kind
// the manifest dropped without a word (M14 field-widget review, 2026-09-24),
// and then a bare `.describe()`, until T06 stopped `.describe()` publishing.

// Each `described()` below takes a short picker LABEL and, where the public
// API needs more, a longer DESCRIPTION (`valueKind.ts`): "Trip day" in a
// sentence's detail buttons, "Day number, counting from 0" in the API document.
export const TripGlobalsDay = z.object({
  index: described("day", "Trip day", z.number().int().nonnegative(), "Day number, counting from 0"),
  date: described("date", "Date", z.string().nullable(), "The day's date, or nothing if the trip has no start date"),
  // From `citiesOfDay`, which is the ONE implementation of this rule and says
  // why in its own header: time order not stored order, `location.city` only
  // (never a name/area fallback), duplicates collapsed. A day that touches no
  // located stop reports `[]`.
  cities: described("text", "Cities", z.array(z.string()), "The cities this day touches, in arrival order"),
  activityCount: described("count", "Number of stops", z.number().int().nonnegative(), "How many stops are on this day"),
  costSubtotal: described("money", "Cost", z.number().int(), "What this day costs"),
  // Printed with `costSubtotal`, not offered as a field of its own.
  otherCosts: OtherCosts,
  // **Where the day is, for the sun and the clock** (M14 link 11): the first
  // located stop in TIME order, untimed stops after timed ones — `citiesOfDay`'s
  // ordering, so "the day's place" and "the day's first city" come from the same
  // walk. The first stop is where the morning is, and the morning is what a
  // sunrise answers. `null` when no stop on the day has coordinates.
  //
  // Unannotated, so the field picker does not offer it: a pair of numbers has
  // no value kind that prints it, the same call `timeWindow` gets on a stop.
  // The bare `.describe()` is the public API's text only (T06: it publishes
  // nothing to the picker).
  //
  // `city` is THAT stop's city — not `cities[0]`, which can come from an
  // earlier stop with a city but no coordinates, and would label one stop's
  // sunrise with another stop's name (CodeRabbit on #223). `.default(null)` so
  // a response from before the field still parses.
  place: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      city: z.string().nullable().default(null).describe("The city of the stop that gives the day its place, if it has one"),
    })
    .nullable()
    .default(null)
    .describe("Where the day is: its earliest stop with coordinates. Null when no stop on the day has any."),
  // The IANA zone at `place`, computed on the server (M14 "Decided 2026-09-24":
  // no boundary dataset ships to the browser). `null` exactly when `place` is.
  // `.default(null)` so a response from before this field still parses.
  timeZone: described("text", "Time zone", z.string().min(1).nullable(), "The day's time zone").default(null),
  // **Where the day's sky is read, for its weather and its sun** (PR 542): the
  // earliest located stop of its first city, or `place` when no located stop
  // names a city. Not `place`, which is the CLOCK's: a departure day opening
  // with a flight out of the home airport keeps home's clock, so the trip is
  // not under way the evening before, while its sun and weather are where the
  // traveller sleeps. The server's `placesOfDay` is the one rule, and the
  // weather's first point of the day is the same stop.
  //
  // `timeZone` rides inside it, because the sun's times are read on the clock
  // of the place it rises over. Unannotated, like `place`. `.default(null)` so
  // a response from before the field still parses.
  weatherPlace: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      city: z.string().nullable().default(null).describe("The city of the stop the weather is read at, if it has one"),
      timeZone: z.string().min(1).describe("The IANA time zone at that stop"),
    })
    .nullable()
    .default(null)
    .describe(
      "Where the day's weather and sunrise are read: the earliest stop with coordinates in its first city, or its earliest stop with coordinates when none names a city. Null when no stop on the day has any.",
    ),
});
export type TripGlobalsDay = z.infer<typeof TripGlobalsDay>;

export const TripGlobalsCity = z.object({
  name: described("text", "City", z.string(), "The city's name"),
  dayIndexes: described("day", "Trip days", z.array(z.number().int().nonnegative()), "Which days touch this city"),
  activityCount: described("count", "Number of stops", z.number().int().nonnegative(), "How many stops are in this city"),
});
export type TripGlobalsCity = z.infer<typeof TripGlobalsCity>;

export const TripGlobalsTag = z.object({
  tag: described("enum", "Tag", ActivityTag, "The tag"),
  activityCount: described("count", "Number of stops", z.number().int().nonnegative(), "How many stops carry this tag"),
});
export type TripGlobalsTag = z.infer<typeof TripGlobalsTag>;

// What kind of trip this is (M42 D11, ADR-070 §3), for the *Trip description*
// widget. Here rather than worked out by the widget because the rule,
// `describeByTags`, is in `@tc/domain`, which only the server may import: the
// `cities` reason above. The server reads every activity, the backlog's too,
// so the widget says what the home card and the invite page say.
//
// Plain `.describe()`, so the field picker does not offer it: the widget is
// how a person reads it.
export const TripGlobalsDescription = z.object({
  text: z.string().min(1).describe('What kind of trip it is: "Outdoorsy", "Beach & outdoors", "A bit of everything"'),
  counted: z
    .number()
    .int()
    .positive()
    .describe("How many activities the description counted: those with a category other than Lodging, travel left out"),
  tags: z
    .array(TripGlobalsTag)
    .describe("Every category the description counted, the most activities first, with how many carry it"),
});
export type TripGlobalsDescription = z.infer<typeof TripGlobalsDescription>;

// The trip's addressable collections. `people` is deliberately absent: nothing
// links an activity to a person, and the attribution model that would fix it
// was deferred out of M14 on 2026-09-03 (M13 `add-stop-who` / M19 link 3). An
// empty `people: []` here would be worse than its absence — it would read as
// "this trip has nobody on it" rather than "this build cannot answer that".
export const TripGlobals = z.object({
  days: describedCollection("Every day of the trip", z.array(TripGlobalsDay)),
  cities: describedCollection("Every city the trip touches", z.array(TripGlobalsCity)),
  tags: describedCollection("Every tag in use on this trip", z.array(TripGlobalsTag)),
  // `.default(null)` so a response from before the field still parses.
  description: TripGlobalsDescription.nullable()
    .default(null)
    .describe("What kind of trip it is, from its activities' tags. Null when too few carry a category to say."),
  // The REQUESTING account's zone, from its home airport (M14 link 11), so a
  // widget can say "Tokyo is 16 h ahead of home". It is the one field here that
  // is about the reader rather than the trip — two members asking get two
  // answers — and `null` when the account has no home airport, when the airport
  // is not in the table, or when nobody is signed in (the demo, an invite). On
  // the public API it is also `null` to a token that could not read the account
  // (`account:read`, not trip-scoped): a `trips:read` token reads the trip, not
  // where its owner lives (#223 review).
  //
  // Unannotated: the account's own facts are the `account` manifest root
  // (`homeAirport` is there), and publishing this under `trip` would file a
  // fact about the reader as a fact about the trip.
  homeTimeZone: z
    .string()
    .min(1)
    .nullable()
    .default(null)
    .describe(
      "The caller's IANA time zone, from their account's home airport. Null when that is unset or unknown, and for an API token without `account:read` or restricted to specific trips.",
    ),
});
export type TripGlobals = z.infer<typeof TripGlobals>;
export type { ValueKind };
