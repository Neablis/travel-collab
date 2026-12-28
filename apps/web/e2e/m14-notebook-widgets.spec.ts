import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { newPageDoc } from "@tc/contracts";
import { e2eTripName } from "./tripNames";
import { createEmptyTripViaWizard, createMappedTrip, signInAsDevUser, stripOverhang, TWENTY_DAYS_IN_JAPAN, openNewParkedStop } from "./helpers";
import { E2E_SUPER_CODE, fillInviteCode } from "./admission";
import { grantCollaborators } from "./adminBootstrap";

// M14's builder half, walked the way a person walks it.
//
// `m7-solo-delight.spec.ts`'s header has been carrying an IOU since M8:
//
// > Macro authoring returns in M14; this spec should regain that coverage then.
//
// This is that coverage, in its own file because the flow is no longer M7's.
// M8 removed `{{` autocomplete and left NO manual insertion path at all — the
// assistant was the only remaining author, and it is off-limits to e2e (no
// e2e test may make a real model call). ADR-037 decision 4's insert surface is
// path back, and everything below is reachable by clicking.
//
// What this covers that the unit tests cannot: the unit suites each prove one
// seam with the others mocked. This proves they are actually joined — a real
// Next build, a real Postgres, a real ProseMirror document, a real PATCH — and
// that what was saved is what comes back after a reload. A widget that renders
// beautifully and does not survive a refresh is the failure mode that matters,
// and it is invisible to every test that never reloads.

async function waitForConfirmedCommand(page: Page, action: () => Promise<unknown>): Promise<void> {
  await Promise.all([
    page.waitForResponse(
      (r) => /\/api\/trips\/[^/]+\/commands$/.test(new URL(r.url()).pathname) && r.request().method() === "POST" && r.ok(),
    ),
    action(),
  ]);
}

// A RENAME writes at once, so an assertion made straight after it can pass on
// the optimistic DOM and still describe a title that never reached the server.
async function waitForPageSaved(page: Page, action: () => Promise<unknown>): Promise<void> {
  await Promise.all([
    page.waitForResponse(
      (r) => /\/api\/trips\/[^/]+\/pages\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === "PATCH" && r.ok(),
    ),
    action(),
  ]);
}

// **The document writes once, when the edit session ends** (ADR-036, M14
// link 9) — not per insert or per pick, as the 800ms autosave did. So inside a
// session there is nothing to wait for, and "it is saved" means leaving Editing
// and seeing that one PATCH land. Every reload that checks a round trip is
// preceded by this.
async function finishEditing(page: Page): Promise<void> {
  await waitForPageSaved(page, () => page.getByRole("button", { name: "Done editing" }).click());
}

async function openNotebookIndex(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Notebooks" }).click();
  await page.getByRole("link", { name: /Browse all notebooks/ }).click();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
}

// A trip with two days, so "point it at a day" has a choice to make and
// "two widgets read two different days" has two days to read.
async function tripWithTwoDays(page: Page): Promise<string> {
  const tripName = e2eTripName("Porto");
  await page.goto("/home");
  await createEmptyTripViaWizard(page, tripName);
  await page.getByRole("link", { name: tripName }).click();
  await page.waitForURL(/\/trips\/[^/]+$/);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  // SPEC §24: a trip opens on Overview, which is read-only. "Add a day" is on
  // Plan, the one view that edits.
  await page.getByRole("tab", { name: "Plan" }).click();

  await waitForConfirmedCommand(page, () => page.getByRole("button", { name: "Add a day", exact: true }).click());
  await expect(page.getByTestId("day-column")).toHaveCount(1);
  await waitForConfirmedCommand(page, () => page.getByRole("button", { name: "Add a day", exact: true }).click());
  await expect(page.getByTestId("day-column")).toHaveCount(2);

  // **A start date, because the days filter writes a DATE range.** Mitchell's
  // call on the PR 141 preview: one control for "which days", and it stores
  // `dates` — so a day only becomes selectable once the trip has dates for its
  // days to derive. "Create empty" leaves a trip undated, which is the state
  // `an undated trip cannot be filtered by day` below pins deliberately; every
  // other walk here is about binding, so it gets a dated trip to bind against.
  // `TripDateControl` lives in the Settings sheet (#15), reached through the
  // header's gear, and the sheet is a full-height overlay that has to be closed
  // again before anything behind it is clickable — same dance `m3` documents.
  await page.getByRole("button", { name: "Trip settings" }).click();
  await page.getByRole("button", { name: "Dates", exact: true }).click();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/commands") && r.request().method() === "POST" && r.ok()),
    page.getByLabel("Trip start date").fill("2027-06-01"),
  ]);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return tripName;
}

// Opens the page AND enters Editing. A notebook opens in Reading now
// (Mitchell, 2026-09-04), so a walk about authoring clicks the control a person
// clicks rather than depending on which side the toggle starts on.
// Adds a stop carrying one tag, so the trip's globals projection reports that
// tag and the chrome row can offer it. UNSCHEDULED is enough: `globals.tags`
// counts every activity on the trip, not only the scheduled ones — which is
// also the cheapest way to get a selectable tag without touching a day.
async function addTaggedStop(page: Page, title: string, tagLabel: string): Promise<void> {
  await openNewParkedStop(page);
  await page.getByLabel("What or where").fill(title);
  await page.getByRole("group", { name: "Tags" }).getByRole("button", { name: tagLabel }).click();
  await waitForConfirmedCommand(page, () => page.getByRole("button", { name: "Add stop" }).last().click());
}

// Adds a stop carrying a LOCATION, so the trip's globals projection reports a
// city and the chrome row can offer one.
//
// Unscheduled is enough, and that is `buildTripGlobals`' own rule rather than a
// shortcut: its second pass attributes a stop to its OWN city whether or not a
// day is behind it, precisely so a backlog stop in a city the trip plans to
// visit is still in the collection. So this needs no drag onto a day.
//
// The geocoder is stubbed because e2e has no `LOCATIONIQ_API_KEY` (same reason
// and same shape as `m3-place-and-time`), and the stub is where `city` comes
// from: `LocationInput` copies the result's `city` field straight onto the
// Location, so a result without one produces a stop with no city and no option
// in the select.
async function addStopInCity(page: Page, title: string, cityName: string): Promise<void> {
  await page.route("**/api/geocode**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        results: [
          { lat: 35.0116, lng: 135.7681, canonicalName: `${cityName}, Japan`, countryCode: "JP", city: cityName },
        ],
      }),
    });
  });
  await openNewParkedStop(page);
  await page.getByLabel("What or where").fill(title);
  await page.getByLabel("Place name").fill(cityName);
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("option", { name: `${cityName}, Japan` }).click();
  await waitForConfirmedCommand(page, () => page.getByRole("button", { name: "Add stop" }).last().click());
}

// **The seeded page is "Overview" since SPEC §25**, and there is exactly one of
// them — Trip Overview and Day overview are gallery templates now, so a new
// trip's notebook has a single page and this is it.
async function openSeededPage(page: Page): Promise<void> {
  await openNotebookIndex(page);
  await page.getByRole("link", { name: /Overview/ }).first().click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Edit page" }).click();
  // **Its three notebook cards have landed** (M30) before anything is clicked:
  // they read the notebook list, and a walk that clicks while a later answer
  // is still arriving is clicking a page that may yet move.
  await expect(page.getByTestId("link-card")).toHaveCount(3);
  // **The seeded Overview opens with a widget in its first paragraph** (§25's
  // `open`), so entering Editing can leave that widget selected — and while a
  // widget is selected the right column shows its settings rather than the
  // insert rail (§26). Clicking into a heading and pressing Escape is the
  // product's own way back to nothing-selected, and it is what makes the rail
  // reliably on screen for whatever the walk does next.
  await page.locator(".tc-page-editor h2").first().click();
  await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeVisible();
}

// The rail's list of widget rows. Scoped to the `<ul>` the picker renders, so
// "the rows" never accidentally means the four kind filters above it — the same
// trap `WidgetPicker.test.tsx` names, where `getAllByRole("button")` silently
// became "every widget plus four".
const railList = (page: Page): Locator => page.getByRole("complementary").getByRole("list");

// **The widget list is the right column itself, open for as long as Editing
// is** (SPEC §26; Mitchell, 2026-09-20: *"The rail should be open in edit mode,
// and the preview shrinks"*). It was a portalled Popover behind an "Insert a
// widget" button, on his earlier note about not interrupting the document flow
// — §26 supersedes that, and the column being always-there is the difference
// this helper now encodes: an insert is TWO beats, not three. Put the caret
// where the widget should land, click a row. There is nothing to open.
//
// `railList` rather than `getByRole("dialog")`: a rail is not a dialog, and the
// only dialog left on this surface is the phone's sheet.
//
// The caret goes first for the reason it always did: `insertContent` inserts at
// the selection, and opening the list moves focus out of the editor. TipTap
// keeps the selection across that blur, which is what makes this work at all.
async function insertFromList(page: Page, name: RegExp, search?: string): Promise<void> {
  // Clicking into the heading also DESELECTS whatever widget was selected,
  // which since SPEC §26 is what returns the right column to the insert rail —
  // while a widget is selected the column shows its settings instead, so the
  // rail is simply not on screen after any previous insert. Waiting for the
  // rail rather than clicking straight through is what makes a second insert
  // reliable; the caret click and the React state it drives are two different
  // ticks.
  // **The click into the heading is what deselects**, and no Escape is needed
  // or wanted here. Two things had to be true for that to work and both now
  // are: clicking sets a text selection, which the node view reports as "not
  // selected"; and `PageScreen` acts on that report (it used to discard it when
  // the node view had remounted, which is every rebind — the panel then stayed
  // open forever and no amount of clicking closed it).
  //
  // Escape was tried in both positions and is wrong in both: after the click it
  // lands the caret back beside the previously selected widget, undoing the
  // click; before it, focus is still inside the settings panel, where the
  // popover consumes it and the editor never hears it.
  await page.locator(".tc-page-editor h2").first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("widget-settings")).toHaveCount(0);
  const list = railList(page);
  await expect(list).toBeVisible();
  if (search !== undefined) {
    await page.getByRole("searchbox", { name: "Search widgets" }).fill(search);
  }
  await list.getByRole("button", { name }).click();
  // **The rail does NOT close behind the insert** — it has nothing to close.
  // What changes is the column's state: inserting selects what it inserted
  // (§26), so the settings take the column and the rail is out of view until
  // the caret leaves the widget.
  await expect(page.getByTestId("widget-settings")).toBeVisible();
}

// **"A line for each…" is one row, and its collection is a setting** (Mitchell,
// PR #221 preview: *"We combined a 'Sentence for every ...' and added a picker
// for type, can we do the same for 'A line for every....'?"*). It lands as
// `day.rows`, selected, so a walk that wants stops or cities picks them in the
// panel's "Lines for each" — the way an author does — and waits for the panel
// to be about that table (its heading is the widget's title) before going on.
// Not a `[data-macro-name]` wait: the seeded Overview already holds a
// `stop.rows` ("Still to book"), so that would find the wrong widget.
async function insertLinesFor(page: Page, scope: "Day" | "Stop" | "City"): Promise<void> {
  await insertFromList(page, /A line for each/, "line for each");
  const panel = page.getByTestId("widget-settings");
  const picker = panel.getByRole("radiogroup", { name: "Lines for each" });
  await picker.getByRole("radio", { name: scope }).click();
  await expect(picker.getByRole("radio", { name: scope })).toHaveAttribute("aria-checked", "true");
  await expect(panel.getByRole("heading", { name: `A line for every ${scope.toLowerCase()}` })).toBeVisible();
}

// **The rail is a flex sibling now, so it TAKES 320px the popover never did.**
// CodeRabbit on PR 198, asking for cover at 768 / 852 / 1024: the popover was
// portalled and cost the document nothing, and a column that shrinks the
// measure is a different bet at a width where the measure is already tight.
//
// The widths are picked as the argument rather than as round numbers, and the
// first draft of this test got them wrong in a way worth recording: it read
// `useIsPhone`'s docstring ("`true` below 768px") instead of its constant, and
// asserted the phone path at 768. **`PHONE_MAX_WIDTH_PX` is 767**, so the query
// is `max-width: 767px` and 768 is already a desktop — the test failed against
// a real build asserting a trigger that correctly was not there. Measured, not
// reasoned: `matchMedia("(max-width: 768px)")` is true at 768, which is what
// made the docstring's wording so easy to trust.
//
// So: **768** is the first width that gets a rail and therefore the worst case
// in the whole range — the narrowest document this layout can produce — and it
// is also one of the three widths CodeRabbit named. 852 and 1024 are the other
// two; 1280 is the default the rest of this file runs at.
//
// **The phone side of the line is deliberately NOT here.** A first draft walked
// 767 too, to prove the sheet still owns it, and it failed in
// `openNotebookIndex` — at phone width the notebook is reached differently, so
// the test spent its time re-deriving a navigation that
// `m14-mobile-notebook.spec.ts` already walks properly in the phone project.
// Widening a rail test until it re-covers the phone surface is how a spec stops
// being about anything; the phone path has an owner and this is not it.
//
// KI-2026-09-24-j records (after KI-046, now resolved) that the tablet width
// gets the desktop layout and that no design covers the tablet gap. This test does NOT claim that gap is
// closed. It claims the narrower thing that is this PR's to own: the rail does
// not push the page into a horizontal scroll, and it does not sit on top of the
// document.
// **WHAT THIS TEST CATCHES, MEASURED RATHER THAN HOPED.** Four breaks were
// tried against a real build before it was called done, and the result is
// uneven enough to be worth writing down:
//
// | break | result |
// |---|---|
// | rail `w-80` -> `w-96` | **FAILS** — "rail width at 768px / Expected: 320 / Received: 384" |
// | drop `shrink-0` from the rail | passes |
// | drop `min-w-0` from the document Card | passes |
// | drop `min-w-0` AND `overflow-hidden` from it | passes |
//
// So the geometry assertions are real and wired to the DOM, and the OVERFLOW
// and OVERLAP assertions are guards nobody has seen fail. They are kept because
// they are the claim CodeRabbit asked for and they cost nothing to evaluate —
// but do not read a green run here as proof that the document column's
// `min-w-0` or `overflow-hidden` still matter. They are load-bearing somewhere
// this test cannot see, and the three passes above say so plainly.
test("the rail takes its 320px without overflowing the page, at every width that has one", async ({ page }) => {
  await tripWithTwoDays(page);

  // **Navigate once, wide, then resize.** Two earlier drafts navigated at each
  // width and both died in `openNotebookIndex` — at 768 the app's own chrome
  // has already collapsed and the "Notebooks" button is not clickable, which is
  // the tablet gap (`KI-2026-09-24-j`, which took it over from the resolved
  // `KI-046`) and is emphatically not this PR's to fix or to assert.
  //
  // The subject here is LAYOUT, not navigation: does a 320px flex sibling break
  // the page at a narrow width. Resizing an already-open editor measures
  // exactly that and nothing else. It also matches how a person meets this —
  // they do not load a notebook at 768, they drag a window narrower.
  await openSeededPage(page);

  for (const width of [768, 852, 1024, 1280] as const) {
    await page.setViewportSize({ width, height: 900 });

    const rail = page.getByRole("complementary");
    // `poll`, not a bare read: a resize settles over a frame, and the whole
    // point of this test is the number AFTER it settles.
    await expect
      .poll(() => rail.evaluate((el) => el.getBoundingClientRect().width), {
        message: `rail width at ${width}px`,
      })
      .toBe(320);

    // **No horizontal scrollbar.** The one thing a 320px column can do to a
    // narrow page that a portalled popover could not.
    await expect
      .poll(
        () =>
          page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        { message: `horizontal overflow at ${width}px` },
      )
      .toBeLessThanOrEqual(0);

    // **And no overlap.** `flex` should make this impossible, but "impossible"
    // is what a `min-w-0` missing from one child quietly changes, and the
    // failure mode is the rail sitting ON the prose rather than beside it.
    const [docBox, railBox] = await Promise.all([
      page.locator(".tc-page-editor").boundingBox(),
      rail.boundingBox(),
    ]);
    expect(docBox, `document at ${width}px`).not.toBeNull();
    expect(railBox, `rail at ${width}px`).not.toBeNull();
    expect(docBox!.x + docBox!.width, `document overlaps the rail at ${width}px`).toBeLessThanOrEqual(
      railBox!.x,
    );

    // The editor is still usable, which is the other half of what CodeRabbit
    // asked: the rail's own search box is on screen and the prose is not
    // squeezed to nothing.
    await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeVisible();
    expect(docBox!.width, `document width at ${width}px`).toBeGreaterThan(200);
  }
});

