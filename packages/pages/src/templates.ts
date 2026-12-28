import { OVERVIEW_KIND, newPageDoc } from "@tc/contracts";
import type {
  CreatePageInput,
  PageContext,
  PageDoc,
  PageKind,
  PageHeadingNode,
  PageInlineNode,
  PageNode,
  PageParagraphNode,
  PageTextNode,
  PageWidgetNode,
} from "@tc/contracts";

// The notebook template library.
//
// Typed against the AST rather than returning bare object literals (ADR-038).
// These are the oldest producers of stored page content in the repo, and until
// the write path became `PageDoc` nothing checked that what they seed is
// something the editor can open. Now a template that drifts out of the
// vocabulary fails to compile, which is where that should fail.
//
// --- Widgets are back — in the templates you CHOOSE, not the ones you are given ---
// This file used to carry a note saying seeded templates "no longer plant macro
// nodes a reader can't add, edit, or remove themselves" — true when it was
// written, in the window between M8 taking macro authoring off the editing
// surface and M14 putting it back. It is out of date now: the slash menu, the
// widget picker, drag-and-drop and the chrome row all exist
// (`components/pages/editor/`), so a template CAN plant a widget a reader is
// able to rebind or delete by hand, and the templates below do.
//
// **The rule that governs which widgets a SEEDED page may carry, and it is
// narrower than it used to be:**
//
//   *A widget that reads well on an empty trip may be seeded. One that does
//   not, may not.*
//
// This used to be the blunter "seeded templates plant no widgets", on the
// grounds that a brand-new trip has no dates, no cities and no stops, so a
// widget-bearing page opens as five grey "no dates set" chips — the honest
// empty state and a poor first page. What it never actually said was "no
// widgets": it said "nothing that looks broken before there is a plan".
//
// **What "reads well" means, since SPEC §36.10b (2026-09-26):** *an empty line
// that says what fills it reads well.* "add a day to see this", "no dates set
// yet" and "nothing is waiting on you" all qualify — each tells a new trip's
// reader what the line becomes — and the page's own prose is written so they
// read as a promise ("Everything below … fills in as it grows"). What still
// does not qualify: `unbound` (a chip asking for a binding the seeded page
// never made), a blank chip, and a widget still waiting on a third party
// AFTER the page has loaded.
//
// **Waiting is allowed at first paint, and only then.** A widget that declares
// an outside input (`needs`, ADR-052 — `day.weather`, and since M30 the
// notebook list `link.internal` reads) reads "loading weather" while its fetch
// is in flight; that is a loading line, the same beat every other widget
// spends waiting for its globals. Once the fetch has answered it must say
// something the trip explains — on a new trip with dated days and no stops,
// "add a place to a stop to see this". What would disqualify it is
// `unavailable` outliving the load.
//
// `templates.test.ts` renders every seeded widget against two new trips — no
// dates at all, and dated days with no stops (what the wizard makes) — each at
// first paint and after everything has loaded, to hold exactly that line.
//
// --- Five notebooks come with a trip: four since M30, Today since M52 ---
// **Reversed 2026-09-26.** On 2026-09-12 Mitchell set *"Only 1 notebook per
// trip is always generated, this is undeletable notebook that needs to be
// created on every new trip"*, and for two weeks the Overview was the one page
// and had to carry everything — which is what he then read back as *"a massive
// dump of information … Maybe the issue is trying to make the overview do
// everything, and instead we have several notebooks, with different
// purposes."* Asked, he chose: **seed several notebooks into every new trip.**
// So a new trip got four, each with one job:
//
//   - **Overview** — the itinerary: a short letter, then every day as a timed
//     schedule, then links to the other three. Undeletable (SPEC §25).
//   - **Before you go** — clocks, weather, what is different about where you
//     are going, documents and packing.
//   - **Bookings** — what is still to book, where you sleep, how you move, and
//     what needs you.
//   - **Money** — what it costs, day by day, against the budget.
//
// M52 added a fifth, **Today**, so a new trip now gets five.
//
// Two of the five are undeletable (`isUndeletablePage`): the Overview by its
// `kind`, and Today by its seed key. The other three delete like
// any notebook. `listPages` seeds only into a trip with zero pages, so an
// existing trip keeps the notebooks it has, with one exception: a trip made
// before Today gains it once, on its next notebook read (`tripPagesView`).
// `docs/milestones/M30-notebooks-and-links.md` and ADR-056 carry the decision.
//
// --- Two lists, and the split is the point ---
// `DEFAULT_TEMPLATES` is what a new trip is SEEDED with; `TEMPLATE_LIBRARY` is
// what the gallery OFFERS. Apart from the Overview and Today, the first is a
// subset of the second — so a notebook somebody deleted can be started again from the
// gallery — and it stays small deliberately: a library that plants every entry
// in every trip stops being a library, and every seed it plants is one more
// notebook each trip keeps a permanent key for (`Page.seedKey`).

