// Refreshes the live days on the landing's sea from production's public
// library, and writes `scripts/landing-live-days.json`. Run weekly by
// `.github/workflows/landing-refresh.yml`, which then regenerates the snapshots
// and opens a pull request; `docs/guidelines/content-bundles.md` has the whole path.
//
//   SITE_URL=https://caesura.today pnpm --filter web landing:live
//   pnpm --filter web landing:generate
//
// It reads `GET /api/playbooks`, which answers anyone, one country at a time,
// since a card does not say its country. It stops on any failed read rather
// than write a short list: a production that is half down must not empty the sea.

import { writeFileSync } from "node:fs";
import { z } from "zod";
import { DiscoverDay } from "@/lib/playbooks";
import { countrySlug, placeIndexable } from "@/lib/playbookUrls";
import { savedDayCountries } from "@/server/library/savedDayCountries";
import { libraryDays } from "./landing-demo";
import { type LandingLive, LIVE_PATH, pickLiveDays } from "./lib/landing-live";

// Every public read is charged to its IP, 120 a minute (`publicLibraryQuota`); this stays under it.
const PAUSE_MS = 600;
const Answer = z.object({ days: z.array(DiscoverDay), matchCount: z.number().int() });

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const COUNTRIES = LETTERS.flatMap((a) => LETTERS.map((b) => a + b)).filter((code) => countrySlug(code) !== null);

async function read(site: string, country: string): Promise<z.infer<typeof Answer>> {
  const url = new URL(`/api/playbooks?country=${country}&sort=newest`, site);
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (res?.ok) return Answer.parse(await res.json());
    if (attempt === 3) throw new Error(`${url}: ${res === null ? "no response" : `HTTP ${res.status}`}, three times`);
    // Longer than the limit's window, so a 429 has cleared.
    await new Promise((resolve) => setTimeout(resolve, res?.status === 429 ? 61_000 : 5_000));
  }
}

const site = process.env.SITE_URL;
// Required, never defaulted: a default would put the live site one stray command away.
if (!site) throw new Error("SITE_URL is not set");

const found: { country: string; day: DiscoverDay }[] = [];
const countries: string[] = [];
for (const country of COUNTRIES) {
  const { days, matchCount } = await read(site, country);
  found.push(...days.map((day) => ({ country, day })));
  if (placeIndexable({ days: matchCount })) countries.push(country);
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
}
if (found.length === 0) throw new Error(`${site} listed no public day in any country`);

const content = libraryDays();
const live: LandingLive = {
  days: pickLiveDays(found, {
    shown: new Set(content.map((day) => day.savedDayId)),
    countries: new Set(content.flatMap((day) => savedDayCountries(day.stops))),
  }),
  countries,
};
writeFileSync(LIVE_PATH, `${JSON.stringify(live, null, 2)}\n`);
console.log(`wrote ${live.days.length} live days from ${new Set(live.days.map((d) => d.country)).size} countries, and ${countries.length} country pages`);