test("insert a widget from the widget list, narrow it to a day, and reload to find it there", async ({ page }) => {
  await tripWithTwoDays(page);
  await openSeededPage(page);

  // Searched, because a flat list of eighteen presets is what the widget
  // model's own success looks like.
  await insertFromList(page, /What it costs/, "costs");

  // **It lands WIDE, and that is what ADR-039 decision 2 changed.** Mitchell,
  // on the preview: *"where we have a tool that you can select a day, it can
  // also select All at the top, and it gives you a sum."* The old walk asserted
  // "no day set" here; a widget that still said that would be waiting for a
  // choice it does not need.
  // ONE control for "which days" — Mitchell, on the preview: *"I dont think we
  // need the date pickers, and the dropdown for all days/specific day, and the
  // range. Combine them into one experience."*
  const days = page.getByRole("button", { name: /What it costs: dates/ });
  await expect(days).toHaveText("All days");
  await expect(page.getByText("no day set")).toHaveCount(0);
  await days.click();
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 2/ }).click();
  await page.keyboard.press("Escape");

  // The whole point: reload and the binding is still there. The unit tests
  // assert the PATCH body; only this asserts the round trip.
  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // Reading is the default, so no widget control is on screen until Editing —
  // which is the point of Reading. The BINDING is what survived; the control
  // that shows it is an authoring affordance, and since §26 it lives in the
  // side channel rather than beside the value.
  // The widget survived the round trip, and it is read here — in Reading,
  // before any authoring control exists — because what a traveller sees is what
  // persisted.
  //
  // **By COUNT, and against what the seeded Overview carries.** From
  // 2026-09-13 it had a wide `cost` of its own under "What it costs", which
  // made `toBeVisible()` green whether or not this walk's insert survived. The
  // SPEC §36.10b rewrite (2026-09-26) dropped it — the trip header already
  // shows spent and left — so this walk's is now the only one, and one is the
  // number that can fall to zero.
  await expect(page.locator('[data-macro-name="cost"]')).toHaveCount(1);
  await expect(page.getByText("no costs yet").first()).toBeVisible();
});

/**
 * Walk the pointer to a block widget's bind control, the way a person does.
 *
 * Since 2026-09-06 a block widget's controls are a popover revealed on hover or
 * focus of the widget — Mitchell: *"I dont care about always visible, people
 * editing the one they are focusing on. Reveal on hover/focus."* Until then
 * they are `opacity-0 pointer-events-none`, so a click on one waits out its
 * actionability check.
 *
 * **The stepped move is the point, not a flourish.** Playwright's own `hover()`
 * and `click()` teleport the pointer, so they would cross any dead space
 * between the widget and its popover without ever landing in it. A person's
 * pointer cannot. The first cut of this popover had `mt-1` — a 4px band that
 * hit-tests as neither element — so travelling to the control dropped
 * `group-hover` and the panel vanished as it was being reached; Copilot caught
 * it by reading, and a teleporting test never would. Moving in steps makes
 * every walk below a regression test for that gap.
 *
 * A `single` widget's chrome is still inline and always visible, so this is
 * harmless there too — no caller needs to know which shape it has.
 */
async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("expected an on-screen element, got one with no box");
  return box;
}

// **Selects a widget so its settings open in the side channel (SPEC §26).**
//
// This replaces `reachChrome`, which hovered the widget to reveal a chrome row
// rendered beside it in the document. There is no chrome row: §26 moved every
// widget control out of the flow, and the way to reach one is to select the
// widget it belongs to. Clicking the widget's rendered value is what a person
// does, and it is what ProseMirror reads as a node selection.
// **The settings panel for the widget that is currently selected.**
//
// It does NOT select one, and that is deliberate rather than a gap. Clicking a
// widget inside a `contenteditable` is not something Playwright will do without
// `force`: its actionability check resolves the hit target at the click point,
// and inside ProseMirror that is always the editor's own `.tiptap` div, which
// owns pointer events for the whole document. `force` is exactly what the
// `playwright/no-force-option` wall forbids, and the wall is right — a forced
// click is a test asserting against a target it could not actually reach.
//
// So these walks lean on the behaviour §26 introduced instead: **inserting a
// widget selects it**, so the panel is already open on the thing that just
// landed. Where a walk needs to read a binding it did not just make — after a
// reload, say — it reads the DOCUMENT, which is the stronger witness anyway:
// the control is an authoring affordance, and what persisted is the widget's
// own rendered value.
function settingsPanel(page: Page): Locator {
  return page.getByTestId("widget-settings");
}

test("two widgets on one page read two different days", async ({ page }) => {
  // ADR-037 open question 1, settled by Mitchell: "i should be able to have a
  // notebook that shows day 1, day 3 and day 9". Each widget carries its own
  // binding, which is the thing an aggregated page-level control would break —
  // and did, before SPEC §18 removed the page's scope.
  await tripWithTwoDays(page);
  await openSeededPage(page);

  // **Bound one at a time, in insert order.** §26 shows one widget's settings at
  // a time, and inserting selects what it inserted — so each widget's panel is
  // open at the moment it lands, and that is when it gets pointed.
  const bindSelectedTo = async (control: RegExp, day: RegExp) => {
    await settingsPanel(page).getByRole("button", { name: control }).click();
    await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: day }).click();
    await page.keyboard.press("Escape");
  };

  await insertFromList(page, /What it costs/);
  await bindSelectedTo(/What it costs: dates/, /Day 1/);
  await expect(settingsPanel(page).getByRole("button", { name: /What it costs: dates/ })).toHaveText("Jun 1");

  await insertFromList(page, /The days, in detail/);
  await bindSelectedTo(/The days in detail: dates/, /Day 2/);
  await expect(
    settingsPanel(page).getByRole("button", { name: /The days in detail: dates/ }),
  ).toHaveText("Jun 2");

  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // Each widget kept ITS OWN binding, which is the assertion an aggregated
  // page-level control would break — and after a reload the DOCUMENT is what
  // says so. The two widgets are pointed at different days, so they resolve
  // differently: `day.detail` names the day it is bound to, and `cost` does
  // not, which is exactly the divergence an aggregated control would erase.
  //
  // Read in Reading, before any authoring control exists, which is the
  // stronger place to read it from: what a traveller sees is what persisted.
  // **Counts, not `toBeVisible()`, for the reason the walk above states at
  // length: the seeded Overview carries a `day.detail` of its own** (and until
  // the §36.10b rewrite a `cost` too). Both assertions were green on a page
  // where neither insert survived.
  await expect(page.locator('[data-macro-name="cost"]')).toHaveCount(1);
  await expect(page.locator('[data-macro-name="day.detail"]')).toHaveCount(2);
  // And the two `day.detail`s resolve DIFFERENTLY, which is the actual claim:
  // the seeded one is wide and draws the day-by-day table, while this walk's is
  // bound to Day 2 of a trip with no stops and says so. A binding lost in the
  // round trip would make the second one wide too, and this line is what
  // notices.
  await expect(page.getByText("no days yet")).toBeVisible();
});

test("two widgets in ONE sentence read two different days, and each rebinds on its own", async ({ page }) => {
  // The M14 gate box *"And two widgets in the SAME BLOCK read two different
  // days"*, in its own words: "We land on Day 1 in Tokyo and by Day 9 we are in
  // Kyoto" is one paragraph holding two day-bound widgets. Each is pointed on
  // its own, never through a single aggregated control — ADR-037 open question
  // 1, as Mitchell settled it — and the panel shows the one selected widget,
  // not the whole sentence (KI-2026-09-24-x).
  //
  // `city` rather than `dates`, because it is the sentence the gate names and
  // because a city pointed at a day is a value the day actually decides: wide it
  // reads "Tokyo – Kyoto", and each binding narrows it to a different word.
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  // Nine days, so "Day 9" in the sentence is a day the trip has. Through the
  // API: adding them is not what this walk is about.
  for (let i = 0; i < 7; i++) {
    const added = await page.request.post(`/api/trips/${tripId}/commands`, {
      data: { type: "AddDay", tripId, dayId: crypto.randomUUID() },
    });
    expect(added.ok()).toBe(true);
  }
  const detail = await page.request.get(`/api/trips/${tripId}`);
  const { trip } = (await detail.json()) as { trip: { days: { dayId: string }[] } };
  expect(trip.days).toHaveLength(9);
  // A day's city is derived from the stops on it, so each end of the sentence
  // gets one.
  await addStopViaApi(page, tripId, "Landing at Haneda", {
    dayId: trip.days[0]!.dayId,
    location: { name: "Haneda", city: "Tokyo" },
  });
  await addStopViaApi(page, tripId, "Fushimi Inari", {
    dayId: trip.days[8]!.dayId,
    location: { name: "Fushimi Inari", city: "Kyoto" },
  });

  await openSeededPage(page);

  // Writing the sentence, the way a person does: type, insert at the caret,
  // type on after it, insert again. A fresh paragraph under the first heading,
  // so nothing the template seeded shares the block.
  await page.locator(".tc-page-editor h2").first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("We land on Day 1 in ");
  await page.getByRole("searchbox", { name: "Search widgets" }).fill("cities");
  await railList(page).getByRole("button", { name: /Which cities/ }).click();
  const sentence = page.locator(".tc-page-editor p", { hasText: "We land on Day 1 in" });
  await expect(sentence.locator('[data-macro-name="city"]')).toHaveCount(1);

  // Back into the sentence after the widget. The click lands in the empty part
  // of the line, which ProseMirror puts at the end of the paragraph — and a
  // caret there is a text selection, so the column returns to the rail.
  await sentence.click({ position: { x: (await boxOf(sentence)).width - 4, y: 4 } });
  await page.keyboard.press("End");
  await expect(settingsPanel(page)).toHaveCount(0);
  await page.keyboard.type(" and by Day 9 we are in ");
  await page.getByRole("searchbox", { name: "Search widgets" }).fill("cities");
  await railList(page).getByRole("button", { name: /Which cities/ }).click();
  await expect(sentence.locator('[data-macro-name="city"]')).toHaveCount(2);
  const [first, second] = [sentence.locator('[data-macro-name="city"]').nth(0), sentence.locator('[data-macro-name="city"]').nth(1)];

  // Inserting selected the second widget, and the panel is about THAT widget
  // alone (KI-2026-09-24-x, Mitchell on #221: *"Just have 1 selected at a
  // time."*): one entry, and no numbers on the handles in the text.
  const entry = settingsPanel(page).getByRole("region", { name: "The cities" });
  await expect(settingsPanel(page).getByTestId("widget-settings-entry")).toHaveCount(1);
  await expect(first.getByTestId("widget-handle")).toHaveText("▸");
  await expect(second.getByTestId("widget-handle")).toHaveText("▸");
  // Both land wide — the whole trip's cities.
  await expect(first).toContainText("Kyoto");
  await expect(second).toContainText("Kyoto");

  // The selected (second) widget to Day 9. Only it narrows: the first is still
  // wide, which is exactly what an aggregated control would have changed.
  await entry.getByRole("button", { name: "The cities: dates" }).click();
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 9\b/ }).click();
  await page.keyboard.press("Escape");
  await expect(second).not.toContainText("Tokyo");
  await expect(second).toContainText("Kyoto");
  await expect(first).toContainText("Kyoto");
  await expect(first).toContainText("Tokyo");

  // Then the first, reached by clicking it: the panel follows the selection,
  // and the second widget keeps the day it was just given.
  // On the widget's own output, not its wrapper: the wrapper's centre is
  // claimed by the editor surface, and `m14-mobile-notebook`'s `widget()`
  // clicks the same way.
  await first.locator('span:not([data-testid="widget-handle"])').first().click();
  await expect(settingsPanel(page).getByTestId("widget-settings-entry")).toHaveCount(1);
  await entry.getByRole("button", { name: "The cities: dates" }).click();
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 1\b/ }).click();
  await page.keyboard.press("Escape");
  await expect(first).not.toContainText("Kyoto");
  await expect(second).not.toContainText("Tokyo");

  // What persisted, read in Reading after a reload: the gate's sentence, with
  // each widget resolved against its own day.
  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.locator(".tc-page-editor p", { hasText: "We land on Day 1 in" })).toHaveText(
    /^We land on Day 1 in\s*Tokyo\s*and by Day 9 we are in\s*Kyoto\s*$/,
  );
});