const heading = (text: string, level: 1 | 2 | 3 = 2): PageHeadingNode => ({
  type: "heading",
  attrs: { level },
  content: [{ type: "text", text }],
});
const para = (...content: PageInlineNode[]): PageParagraphNode => ({ type: "paragraph", content });
const text = (t: string): PageTextNode => ({ type: "text", text: t });

/**
 * A widget, as the document stores it.
 *
 * **Every macro node is an INLINE atom** — `MacroNodeExtension` declares
 * `group: "inline"` — so even a block-shaped widget like `day.detail` lives
 * inside a paragraph rather than beside one. `block()` below is the ordinary
 * case (a widget on a line of its own); putting one mid-sentence is what
 * `para(text("…"), widget(…))` is for, and both are legal.
 *
 * **Params are not validated here.** `insertWidget` is the one door
 * (ADR-037 decision 4) and it returns a refusal rather than throwing — which is
 * right for a picker and wrong for a module-level constant, where a throw would
 * white-screen every surface that imports this file. So the shape is checked by
 * the compiler and the PARAMS are checked by `templates.test.ts`, which runs
 * every widget below through `insertWidget` and fails on any refusal.
 */
const widget = (name: string, params: Record<string, unknown> = {}): PageWidgetNode => ({
  type: "macro",
  attrs: { name, params },
});
const block = (name: string, params: Record<string, unknown> = {}): PageParagraphNode =>
  para(widget(name, params));

const rule = (): PageNode => ({ type: "horizontalRule" });

const bullets = (...items: string[]): PageNode => ({
  type: "bulletList",
  content: items.map((item) => ({ type: "listItem" as const, content: [para(text(item))] })),
});

/**
 * A link card to a sibling default notebook, by its seed key (ADR-056, amended
 * 2026-10-03): the card finds whichever page is the trip's seed of that
 * template, so it resolves on a trip that gains the notebook later.
 */
const notebookLink = (seedKey: string): PageParagraphNode => block("link.internal", { to: { kind: "seed", seedKey } });

export interface TemplateSeed {
  key: string;
  title: string;
  /**
   * The gallery card's second line.
   *
   * On the SEED rather than in a lookup table beside the gallery, which is
   * where it lived (`STARTER_DESCRIPTIONS` in `NotebookScreen.tsx`, keyed by
   * template key). A map in the component silently returns `""` for a template
   * it has not heard of — so adding one here shipped a card with a title and a
   * blank line under it, and nothing failed. Making it a required field means a
   * template without a description does not compile.
   */
  description: string;
  /**
   * Whether every new trip is seeded with this one, or it is only offered in
   * "Start from a template".
   *
   * See the header: the seeded set stays small on purpose.
   */
  seedIntoNewTrips: boolean;
  buildContext(tripId: string): PageContext;
  content: PageDoc;
}

// ---------------------------------------------------------------------------
// Seeded into every trip
// ---------------------------------------------------------------------------

