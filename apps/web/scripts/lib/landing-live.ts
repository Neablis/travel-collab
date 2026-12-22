// The live days on the landing's sea: what the weekly refresh takes from
// production's library, and how it picks them. Pure, and offline: the fetching
// is `scripts/landing-live.ts`, and `landing-demo.ts` reads the committed file.

import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DiscoverDay } from "@/lib/playbooks";

/** Where the refresh commits what it picked. */
export const LIVE_PATH = fileURLToPath(new URL("../landing-live-days.json", import.meta.url));

/** The most live days on the sea. The snapshot ships in the landing's client chunk, so it may not grow with the library. */
export const LIVE_DAYS = 60;
/** The most of those that open a new country, so the newest days always have room, whatever country they are in. */
export const LIVE_NEW_COUNTRIES = 45;
/** The most from one country, so one busy week does not fill the sea with it. */
export const LIVE_PER_COUNTRY = 3;

const LiveDay = DiscoverDay.omit({ createdAt: true, publishedAt: true, sourceTripName: true });

/** The committed file: the days, each under its country, and every country with enough live days for its page to be indexed. */
export const LandingLive = z.object({
  days: z.array(z.object({ country: z.string().length(2), day: LiveDay })),
  countries: z.array(z.string().length(2)),
});
export type LandingLive = z.infer<typeof LandingLive>;

// A month only with a day or a year beside it: the sea's stop titles name
// places like "Sierra Mar", which a bare month word would call a date.
const MONTH = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
/** A calendar date in a card's words, which the landing would freeze (M42 spec §3.2). */
export const CALENDAR_DATE = new RegExp(`\\d{4}-\\d{2}-\\d{2}|\\b${MONTH}\\.? (\\d{1,2}|\\d{4})\\b|\\b\\d{1,2} ${MONTH}\\b`);

/** A day as the sea's card draws it: no price, no photo, no tag links, no dates, and not whose account it is. */
function drawn({ createdAt: _created, publishedAt: _published, sourceTripName: _source, ...day }: DiscoverDay): LandingLive["days"][number]["day"] {
  return { ...day, ownerId: "library", totalCost: null, cover: null, matchedCities: [], namedTags: [], linkedTags: [], isMine: false };
}

/**
 * The live days to show: the newest day of each country `content/` has none
 * from, the `LIVE_NEW_COUNTRIES` newest, then the newest of the rest, at most
 * `LIVE_PER_COUNTRY` a country and `LIVE_DAYS` in all. `found` is production's
 * public days by country, `shown` the ids the sea already holds.
 */
export function pickLiveDays(
  found: readonly { country: string; day: DiscoverDay }[],
  { shown, countries }: { shown: ReadonlySet<string>; countries: ReadonlySet<string> },
): LandingLive["days"] {
  const seen = new Set(shown);
  const fresh = [...found]
    .sort((a, b) => (b.day.publishedAt ?? "").localeCompare(a.day.publishedAt ?? "") || a.day.savedDayId.localeCompare(b.day.savedDayId))
    .filter(({ day }) => {
      // A day in two countries is found twice; it is shown once.
      if (seen.has(day.savedDayId) || day.visibility !== "public") return false;
      seen.add(day.savedDayId);
      return !CALENDAR_DATE.test(JSON.stringify(drawn(day)));
    });
  const used = new Map<string, number>();
  const firsts = new Set(
    fresh.filter(({ country }) => {
      if (countries.has(country) || used.has(country) || used.size === LIVE_NEW_COUNTRIES) return false;
      used.set(country, 1);
      return true;
    }),
  );
  const rest = fresh.filter((entry) => {
    const n = used.get(entry.country) ?? 0;
    if (firsts.has(entry) || n >= LIVE_PER_COUNTRY) return false;
    used.set(entry.country, n + 1);
    return true;
  });
  return (
    [...firsts, ...rest]
      .slice(0, LIVE_DAYS)
      // By id, so a week that changes one day is a one-day diff.
      .sort((a, b) => a.day.savedDayId.localeCompare(b.day.savedDayId))
      .map(({ country, day }) => ({ country, day: drawn(day) }))
  );
}