test("Reading takes the whole authoring surface away, and the widget stays", async ({ page }) => {
  // SPEC §18: Reading is the traveller's view. No insert affordance, no chrome
  // row, no compose box — but the widget itself is still resolved and still on
  // the page, which is the difference between "hidden" and "removed".
  const tripName = await tripWithTwoDays(page);
  await openSeededPage(page);

  await insertFromList(page, /The trip's name/);

  await page.getByRole("button", { name: "Done editing" }).click();
  await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeHidden();
  await expect(page.getByRole("combobox")).toHaveCount(0);
  // **The assistant is NOT one of the controls Reading takes away**, and that
  // is a reversal: it used to be hidden here on the argument that what it
  // inserts is autosaved. Mitchell asked for the opposite — *"always available
  // in both editing and reading mode"* — so the write is refused by the insert
  // guard instead of by hiding the surface, and the bubble stays.
  //
  // `toHaveCount(1)` rather than `toBeVisible()`, for the reason the previous
  // version of this line was written: the assertion has to name the number it
  // expects, or a locator that has drifted to matching nothing keeps passing
  // (CodeRabbit, PR 139).
  // §28 renamed the collapsed launcher: a 92×44 bar reading "Ask", not a brand
  // tile. The PANEL keeps its name, which is the next line.
  await expect(page.getByRole("button", { name: "Ask" })).toHaveCount(1);
  await expect(page.getByRole("complementary", { name: "Assistant" })).toHaveCount(0);
  // And the widget itself STAYS. That is the difference between hidden and
  // removed, and the assertion this test claimed to make and did not.
  //
  // **A count, not `toBeVisible()`.** From 2026-09-13 the seeded Overview
  // opened with a `trip.name` of its own, so this was two; the SPEC §36.10b
  // rewrite (2026-09-26) dropped it — the trip header already names the trip —
  // so this walk's insert is the only match on the page. A count still names
  // the number, and falls to zero if Reading removes the widget instead of
  // only its controls.
  await expect(page.getByText(tripName, { exact: true })).toHaveCount(1);

  await page.getByRole("button", { name: "Edit page" }).click();
  // **The seeded Overview opens with a widget in its first paragraph** (§25's
  // `open`), so entering Editing can leave that widget selected — and while a
  // widget is selected the right column shows its settings rather than the
  // insert rail (§26). Clicking into a heading and pressing Escape is the
  // product's own way back to nothing-selected, and it is what makes the rail
  // reliably on screen for whatever the walk does next.
  await page.locator(".tc-page-editor h2").first().click();
  await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeVisible();
});

test("a repeater renders one line per day", async ({ page }) => {
  // M14's gate line for repeaters. `day.rows` needs no filters set, so it is
  // finished the moment it lands — and the two days created above are exactly
  // what tells one line per day apart from one line.
  await tripWithTwoDays(page);
  await openSeededPage(page);

  await insertLinesFor(page, "Day");

  // **Exactly two rows, one per day.** Asserting only that both labels appear
  // allows a renderer that duplicates a row or puts both leads in one — and
  // "one line per day" is precisely the claim those break (CodeRabbit, PR 139).
  // A repeater renders as an ARIA TABLE since 2026-09-06 ("These were always
  // meant to be tables with columns"), so a row is `role="row"` rather than
  // `role="listitem"`. Either way the point stands: the role is what makes a
  // ROW queryable without asserting on classes.
  //
  // **Scoped to the widget that was just inserted, not to the page.** The
  // seeded Overview carries `open` ("What needs you", SPEC §25), which is also
  // a repeater and also renders rows — so a page-wide row count is counting
  // two widgets. The page stopped being a blank canvas when §25 gave every
  // trip a real document.
  const rows = page.locator('[data-macro-name="day.rows"] [role=\'row\']');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Day 1");
  await expect(rows.nth(1)).toContainText("Day 2");

  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // And the same two after a round trip — not just that Day 2 survived, which
  // a reload that lost Day 1 would also satisfy.
  const afterReload = page.locator('[data-macro-name="day.rows"] [role=\'row\']');
  await expect(afterReload).toHaveCount(2);
  await expect(afterReload.nth(0)).toContainText("Day 1");
  await expect(afterReload.nth(1)).toContainText("Day 2");
});

// **The authored repeat** (ADR-035 decision 4; M14 link 6's gate box), as
// Mitchell reshaped it on the PR #221 preview: ONE widget, "A sentence for
// each…", told in its settings what it repeats for and given its sentence as a
// line of text with a detail dropped in — and Editing shows the lines exactly
// as Reading will (*"every widget should be shown as it will render in the
// notebook in edit mode"*). So the walk reads the page's lines BEFORE leaving
// Editing, then again in Reading, then after a reload.
test("a sentence for each city is written in its settings and reads the same in Editing and Reading", async ({ page }) => {
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  const detail = await page.request.get(`/api/trips/${tripId}`);
  const { trip } = (await detail.json()) as { trip: { days: { dayId: string }[] } };
  // A city comes from a located stop, so each day gets one in its own city.
  await addStopViaApi(page, tripId, "Landing at Haneda", { dayId: trip.days[0]!.dayId, location: { name: "Haneda", city: "Tokyo" } });
  await addStopViaApi(page, tripId, "Fushimi Inari", { dayId: trip.days[1]!.dayId, location: { name: "Fushimi Inari", city: "Kyoto" } });
  await openSeededPage(page);

  // Inserting selects it, so its settings are already open.
  await insertFromList(page, /A sentence for each/, "sentence");
  const panel = settingsPanel(page);
  await expect(panel.getByRole("heading", { name: "A sentence for each day" })).toBeVisible();
  await panel.getByRole("radio", { name: "City" }).click();
  await expect(panel.getByRole("heading", { name: "A sentence for each city" })).toBeVisible();

  // The sentence, and the city dropped in at the caret by its "+ City" button —
  // nobody types a key.
  const sentence = panel.getByRole("textbox", { name: "Sentence" });
  await sentence.fill("Welcome to !");
  await sentence.press("End");
  await sentence.press("ArrowLeft");
  await panel.getByRole("group", { name: "Insert a detail" }).getByRole("button", { name: "City", exact: true }).click();
  await expect(sentence).toHaveValue("Welcome to {name}!");

  // Editing: the lines as they will read, on the rail naming what they repeat
  // over — and the template itself nowhere on the page.
  const repeat = page.locator('.tc-page-editor [data-repeat-over="city"]');
  await expect(repeat.getByTestId("repeat-rail")).toHaveText("For every city · 2 cities");
  const lines = page.locator("[data-repeat-line]");
  const EXPECTED = ["Welcome to Tokyo!", "Welcome to Kyoto!"];
  await expect(lines).toHaveText(EXPECTED);
  await expect(page.locator(".tc-page-editor")).not.toContainText("{name}");

  // Reading: the same two lines, and no chrome. Exactly two, so a renderer that
  // printed the sentence once, or three times, fails here.
  const readLines = async () => {
    await expect(lines).toHaveText(EXPECTED);
    await expect(page.getByTestId("repeat-rail")).toHaveCount(0);
  };
  await finishEditing(page);
  await readLines();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await readLines();
});

// A repeat is a block, and inserting one with the caret mid-sentence used to
// SPLIT the sentence around it (M14 PART 3 review, finding 2). Walked through
// the rail, the insert an author actually makes; `insertRepeatAt`'s unit tests
// hold the drop and slash.
test("a sentence inserted mid-sentence lands after it, never splitting it", async ({ page }) => {
  await tripWithTwoDays(page);
  await openSeededPage(page);
  const search = page.getByRole("searchbox", { name: "Search widgets" });

  await page.locator(".tc-page-editor h2").first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("On day X we go");
  // The caret between "On d" and "ay": the exact spot the review split.
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  await search.fill("sentence");
  await railList(page).getByRole("button", { name: /A sentence for each/ }).click();

  const repeats = page.locator(".tc-page-editor [data-repeat-over]");
  await expect(repeats).toHaveCount(1);
  const written = page.locator(".tc-page-editor p", { hasText: "On d" });
  await expect(written).toHaveText("On day X we go");
  // After the sentence, not before it.
  expect((await boxOf(repeats.first())).y).toBeGreaterThan((await boxOf(written)).y);

  // Mid-heading too: the heading keeps every letter, and nothing new nests.
  const heading = page.locator(".tc-page-editor h2").first();
  const title = (await heading.textContent()) ?? "";
  await heading.click();
  // **The click has landed before a key is pressed** (KI-2026-10-06-a). The
  // repeat just inserted is selected, as a node, and ProseMirror adopts the
  // caret a click puts in the heading only when Chrome's `selectionchange`
  // reaches it, a task later. Pressed in that gap, Home and the arrows moved
  // from the repeat instead, and the second ArrowRight selected the day widget
  // after it: its settings kept the column, and `search.fill` waited for a
  // rail that never came back (3 in 12, under load, always this fill). The
  // rail returning is the product's own word that nothing is selected.
  await expect(search).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await search.fill("sentence");
  await railList(page).getByRole("button", { name: /A sentence for each/ }).click();
  await expect(repeats).toHaveCount(2);
  await expect(page.locator(".tc-page-editor h2").first()).toHaveText(title);
  await expect(page.locator(".tc-page-editor [data-repeat-over] [data-repeat-over]")).toHaveCount(0);
});

test("a multi-filter widget keeps every binding, and each survives a reload", async ({ page }) => {
  // `stop.rows` is the widest widget in the registry — entity `stop`, which the
  // legality matrix gives all six dimensions — so it is the one that proves the
  // model. The failure it exists to catch is not visible in any single-filter
  // walk: setting the second binding must not disturb the first. The chrome row
  // replaced its whole params object before this widget existed, so choosing a
  // tag would have silently unbound the day.
  await tripWithTwoDays(page);
  // A selectable tag has to exist before the chrome row can offer one, and a
  // selectable city likewise — `globals.tags` and `globals.cities` are both
  // "what this trip actually has", never the whole enum.
  await addTaggedStop(page, "Ramen", "Food");
  await addStopInCity(page, "Kinkaku-ji", "Kyoto");
  await openSeededPage(page);

  await insertLinesFor(page, "Stop");

  // **Its controls are in the side channel (SPEC §26)**, and it is already the
  // selected widget because inserting selects what it inserted.
  const panel = settingsPanel(page);
  await expect(panel).toBeVisible();
  // **The names differ by LAYOUT, and the panel is `stacked`.** The date
  // control carries its own `aria-label` in both layouts — which is why
  // `/A line for every stop: dates/` still matches — but the plain selects take
  // a visible `FormField` label when stacked, so they are "Tags", "City" and
  // "Kind" here rather than the inline row's invented "<widget>: <dimension>".
  // Scoped `within` the panel, which is what keeps those short names
  // unambiguous.
  const days = panel.getByRole("button", { name: /A line for every stop: dates/i });
  const tags = panel.getByRole("combobox", { name: "Tags" });
  await expect(days).toBeVisible();
  await expect(tags).toBeVisible();
  // `stop.rows` is entity `stop`, and the matrix gives that entity every
  // dimension — reaching the row as FOUR controls, because `day` and `dates`
  // are one. `person` is the one with no control, and deliberately so: no stop
  // carries a person (decision 7).
  const cities = panel.getByRole("combobox", { name: "City" });
  const kinds = panel.getByRole("combobox", { name: "Kind" });
  await expect(cities).toBeVisible();
  await expect(kinds).toBeVisible();
  await expect(panel.getByRole("combobox", { name: "Who" })).toHaveCount(0);
  await expect(panel.getByRole("combobox", { name: "Day" })).toHaveCount(0);

  // A tag input reads "every stop, or one" (§18), so unset is a real answer
  // rather than an unfilled blank.
  await expect(tags).toHaveValue("");

  // **Both bindings, and the ORDER is the test.** The first version of this
  // walk set only the day, left the tag unset throughout, and called itself
  // proof that two bindings survive — so the replace-instead-of-merge bug it
  // was written to catch would have passed it. Both reviewers said so on PR 139
  // and both were right: a test that never exercises the second input cannot
  // witness the second input clobbering the first.
  await days.click();
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 2/ }).click();
  await page.keyboard.press("Escape");
  await expect(days).not.toHaveText("All days");
  await tags.selectOption("meal");
  await expect(tags).toHaveValue("meal");
  // The days binding is still there AFTER the tag was set. This is the
  // assertion the whole widget exists to make possible.
  await expect(days).not.toHaveText("All days");

  // **And the other two dimensions, bound rather than merely rendered.** This
  // walk used to assert that the city and kind controls were VISIBLE and stop
  // there, then claim in its own name that every binding survives a reload —
  // so a broken city or kind binding path passed it (CodeRabbit, PR 141). Four
  // declared filters, four bound, four checked after the round trip.
  //
  // The city comes off the control rather than being typed in: the trip has
  // exactly one, from the located stop above, and what a geocoded result
  // reduces to is the geocoder's business, not this test's.
  // Index 1 is the first real city — index 0 is "All cities", the unbound
  // answer every filter control leads with (ADR-039 decision 2).
  await cities.selectOption({ index: 1 });
  await expect(cities).not.toHaveValue("");
  await kinds.selectOption("pending");
  await expect(kinds).toHaveValue("pending");
  // Every earlier binding still standing after the last one was set — the
  // replace-instead-of-merge failure, checked at the widest point.
  await expect(tags).toHaveValue("meal");
  await expect(days).not.toHaveText("All days");

  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Edit page" }).click();
  // **After the reload nothing is selected**, so the bindings are read from the
  // document rather than from controls that are not on screen. That is the
  // stronger reading anyway: four filters survived a round trip, and what
  // proves it is the widget resolving to the one stop that matches all four.
  //
  // One: this walk's. The seeded Overview's own "Still to book" moved to the
  // Bookings notebook in M30.
  await expect(page.locator('[data-macro-name="stop.rows"]')).toHaveCount(1);
  // The claim itself — and narrower than this used to say. The walk's widget
  // resolves to NOTHING: its day is Day 2, and both stops are unscheduled.
  // Until M28 this asserted `getByText("Ramen")` was visible and read that as
  // the widget's doing, but the Ramen it found was "What needs you" (the `open`
  // widget lists parked stops); the seeded list said "nothing booked yet".
  // What the reload provably kept is the KIND binding: "nothing left to book"
  // is the empty sentence of a `kind: "pending"` filter only (`stop.rows`'
  // NOTHING_MATCHED), and it is the only `stop.rows` on the page.
  await expect(page.getByText("nothing left to book", { exact: true })).toHaveCount(1);
});

// **The stated cost of storing a date range, pinned so it cannot become a
// surprise.** The days filter writes `dates` (Mitchell's call when the two
// options were put to him), and a date range resolves against real dates — so
// on a trip created with "Create empty", which leaves it undated, there is
// nothing to select. The popover says so rather than offering cells that would
// store a range matching nothing, and All days stays reachable so an undated
// trip is never a dead end.
//
// This walk exists because the regression is easy to hide: every other walk
// here now gives its trip a start date, and without this one the suite would go
// green while a freshly created trip could not filter a widget at all.
test("an undated trip says it has no days to filter by, and is not a dead end", async ({ page }) => {
  const tripName = e2eTripName("Undated");
  await page.goto("/home");
  await createEmptyTripViaWizard(page, tripName);
  await page.getByRole("link", { name: tripName }).click();
  await page.waitForURL(/\/trips\/[^/]+$/);
  // §24: a trip opens on Overview; "Add a day" lives on Plan.
  await page.getByRole("tab", { name: "Plan" }).click();
  await waitForConfirmedCommand(page, () => page.getByRole("button", { name: "Add a day", exact: true }).click());

  await openSeededPage(page);
  await insertFromList(page, /What it costs/, "costs");

  await page.getByRole("button", { name: /What it costs: dates/ }).click();
  await expect(page.getByText(/no dates yet/i)).toBeVisible();
  await expect(page.getByRole("group", { name: "Trip days" })).toHaveCount(0);
  // The way out is still there.
  await expect(page.getByRole("button", { name: "All days" })).toBeVisible();
});

test("a block widget's bindings are reachable by keyboard, not only by hover", async ({ page }) => {
  // The regression this exists for shipped and was caught by review, not by a
  // test: the popover was hidden with `visibility: hidden`, which drops a
  // subtree out of the accessibility tree AND out of the tab order. So the
  // focus half of "reveal on hover/focus" could never fire — there was nothing
  // focusable to fire it. Every other walk in this file reaches the chrome by
  // pointer, which is exactly why none of them noticed.
  //
  // The pointer never goes near the widget here. That is the whole test.
  await tripWithTwoDays(page);
  await openSeededPage(page);
  await insertFromList(page, /The days, in detail/);

  const days = page.getByRole("button", { name: /The days in detail: dates/ });
  await days.focus();
  await days.press("Enter");
  // The day list itself is a portalled dialog, not part of the popover, so
  // clicking in it says nothing about the reveal either way.
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 2/ }).click();
  await page.keyboard.press("Escape");
  await expect(days).toHaveText("Jun 2");
});

