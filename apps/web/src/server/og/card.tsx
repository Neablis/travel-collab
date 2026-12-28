// Automatic JSX, as Next compiles it. Stated here because this is the first
// `.tsx` under `src/server`, and the integration lane's Vitest config has no
// React plugin, so it would otherwise compile these elements to a bare
// `React.createElement` with no `React` in scope.
/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { LIBRARY_CACHE_SECONDS } from "../platform/libraryCache";
import type { CardCopy } from "./copy";
import { ogColors as c } from "./ogTokens.generated";

/** The size every link-preview card is drawn at, and the one chat apps expect. */
export const CARD_SIZE = { width: 1200, height: 630 } as const;

// Cached hard at the edge (Mitchell, 2026-09-27): a CDN that honours these
// headers never runs the function. Since M59 none fronts the app, so every
// unfurl renders here; the limiter counts in memory and the Playbooks lookups
// come from Next's data cache, so a render does not wake the database
// (`og/limit.ts`, `og/playbooks.ts`, 2026-11-17). `stale-while-revalidate` lets
// an edge answer an expired entry at once and refresh it behind the response.

/**
 * The referral card: a day at the edge. It changes only if the referrer renames
 * themselves, and a redeemed code keeps its name by design.
 */
export const REFERRAL_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";

/**
 * The invite card: an hour at the edge, and that hour is the trade-off. A
 * revoked or accepted invite keeps its PERSONAL card at our edge until the
 * cached entry expires — up to an hour, plus the one stale answer
 * `stale-while-revalidate` serves while it fetches the generic card. Chat apps
 * cache their first unfurl far longer than that regardless, so a shorter edge
 * TTL would buy little. If it ever needs to be immediate, a CDN that can purge
 * by tag could be given the invite id as a cache tag on these responses and
 * purged from `revokeInvite`; not built.
 */
export const INVITE_CACHE_CONTROL = "public, max-age=3600, s-maxage=3600, stale-while-revalidate=604800";

/**
 * Every Playbooks card — day, profile, city, country and the generic one — and
 * its `meta` sibling: a day at the edge, as the library's own reads are
 * (ADR-063). Not the invite card's hour, which a day card used to share: each
 * response carries `Vercel-Cache-Tag` (`cacheTagHeader`), which a CDN that
 * honours it can purge on a publish, an unpublish or an operator's hide. The
 * app purges none itself since M59, so a card lives at an edge for up to a day.
 */
export const PLAYBOOK_CACHE_CONTROL = `public, max-age=3600, s-maxage=${LIBRARY_CACHE_SECONDS}, stale-while-revalidate=604800`;

// Bundled, never fetched: KI-2026-09-27-a is a production deploy that failed
// because Google Fonts did not answer, and a card that fetched at request time
// would fail the same way per unfurl. Static TTF instances, because satori
// reads neither woff2 nor variable fonts. OFL, licences beside the files.
//
// `join(process.cwd(), …)` rather than `new URL(…, import.meta.url)`: it is
// the form Next's own ImageResponse docs use for the Node runtime, and the one
// its output file tracing follows into the function bundle.
const FONT_DIR = join(process.cwd(), "src/server/og/fonts");
let fonts: Promise<NonNullable<ConstructorParameters<typeof ImageResponse>[1]>["fonts"]> | null = null;

function loadFonts() {
  fonts ??= Promise.all([
    readFile(join(FONT_DIR, "BricolageGrotesque-SemiBold.ttf")),
    readFile(join(FONT_DIR, "IBMPlexSans-Regular.ttf")),
    readFile(join(FONT_DIR, "IBMPlexSans-Medium.ttf")),
  ]).then(([display, regular, medium]) => [
    { name: "Bricolage Grotesque", data: display, weight: 600 as const, style: "normal" as const },
    { name: "IBM Plex Sans", data: regular, weight: 400 as const, style: "normal" as const },
    { name: "IBM Plex Sans", data: medium, weight: 500 as const, style: "normal" as const },
  ]);
  return fonts;
}

// The static site card's language (`scripts/generate-og-assets.mjs`): moss
// ground, the contour grid and its river, the caesura mark on a brand square, and
// the display face for the headline.
/** Draw one preview card as a 1200×630 PNG response carrying `cacheControl`, and the CDN tags it is purged by. */
export async function renderCard(
  copy: CardCopy,
  cacheControl: string,
  cacheTags: Record<string, string> = {},
  // A photo drawn down the right-hand edge (M58's notebook card), fetched by
  // the renderer from this absolute address. The caller has already decided
  // it may be shown.
  cover: string | null = null,
): Promise<ImageResponse> {
  // A trip name is the user's, and can be long; the headline steps down a size
  // rather than being cut, and clamps at three lines past that.
  const headlineSize = copy.title.length > 70 ? 52 : 64;
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          position: "relative",
          background: c.moss,
          color: c.ink,
          fontFamily: "IBM Plex Sans",
        }}
      >
        <svg
          width={CARD_SIZE.width}
          height={CARD_SIZE.height}
          viewBox="0 0 160 84"
          preserveAspectRatio="xMidYMid slice"
          fill="none"
          style={{ position: "absolute", top: 0, left: 0 }}
        >
          <path d="M-6 22 L 166 18" stroke={c.hairline} strokeWidth="0.4" />
          <path d="M-6 44 L 166 41" stroke={c.hairline} strokeWidth="0.4" />
          <path d="M-6 66 L 166 62" stroke={c.hairline} strokeWidth="0.4" />
          <path d="M124 -6 L 130 90" stroke={c.hairline} strokeWidth="0.4" />
          <path d="M140 -6 C 136 18, 148 34, 143 52 S 152 74, 148 90" stroke={c.infoTint} strokeWidth="3.2" />
        </svg>
        {cover === null ? null : (
          // satori draws an <img>; next/image is for pages and is not available here.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={cover}
            alt=""
            width={240}
            height={CARD_SIZE.height}
            style={{ position: "absolute", top: 0, right: 0, width: 240, height: CARD_SIZE.height, objectFit: "cover" }}
          />
        )}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            width: 960,
            padding: "72px 0 72px 84px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
            <div
              style={{
                width: 56,
                height: 56,
                borderRadius: 16,
                background: c.brand,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {/* The caesura (SPEC §28, `BrandMark.tsx`): two upright strokes, width and
                  gap 1/8 of the tile, 0.5625 of it tall, centred. */}
              <svg width="56" height="56" viewBox="0 0 32 32">
                <rect x="10" y="7" width="4" height="18" fill={c.surface} />
                <rect x="18" y="7" width="4" height="18" fill={c.surface} />
              </svg>
            </div>
            <div style={{ fontSize: 28, fontWeight: 500, color: c.slate }}>{copy.label}</div>
          </div>
          <div
            style={{
              display: "block",
              fontFamily: "Bricolage Grotesque",
              fontWeight: 600,
              fontSize: headlineSize,
              lineHeight: 1.12,
              letterSpacing: "-0.02em",
              lineClamp: 3,
            }}
          >
            {copy.title}
          </div>
          <div style={{ display: "flex", fontSize: 30, lineHeight: 1.4, color: c.slate }}>{copy.description}</div>
        </div>
      </div>
    ),
    { ...CARD_SIZE, fonts: await loadFonts(), headers: { "Cache-Control": cacheControl, ...cacheTags } },
  );
}