/**
 * The placeholder ids an Overview's sibling links carried before they were
 * seed keys (until 2026-10-03), each with the seed it stood for. A reset on a
 * trip without the sibling stored one, and no page ever has these ids — the
 * `…f` block, beside the demo's `…e` page ids (`server/planning/pages.ts`) — so
 * `link.internal` reads one as the seed link it should have been.
 */
export const LEGACY_PLACEHOLDER_SEEDS: Readonly<Record<string, string>> = {
  "00000000-0000-4000-8000-00000000f001": "before-you-go",
  "00000000-0000-4000-8000-00000000f002": "bookings-and-confirmations",
  "00000000-0000-4000-8000-00000000f003": "money",
};

/**
 * **The Overview — the itinerary** (SPEC §25, rewritten for M30). The page every
 * trip comes with, the one it cannot delete, and the page the Overview tab
 * renders.
 *
 * Mitchell, 2026-09-26: *"I wanted it to read more like a Professional travel
 * itinerary"*, and, choosing between shapes, **"Letter + full daily schedule"**:
 * a short opening written the way a travel agent's itinerary opens, then each
 * day as a timed schedule — times, place, booking status — like a printed
 * itinerary, and last the way to the rest of the trip's notebooks.
 *
 * What left, and where it went: *What needs you* and *Still to book* to
 * **Bookings**; the clocks, the weather and the country facts to **Before you
 * go**; the spend chart to **Money**. The trip strip and the countdown are not
 * seeded anywhere — both are in the picker, and the header already says when
 * the trip is.
 *
 * Every widget still reads on an empty trip: the dates line says "no dates
 * set", the schedule "no days yet", and each notebook card is "loading
 * notebooks" for one beat and then the notebook's own first line.
 */
const overviewContent: PageDoc = newPageDoc([
  // ---- The letter ------------------------------------------------------
  // Two sentences, as an agent's covering note has: what this document is,
  // and why it can be trusted. The second is also what makes a new trip's
  // empty schedule read as a promise rather than a fault.
  para(
    text(
      "Here is your itinerary, day by day: where you will be, at what time, and anything still to book, in the order you will live it. It reads straight from the plan, so when a stop moves, this moves with it.",
    ),
  ),
  // The facts a printed itinerary heads its first page with, as labels
  // rather than a sentence around them: "Dates: no dates set" reads on an
  // empty trip, where "You travel no dates set" would not.
  para(text("Dates: "), widget("dates"), text(" · Route: "), widget("city")),
  // ---- The schedule ----------------------------------------------------
  heading("Day by day"),
  block("day.detail", { view: "schedule" }),
  // ---- The rest of the trip ---------------------------------------------
  heading("Also in this trip"),
  para(text("Three more notebooks came with the trip, each with one job.")),
  notebookLink("before-you-go"),
  notebookLink("bookings-and-confirmations"),
  notebookLink("money"),
]);

/** Today's seed key: what makes a page the trip's Today, whatever it is called now. */
export const TODAY_SEED_KEY = "today";

const overviewPage: TemplateSeed = {
  key: "overview",
  title: "Overview",
  // §25's index line: *"titled 'Overview / Comes with the trip'"*.
  description: "Comes with the trip.",
  seedIntoNewTrips: true,
  buildContext: (tripId) => ({ tripId }),
  content: overviewContent,
};

/**
 * **Today** — the trip on the day you are living it (M52 decisions 9, 10, 15).
 * Seeded into every trip, and the page the Overview tab shows from three days
 * before the start through the last day (`pickOverviewPage`).
 *
 * `dateScope: "today"` is the whole trick: every widget below leaves its day
 * unbound, so the page hands each one today's day, and on a date that is no
 * trip day each widget about the plan says its own "nothing today"
 * (`resolveDateScope`). The weather and the sun still show today, at the
 * place of the trip day nearest it (`nearestTripDay`; Mitchell, 2026-10-24).
 * The flights widget speaks before the trip, with its countdown or *Add your
 * flight*, which is what *soon* is for. The trip chat reads no day, so it is
 * the same on every date (and absent to a reader who cannot chat).
 *
 * Its headings changed on 2026-10-24 (*"Weather Report and Sunrise/Sunset"*).
 * A Today notebook seeded before keeps "Weather and light" until it is reset:
 * a seeded notebook is the trip's own copy, and there is no template version
 * to migrate by (decision 9, amended 2026-10-24).
 *
 * **Undeletable, like the Overview** (Mitchell, 2026-10-23), by its seed key
 * (`isUndeletablePage`), so it can always be reset to this and never lost.
 */