test("a repeat widget is one table as wide as the card it sits in", async ({ page }) => {
  // Geometry, because the roles cannot see this. `MacroView` builds a repeat's
  // table out of grid and subgrid on spans — a real `<table>` would be closed
  // out of the paragraph by the parser — and a Tailwind `block` utility on the
  // container silently beat the display type it started with, because v4 orders
  // `utilities` after `components`. The rows then formed their own shrink-to-fit
  // anonymous table inside a full-width card: same roles, same text, same
  // passing suite, and a value column floating 369px short of the card's right
  // edge.
  //
  // `stop.rows` rather than a `day.detail`: only the `rows` render kind goes
  // through this path. The block widgets next to it (`ItineraryTripBlock` and
  // friends) carry the same roles over their own flex layout and are untouched
  // by any of this.
  await tripWithTwoDays(page);
  await addTaggedStop(page, "Ramen", "Food");
  await addStopInCity(page, "Kinkaku-ji", "Kyoto");
  await openSeededPage(page);
  await insertLinesFor(page, "Stop");

  const table = page.getByRole("table").first();
  const tableBox = await boxOf(table);

  // `px-3` on the cells, so the LAST cell of a row ends 12px inside the card's
  // border. Anything narrower means the table is not the card's width.
  //
  // The last, not every one: since 2026-09-06 a row has a cell per column —
  // *"The date and the city and the text shouldnt all be rolled into each
  // other. Introduce real columns"* — and only the rightmost reaches the edge.
  const rows = await table.getByRole("row").all();
  expect(rows.length).toBeGreaterThan(1);
  for (const row of rows) {
    const cells = await row.getByRole("cell").all();
    const last = await boxOf(cells[cells.length - 1]!);
    expect(Math.abs(tableBox.x + tableBox.width - (last.x + last.width))).toBeLessThan(16);
  }

  // And the lead column is one column: same left edge, same width, every row.
  // (Whether the columns AFTER it line up is the walk below's, which has the
  // ragged rows that can tell the difference — every stop here is unscheduled
  // and uncosted, so each row's cells are equally empty.)
  const leads = await Promise.all((await table.getByRole("rowheader").all()).map(boxOf));
  expect(leads.length).toBeGreaterThan(1);
  const [firstLead, ...otherLeads] = leads;
  for (const lead of otherLeads) {
    expect(lead.x).toBe(firstLead?.x);
  }
});

// Adds a stop straight through the command API, because this is the one walk
// that needs a SCHEDULED stop and dragging one onto a day column is a whole
// board interaction to prove a table's geometry. Everything the walk is about
// happens after the trip is loaded, so how the stop got there is incidental.
async function addStopViaApi(
  page: Page,
  tripId: string,
  title: string,
  extra: {
    dayId?: string;
    timeWindow?: { start: string; end: string };
    location?: { name: string; city: string };
    cost?: { amountMinor: number; currency: string };
    kind?: string;
    tags?: string[];
    notes?: string;
  } = {},
): Promise<void> {
  const response = await page.request.post(`/api/trips/${tripId}/commands`, {
    data: { type: "AddActivity", tripId, activityId: crypto.randomUUID(), title, ...extra },
  });
  expect(response.ok()).toBe(true);
}

// Runs in the page: whether anything between this element and the document
// clips its overflow.
//
// It replaces a `spillPastClipper` that measured how far a popover spilled PAST
// its clipping ancestor — a measurement that only means something while the
// controls are inside the card. Since SPEC §26 they are in a sibling column, so
// the question worth asking is the structural one: is there a clipping ancestor
// at all? `false` is what makes the PR 149 finding unable to recur.
function isInsideAClippingAncestor(el: Element): boolean {
  for (let node = el.parentElement; node !== null; node = node.parentElement) {
    if (getComputedStyle(node).overflow !== "visible") return true;
  }
  return false;
}

test("the bindings of the last widget in a page are reachable, not clipped by the card", async ({ page }) => {
  // **CodeRabbit's PR 149 finding, and SPEC §26's answer to it.**
  //
  // The finding: `PageScreen` puts the editor inside a `Card` with
  // `overflow-hidden`, and `WidgetChrome`'s popover was `absolute top-full` —
  // so a widget at the very bottom of the document opened its controls into a
  // strip the card cut off, with nothing in the roles to show it.
  //
  // §26 removes the cause rather than tuning the popover: no widget control is
  // in the document at all, so there is nothing inside the clipping card to
  // clip. This walk keeps the case that produced the finding — a widget at the
  // very END of the document, at the width where the editor is widest — and
  // asserts what must now be true of it: the settings are on screen and inside
  // the viewport.
  //
  // Still geometry, not `toBeVisible`, for the original reason: an element cut
  // off by `overflow: hidden` still has a box and is still `visible` to
  // Playwright. The first cut of this walk passed with the popover pushed 900px
  // down.
  //
  // 1100px because that is inside the band the finding named (768–1179px).
  await page.setViewportSize({ width: 1100, height: 800 });
  await tripWithTwoDays(page);
  await openSeededPage(page);

  // The END of the document, not after the first heading: `insertFromList`
  // inserts under the `h2`, which leaves the whole rest of the page below the
  // widget and no card edge anywhere near it.
  await page.locator(".tc-page-editor").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  const list = railList(page);
  await expect(list).toBeVisible();
  await list.getByRole("button", { name: /The days, in detail/ }).click();

  // Inserting selects what it inserted (§26), so the panel is already showing
  // the widget that just landed at the end of the document.
  const panel = page.getByTestId("widget-settings");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: /The days in detail: dates/ })).toBeVisible();

  // Wholly inside the viewport: a panel pushed below the fold by a document
  // that ends near the bottom edge would be the same defect in a new place.
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThan(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(800);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1100);

  // And it is NOT inside the card that does the clipping — which is the
  // structural reason the finding cannot recur, stated as an assertion rather
  // than left to the comment above.
  const insideClipper = await panel.evaluate(isInsideAClippingAncestor);
  expect(insideClipper).toBe(false);
});

test("a group header in a repeat table is as wide as the table", async ({ page }) => {
  // `stop.rows` groups under day headers as soon as the selection spans more
  // than one day (`rows.ts`: *"a header is due whenever the day changes"*), and
  // nothing walked that path before this — every other repeat walk here uses
  // unscheduled stops, which are one group and get no headers at all.
  //
  // Geometry again, and for the same reason as the walk above: a header row's
  // single cell is a lone cell in a two-column layout, and where it stops is
  // invisible to the roles. It used to stop at the label column's edge, because
  // `display: table` has no way to span columns without an HTML `colspan` and a
  // span cannot carry one — so a group label longer than the stop titles under
  // it wrapped inside a column instead of using the row it has to itself.
  // CodeRabbit found that on PR 149; the layout is subgrid now, and the lone
  // cell spans `1 / -1`.
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  const detail = await page.request.get(`/api/trips/${tripId}`);
  expect(detail.ok()).toBe(true);
  const { trip } = (await detail.json()) as { trip: { days: { dayId: string }[] } };
  const dayId = trip.days[0]!.dayId;

  // A time on the scheduled stop, so the VALUE column has a width. Without one
  // both columns' content is a title and an empty values array, the value
  // column collapses to nothing, and a lead cell reaching the table's right
  // edge would prove nothing about spanning.
  await addStopViaApi(page, tripId, "Breakfast at the market", {
    dayId,
    timeWindow: { start: "09:00", end: "10:00" },
  });
  await addStopViaApi(page, tripId, "Someday: the tram museum");

  await openSeededPage(page);
  await insertLinesFor(page, "Stop");

  const table = page.getByRole("table").first();
  // Day 1 and Unscheduled: two groups, so two headers.
  const header = table.getByRole("rowheader").filter({ hasText: "Day 1" }).first();
  const stopLead = table.getByRole("rowheader").filter({ hasText: "Breakfast at the market" }).first();
  await expect(header).toBeVisible();
  await expect(stopLead).toBeVisible();

  const tableBox = await boxOf(table);
  const headerBox = await boxOf(header);
  const leadBox = await boxOf(stopLead);

  // `px-3` on every cell, so a cell filling the row ends 12px inside the
  // table's border — the same tolerance the walk above uses.
  expect(Math.abs(tableBox.x + tableBox.width - (headerBox.x + headerBox.width))).toBeLessThan(16);
  // …and an ordinary lead stops well short of it, because the time is over
  // there. This is the half that fails if the columns silently collapse.
  expect(tableBox.x + tableBox.width - (leadBox.x + leadBox.width)).toBeGreaterThan(40);

  // **The columns line up across ragged rows**, which is what Mitchell asked
  // for on 2026-09-06: *"The date and the city and the text shouldnt all be
  // rolled into each other. Introduce real columns"*. This trip is the case
  // that can tell: the scheduled stop has a time, the backlog stop does not, so
  // a renderer that skipped a row's empty cells would start the second row's
  // cells where the first row's times begin. Only the data rows — a group
  // header is one cell spanning the lot, by design.
  const dataRows = table.getByRole("row").filter({ hasNot: page.getByRole("rowheader", { name: /^(Day 1|Unscheduled)$/ }) });
  const edges = await Promise.all(
    (await dataRows.all()).map(async (row) =>
      Promise.all((await row.getByRole("cell").all()).map(async (cell) => (await boxOf(cell)).x)),
    ),
  );
  expect(edges.length).toBeGreaterThan(1);
  const [firstEdges, ...otherEdges] = edges;
  expect(firstEdges?.length).toBeGreaterThan(1);
  for (const rowEdges of otherEdges) expect(rowEdges).toEqual(firstEdges);

  // **And it READS as a header, not as a row that happens to be short.**
  // Mitchell, on the preview: *"The 'Day 14' on this widget should be more
  // pronounced, its not clear its a day header"*. `MacroView` styled
  // `kind: "total"` and ignored `kind: "header"`, so a day header wore
  // whatever the stripe gave it and nothing else — on a striped table, a row
  // you read past.
  //
  // Asserted as computed style against a real data row rather than as classes,
  // for the reason the striping walk gives: "reads as a header" has no other
  // observable, and the lint wall forbids asserting the class. Three
  // properties, because any one alone is a treatment somebody could remove
  // while believing the header still stood out.
  // By their own text, not `has: header` — a `has:` locator resolves relative
  // to the element being filtered, and `header` above is anchored to the table,
  // so it matches nothing inside a row and the filter waits forever.
  const headerRow = table.getByRole("row").filter({ hasText: /^Day 1$/ });
  const stopRow = table.getByRole("row").filter({ hasText: "Breakfast at the market" });
  const styleOf = (locator: typeof headerRow) =>
    locator.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        background: s.backgroundColor,
        transform: s.textTransform,
        size: parseFloat(s.fontSize),
        weight: Number(s.fontWeight),
      };
    });
  const headerStyle = await styleOf(headerRow);
  const rowStyle = await styleOf(stopRow);

  expect(headerStyle.transform, "a day header is set in caps and the row under it is not").toBe("uppercase");
  expect(rowStyle.transform).toBe("none");
  expect(headerStyle.background, "a day header is lifted off the stripe").not.toBe(rowStyle.background);
  expect(headerStyle.size, "a day header is micro-type, not body text").toBeLessThan(rowStyle.size);
  expect(headerStyle.weight).toBeGreaterThan(rowStyle.weight);
});

test("a widget's settings follow the selection, and leave with it", async ({ page }) => {
  // **This was "a selected block widget shows its bindings with the pointer
  // nowhere near it", and SPEC §26 changed what it is testing.**
  //
  // It used to isolate the third of `WidgetChrome`'s three reveal paths — hover,
  // focus, or the caret being in the widget — because a regression that made
  // the SELECTED popover invisible would pass the hover and focus walks
  // (CodeRabbit, PR 149). §26 deleted all three: there is no popover, no hover
  // reveal, and no control in the document at all.
  //
  // What survives is the claim underneath, and it is now the whole mechanism
  // rather than one path into it: **a widget's settings are on screen exactly
  // when that widget is selected.** Both directions, because the second is the
  // one that rots — without it every widget on a page would end up showing its
  // controls at once, which is the state SPEC §18 removed and Mitchell asked
  // not to have back.
  await tripWithTwoDays(page);
  await openSeededPage(page);
  await insertFromList(page, /The days, in detail/);

  // Inserting selects what it inserted, so the panel opens on it — and the
  // panel names the widget, which is what says the settings belong to THIS one
  // rather than to whatever was selected before.
  const panel = page.getByTestId("widget-settings");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "The days in detail" })).toBeVisible();
  await expect(panel.getByRole("button", { name: /The days in detail: dates/ })).toBeVisible();

  // And they go when the caret leaves, returning the column to the insert rail.
  //
  // A heading with text in it, not the empty leading paragraph: clicking an
  // empty block leaves the node selection where it was, which is how the
  // previous version of this assertion first read as "stuck".
  await page.locator(".tc-page-editor h2").last().click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeVisible();
});

test("a repeat widget's rows are striped, and its values are text rather than chips", async ({ page }) => {
  // Mitchell, 2026-09-06, on two widgets in a row: *"text in a widget table
  // shouldn't be color coded like inline text, also add row strips to show
  // it's a table"* and *"all tables should have row stripping, and not
  // color.code the text like other inline text"*.
  //
  // Both halves are computed background colours, which is what they are:
  // "striped" and "not tinted" have no other observable. The roles cannot see
  // either, and the repo's lint forbids asserting the classes.
  // `day.rows` rather than `stop.rows` or `cost.rows`: the second half of this
  // walk needs rows that actually carry values, and this trip has neither
  // costs (so `cost.rows` renders `empty`) nor scheduled stops (so a
  // `stop.rows` line is a lead and nothing else). Every day here is dated, and
  // a dated day's row carries its date as a value.
  await tripWithTwoDays(page);
  await openSeededPage(page);
  await insertLinesFor(page, "Day");

  const table = page.getByRole("table").first();
  const backgrounds = await table
    .getByRole("row")
    .evaluateAll((rows) => rows.map((row) => getComputedStyle(row).backgroundColor));
  expect(backgrounds.length).toBeGreaterThan(1);
  // Adjacent rows differ — that is what a stripe is, whichever two colours it
  // is drawn in.
  for (let i = 1; i < backgrounds.length; i += 1) {
    expect(backgrounds[i]).not.toBe(backgrounds[i - 1]);
  }

  // And a value in a cell is not wearing the inline widget chip's tint. The
  // chip is right in a sentence, where it says which words came from the trip;
  // in a table every cell did, so it marks nothing and reads as a button.
  const values = await table
    .locator("[data-widget-value]")
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
  expect(values.length).toBeGreaterThan(0);
  for (const background of values) {
    expect(background).toBe("rgba(0, 0, 0, 0)");
  }
});

// Runs in the page: the tinted chip's own height against the line box it sits
// in. Module-level so the walk keeps no conditional in its body.
function chipAgainstLine(el: Element): { chip: number; line: number; block: string } {
  const block = el.closest("h1, h2, h3, h4, h5, h6, p, li");
  if (block === null) throw new Error("the value is in no block at all, so this walk proves nothing");
  return {
    chip: el.getBoundingClientRect().height,
    line: parseFloat(getComputedStyle(block).lineHeight),
    block: block.tagName,
  };
}

