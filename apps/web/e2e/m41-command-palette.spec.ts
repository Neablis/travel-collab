import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { createMappedTrip } from "./helpers";
import { e2eTripName, escapeForRegExp } from "./tripNames";

// M41 D9, ADR-068 and ADR-069: ⌘K runs the page's own actions, named as
// paths (*Action › Type › Target*), so the whole walk here is done from the
// keyboard: drilling into a path, and typing across its levels. `ControlOrMeta`
// is ⌘ on a Mac and Ctrl elsewhere, the one the palette answers to on each.
// What each command calls is the unit tests' subject (`commands.test.ts`,
// `CommandPalette.test.tsx`, and the identity cases in
// `TripBoardScreen.test.tsx` and `PageScreen.test.tsx`); this is the keyboard
// path end to end.

function palette(page: Page) {
  return page.getByRole("dialog", { name: "Go to or do" });
}

async function open(page: Page) {
  await page.keyboard.press("ControlOrMeta+KeyK");
  await expect(palette(page)).toBeVisible();
}

// `waitFor`: an option to see listed before Enter, for one that arrives after
// the palette opens. Your trips are read afresh at each opening and none are
// listed until they land (PR 398 review), so typing a trip's name and pressing
// Enter at once is "No match", which goes nowhere.
async function command(page: Page, text: string, waitFor?: RegExp) {
  await open(page);
  await page.keyboard.type(text);
  if (waitFor !== undefined) await expect(palette(page).getByRole("option", { name: waitFor })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(palette(page)).toBeHidden();
}

// Arrows down to the row named `name` and presses Enter on it: a branch
// drills in, a leaf runs.
async function choose(page: Page, name: string | RegExp) {
  const option = palette(page).getByRole("option", { name, exact: typeof name === "string" });
  await expect(option).toBeVisible();
  for (let step = 0; (await option.getAttribute("aria-selected")) !== "true"; step++) {
    if (step > 20) throw new Error(`never reached the option ${String(name)}`);
    await page.keyboard.press("ArrowDown");
  }
  await page.keyboard.press("Enter");
}

test("a trip walked from the keyboard alone: drilling, typing across levels, a new stop, the assistant", async ({ page }) => {
  const otherName = e2eTripName("PaletteOther");
  const other = await createMappedTrip(page, otherName, 1);
  const tripId = await createMappedTrip(page, e2eTripName("Palette"), 2);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByTestId("day-column")).toHaveCount(2);

  // Typed, an action shows its options without opening it (ADR-069 §5.5):
  // "go" is the branch Go to with its children under it, no chip.
  await open(page);
  await page.keyboard.type("go");
  await expect(palette(page).getByRole("option", { name: "Go to", exact: true })).toBeVisible();
  await expect(palette(page).getByRole("option", { name: "Go to › Trip", exact: true })).toBeVisible();
  await expect(palette(page).getByTestId("palette-path")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(palette(page)).toBeHidden();

  // Drilled: Enter on *Go to* shows it as the chip, and typing under it
  // reaches *View › Calendar*.
  await open(page);
  await choose(page, "Go to");
  await expect(palette(page).getByTestId("palette-path")).toHaveText("Go to ›");
  await page.keyboard.type("cal");
  await page.keyboard.press("Enter");
  await expect(palette(page)).toBeHidden();
  await expect(page).toHaveURL(/view=Calendar/);

  // Typed across levels: Go to › Day › Day 2 is Plan, with that day's own
  // header button focused.
  await command(page, "go day 2");
  await expect(page).toHaveURL(/view=Plan/);
  await expect(page.getByTestId("day-column").nth(1).getByRole("button", { name: /^Day 2/ })).toBeFocused();
  await expect(page.getByTestId("day-column").nth(1).getByRole("button", { name: /^Day 2/ })).toHaveAttribute("aria-pressed", "true");

  // Add › Stop on the selected day: the editor opens on Day 2.
  await command(page, "add stop");
  const sheet = page.getByRole("dialog", { name: "Add a stop" });
  await expect(sheet.getByLabel("What or where")).toBeFocused();
  await page.keyboard.type("Tea house");
  await page.keyboard.press("Enter");
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId("day-column").nth(1)).toContainText("Tea house");

  await command(page, "ask");
  await expect(page.getByRole("complementary", { name: "Assistant" })).toBeVisible();

  // THIS run's trip by its whole name, not /PaletteOther/: alice is shared, so
  // a retry, a repeat or a parallel worker leaves another PaletteOther in her
  // list, and the label matched both (KI-2026-10-24-p: the strict-mode
  // violation on Retry #1, which the first attempt's own trip made certain).
  // Typed, the word lists every one of them; arrowed to, this one runs.
  await open(page);
  await page.keyboard.type("go paletteother");
  await choose(page, new RegExp(`${escapeForRegExp(otherName)}$`));
  await expect(palette(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/trips/${other}`));
});

test("Add › Trip from Home is Home's own button", async ({ page }) => {
  // This run's own trip, so Home has a list: on a Home with no trips *New trip*
  // moves the cursor into the inline first-run conversation and opens no
  // dialog (`HomeScreen.startNewTrip`). alice is shared, so whether she had
  // one depended on which other workers' trips existed at that moment.
  const name = e2eTripName("PaletteHome");
  await createMappedTrip(page, name, 1);
  await page.goto("/home");
  await expect(page.getByRole("heading", { name: "Your trips" })).toBeVisible();
  await expect(page.getByRole("link", { name })).toBeVisible();
  // Wait for the row itself before Enter: typed at once, Enter can land while
  // Home's commands are still registering and run something else (or nothing),
  // which failed PR 866's e2e twice on 2026-12-13 with the palette closing and
  // no New trip dialog (KI-20261024-p).
  await command(page, "add trip", /^Add › Trip$/);
  await expect(page.getByRole("dialog", { name: "New trip" })).toBeVisible();
});

// PR 395 review: a day's stops moved only by a drag. ADR-069 §4 makes it
// *Move › Day › <day> › <day>*, the drag's own `moveDay`: one batch, so one
// History entry. It replaced the Calendar city cards' commands.
test("Move › Day › Day 1 › Day 2, drilled from the keyboard, is one change", async ({ page }) => {
  const tripId = await createMappedTrip(page, e2eTripName("PaletteMove"), 3, { startDate: "2027-06-07" });
  // A second stop on Day 1, so the move is two commands and only a batch
  // makes it one History entry: one stop moves as one command either way.
  const read = async () => ((await (await page.request.get(`/api/trips/${tripId}`)).json()) as { trip: { days: { dayId: string; activityIds: string[] }[] } }).trip;
  const trip = await read();
  const added = await page.request.post(`/api/trips/${tripId}/commands`, {
    data: { type: "AddActivity", tripId, activityId: crypto.randomUUID(), title: "Late swim", dayId: trip.days[0]!.dayId, timeWindow: { start: "18:00", end: "19:00" } },
  });
  expect(added.ok()).toBe(true);
  await page.goto(`/trips/${tripId}?view=Plan`);
  const column = (index: number) => page.getByTestId("day-column").nth(index);
  await expect(column(0).locator("[data-river-block]")).toHaveCount(2);
  const history = async () =>
    ((await (await page.request.get(`/api/trips/${tripId}/history`)).json()) as { history: { entries: { description: string }[] } }).history.entries;
  const before = (await history()).length;

  await open(page);
  await choose(page, "Move");
  await choose(page, "Day");
  await expect(palette(page).getByTestId("palette-path")).toHaveText("Move › Day ›");
  await choose(page, /^Day 1\b/);
  await choose(page, /^Day 2\b/);
  await expect(palette(page)).toBeHidden();

  await expect(column(0).locator("[data-river-block]")).toHaveCount(0);
  await expect(column(1).locator("[data-river-block]")).toHaveCount(3);
  // Counted once the server holds both moves: polled for `before + 1` alone,
  // the count passes as the first of two separate batches lands.
  await expect.poll(async () => (await read()).days[1]!.activityIds.length).toBe(3);
  expect(await history()).toHaveLength(before + 1);
  expect((await history())[0]?.description).toMatch(/Moved/);
});

// M45 D4 (ADR-072 §2): the notebook's two actions are ⌘K's before the
// assistant may name them. *Go to › Notebook* is where the Notebooks menu
// links; *Edit › Notebook* is the toolbar's Edit page toggle, named for what
// it will do.
test("Go to › Notebook opens one, and Edit › Notebook turns its editing on and off", async ({ page }) => {
  const tripId = await createMappedTrip(page, e2eTripName("PaletteNotebook"), 1);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByTestId("day-column")).toHaveCount(1);

  // The trip's notebooks are read after the board paints, so the row is
  // waited for before Enter.
  await command(page, "go notebook bookings", /Bookings/);
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}/pages/`));
  await expect(page.getByRole("heading", { level: 1, name: "Bookings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit page" })).toHaveAttribute("aria-pressed", "false");

  await command(page, "editing on", /Turn editing on/);
  await expect(page.getByRole("button", { name: "Done editing" })).toHaveAttribute("aria-pressed", "true");
  await command(page, "editing off", /Turn editing off/);
  await expect(page.getByRole("button", { name: "Edit page" })).toHaveAttribute("aria-pressed", "false");
});