const todayPage: TemplateSeed = {
  key: TODAY_SEED_KEY,
  title: "Today",
  description: "Comes with the trip: what is on now and next, today's flights, schedule and weather, and the trip chat.",
  seedIntoNewTrips: true,
  buildContext: (tripId) => ({ tripId, dateScope: "today" }),
  content: newPageDoc([
    para(text("The trip, today: where you are now, what comes next and how to get there. Before the trip and after it, today's weather and light are still here.")),
    block("trip.now"),
    heading("Flights"),
    block("trip.flights"),
    heading("The rest of today"),
    block("day.detail", { view: "schedule" }),
    heading("Weather Report"),
    block("day.weather"),
    heading("Sunrise/Sunset"),
    block("day.sun"),
    // No heading: the card is its own "Trip chat" heading (`ChatRecentBlock`),
    // and a reader who cannot see the chat (a share link) gets nothing here,
    // not an orphaned heading.
    block("chat.recent"),
    heading("The whole trip"),
    notebookLink("overview"),
  ]),
};

/**
 * **Before you go** — seeded since M30. The week before leaving: what time it
 * will be and when the light is, what the weather is doing, what is different
 * about where you are going, and the two lists nobody should write from memory.
 *
 * `day.sun` sits under Clocks for trips created from 2026-10-01 (Mitchell,
 * 2026-09-30: *seed it*). A notebook already on a trip is not rewritten.
 *
 * `day.weather` sends rounded stop locations to the weather providers, which
 * Mitchell accepted on 2026-09-26 (*"It's ok to send a users data to
 * weather"*); KI-2026-09-24-o is the disclosure, not the flow.
 */
const beforeYouGo: TemplateSeed = {
  key: "before-you-go",
  title: "Before you go",
  description: "The week before you leave — clocks, weather, what's different there, documents and packing.",
  seedIntoNewTrips: true,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    para(text("What to check in the week before you leave: the clocks, the weather, what is different about where you are going, and what to pack.")),
    heading("Clocks"),
    // A label, as the Overview's facts are: `day.fromHome`'s empty reasons
    // ("set a home airport in Account to see this") are not a clause.
    para(text("Time difference: "), widget("day.fromHome"), text(".")),
    block("day.sun"),
    heading("Weather"),
    block("day.weather"),
    heading("Know before you go"),
    block("country.facts"),
    heading("Documents"),
    bullets(
      "Passport — check the expiry against the return date, not the outbound one.",
      "Visa or entry authorisation, and the printout if the border wants paper.",
      "Travel insurance policy number, somewhere reachable without signal.",
      "Driving licence and the international permit, if anybody is driving.",
    ),
    heading("Packing"),
    para(text("Write the list once and it is yours for every trip after this one.")),
    bullets(
      "Whatever the weather above actually says, not what the average does.",
      "Chargers, and one adapter per person who will not share.",
      "The medication that is hard to buy where you are going.",
    ),
  ]),
};

/**
 * **Bookings** — seeded since M30. What is loose and what is settled: the list
 * Calendar counts as "N to book", then the nights and the journeys, then
 * whatever else the plan is waiting on.
 */