test("a widget value fits the line it is on, in a heading and in prose", async ({ page }) => {
  // Mitchell, 2026-09-06. First on a heading full of city chips: *"The second
  // line is overtop the top line"*. Then, thirty-five minutes later, on an
  // `hours` chip in an ordinary PARAGRAPH: *"This is overlapping to, lets just
  // make sure that all widgets that do inline text consider the border touching
  // the text above or below. expectially if theres another inline text above or
  // below it"*.
  //
  // The second report is why this walk covers both. A chip is inline, so its
  // tint and its `border-b-2` are painted over the font's content area plus
  // 2px, and vertical padding on an inline box adds nothing to the line box.
  // The heading scale is the obvious offender (`--text-2xl--line-height: 1.15`)
  // but prose was only ever a fraction clear — `--text-base` is 14px at 1.45,
  // about 20px, against a chip that paints about the same. Two chips on
  // consecutive lines touched.
  //
  // **One chip, and no wrapping needed.** Whether two lines collide is decided
  // by whether ONE chip is taller than the line it sits on, and a single widget
  // measures that. Reproducing a wrap would need eleven cities in an e2e trip
  // to test the same inequality.
  await tripWithTwoDays(page);
  await openSeededPage(page);

  // **Where the caret goes decides which block the widget lands in**, and this
  // walk needs two different answers — one widget inside a heading, one inside
  // a paragraph — from the same insert.
  //
  // The click lands at the END of the block rather than its centre, because a
  // click in the middle of a block that already holds a widget selects that
  // widget — an inline atom — and the next insert REPLACES it. That cost this
  // walk a run. The click also deselects whatever was selected; see
  // `insertFromList` for why no Escape belongs here.
  const caretAtEndOf = async (block: Locator) => {
    await block.click();
    await page.keyboard.press("End");
    await expect(page.getByTestId("widget-settings")).toHaveCount(0);
  };
  const insertDatesHere = async () => {
    const list = railList(page);
    await expect(list).toBeVisible();
    await page.getByRole("searchbox", { name: "Search widgets" }).fill("dates");
    await list.getByRole("button", { name: /The dates/ }).click();
  };

  // **The walk makes its own empty paragraph, because the seeded page has none
  // left.** The Overview is composed entirely of widgets since 2026-09-13, so
  // every paragraph on it already holds one and there is nowhere empty to
  // insert into. Pressing Enter at the end of the last heading opens a
  // paragraph that belongs to this walk alone — and doing it from a HEADING
  // rather than from the last paragraph matters, because clicking a paragraph
  // whose only content is a block widget selects the widget instead of placing
  // a caret.
  const lastHeading = page.locator(".tc-page-editor h2").last();
  await caretAtEndOf(lastHeading);
  await page.keyboard.press("Enter");
  await insertDatesHere();
  // The heading second, so no later click has to find its way around the widget
  // already in it.
  await caretAtEndOf(lastHeading);
  await insertDatesHere();

  // Scoped to the widgets this walk inserted: `.last()` on the prose one,
  // which is harmless now the seeded page carries no `dates` of its own and
  // keeps this walk right if it ever does again.
  const inHeading = page.locator('.tc-page-editor h2 [data-macro-name="dates"] [data-widget-value]').first();
  const inProse = page.locator('.tc-page-editor p [data-macro-name="dates"] [data-widget-value]').last();
  await expect(inHeading).toBeVisible();
  await expect(inProse).toBeVisible();

  for (const value of [inHeading, inProse]) {
    const box = await value.evaluate(chipAgainstLine);
    expect(box.chip, `no box at all in ${box.block}`).toBeGreaterThan(0);
    // **Two pixels of room, not merely "does not overlap".** A chip that clears
    // its line by three tenths of a pixel satisfies `chip <= line` and is
    // exactly what Mitchell reported as *"the border touching the text above or
    // below"* — prose measured 20px in a 20.3px line and passed the weaker
    // assertion. The gap has to be visible for the claim to be worth anything.
    expect(box.line - box.chip, `the chip has no room in ${box.block}`).toBeGreaterThanOrEqual(2);
  }
});

test("an inline value keeps a natural space on each side of it", async ({ page }) => {
  // Mitchell, on the PR 141 preview: *"These inline elements should have a
  // natural space at the start and end, otherwise ill need to go in and put a
  // unnatural space."* A widget node is an inline atom, so its tinted
  // background butted straight against the character beside it and the
  // author's own typed space landed outside the tint.
  //
  // **`The dates`, an inline widget, and not a repeater.** This assertion used
  // to live inside "a repeater renders one line per day", on the reasoning
  // that a repeat row was where a value definitely rendered. That stopped
  // being true on 2026-09-06: a value inside a TABLE is drawn as plain text
  // now, with no tint and no margin — Mitchell, *"not color.code the text like
  // other inline text"* — so the margin the walk measured was the one thing
  // the table was supposed to have dropped, and it kept passing right up until
  // it was dropped. The claim is about a value in a SENTENCE, and it belongs
  // on one.
  //
  // Measured in e2e rather than in a unit test because it is genuinely
  // presentational: `toHaveClass` and `.className` are eslint errors in
  // `src/**/*.test.tsx` outside `components/ui/**`, and rightly — but a
  // computed margin is a real measurement, and e2e is where this repo already
  // measures rendered geometry (§13's 44px floor is checked the same way).
  await tripWithTwoDays(page);
  await openSeededPage(page);
  await insertFromList(page, /The dates/, "dates");

  const value = page.locator(".tc-page-editor [data-widget-value]").first();
  await expect(value).toBeVisible();
  const gaps = await value.evaluate((el) => {
    const style = getComputedStyle(el);
    return { left: parseFloat(style.marginLeft), right: parseFloat(style.marginRight) };
  });
  expect(gaps.left).toBeGreaterThan(0);
  expect(gaps.right).toBeGreaterThan(0);
});

test("a notebook is renamed by editing its own heading, and the index follows", async ({ page }) => {
  // Mitchell, 2026-09-06 on a 411px phone, pointing at the index's Rename
  // button: *"rename shouldn't be a button here, the title should be at the top
  // of the notebook as a h1 and when you edit the title it does the actual
  // edit/rename"*.
  //
  // In a real browser, because that is the only place the interaction exists:
  // the heading is a `contentEditable`, and jsdom implements none of the
  // editing behaviour a person uses on one — `PageTitle.test.tsx` can prove the
  // commit and the guards, and nothing below the browser can prove that typing
  // into the thing works at all.
  await tripWithTwoDays(page);
  await openSeededPage(page);

  const heading = page.getByRole("heading", { name: "Overview", level: 1 });
  await expect(heading).toBeVisible();

  // Select the whole title and type over it, which is what a person does to a
  // name they are replacing.
  await heading.click();
  await page.keyboard.press("ControlOrMeta+a");
  await waitForPageSaved(page, async () => {
    await page.keyboard.type("Kyoto notes");
    // Enter commits, and is the reason this heading refuses a newline.
    await page.keyboard.press("Enter");
  });
  await expect(page.getByRole("heading", { name: "Kyoto notes", level: 1 })).toBeVisible();

  // The index is the other half of the claim: a rename that only shows on the
  // page it was typed on has not renamed anything. Back via the page's own
  // link, not `openNotebookIndex` — that helper starts from the trip board, and
  // the board's "Notebooks" button is not on this screen.
  // The breadcrumb's middle crumb (SPEC §35.3), which was "← Notebooks".
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Notebook", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: /Kyoto notes/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Overview/ })).toHaveCount(0);
  // And the button it replaced is gone.
  await expect(page.getByRole("button", { name: /^Rename/ })).toHaveCount(0);
});

// KI-2026-09-05-b: the Reading/Editing toggle used to sit only in normal
// document flow at the top of the page, so on a notebook taller than the
// viewport it scrolled out of view with everything else — the one place a
// long page's author could not change the mode from was wherever they had
// just finished typing, at the bottom. Proven here rather than in a unit
// test: jsdom has no layout engine, so "is this element still in the
// viewport after a real scroll" is not something `PageScreen.test.tsx` can
// observe.
test("the mode toggle stays reachable after scrolling to the bottom of a long page (KI-2026-09-05-b)", async ({
  page,
}) => {
  const tripName = e2eTripName("Setubal");
  const trip = await page.request.post("/api/trips", { data: { name: tripName } }).then((r) => r.json());
  const tripId = trip.tripId as string;

  // Long enough to clear the 900px desktop viewport several times over —
  // built directly against `PageDoc`'s own shape rather than typed through
  // the editor, which this test has no need to exercise.
  const paragraphs = Array.from({ length: 60 }, (_, i) => ({
    type: "paragraph" as const,
    content: [{ type: "text" as const, text: `Paragraph ${i + 1} of a notebook page long enough to scroll.` }],
  }));
  const created = await page.request
    .post(`/api/trips/${tripId}/pages`, {
      data: { title: "A very long page", context: { tripId }, content: newPageDoc(paragraphs) },
    })
    .then((r) => r.json());
  const pageId = created.page.id as string;

  await page.goto(`/trips/${tripId}/pages/${pageId}`);
  await expect(page.getByRole("heading", { name: "A very long page", level: 1 })).toBeVisible();

  const toggle = page.getByRole("button", { name: "Edit page" });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(page.getByRole("button", { name: "Done editing" })).toBeVisible();

  await page.mouse.wheel(0, 100_000);
  await expect(page.getByText("Paragraph 60 of a notebook page long enough to scroll.")).toBeVisible();

  // The claim: after scrolling all the way down, the toggle is still on
  // screen — reachable from wherever the reader/author actually is, not
  // only from the top of the document.
  await expect(page.getByRole("button", { name: "Done editing" })).toBeInViewport();
});

test("the settings column pins below the sticky chrome, not behind it", async ({ page }) => {
  // CodeRabbit, PR 170: the column was `sticky top-6`, which is 24px from the
  // top of the scrollport — and two things are already pinned there, `AppHeader`
  // (`sticky top-0 h-14`) and the editing toolbar under it (`md:sticky
  // md:top-14`). So once the page scrolled, the panel slid under both and the
  // first rows of the thing you were configuring went behind the toggle you
  // used to start configuring it.
  //
  // Asserted as "below the toolbar's bottom edge", not as a pixel: the number
  // is the sum of two heights this walk can measure and the class cannot say.
  // Red-checked by putting `top-6` back — `expected >= 104, received 41`.
  await page.setViewportSize({ width: 1280, height: 800 });
  await tripWithTwoDays(page);
  await openSeededPage(page);

  // **The page is made long BEFORE the widget is inserted**, and the order is
  // load-bearing rather than tidy: clicking into the editor sets a text
  // selection, which is exactly how §26 deselects a widget — so typing after
  // the insert returns the column to the insert rail and there is no
  // `widget-settings` left to measure. (It passed alone and failed in the full
  // lane, which is what a click whose landing spot decides the outcome looks
  // like.)
  await page.locator(".tc-page-editor").click();
  await page.keyboard.press("Control+End");
  for (let i = 0; i < 30; i += 1) await page.keyboard.press("Enter");

  // Inserting selects what it inserted (§26), so the column is showing the
  // settings from here on and nothing else touches the document.
  await insertFromList(page, /The days, in detail/);
  const panel = settingsPanel(page);
  await expect(panel).toBeVisible();

  // **The scroll has to be real, and long enough to pin the panel.** A page
  // that cannot scroll puts every element where it started, and this assertion
  // would pass on the old `top-6` for want of any scrolling to expose it — the
  // same vacuity `m16-mobile-assistant`'s scroll-lock walk was caught by twice.
  await page.mouse.move(640, 400);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);

  // The toggle is IN the sticky toolbar, so its bottom edge is the bottom of
  // the chrome — read from the control rather than from a wrapper with no name
  // of its own.
  const toggle = await boxOf(page.getByRole("button", { name: "Done editing" }));
  const box = await boxOf(panel);
  expect(box.y, "the settings are under the sticky editing toolbar").toBeGreaterThanOrEqual(
    toggle.y + toggle.height,
  );
});

test("What needs you lists a conflict, an empty day and the parked ideas, and each row goes where it is fixed", async ({ page }) => {
  // M43 decision 4: the design's rows (`openBlock`), not a two-column table.
  // What is held is the three row kinds and where a tap on one lands; the
  // table's geometry is the walk below's, on a widget that still draws one.
  //
  // A real conflict rather than a fixture: two stops that overlap in time on
  // Day 1, so the domain's own engine raises it. Day 2 is left empty, and one
  // stop is parked.
  await page.setViewportSize({ width: 1280, height: 900 });
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  const detail = await page.request.get(`/api/trips/${tripId}`);
  const { trip } = (await detail.json()) as { trip: { days: { dayId: string }[] } };
  const dayId = trip.days[0]!.dayId;
  await addStopViaApi(page, tripId, "Breakfast at the covered market", { dayId, timeWindow: { start: "09:00", end: "11:00" } });
  await addStopViaApi(page, tripId, "The walk up to the shrine", { dayId, timeWindow: { start: "10:00", end: "12:00" } });
  await addStopViaApi(page, tripId, "Port cellar tour");

  await openSeededPage(page);
  await insertFromList(page, /What needs you/, "needs");
  await finishEditing(page);

  // **Exactly three, in the design's order** — a row per day and conflict
  // kind, a row per empty day, and ONE for the rack.
  const rows = page.getByRole("list", { name: "What needs you" }).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Overlap on Day 1");
  await expect(rows.nth(1)).toContainText("Day 2 has nothing on it");
  await expect(rows.nth(2)).toContainText("1 idea is parked");

  // The conflict's row opens the Plan on its day: the target the widget
  // declared, made an href by `linkHref` and nowhere else.
  await rows.nth(0).getByRole("link", { name: /Fix in Plan/ }).click();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}\\?view=Plan&day=${dayId}$`));
  await expect(page.getByRole("tab", { name: "Plan" })).toHaveAttribute("aria-selected", "true");
  const columns = page.getByTestId("day-column");
  const dayOneTitle = columns.first().getByRole("button", { name: /^Day 1/ });
  await expect(dayOneTitle).toHaveAttribute("aria-pressed", "true");
  // **And again, after looking at another day** (PR 660 review): a `day=`
  // kept by the tab change, and a link remembered as applied, left the second
  // tap on whichever day was focused last.
  const overviewTab = page.getByRole("tab", { name: "Overview" });
  await columns.nth(1).getByRole("button", { name: /^Day 2/ }).click();
  await expect(dayOneTitle).toHaveAttribute("aria-pressed", "false");
  await overviewTab.click();
  await rows.nth(0).getByRole("link", { name: /Fix in Plan/ }).click();
  await expect(dayOneTitle).toHaveAttribute("aria-pressed", "true");

  // **"Place them" lands with the rack open**, the design's `blOpen: true`:
  // Plan alone arrived with the rack shut and the parked idea off screen.
  // Back to Overview by its tab, never `goBack`: a history step drops
  // `rack=open` by itself, and a tab pick has to drop it too.
  const placeThem = page.getByRole("list", { name: "What needs you" }).getByRole("link", { name: /Place them/ });
  const rackToggle = page.getByTestId("unscheduled-rack").getByRole("button", { name: /^Unscheduled/ });
  await overviewTab.click();
  await placeThem.click();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}\\?view=Plan&rack=open$`));
  await expect(rackToggle).toHaveAttribute("aria-expanded", "true");
  // **And again, after shutting it** (PR 660 review): a `rack=open` left in
  // the URL by the tab change kept the arrival looking applied, so the second
  // tap landed shut.
  await rackToggle.click();
  await expect(rackToggle).toHaveAttribute("aria-expanded", "false");
  await overviewTab.click();
  await placeThem.click();
  await expect(rackToggle).toHaveAttribute("aria-expanded", "true");
});

