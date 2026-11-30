// The trip's four peer views (SPEC §24, ADR-072 §3) as a plain const array.
//
// Why a separate file, not constants in `assistant.ts`: that file imports
// zod, and any module importing the view list from it — the trip's lens
// router, via the palette the homepage's panels render — would carry zod
// into its bundle. A client that only needs the value list imports
// `@tc/contracts/tripViews` and stays zod-free. `assistant.ts` derives its
// view pattern from this list, and the barrel re-exports it, so the schemas
// and the server tools read the same four names.

/** The trip's four peer views — Overview · Plan · Calendar · Map — in tab order. */
export const TRIP_VIEWS = ["Overview", "Plan", "Calendar", "Map"] as const;

/** One of the trip's four peer views. */
export type TripView = (typeof TRIP_VIEWS)[number];