const bookings: TemplateSeed = {
  // The key it had as a gallery template, so the content bundle and anything
  // that named it keep meaning this page.
  key: "bookings-and-confirmations",
  title: "Bookings",
  description: "What still needs booking, where you sleep, how you get between places, and what needs you.",
  seedIntoNewTrips: true,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    para(text("What is still to book, and what is settled — where you sleep and how you get between places.")),
    heading("Still to book"),
    // The `still-to-book` preset — the rule Calendar's "N to book" and the Home
    // hero share — so this list cannot disagree with them.
    para(text("Anything marked Pending waits here until it is settled.")),
    block("stop.rows", { only: "needsBooking" }),
    heading("Booked"),
    para(text("What is already booked, and with whom.")),
    block("stop.rows", { only: "booked" }),
    heading("Where you sleep"),
    para(text("Every stop tagged Lodging, in order. A gap between two is a night nobody has booked.")),
    block("stop.rows", { tag: "lodging" }),
    heading("Getting between places"),
    block("stop.rows", { kind: "transit" }),
    heading("What needs you"),
    block("open"),
  ]),
};

/** **Money** — seeded since M30. Where the header's two numbers come from. */
const money: TemplateSeed = {
  key: "money",
  title: "Money",
  description: "What the trip costs, day by day, against the budget.",
  seedIntoNewTrips: true,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    para(text("What the trip costs, day by day, against the budget.")),
    heading("Spend by day"),
    // Against an even pace for the budget, when there is one.
    block("cost.chart"),
    // The same money split two ways (Mitchell, 2026-09-26, on #246): the two
    // presets, "Spend by kind" and "Spend by tag". On an empty trip each reads
    // "no costs yet", like the chart above it.
    heading("Where it goes"),
    block("cost.breakdown", { by: "kind" }),
    block("cost.breakdown", { by: "tag" }),
    heading("Costs, broken down"),
    block("cost.rows"),
    // M19 part 2 (ADR-060 decision 6). New trips only: `listPages` seeds into a
    // trip with zero pages, so an existing Money notebook is left as it is.
    // On an empty trip it reads "nothing priced yet".
    heading("Who owes what"),
    para(text("A price is per person, and whoever booked a stop paid for everyone in it.")),
    block("cost.balances"),
    heading("Notes"),
    para(text("What is already deposited, and what you would cut first.")),
  ]),
};

const tripOverview: TemplateSeed = {
  key: "trip-overview",
  // **"Trip journal", not "Trip Overview"** (Mitchell, PR #269, 2026-09-28).
  // Beside the seeded "Overview" in Essentials, "Trip Overview" in More read
  // as the same template listed twice. What this one actually is — the old
  // default notebook, three writing prompts and no widgets — is a journal.
  // The key stays `trip-overview`: it is what existing pages and the gallery's
  // tests are keyed by, and nothing a reader sees.
  title: "Trip journal",
  description: "A blank page with prompts: why you're going, the rough shape, the budget.",
  // **No longer seeded** — Mitchell, 2026-09-12: *"Only 1 notebook per trip is
  // always generated, this is undeletable notebook that needs to be created on
  // every new trip."* That one is `overviewPage` above. This stays in the
  // gallery, unchanged, as a template somebody can choose — and stayed there
  // when M30 went back to seeding several (the header): the four seeded now
  // each have a job, and this one's job is the Overview's.
  //
  // Nothing migrates. `listPages` seeds only into a trip with zero pages, so
  // every trip that already has a Trip Overview keeps it, under its own name,
  // as an ordinary deletable page.
  seedIntoNewTrips: false,
  buildContext: (tripId) => ({ tripId }),
  // Prose, and no widgets — see the header. This is the blank sheet the rest of
  // the product reaches for.
  content: newPageDoc([
    heading("Overview"),
    para(text("What's this trip about? Jot down the highlights, the why, who's coming.")),
    heading("Itinerary"),
    para(text("Sketch the shape of the trip here — arrival, key days, departure.")),
    heading("Costs"),
    para(text("Track budget notes, splurges, and who's paying for what.")),
  ]),
};