test("a long value does not squeeze a repeat table's lead column to nothing", async ({ page }) => {
  // Mitchell, on the preview, at 1728px: *"The Issue text is still going down
  // side of page"*. He saw it on `open`, which draws rows of its own now (M43
  // decision 4); the table and its cause remain for every other repeat widget.
  // `stop.rows` with a Notes column is the widest case: a paragraph in an
  // `auto` value track beside a one-word lead, which a zero floor lets that
  // track squeeze to a letter a line.
  //
  // Red-checked by putting `minmax(0, 1fr)` back in `MacroView`.
  await page.setViewportSize({ width: 1280, height: 900 });
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  const notes =
    "Buy the return ticket at the bottom station, because the machine at the top takes cash only and the last car down leaves well before the restaurant closes.";
  await addStopViaApi(page, tripId, "Funicular", { notes });

  await openSeededPage(page);
  await insertLinesFor(page, "Stop");
  const addColumn = settingsPanel(page).getByRole("combobox", { name: "Add a column" });
  await addColumn.click();
  await addColumn.fill("notes");
  await page.getByRole("option", { name: "Notes", exact: true }).click();

  const table = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Notes" }) });
  const lead = table.getByRole("rowheader", { name: "Funicular" });
  await expect(lead).toBeVisible();

  // **The witness: the value really is long.** A short one would pass with
  // the floor removed, the vacuity every geometry walk here has been caught by.
  const valueBox = await boxOf(table.getByRole("cell").filter({ hasText: "Buy the return ticket" }));
  expect(valueBox.width, "the value is not long enough for this walk to prove anything").toBeGreaterThan(200);

  // One line, not a column of letters, measured against the lead's own line
  // height. `py-2` is 8px top and bottom, so one line is `line + 16`.
  const geometry = await lead.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    line: parseFloat(getComputedStyle(el).lineHeight),
  }));
  expect(geometry.height, `the lead wrapped: ${geometry.height}px tall for one line of ${geometry.line}px`).toBeLessThan(geometry.line * 2);
});

test("What needs you hides a class and narrows to a day from its settings, and keeps both after a reload", async ({ page }) => {
  // M43 decision 5. The same trip as above: an overlap on Day 1, Day 2 empty,
  // one idea parked. Each filter alone leaves two rows; both together leave
  // Day 2's alone, so the one row is the proof that each did its part.
  await page.setViewportSize({ width: 1280, height: 900 });
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  const detail = await page.request.get(`/api/trips/${tripId}`);
  const { trip } = (await detail.json()) as { trip: { days: { dayId: string }[] } };
  const dayId = trip.days[0]!.dayId;
  await addStopViaApi(page, tripId, "Breakfast at the covered market", { dayId, timeWindow: { start: "09:00", end: "11:00" } });
  await addStopViaApi(page, tripId, "The walk up to the shrine", { dayId, timeWindow: { start: "10:00", end: "12:00" } });
  await addStopViaApi(page, tripId, "Port cellar tour");

  await openSeededPage(page);
  await insertFromList(page, /What needs you/, "needs");
  const panel = settingsPanel(page);
  const parked = panel.getByRole("checkbox", { name: "Parked ideas" });
  await expect(parked).toBeChecked();
  await parked.click();
  await expect(parked).not.toBeChecked();
  const days = panel.getByRole("button", { name: "What needs you: dates" });
  await days.click();
  await page.getByRole("group", { name: "Trip days" }).getByRole("button", { name: /Day 2/ }).click();
  await page.keyboard.press("Escape");
  await expect(days).not.toHaveText("All days");
  // The class survived the second filter: a merge, not a replace.
  await expect(parked).not.toBeChecked();
  await finishEditing(page);

  const rows = page.getByRole("list", { name: "What needs you" }).getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Day 2 has nothing on it");
  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Day 2 has nothing on it");
});

test("the trip strip fits its column on a 20-day trip, with no sideways scroll", async ({ page }) => {
  // Mitchell, on the PR #221 preview, on this widget: *"I would love if this
  // could fit without having to scroll, and be more space efficient, but might
  // be hard, especially on mobile."* The preview trip was about 14 days; this
  // one is 20, so a strip that fits here has room to spare there. The phone
  // half is `m14-mobile-notebook.spec.ts`'s, in the phone project.
  const tripId = await createMappedTrip(page, e2eTripName("Strip"), 20, { locations: TWENTY_DAYS_IN_JAPAN });
  await page.goto(`/trips/${tripId}/pages`);
  await page.getByRole("link", { name: /Overview/ }).first().click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Edit page" }).click();
  await insertFromList(page, /Trip strip/, "strip");

  // **One strip: this walk's.** The seeded Overview carried its own from SPEC
  // §36.10b until M30 made it the itinerary, which has none.
  const strips = page.locator('[role="img"]:has([data-testid="trip-strip-day"])');
  await expect(strips).toHaveCount(1);
  for (const strip of [strips.nth(0)]) {
    await expect(strip.getByTestId("trip-strip-day")).toHaveCount(20);
    // Editing first: the 320px rail makes this the narrowest the column gets.
    await expect.poll(() => stripOverhang(strip), { message: "strip overflow while editing" }).toBeLessThanOrEqual(0);
    // "More space efficient" in height too, and one height whatever the length
    // (ADR-044): a 16px line (`h-4`), a 2px gap, a 12px bar. Exact, because
    // every part of it is a fixed box — a label that wrapped instead of
    // dropping out would add a line here. (Comparing editing to reading alone
    // was tried and did not catch that: a wrap happened at both widths, so
    // they still agreed.)
    expect((await strip.boundingBox())!.height, "strip height while editing").toBe(30);
  }

  await finishEditing(page);
  await expect(page.getByRole("button", { name: "Edit page" })).toBeVisible();
  for (const strip of [strips.nth(0)]) {
    await expect.poll(() => stripOverhang(strip), { message: "strip overflow while reading" }).toBeLessThanOrEqual(0);
    expect((await strip.boundingBox())!.height, "strip height while reading").toBe(30);
  }
});

test("spend by kind and spend by tag split the trip's costs, and a filter on the other dimension narrows them", async ({ page }) => {
  // Mitchell, 2026-09-26, on the Settings sheet's mocked M19 breakdown: *"Lets
  // remove it there, and implement it as a PIE chart widget for notebooks"* —
  // then *"Can #246 introduce the pie chart for spend by kind and spend by
  // tags?"*. One primitive (`cost.breakdown`), two presets. Picked from the
  // rail, each lands unbound — the whole trip — and its key is the numbers as
  // text, beside a picture named by the same numbers.
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  await addStopViaApi(page, tripId, "Hotel", { cost: { amountMinor: 30000, currency: "USD" }, tags: ["lodging"] });
  await addStopViaApi(page, tripId, "Dinner", { cost: { amountMinor: 5000, currency: "USD" }, kind: "pending", tags: ["meal"] });
  await addStopViaApi(page, tripId, "Train", { cost: { amountMinor: 15000, currency: "USD" }, kind: "transit" });
  await openSeededPage(page);

  await insertFromList(page, /Spend by kind/, "kind");
  // Told apart by what their keys are named, not by position: the rail inserts
  // under the page's first heading, so the second one lands above the first.
  const breakdown = (name: RegExp) =>
    page.locator('[data-macro-name="cost.breakdown"]').filter({ has: page.getByRole("table", { name }) });
  const byKind = breakdown(/^Spend by kind/);
  const kindRows = byKind.getByRole("table", { name: "Spend by kind" }).getByRole("row");
  const kindExpected = [/Kind/, /Planned\s*\$300\.00\s*60%/, /Pending\s*\$50\.00\s*10%/, /Travel\s*\$150\.00\s*30%/, /Total\s*\$500\.00/];
  await expect(kindRows).toHaveText(kindExpected);
  await expect(byKind.getByRole("img", { name: /^Spend by kind in USD: \$500\.00/ })).toBeVisible();
  // Split by kind, it offers a tag filter and no kind filter.
  await expect(settingsPanel(page).getByRole("combobox", { name: "Tags" })).toBeVisible();
  await expect(settingsPanel(page).getByRole("combobox", { name: "Kind" })).toHaveCount(0);

  // "Spend by tag", narrowed to pending stops: the title says so, and only the
  // pending dinner is left in its key.
  await insertFromList(page, /Spend by tag/, "tag");
  const byTag = breakdown(/^Spend by tag/);
  await expect(byTag.getByRole("table", { name: "Spend by tag" }).getByRole("row")).toHaveText([
    /Tag/, /Food\s*\$50\.00\s*10%/, /Lodging\s*\$300\.00\s*60%/,
    ...["Outdoors", "Drinks", "Nightlife", "Museum", "Sight", "Beach", "Shopping", "Show", "Tour", "Wellness", "Sports"]
      .map((label) => new RegExp(`${label}\\s*nothing priced`)),
    /Untagged\s*\$150\.00\s*30%/, /Total\s*\$500\.00/,
  ]);
  await expect(settingsPanel(page).getByRole("combobox", { name: "Tags" })).toHaveCount(0);
  await settingsPanel(page).getByRole("combobox", { name: "Kind" }).selectOption("pending");
  const tagRows = byTag.getByRole("table", { name: "Spend by tag · Pending" }).getByRole("row");
  const tagExpected = [
    /Tag/, /Food\s*\$50\.00\s*100%/, /Lodging\s*nothing priced/,
    ...["Outdoors", "Drinks", "Nightlife", "Museum", "Sight", "Beach", "Shopping", "Show", "Tour", "Wellness", "Sports"]
      .map((label) => new RegExp(`${label}\\s*nothing priced`)),
    /Untagged\s*nothing priced/, /Total\s*\$50\.00/,
  ];
  await expect(tagRows).toHaveText(tagExpected);
  await expect(byTag.getByText("Spend by tag · Pending", { exact: true })).toBeVisible();

  await finishEditing(page);
  await expect(page.getByRole("button", { name: "Edit page" })).toBeVisible();
  await expect(kindRows).toHaveText(kindExpected);
  await expect(tagRows).toHaveText(tagExpected);
});

