// The closed tag vocabulary as plain const arrays — the single source of truth
// the zod enums in `activity.ts` derive from (`z.enum(ACTIVITY_TAGS)`), so a
// value added here extends the schema, and a value dropped here drops from it.
//
// Why a separate file, not constants in `activity.ts`: that file imports zod,
// and any module importing the tag list from it — the homepage's tag picker,
// via `apps/web/src/lib/activityTags.ts` — would carry zod into its bundle. A
// client that only needs the value list imports `@tc/contracts/activityTags`
// and stays zod-free, which is what keeps zod out of the homepage's first
// load. `apps/web/src/lib/activityTags.test.ts` holds the two equal, so the
// list and the schema cannot drift.

/**
 * Every tag a stop can carry, in contract order (ADR-070): the twelve
 * categories first, then the modifier. No key is ever renamed or reordered —
 * stored events, trip documents and saved days parse with the strict enum
 * derived from this list, and spend charts file a multi-tag stop under its
 * first tag in this order, so appending is what moves no existing stop's money.
 */
export const ACTIVITY_TAGS = [
  "meal", "lodging", "ticketed", "outdoors",
  "drinks", "nightlife", "museum", "sight", "beach", "shopping", "show", "tour", "wellness",
  "sports",
] as const;

/**
 * The tags that say what a stop NEEDS rather than what it IS (ADR-070
 * decision 2): Ticketed. Left out of everything that describes or charts
 * categories, so a stop whose only tag is Ticketed counts there as untagged.
 */
export const ACTIVITY_TAG_MODIFIERS = ["ticketed"] as const;

/**
 * The tags a stop's description can carry: every category except the
 * modifier and Lodging, in contract order. The picker's tag choices read
 * this list, not the schema — a tag added here extends the picker, and the
 * `ActivityTagDescribed` schema below derives from it, so the two cannot
 * drift (`apps/web/src/lib/activityTags.test.ts` holds them equal).
 */
export const ACTIVITY_TAG_DESCRIBED = [
  "meal", "outdoors",
  "drinks", "nightlife", "museum", "sight", "beach", "shopping", "show", "tour", "wellness",
  "sports",
] as const;