const dayOverview: TemplateSeed = {
  key: "day-overview",
  // Renamed from "Day Sheet" (2026-09-06). M14 link 6 left renaming the seeds
  // to this file, and the gallery card takes its name from the seed rather than
  // from SPEC §7, so the card and the notebook it creates still agree. Nothing
  // migrates: `listPages` seeds only into a trip with zero pages, so a trip
  // that already has a "Day Sheet" keeps it under its own name.
  title: "Day overview",
  description: "One day, close up. Times, reservations, notes for the group.",
  // No longer seeded, since 2026-09-12 (SPEC §25). M30 seeds four again, and
  // not this one: the Overview's schedule is every day, close up, already.
  seedIntoNewTrips: false,
  buildContext: (tripId) => ({ tripId }),
  // Prose, for the same reason as Trip Overview above. The widget-bearing
  // version of this page is "A day in detail" in the gallery.
  content: newPageDoc([
    heading("Day plan"),
    para(text("What's happening today? Times, reservations, notes for the group.")),
    heading("Who's doing what"),
    para(text("Anything the plan itself cannot carry — who is picking up the car, who is booking the table.")),
  ]),
};

// ---------------------------------------------------------------------------
// Offered in the gallery only
// ---------------------------------------------------------------------------

const dayInDetail: TemplateSeed = {
  key: "day-in-detail",
  title: "A day in detail",
  description: "One day, built out of the plan — every stop, what it costs, what is still loose.",
  seedIntoNewTrips: false,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    heading("The day", 1),
    para(
      text(
        "Point the widgets below at a day — click one, then pick the day from its chrome row. Unpointed they read the whole trip, which is also a fine way to use this page.",
      ),
    ),
    para(text("Running from "), widget("hours"), text(", and it costs "), widget("cost"), text(".")),
    heading("Every stop"),
    block("day.detail"),
    heading("Still to sort"),
    para(text("What is not booked yet, and who is chasing it.")),
    block("stop.rows", { kind: "pending" }),
  ]),
};

const fullTripBreakdown: TemplateSeed = {
  key: "full-trip-breakdown",
  title: "Full trip breakdown",
  description: "Every day, every city and every cost, laid out end to end.",
  seedIntoNewTrips: false,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    heading("The whole trip", 1),
    para(
      text("This page is built out of widgets, so it is never out of date — move a stop on the board and it moves here."),
    ),
    block("dates"),
    para(text("Days: "), widget("count", { of: "day" }), text(" · Stops: "), widget("count"), text(" · Cities: "), widget("count", { of: "city" })),
    rule(),
    heading("Where it goes"),
    block("city.detail"),
    rule(),
    heading("Day by day"),
    block("day.detail"),
    rule(),
    heading("What it costs"),
    block("attribute", { field: "trip.budgetRemaining" }),
    block("cost.rows"),
    // The same money by kind. A gallery page only — never seeded, so the
    // empty-trip rule does not apply and "no costs yet" is an honest first read.
    block("cost.breakdown", { by: "kind" }),
    heading("Notes"),
    para(text("Anything the plan cannot carry: why a day is shaped the way it is, what to do if the weather turns, what you would cut first.")),
  ]),
};

const dinnerTracker: TemplateSeed = {
  key: "dinner-tracker",
  title: "Dinner tracker",
  description: "Every meal on the trip, what it costs, and which ones still need a table.",
  seedIntoNewTrips: false,
  buildContext: (tripId) => ({ tripId }),
  content: newPageDoc([
    heading("Eating", 1),
    para(
      text("Tag a stop "),
      text("meal"),
      text(" on the board and it appears here. Nothing on this page is typed twice."),
    ),
    para(text("Meals planned: "), widget("count", { tag: "meal" }), text(" · Still to book: "), widget("count", { tag: "meal", kind: "pending" })),
    heading("Every meal"),
    para(text("Confirmation numbers go in the stop's notes, not here.")),
    block("stop.rows", { tag: "meal" }),
    heading("Still to book"),
    para(text("The ones that need a phone call, and the places somebody mentioned. Move one onto a day when it earns a slot.")),
    block("stop.rows", { tag: "meal", kind: "pending" }),
    heading("Booked"),
    para(text("The tables that are settled, and who holds the reservation.")),
    block("stop.rows", { tag: "meal", only: "booked" }),
    heading("What eating costs"),
    block("cost", { tag: "meal" }),
    block("cost.rows", { tag: "meal" }),
  ]),
};