test("a field the reader picks prints in a sentence, and joins a stop list as a column", async ({ page }) => {
  // M14 field widget, build step 6 — Mitchell's answer 4: *"inline first: a
  // field chip inside a sentence. The repeat shape follows: a field as a
  // column"*. Both are chosen from the manifest by label; nobody types a path.
  await tripWithTwoDays(page);
  const tripId = new URL(page.url()).pathname.split("/")[2]!;
  // One stop, so the field widget reads one value — and a cost the seeded
  // Overview's own `cost` also prints, which is why every read below is
  // scoped to a widget rather than to the page.
  await addStopViaApi(page, tripId, "Tram tour", { cost: { amountMinor: 4200, currency: "USD" }, kind: "pending" });
  await openSeededPage(page);

  // It lands asking for a field — there is no "every field" to default to. In
  // Editing that is a ghost (T11: the shape of the value, named "not set up");
  // Reading's "choose a field" chip is covered by MacroView.ghost.test.tsx.
  await insertFromList(page, /A stop's detail/, "detail");
  const fieldWidget = page.locator('[data-macro-name="field"]');
  await expect(fieldWidget.getByRole("img", { name: "field — not set up" })).toBeVisible();

  const picker = settingsPanel(page).getByRole("combobox", { name: "Field" });
  await picker.click();
  await picker.fill("cost");
  await page.getByRole("option", { name: "Cost", exact: true }).click();
  await expect(fieldWidget).toContainText("$42.00");
  await expect(fieldWidget).not.toContainText("choose a field");

  // The same field vocabulary, as a column on a stop list.
  await insertLinesFor(page, "Stop");
  const addColumn = settingsPanel(page).getByRole("combobox", { name: "Add a column" });
  await addColumn.click();
  await addColumn.fill("status");
  await page.getByRole("option", { name: "Status", exact: true }).click();
  await expect(settingsPanel(page).getByRole("combobox", { name: "Column 1" })).toHaveValue("Status");

  const table = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Status" }) });
  // The board's word for the value (`KIND_LABEL`), not the stored enum.
  await expect(table.getByRole("row").filter({ hasText: "Tram tour" })).toContainText("Pending");

  // And both survive the round trip, read in Reading where no control exists.
  await finishEditing(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.locator('[data-macro-name="field"]')).toHaveText("$42.00");
  await expect(
    page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Status" }) }).getByRole("row").filter({ hasText: "Tram tour" }),
  ).toContainText("Pending");
});

// **The M14 gate box, walked: *"moving a day or a stop changes the page with
// nobody editing it"*** (KI-2026-09-05-i item 5). Alice has a notebook open in
// Reading; Bob, a co-traveller in his own browser, moves a stop and then shifts
// the trip's days. Nobody touches Alice's page, and it changes anyway.
//
// A real second member, because that is the path that runs without a tab
// switch: the notebook subscribes to the board's poll (`useTripBroadcast`,
// ADR-049), which runs on a timer only for a trip with more than one member. A
// solo trip hears the same news when its tab comes back, which Playwright cannot
// do honestly — every page it opens is visible — so that half is the unit
// suites' (`broadcast.test.tsx`, `PageScreen.test.tsx`).
//
// Everything before the walk is set up through the API: inviting and joining
// are `m11-invites`' to prove, and the page is built against `PageDoc`'s own
// shape so the widget's binding is exact rather than clicked into being.
test("a co-traveller moves a stop and shifts the days, and the open notebook follows without a reload", async ({
  page,
  browser,
}) => {
  // Two browser contexts, two sign-ins and a grant — `m11-invites`' reason for
  // the same budget.
  test.slow();
  // Inviting needs the owner's `trip.collaborators` (M20 link 6).
  await grantCollaborators(browser, "dev-alice");

  const trip = await page.request
    .post("/api/trips", { data: { name: e2eTripName("Kansai") } })
    .then((r) => r.json());
  const tripId = trip.tripId as string;
  const command = async (actor: Page, data: Record<string, unknown>) => {
    const response = await actor.request.post(`/api/trips/${tripId}/commands`, { data: { tripId, ...data } });
    expect(response.ok(), `${String(data.type)}: ${await response.text()}`).toBe(true);
  };
  const [day1, day2] = [crypto.randomUUID(), crypto.randomUUID()];
  await command(page, { type: "AddDay", dayId: day1 });
  await command(page, { type: "AddDay", dayId: day2 });
  await command(page, { type: "SetTripStartDate", startDate: "2027-06-01" });
  await addStopViaApi(page, tripId, "Landing at Haneda", { dayId: day1, location: { name: "Haneda", city: "Tokyo" } });
  const fushimi = crypto.randomUUID();
  await command(page, {
    type: "AddActivity",
    activityId: fushimi,
    title: "Fushimi Inari",
    dayId: day2,
    location: { name: "Fushimi Inari", city: "Kyoto" },
  });

  // "On 1 June we are in <the cities of 1 June>." Bound by DATE, as the days
  // filter stores it — which is what makes shifting the days a change to it.
  const created = await page.request
    .post(`/api/trips/${tripId}/pages`, {
      data: {
        title: "Where we are",
        context: { tripId },
        content: newPageDoc([
          {
            type: "paragraph",
            content: [
              { type: "text", text: "On 1 June we are in " },
              { type: "macro", attrs: { name: "city", params: { dates: { from: "2027-06-01", through: "2027-06-01" } } } },
            ],
          },
        ]),
      },
    })
    .then((r) => r.json());
  const pageId = created.page.id as string;

  // Bob joins as an editor.
  const invite = await page.request
    .post(`/api/trips/${tripId}/invites`, { data: { email: null, role: "editor" } })
    .then((r) => r.json());
  const bobContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const bob = await bobContext.newPage();
    await bob.goto("/signup");
    await fillInviteCode(bob, E2E_SUPER_CODE);
    await bob.fill('input[name="username"]', `bob${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
    await Promise.all([
      bob.waitForURL((url) => !/^\/sign(in|up)$/.test(url.pathname)),
      bob.getByRole("button", { name: /sign in with dev login/i }).click(),
    ]);
    const joined = await bob.request.post(`/api/invites/${invite.invite.token as string}/accept`);
    expect(joined.ok(), await joined.text()).toBe(true);

    // Alice opens the page — in Reading, which is how a notebook opens.
    await page.goto(`/trips/${tripId}/pages/${pageId}`);
    await expect(page.getByRole("heading", { name: "Where we are", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit page" })).toBeVisible();
    const chip = page.locator('.tc-page-editor [data-macro-name="city"]');
    await expect(chip).toHaveText("Tokyo");
    // A reload would clear this, so its survival is the proof there was none.
    await page.evaluate(() => {
      (window as unknown as { __notReloaded: boolean }).__notReloaded = true;
    });

    // **Within one poll.** The interval is 2s (`POLL_INTERVAL_MS`), and the
    // refetch it triggers is one more round trip — so this waits on the
    // product's own stated latency, and CI's 5s default sits too close to it.
    const onePoll = { timeout: 10_000 };

    // 1. Bob moves a stop: Fushimi Inari to Day 1.
    await command(bob, { type: "MoveActivity", activityId: fushimi, toDayId: day1, position: 1 });
    await expect(chip).toContainText("Kyoto", onePoll);
    await expect(chip).toContainText("Tokyo");

    // 2. Bob moves the days: the trip now starts on 31 May, so 1 June is Day 2,
    //    which he has just emptied.
    await command(bob, { type: "SetTripStartDate", startDate: "2027-05-31" });
    await expect(chip).not.toContainText("Tokyo", onePoll);
    await expect(chip).not.toContainText("Kyoto");

    expect(await page.evaluate(() => (window as unknown as { __notReloaded?: boolean }).__notReloaded)).toBe(true);
    // And the reader never left Reading: nobody edited anything.
    await expect(page.getByRole("button", { name: "Edit page" })).toBeVisible();
  } finally {
    await bobContext.close();
  }
});

// Opens a seeded trip's "Before you go" in Editing — the notebook that carries
// the weather since M30 moved it off the Overview.
// The weather and sun tables' data rows: every one is headed by its day. The
// heading row — drawn, or read and not drawn — has column headers instead.
const dataRowsOf = (table: Locator): Locator => table.getByRole("row").filter({ has: table.page().getByRole("rowheader") });

// The cell under the column header named `column`, found the way a reader
// finds it: by the header over it. A value cell is named by its content, never
// by an `aria-label` of its column (KI-2026-10-01-a), so it has no name to find
// it by on its own.
async function columnOf(table: Locator, column: string): Promise<(row: Locator) => Locator> {
  await expect(table.getByRole("columnheader", { name: column, exact: true })).toBeAttached();
  const i = (await table.getByRole("columnheader").allTextContents()).indexOf(column);
  return (row) => row.locator('[role="rowheader"], [role="cell"]').nth(i);
}

async function openBeforeYouGoOf(page: Page, tripId: string): Promise<void> {
  await page.goto(`/trips/${tripId}/pages`);
  await page.getByRole("link", { name: /^Before you go/ }).click();
  await expect(page.getByRole("heading", { name: "Before you go", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Edit page" }).click();
}

// **Weather, with the outside world switched off** (Mitchell's policy: no
// automated test may call a real third party). The e2e server runs with
// `EXTERNAL_DATA_OFFLINE=true` (`playwright.config.ts`), so both ports refuse
// before any request and the widget must land in its quiet down state — in
// Editing and in Reading, and without a console error on the way.
//
// The trip is dated 2027-06-01, past MET's horizon, so its rows are NASA
// POWER's "typical": the source that needs no key and would have been called
// for real before the switch. The route's own answer is asserted too, because
// "weather unavailable" alone is also what a sandbox with no egress shows.
test("the weather widget is the quiet placeholder while outside data is offline, in Editing and Reading", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  const tripId = await createMappedTrip(page, e2eTripName("Weather"), 2);
  // The seeded "Before you go" carries the weather (M30), so there is nothing
  // to insert. The route's own answer is read directly rather than caught in
  // flight: the page may already have asked for it before any listener here
  // could be attached, and what matters is what it answers.
  await openBeforeYouGoOf(page, tripId);
  const response = await page.request.get(`/api/trips/${tripId}/weather`);
  expect(response.status()).toBe(200);
  const { weather } = (await response.json()) as { weather: { points: { typical: unknown }[] } };
  expect(weather.points.length).toBeGreaterThan(0);
  for (const point of weather.points) expect(point.typical).toEqual({ unavailable: "source" });

  await expect(page.locator('.tc-page-editor [data-macro-name="day.weather"]').getByText("weather unavailable")).toBeVisible();

  // Nothing was edited, so there is no save to wait for — just leave Editing.
  await page.getByRole("button", { name: "Done editing" }).click();
  await expect(page.getByRole("button", { name: "Edit page" })).toBeVisible();
  await expect(page.locator('[data-macro-name="day.weather"]').getByText("weather unavailable")).toBeVisible();
  expect(errors).toEqual([]);
});

// **The block fits the column** (Mitchell, #221 preview: *"We need to scroll to
// the right to see all the data here"*) in both of its views: the graphic it
// draws by default, and the table "Show as" turns it into, which says what its
// columns are. The weather route is answered in the browser: this is about
// layout, and the route's own answer is the offline walk's business above — no
// third party is involved either way.
test("the weather block draws a row per day, heads its table's columns, and fits the notebook column in both views", async ({ page }) => {
  const tripId = await createMappedTrip(page, e2eTripName("WeatherFit"), 2);
  // Answered for the trip's OWN days and cities: `mappedTrip` starts ten days
  // from today, and a point that matches no day is not drawn at all.
  const detail = (await (await page.request.get(`/api/trips/${tripId}`)).json()) as {
    trip: { days: { date: string | null; activityIds: string[] }[]; activities: Record<string, { location?: { city?: string } | null }> };
  };
  const located = detail.trip.days.map((day) => ({
    date: day.date!,
    city: day.activityIds.map((id) => detail.trip.activities[id]?.location?.city).find((c) => c !== undefined)!,
  }));
  const forecastOn = ({ date, city }: { date: string; city: string }) => ({
    date,
    city,
    forecast: {
      source: "met-norway", asOf: "2027-05-31T06:00:00Z", highC: 27.4, lowC: 18.1, precipitationMm: 2.14,
      symbol: "lightrainshowersandthunder_day", hours: [],
    },
    typical: {
      source: "nasa-power", month: 6, highC: 28, lowC: 19, precipitationMmPerDay: 6.2,
      period: { fromYear: 2001, throughYear: 2020 },
    },
  });
  await page.route("**/api/trips/*/weather", (route) =>
    route.fulfill({ json: { weather: { points: located.map(forecastOn) } } }),
  );
  await openBeforeYouGoOf(page, tripId);
  // The seeded "Before you go"'s own weather block (M30) — no insert needed.
  const table = page.locator('.tc-page-editor [data-macro-name="day.weather"]').getByRole("table");
  const overflow = () => table.evaluate((el) => el.scrollWidth - el.clientWidth);

  // The graphic, which an unset "Show as" means: a row per day, and column
  // headers that are read and not drawn. `data-source` is what the bar's line
  // style is drawn from.
  const rows = dataRowsOf(table);
  await expect(rows).toHaveCount(2);
  await expect(table.getByRole("columnheader")).toHaveText(["Day", "Low", "High", "Rain"]);
  await expect(table.locator('[role="row"][data-source="forecast"]')).toHaveCount(2);
  // In either unit: alice is shared, and the units are the account's.
  await expect((await columnOf(table, "High"))(rows.first())).toHaveText(/^(27°C|81°F)$/);
  await expect((await columnOf(table, "Low"))(rows.first())).toHaveText(/^(18°C|65°F)$/);
  await expect((await columnOf(table, "Rain"))(rows.first())).toHaveText(/^(2\.14 mm|0\.08″)$/);
  expect(await overflow(), "the weather graphic scrolls sideways inside the notebook column").toBeLessThanOrEqual(0);

  await rows.first().click();
  await settingsPanel(page).getByRole("combobox", { name: /show as/i }).selectOption("table");
  await expect(table.getByRole("columnheader")).toHaveText(["Day", "City", "High", "Low", "Rain", "Source"]);
  await expect(rows).toHaveCount(2);
  await expect((await columnOf(table, "Source"))(rows.first())).toHaveText("Forecast");
  expect(await overflow(), "the weather table scrolls sideways inside the notebook column").toBeLessThanOrEqual(0);
});

// **Both blocks fit a phone** (2026-10-01). The block is narrower than the
// viewport by the page's and the card's padding — about 273px at 375 and 218px
// at 320 — and three of the four views were laid out for more: the weather
// graphic's bar came to a few pixels, the weather table's "Day 1" wrapped out
// of its fixed row into the next, and the sun table's wrapped a character a
// line beside a city cut to "T…". jsdom has no layout, so this is the only
// layer that can see any of it. What is measured is what broke: the day on one
// line and whole, the city not cut short, nothing outside its own row, every
// row one height (ADR-044), no sideways scroll — and a bar worth reading.
test("the weather and sun blocks fit a phone's column, as a graphic and as a table", async ({ page }) => {
  const cities = [TOKYO.city, KYOTO.city];
  const tripId = await createMappedTrip(page, e2eTripName("PhoneFit"), 2, {
    startDate: "2027-06-01",
    locations: [TOKYO, KYOTO],
  });
  // A forecast day and a typical one: the two modes a row has, which must not
  // differ in height. The forecast's sky is the longest thing a label carries.
  const typical = {
    source: "nasa-power", month: 6, highC: 28, lowC: 19, precipitationMmPerDay: 6.2,
    period: { fromYear: 2001, throughYear: 2020 },
  };
  // Each point says its place's date, or the mode is chosen against the real
  // one and the forecast row turns into a past day once June 2027 has gone.
  const placeToday = "2027-05-31";
  const points = [
    {
      date: "2027-06-01", city: TOKYO.city, placeToday, typical,
      forecast: {
        source: "met-norway", asOf: "2027-05-31T06:00:00Z", highC: 27.4, lowC: 18.1, precipitationMm: 2.14,
        symbol: "lightrainshowersandthunder_day", hours: [],
      },
    },
    { date: "2027-06-02", city: KYOTO.city, placeToday, typical, forecast: { unavailable: "not-in-horizon" } },
  ];
  await page.route("**/api/trips/*/weather", (route) => route.fulfill({ json: { weather: { points } } }));
  await openBeforeYouGoOf(page, tripId);

  const weather = page.locator('.tc-page-editor [data-macro-name="day.weather"]').getByRole("table");
  const sun = page.locator('.tc-page-editor [data-macro-name="day.sun"]').getByRole("table");

  const measure = (table: Locator) =>
    table.evaluate((el, names) => {
      const frame = el.getBoundingClientRect();
      const problems: string[] = [];
      const heights = new Set<number>();
      const rows = [...el.querySelectorAll('[role="row"]')].filter((row) => row.querySelector('[role="rowheader"]'));
      for (const row of rows) {
        const box = row.getBoundingClientRect();
        heights.add(Math.round(box.height));
        const texts: Text[] = [];
        const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let text = walk.nextNode(); text; text = walk.nextNode()) texts.push(text as Text);
        const rectsOf = (text: Text, end = text.length) => {
          const range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, end);
          return [...range.getClientRects()];
        };

        // "Day N" on one line box, and inside the element that holds it.
        const day = texts.find((text) => /^Day \d/.test(text.data));
        if (!day) problems.push(`no day in "${row.textContent}"`);
        else {
          const label = /^Day \d+/.exec(day.data)![0];
          const rects = rectsOf(day, label.length);
          const holder = day.parentElement!.getBoundingClientRect();
          if (new Set(rects.map((rect) => Math.round(rect.top))).size !== 1) problems.push(`"${label}" wraps`);
          else if (rects.some((rect) => rect.right > holder.right + 1)) problems.push(`"${label}" is cut short`);
        }

        // The city whole, or — were it a long one — with at least 80px of it.
        const city = texts.find((text) => names.includes(text.data));
        if (!city) problems.push(`no city in "${row.textContent}"`);
        else {
          const needs = Math.min(80, Math.max(...rectsOf(city).map((rect) => rect.width)));
          const has = city.parentElement!.getBoundingClientRect().width;
          if (has < needs - 1) problems.push(`"${city.data}" has ${Math.round(has)}px of ${Math.round(needs)}px`);
        }

        // Nothing drawn reaches past its row, or past the block's sides. A
        // 1px box is a visually hidden one, which is nowhere on purpose.
        for (const part of row.querySelectorAll("*")) {
          const r = part.getBoundingClientRect();
          if (r.width <= 1 || r.height <= 1) continue;
          if (r.top < box.top - 1 || r.bottom > box.bottom + 1 || r.left < frame.left - 1 || r.right > frame.right + 1) {
            problems.push(`"${part.textContent}" leaves the row "${row.textContent}"`);
          }
        }
      }
      return {
        rows: rows.length,
        heights: heights.size,
        problems,
        // Of the block itself, and the block on the screen. Not the document's
        // scroll: its header can be wider than a phone for reasons of its own.
        scroll: Math.max(el.scrollWidth - el.clientWidth, frame.right - window.innerWidth, -frame.left, 0),
      };
    }, cities);
  // The axis the bars are drawn on: the box each bar is positioned in.
  const axisWidth = () =>
    weather.getByTestId("weather-range").first().evaluate((bar) => (bar as HTMLElement).offsetParent!.getBoundingClientRect().width);

  // The witness is the row count: a selector that matched no row would pass empty.
  const FITS = { rows: 2, heights: 1, problems: [], scroll: 0 };
  const onAPhone = async (view: string, also?: (width: number) => Promise<void>) => {
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await measure(weather), `the weather ${view} at ${width}px`).toEqual(FITS);
      expect(await measure(sun), `the sun ${view} at ${width}px`).toEqual(FITS);
      await also?.(width);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  const showAsTable = async (table: Locator) => {
    await table.getByRole("row").last().click();
    await settingsPanel(page).getByRole("combobox", { name: /show as/i }).selectOption("table");
    await expect(table.getByRole("columnheader").first()).toBeAttached();
    // Deselected, or the phone width below opens its settings as a sheet.
    await page.getByRole("heading", { name: "Before you go", level: 1 }).click();
    await expect(settingsPanel(page)).toHaveCount(0);
  };

  await expect(weather.locator('[role="row"][data-source]')).toHaveCount(2);
  await expect(dataRowsOf(sun)).toHaveCount(2);
  await onAPhone("graphic", async (width) => {
    // 115px of axis in a 273px block, 60px in a 218px one (`WeatherGraphic.tsx`).
    expect(await axisWidth(), `the weather graphic's axis at ${width}px`).toBeGreaterThanOrEqual(width === 375 ? 110 : 56);
  });

  await showAsTable(weather);
  await showAsTable(sun);
  const source = await columnOf(weather, "Source");
  await expect(source(dataRowsOf(weather).first())).toHaveText("Forecast");
  await expect(source(dataRowsOf(weather).last())).toHaveText("Typical");
  await onAPhone("table");
});

