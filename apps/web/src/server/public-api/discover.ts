import { z } from "zod";
import { TripCover } from "@tc/contracts";
import { DiscoverDay, DiscoverSort, LengthBand, parseLengths, RatingFloor } from "@/lib/playbooks";
import { discoverPage } from "@/server/library/playbooks";
import type { CollectionDef } from "./route";

// **`GET /v1/discover/playbooks`** (ADR-050, Pass C): the app's Discover over
// v1 — published Playbooks from everyone, as the same cards.
//
// **The item is `DiscoverDay`, the card the app draws**, so the API exposes
// exactly what Discover already shows a signed-in stranger: derived facts, the
// first day's preview, rating and review count, `ownerId` — and never the full
// stops (those are `GET /v1/playbooks/{id}`, which a published Playbook
// answers too).
//
// **Minus the owner's name.** `DiscoverDay.ownerDisplayName` is the app's
// ("Dana R.", Mitchell 2026-10-02) and the API does not publish it: the item
// schema omits it and the handler drops it, both. The handler drop was
// load-bearing while `route()` validated collection items but sent the
// handler's object; it now sends the parse output, so the `.omit` strips on
// its own and the drop is belt-and-braces. `discover.int.test.ts` pins its
// absence from the wire. `namedTags` (M42 part 5) goes the same way: it says
// which of the app's tag chips link to a page, which the API has none of.
//
// **Published only, whoever asks.** The app's `everyone` scope also shows the
// reader their own private days; an API listing called "discover" that
// sometimes held private rows would need every caller to filter `visibility`
// themselves. `publishedOnly` is the profile's rule, and it also drops a
// moderated day even for its owner.
//
// **One place per parameter.** The wrapper reads one value per query key, so
// `city` and `country` take one each rather than the app's repeated keys.

const Query = z.object({
  city: z.string().trim().min(1).max(200).optional().describe("Playbooks that touch this city, spelled as stored (see GET /v1/cities)."),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional()
    .describe("Playbooks that touch this country, as an ISO 3166-1 alpha-2 code. With `city`, either matches."),
  length: LengthBand.optional().describe("How many days: one, two-three, four-six or seven-plus. Default any."),
  rating: RatingFloor.optional().describe("Minimum average rating; any floor drops unrated Playbooks. Default any."),
  sort: DiscoverSort.optional().describe(
    "Default most-added; `top` is the app's own Discover order. Places matched always rank first. `newest` is the only sort whose order does not move as people add and review.",
  ),
});
type Query = z.infer<typeof Query>;

// **`cover` is always sent, so it is published as required** — null for a
// day with none (PR #354 review). The app's `DiscoverDay` defaults it, so a
// client mid-rollout can parse a card from before it; a caller of v1 reads
// only what this server sends, and an optional field would tell them to
// handle its absence for nothing.
const ApiDiscoverDay = DiscoverDay.omit({ ownerDisplayName: true, namedTags: true, linkedTags: true }).extend({ cover: TripCover.nullable() });
type ApiDiscoverDay = z.infer<typeof ApiDiscoverDay>;

export const discoverPlaybooksDef: CollectionDef<ApiDiscoverDay> = {
  summary: "Discover published Playbooks from everyone — filter by place, length and rating, ranked as the app ranks them",
  // **A public read, asking for no scope** (gap 9, Mitchell 2026-12-12):
  // published Playbooks are public on the web, so a Personal Agent may read
  // them with no account, and a grant that unticks `library:read` still
  // lists them. Private Playbooks stay out, whoever asks.
  signedOut: true,
  query: Query,
  collection: {
    item: ApiDiscoverDay,
    // The cursor is the last card's id; the next page is what ranks after that
    // row now. See `discoverPage` for what that does and does not promise.
    cursorOf: (day: ApiDiscoverDay) => day.savedDayId,
  },
  handle: async ({ actor, page, query }) => {
    const q = query as Query;
    const days = await discoverPage(
      {
        cities: q.city === undefined ? [] : [q.city],
        countries: q.country === undefined ? [] : [q.country],
        scope: "everyone",
        publishedOnly: true,
        sort: q.sort ?? "most-added",
        lengths: parseLengths(q.length === undefined ? [] : [q.length]),
        rating: q.rating ?? "any",
        readerId: actor.via === "signed-out" ? null : actor.userId,
      },
      page,
    );
    return days.map(({ ownerDisplayName: _name, namedTags: _named, linkedTags: _linked, ...day }) => day);
  },
};