/**
 * Everything the "Start from a template" gallery offers, in the order it offers
 * it: the three seeded ones first — a returning reader recognises them from
 * their own trips, and it is how a deleted one comes back — then the rest.
 */
export const TEMPLATE_LIBRARY: TemplateSeed[] = [
  // `overviewPage` is deliberately NOT here. The gallery is "Start from a
  // template", and a second copy of the page that comes with the trip is not a
  // template anybody wants — a trip holds one Overview
  // (`pages_overview_unique`), and offering a button that makes another would be
  // offering a broken outcome (rule 2: no purposeless UI). `todayPage` is
  // not here either, for the same reason: it cannot be deleted, so there is
  // never one to bring back, and a second would be a second Today.
  beforeYouGo,
  bookings,
  money,
  tripOverview,
  dayOverview,
  dayInDetail,
  fullTripBreakdown,
  dinnerTracker,
];

/**
 * The templates a new trip is seeded with, on its first visit to the index.
 *
 * Derived from the library rather than listed again, so the two cannot disagree
 * about which templates exist. Order follows `TEMPLATE_LIBRARY`, which is what
 * `listPages` backdates its seeds against.
 */
export const DEFAULT_TEMPLATES: TemplateSeed[] = [
  overviewPage,
  todayPage,
  ...TEMPLATE_LIBRARY.filter((t) => t.seedIntoNewTrips),
];

/** The Overview's seed, for the callers that need to name it rather than list it. */
export const OVERVIEW_TEMPLATE = overviewPage;

/** Whether this page is the trip's undeletable Overview (SPEC §25): its `Page.kind`. */
export function isOverviewPage(page: { kind?: PageKind | null | undefined }): boolean {
  return page.kind === OVERVIEW_KIND;
}

/**
 * The title an Overview is shown under: `Overview — <trip name>` while its
 * stored title is its seed's (the Overview has been seeded "Overview" since it
 * existed), so a renamed trip renames it too; the stored title when a person
 * has named it. Derived on every read and never stored, because the log cannot
 * tell a reset from a rename. Only for the Overview (`isOverviewPage`); any
 * other page shows what it stores.
 */
export function overviewDisplayTitle(storedTitle: string, tripName: string): string {
  return storedTitle === overviewPage.title ? `${overviewPage.title} — ${tripName}` : storedTitle;
}

/**
 * Whether this page comes with the trip for good: the Overview, and Today
 * (M52, Mitchell 2026-10-23). The rule `decidePageCommand` refuses a delete
 * on, read here for the index's control so it offers no delete the server
 * would refuse.
 */
export function isUndeletablePage(page: { kind?: PageKind | null | undefined; seedKey?: string | null | undefined }): boolean {
  return isOverviewPage(page) || page.seedKey === TODAY_SEED_KEY;
}

/**
 * A seeded page: what `CreatePageInput` carries, the id the seeder gave it, and
 * its template's key, which the page keeps for good (`Page.seedKey`).
 */
export type SeededPage = CreatePageInput & { id: string; seedKey: string };

/**
 * The pages a new trip is seeded with, each with its id.
 *
 * `mintId` is the caller's — this package has no randomness (Invariant 4) — so
 * the server passes `randomUUID` and the demo passes its fixed ids, and one
 * call to this is the whole seed. Ids are minted in `DEFAULT_TEMPLATES` order.
 */
export function instantiateDefaults(tripId: string, mintId: () => string): SeededPage[] {
  return DEFAULT_TEMPLATES.map((t) => ({
    id: mintId(),
    seedKey: t.key,
    title: t.title,
    context: t.buildContext(tripId),
    content: t.content,
  }));
}

/** One template, by key — what the gallery's "Use this" button instantiates. */
export function getTemplate(key: string): TemplateSeed | undefined {
  return TEMPLATE_LIBRARY.find((t) => t.key === key);
}