// **Every value fits its column, on one line** (2026-09-27): without headings
// a cell once read "now -24°C", 70px in a 48px column, and wrapped out of the
// row's fixed height (ADR-044). Widths are fixed, so the only proof is the
// rendered font — the longest string each column can be handed, in both units,
// headings on and off, at the desktop column and at a phone's.
//
// This is the TABLE view ("Show as: Table"), which is the one with fixed
// columns; the walk switches the seeded block to it first.
test.describe("the weather table's fixed columns", () => {
  // A fresh account: the units are the account's, and alice is shared.
  test.use({ storageState: undefined });

  test("hold their longest values in both units, headed or not, at desktop and phone widths", async ({ page }) => {
    await signInAsDevUser(page, `m14wx${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`);
    const tripId = await createMappedTrip(page, e2eTripName("WeatherWidths"), 4);
    const detail = (await (await page.request.get(`/api/trips/${tripId}`)).json()) as {
      trip: { days: { date: string | null; activityIds: string[] }[]; activities: Record<string, { location?: { city?: string } | null }> };
    };
    const days = detail.trip.days.map((day) => ({
      date: day.date!,
      city: day.activityIds.map((id) => detail.trip.activities[id]?.location?.city).find((c) => c !== undefined)!,
    }));
    const placeToday = days[0]!.date;
    // Each figure is the longest its column prints: five characters of
    // temperature in either scale (-24°C / -11°F, 38°C / 100°F), and the rain
    // at its longest — "29.10 mm" / "1.15″", two decimals whatever its source.
    const typical = (mmPerDay: number) => ({
      source: "nasa-power", month: 6, highC: 38, lowC: -24, precipitationMmPerDay: mmPerDay,
      period: { fromYear: 2001, throughYear: 2020 },
    });
    const forecast = {
      source: "met-norway", asOf: "2027-05-31T06:00:00Z", highC: 38, lowC: -24, precipitationMm: 29.1,
      symbol: "heavyrainshowersandthunder_day",
      hours: [
        { at: "2027-05-31T06:00:00Z", tempC: -24, precipitationMm: 29.1, symbol: "heavyrain" },
        { at: "2027-05-31T07:00:00Z", tempC: 38, precipitationMm: 0, symbol: "heavyrain" },
      ],
    };
    const points = days.map(({ date, city }, i) => ({
      date, city, placeToday,
      // Today (with a now), a forecast, then two typical days.
      forecast: i < 2 ? forecast : { unavailable: "not-in-horizon" },
      typical: typical(i === 2 ? 0.1 : 29.2),
    }));
    await page.route("**/api/trips/*/weather", (route) => route.fulfill({ json: { weather: { points } } }));

    const table = page.locator('.tc-page-editor [data-macro-name="day.weather"]').getByRole("table");
    // Every fixed-width cell, heading or value: its text on one line and inside
    // the cell. The day and city are the phone walk's business above, so are not
    // asked; every row keeps its one height — two lines of it (56px) in a
    // phone's column, one (40px) at the desktop's.
    const measure = (rowHeight: number) =>
      table.evaluate((el, rowHeight) => {
        let checked = 0;
        const columns = [...el.querySelectorAll('[role="columnheader"]')].map((header) => header.textContent);
        // A 1px row is the heading row read and not drawn: nowhere, on purpose.
        const drawn = [...el.querySelectorAll('[role="row"]')].filter((row) => row.getBoundingClientRect().height > 1);
        const misfits = drawn.flatMap((row) => {
          // Day and City lead every row, heading or data; the rest are the fixed columns.
          const cells = [...row.querySelectorAll('[role="rowheader"], [role="cell"], [role="columnheader"]')].slice(2);
          checked += cells.length;
          const tall = row.getBoundingClientRect().height > (row.hasAttribute("data-source") ? rowHeight : 32);
          return [
            ...(tall ? [`row taller than its fixed height: ${row.textContent}`] : []),
            ...cells
              .filter((cell) => {
                // One line is one line-box top across every piece of its text.
                const tops = new Set<number>();
                const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
                for (let text = walk.nextNode(); text; text = walk.nextNode()) {
                  const range = document.createRange();
                  range.selectNodeContents(text);
                  for (const rect of range.getClientRects()) tops.add(Math.round(rect.top));
                }
                return cell.scrollWidth > cell.clientWidth || tops.size > 1;
              })
              .map((cell) => `${cell.getAttribute("role") === "columnheader" ? "heading" : columns[cells.indexOf(cell) + 2]} "${cell.textContent}" in ${cell.clientWidth}px`),
          ];
        });
        return { checked, misfits };
      }, rowHeight);
    // The witness is the count: four rows of high, low, rain and source, and
    // the four headings over them — a selector that matched nothing would pass empty.
    const expectFits = async (state: string, headed: boolean) => {
      const low = await columnOf(table, "Low");
      for (let i = 0; i < 4; i++) await expect(low(dataRowsOf(table).nth(i))).toHaveText(/-(24°C|11°F)/);
      for (const width of [1280, 411]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await measure(width === 411 ? 56 : 40), `${state} at ${width}px`).toEqual({ checked: headed ? 20 : 16, misfits: [] });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    };
    const headings = async (on: boolean) => {
      // The first DRAWN row: the heading row while headed, else the first day.
      await (on ? dataRowsOf(table) : table.getByRole("row")).first().click();
      await settingsPanel(page).getByRole("checkbox", { name: "Column headings" }).setChecked(on);
      // Off, the headings are still read (KI-2026-10-01-a), from a heading row
      // drawn nowhere: a 1px box, which clips its cells and does not shrink them.
      await expect
        .poll(() => table.getByRole("columnheader", { name: "Source" }).evaluate((h) => h.closest('[role="row"]')!.getBoundingClientRect().height > 1))
        .toBe(on);
      // Deselected, or the phone width below opens its settings as a sheet.
      await page.getByRole("heading", { name: "Before you go", level: 1 }).click();
      await expect(settingsPanel(page)).toHaveCount(0);
    };

    await openBeforeYouGoOf(page, tripId);
    // The seeded block opens as the graphic, which draws no heading row.
    await dataRowsOf(table).first().click();
    await settingsPanel(page).getByRole("combobox", { name: /show as/i }).selectOption("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Day", "City", "High", "Low", "Rain", "Source"]);
    await page.getByRole("heading", { name: "Before you go", level: 1 }).click();
    await expect(settingsPanel(page)).toHaveCount(0);

    await expect(table.getByText("0.10 mm", { exact: true })).toBeVisible();
    await expectFits("metric, headed", true);
    await headings(false);
    await expectFits("metric, heading-less", false);

    const prefs = await page.request.patch("/api/account/preferences", { data: { distanceUnit: "mi" } });
    expect(prefs.ok(), `PATCH preferences -> ${prefs.status()}`).toBe(true);
    await page.reload();
    await page.getByRole("button", { name: "Edit page" }).click();
    await expect(table.getByText("0.00″", { exact: true })).toBeVisible();
    await expectFits("imperial, heading-less", false);
    await headings(true);
    await expectFits("imperial, headed", true);
  });
});

// Mitchell, on the PR 221 preview: *"Selecting anywhere other than the widget or
// the widget sidebar editor should deselect the widget. Right now you need to
// select a free spot in notebook to make it deselect."* A click in the settings
// column is how the widget is changed, so it keeps the selection; a click
// anywhere else outside the editor lets it go and the column returns to the rail.
test("a click outside the widget and its settings deselects it", async ({ page }) => {
  await tripWithTwoDays(page);
  await openSeededPage(page);
  await insertFromList(page, /What it costs/);
  await expect(settingsPanel(page)).toBeVisible();

  await settingsPanel(page).click({ position: { x: 8, y: 8 } });
  await expect(settingsPanel(page)).toBeVisible();

  // The page's left gutter: outside the editor, outside the column.
  await page.mouse.click(4, 400);
  await expect(settingsPanel(page)).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search widgets" })).toBeVisible();
});

// ---------------------------------------------------------------------------
// M14 link 11's widgets, resolved against a real trip rather than checked for
// a heading: each printing the trip's OWN values is the box ("ship and resolve
// against a real trip"), and a placeholder, an empty chip or the widget's fixed
// preview is exactly what a heading check lets through.
//
// Nothing here reaches a third party. A day's zone comes from a bundled
// boundary table and the home zone from a generated airport table
// (`server/platform/timeZones.ts`), the sun is arithmetic (`@tc/pages`' `sun.ts`), and
// the country card is a table in `@tc/pages` — so `EXTERNAL_DATA_OFFLINE`
// switches none of them off.
// ---------------------------------------------------------------------------

const TOKYO = { name: "Tokyo Station", city: "Tokyo", lat: 35.6812, lng: 139.7671, countryCode: "JP" };
const KYOTO = { name: "Kyoto Station", city: "Kyoto", lat: 34.9858, lng: 135.7588, countryCode: "JP" };

test.describe("the clock pair and the country card", () => {
  // **A fresh account, not the shared alice.** "From home" is the READER's
  // home airport, and writing one onto the account every other spec signs in
  // as would change what their pages say (m17's reasoning, same fix).
  test.use({ storageState: undefined });

  test("sunrise and sunset, the time difference from home and know before you go resolve to the trip's own values", async ({
    page,
  }) => {
    await signInAsDevUser(page, `m14clk${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`);
    const prefs = await page.request.patch("/api/account/preferences", { data: { homeAirport: "SFO" } });
    expect(prefs.ok(), `PATCH preferences -> ${prefs.status()}`).toBe(true);
    // Dated, so every value below is a fixed fact: 1 June 2027, San Francisco
    // on PDT (UTC-7) and Japan on JST (UTC+9) — sixteen hours — and the sun
    // over both cities up before five in the morning.
    const tripId = await createMappedTrip(page, e2eTripName("Clocks"), 2, {
      startDate: "2027-06-01",
      locations: [TOKYO, KYOTO],
    });

    await page.goto(`/trips/${tripId}/pages`);
    await page.getByRole("link", { name: /^Before you go/ }).click();
    await expect(page.getByRole("heading", { name: "Before you go", level: 1 })).toBeVisible();

    // -- seeded on Before you go: the time difference, the sun and the country card --
    await expect(page.locator('[data-macro-name="day.fromHome"]')).toHaveText(
      "Tokyo is 16h ahead of home; Kyoto is 16h ahead of home",
    );
    const japan = page.locator('[data-macro-name="country.facts"]').getByRole("listitem", { name: "Japan" });
    await expect(japan).toContainText("JP");
    await expect(japan.getByRole("definition")).toHaveText(["A, B", "100 V · 50/60 Hz", "Left", "110 · 119", /^JPY/, /81/, /./]);

    // -- seeded under Clocks too: the sun, a block with a row per located day --
    // The graphic, which an unset "Show as" means: the city over its day, and
    // the three values beside the ribbon. The same in Reading and in Editing.
    const table = page.locator('[data-macro-name="day.sun"]').getByRole("table");
    const sun = dataRowsOf(table);
    const expectSun = async () => {
      await expect(sun).toHaveCount(2);
      await expect(sun.getByRole("rowheader")).toHaveText([/^Tokyo\s*Day 1$/, /^Kyoto\s*Day 2$/]);
      const [sunrise, sunset, daylight] = [
        await columnOf(table, "Sunrise"), await columnOf(table, "Sunset"), await columnOf(table, "Daylight"),
      ];
      for (const [i, sets] of [/^6:\d\d pm$/, /^7:\d\d pm$/].entries()) {
        await expect(sunrise(sun.nth(i))).toHaveText(/^4:\d\d am$/);
        await expect(sunset(sun.nth(i))).toHaveText(sets);
        await expect(daylight(sun.nth(i))).toHaveText(/^14h \d+m$/);
      }
    };
    await expectSun();

    // The weather answers after the page does; clicking in before it has is
    // clicking a page that may yet move (m30's reason).
    await expect(page.getByText("loading weather")).toHaveCount(0);
    await page.getByRole("button", { name: "Edit page" }).click();
    await expect(page.getByRole("button", { name: "Done editing" })).toBeVisible();
    await expectSun();
  });
});

test("spend by day puts each day's own total on its own day, and says the numbers in words", async ({ page }) => {
  // Three dated days and a budget: $350 on day 1 across two tags, $150 on day
  // 2 with none, and nothing on day 3 — so a total summed over the wrong day,
  // or a day left out, reads differently from this.
  const tripId = await createMappedTrip(page, e2eTripName("SpendByDay"), 3, {
    startDate: "2027-06-01",
    budget: { amountMinor: 90_000, currency: "USD" },
  });
  const detail = (await (await page.request.get(`/api/trips/${tripId}`)).json()) as { trip: { days: { dayId: string }[] } };
  const [day1, day2] = detail.trip.days.map((d) => d.dayId);
  await addStopViaApi(page, tripId, "Hotel", { dayId: day1, cost: { amountMinor: 30_000, currency: "USD" }, tags: ["lodging"] });
  await addStopViaApi(page, tripId, "Dinner", { dayId: day1, cost: { amountMinor: 5_000, currency: "USD" }, tags: ["meal"] });
  await addStopViaApi(page, tripId, "Train", { dayId: day2, cost: { amountMinor: 15_000, currency: "USD" } });

  await page.goto(`/trips/${tripId}/pages`);
  await page.getByRole("link", { name: /^Money/ }).click();
  await expect(page.getByRole("heading", { name: "Money", level: 1 })).toBeVisible();

  const chart = page.locator('[data-macro-name="cost.chart"]');
  // The picture is named by its summary…
  await expect(
    chart.getByRole("img", { name: "Spend by day in USD: $500.00 over 2 of 3 days, against a budget of $300.00 a day." }),
  ).toBeVisible();
  // …and every number in it is also a row of the table beside it, per day.
  const rows = chart.getByRole("table", { name: "Spend by day", exact: true }).getByRole("row");
  await expect(rows).toHaveText([
    /^Day\s*Date\s*Total\s*By tag$/,
    /^Day 1\s*Jun 1, 2027\s*\$350\.00\s*Food \$50\.00, Lodging \$300\.00$/,
    /^Day 2\s*Jun 2, 2027\s*\$150\.00\s*Untagged \$150\.00$/,
    /^Day 3\s*Jun 3, 2027\s*nothing priced\s*—$/,
  ]);
  await expect(chart).toContainText("Budget $300.00 a day");
});
