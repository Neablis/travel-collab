import { z } from "zod";

// Cover photos (M37 D1–D3). A cover is a decoration on a trip, not a plan
// fact: it lives in a CRUD side table (`trip_covers`), never in the event log,
// and its images are hotlinked from Unsplash's CDN rather than copied
// (Unsplash's API guidelines, binding on M37 parts 3–5; the plan
// `docs/plans/2026-10-06-M37-trip-cards-and-covers.md` lists them).
//
// URLs are plain strings here, not `.url()`: the offline fake the e2e lane
// runs against serves its images from the app's own origin as paths
// (`/offline-covers/…`). Which hosts are acceptable is a server decision made
// when a cover is set (`server/external/unsplash`), not a shape rule — and the
// credit links below are re-checked wherever they are rendered.

// Long enough for any imgix URL Unsplash returns (they run to ~250
// characters), short enough that a body of them stays small.
const Href = z.string().min(1).max(2048);

/** The three image sizes kept for a photo: `raw` takes imgix sizing parameters, the other two are ready-made. */
export const CoverUrls = z.object({
  /** The original, for sizing with imgix parameters (`w`, `q`, `fm`, `fit`, `crop`). */
  raw: Href,
  /** 1080px wide. */
  regular: Href,
  /** 400px wide. */
  small: Href,
});
export type CoverUrls = z.infer<typeof CoverUrls>;

/**
 * One search result in the cover picker. Everything a cover needs once
 * chosen, plus `downloadLocation` — the URL a pick must ping (D2), which is
 * never stored and never shown.
 */
export const CoverCandidate = z.object({
  /** Unsplash's photo id. */
  id: z.string().min(1).max(64),
  urls: CoverUrls,
  /** Unsplash's `alt_description`; the UI falls back to "Photo by <name>". */
  alt: z.string().max(1000).nullable(),
  photographerName: z.string().min(1).max(200),
  /** The photographer's Unsplash profile, linked in the credit. */
  photographerUrl: Href,
  /** The photo's own page on Unsplash. */
  photoPageUrl: Href,
  /** `links.download_location`: GET it, with the key, when the photo is picked. */
  downloadLocation: Href,
});
export type CoverCandidate = z.infer<typeof CoverCandidate>;

/** `GET /api/trips/:tripId/cover/search` and `/api/saved-days/:savedDayId/cover/search` — one page of candidates. */
export const CoverSearchResponse = z.object({
  results: z.array(CoverCandidate),
});
export type CoverSearchResponse = z.infer<typeof CoverSearchResponse>;

/** `PUT /api/trips/:tripId/cover` (an editor) or `/api/saved-days/:savedDayId/cover` (the author) — the photo picked. */
export const SetCoverBody = z.object({
  candidate: CoverCandidate,
});
export type SetCoverBody = z.infer<typeof SetCoverBody>;

/**
 * Where a cover is framed vertically, as `object-position: center <y>%`: 0 is
 * the photo's top edge, 100 its bottom, 50 the centre crop every cover had
 * before M49 (decision 9). Horizontal framing waits for a surface that needs it.
 */
export const CoverPosition = z.number().int().min(0).max(100);
export type CoverPosition = z.infer<typeof CoverPosition>;

/** Who to credit for a URL cover, and where their name links (ADR-081 item 1). */
export const CoverCredit = z.object({
  name: z.string().min(1).max(200),
  url: Href.nullable().default(null),
});
export type CoverCredit = z.infer<typeof CoverCredit>;

/**
 * A chosen cover — a trip's, or a playbook day's (M37 part 5) — as every
 * surface that shows it reads it. Named for the trip, which had one first.
 *
 * `"unsplash"` is a photo picked in the app: the images and the credit
 * (photographer and photo page), stored with the choice so a page never asks
 * Unsplash for them (D2). `"url"` is an image referenced by its address,
 * set through the public API (M49, ADR-081): a browser never loads `url`
 * itself, only `proxySrc`, the signed same-origin path the server mints when
 * it serializes the cover. Without one the cover renders as none.
 */
export const TripCover = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("unsplash"),
    /** Unsplash's photo id, so the picker can mark the current one. */
    unsplashId: z.string().min(1),
    urls: CoverUrls,
    alt: z.string().nullable().default(null),
    photographerName: z.string().min(1),
    photographerUrl: Href,
    photoPageUrl: Href,
    position: CoverPosition.default(50),
  }),
  z.object({
    source: z.literal("url"),
    url: Href,
    alt: z.string().max(1000).nullable().default(null),
    credit: CoverCredit.nullable().default(null),
    position: CoverPosition.default(50),
    proxySrc: Href.optional(),
  }),
]);
export type TripCover = z.infer<typeof TripCover>;

/**
 * What setting a cover from an image link takes: the URL cover's own fields,
 * without the `proxySrc` the server mints. `PUT /api/v1/trips/:tripId/cover`
 * and `/api/v1/playbooks/:playbookId/cover` (M49), and, from M69, the app's
 * `PUT /api/trips/:tripId/cover` and `/api/saved-days/:savedDayId/cover`.
 */
export const SetUrlCoverBody = TripCover.options[1].pick({ url: true, alt: true, credit: true, position: true });
export type SetUrlCoverBody = z.infer<typeof SetUrlCoverBody>;

/** The body that moves a cover's framing, and nothing else about it. */
export const SetCoverPositionBody = z.object({
  position: CoverPosition,
});
export type SetCoverPositionBody = z.infer<typeof SetCoverPositionBody>;

/** `GET` and `PUT` on a trip's or a saved day's `/cover` — its cover, or `null` for none. */
export const TripCoverResponse = z.object({
  cover: TripCover.nullable(),
});
export type TripCoverResponse = z.infer<typeof TripCoverResponse>;

// The credit links live in `coverCredit.ts`, zod-free, so a component that
// only renders a credit imports them without the schemas below; re-exported
// here so existing imports keep working.
export { UNSPLASH_HOME, unsplashCreditHref } from "./coverCredit.ts";
