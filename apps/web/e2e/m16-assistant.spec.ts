import { expect, test } from "./fixtures/test";
import { createMappedTrip, openAssistantRail } from "./helpers";
import { e2eTripName } from "./tripNames";

// M16's happy path: a discussion you can see in the sidebar and continue.
// Runs against the simulated model (AI_LIVE=false in playwright.config.ts's
// webServer.env), which is what every deployed environment runs too — so this is
// the deployed behaviour, not a stub.
//
// The kill-switch/badging half lives in m10-simulated-ai.spec.ts; this spec is
// about the conversation: the thread accumulating, the scope coming from the
// page, and the suggestions being derived from the trip rather than canned.
test("a multi-turn conversation, scoped by the focused day and started from a derived question", async ({
  page,
}) => {
  // Distinct prefix from other specs' trip names — parallel workers share the
  // "alice" dev user's trip list — and deliberately containing neither
  // "Assistant" nor "Simulated": the trip name is the accessible name of the
  // trip-settings button, and getByRole matches substrings, so a trip called
  // "Assistant …" makes the rail launcher ambiguous (strict-mode violation,
  // observed on the first ci-like run of this spec).
  const tripName = e2eTripName("Multiturn");
  // page.request shares the context's cookies, and the context needs an
  // origin before a relative request URL means anything.
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 3);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();

  await openAssistantRail(page);
  const rail = page.getByRole("complementary", { name: "Assistant" });
  await expect(rail).toContainText(`Looking at ${tripName}`);

  // Derived from the trip in front of you (suggestedQuestions.ts), and they
  // move with the focus. With no day focused they are trip-shaped.
  const suggestions = rail.getByRole("list", { name: "Suggested questions" });
  await expect(suggestions).toContainText("How is the trip looking?");
  await expect(suggestions).not.toContainText("day 2");

  // Focus day 2 from the day chips. Their accessible names are weekday/city
  // based, so this addresses them positionally — what matters here is which
  // chip, not what it is called.
  await page.getByRole("group", { name: "Days" }).getByRole("button").nth(1).click();
  await expect(rail).toContainText("Looking at Day 2");
  await expect(suggestions).toContainText("What's the plan for day 2?");
  await expect(suggestions).not.toContainText("How is the trip looking?");

  // Turn 1, started by clicking a suggestion. The request body is asserted
  // directly: the rail saying "Looking at Day 2" while asking about the whole
  // trip is the exact failure this pins.
  const [firstAsk] = await Promise.all([
    page.waitForRequest((r) => /\/api\/trips\/[^/]+\/ask$/.test(new URL(r.url()).pathname)),
    suggestions.getByRole("button", { name: "What's the plan for day 2?" }).click(),
  ]);
  const firstBody = JSON.parse(firstAsk.postData() ?? "{}") as {
    messages: { role: string; parts: { text: string }[] }[];
    scope: unknown;
  };
  // 0-based on the wire, 1-based everywhere a human reads it.
  expect(firstBody.scope).toEqual({ kind: "day", dayIndex: 1 });
  expect(firstBody.messages).toHaveLength(1);

  const log = page.getByRole("log", { name: "Conversation" });
  await expect(log).toContainText("What's the plan for day 2?");
  // **Tool calls are visible but quiet — now literally one line** (design §2b).
  // They used to be a flat always-visible list, and this asserted a specific
  // note directly. Collapsed, the summary names the count and the LAST step, so
  // "Checked day 2" is behind the disclosure: this turn calls three tools and
  // ends on `find_free_time`. Opening it is also the only browser-level check
  // that the disclosure works at all.
  //
  // Two locators, not one re-resolved: the disclosure's accessible NAME is the
  // summary while collapsed and "Hide how it got there" while open, so a
  // name-matched locator stops matching the moment it is clicked. The first
  // version of this asserted `aria-expanded` on the collapsed locator and
  // failed with "element(s) not found" against a button that was right there.
  const collapsed = log.getByRole("button", { name: /steps? · / });
  await expect(collapsed).toContainText("3 steps · Looked for free time");
  await expect(collapsed).toHaveAttribute("aria-expanded", "false");
  await collapsed.click();
  const expanded = log.getByRole("button", { name: "Hide how it got there" });
  await expect(expanded).toHaveAttribute("aria-expanded", "true");
  await expect(log).toContainText("Checked day 2");
  await expect(log).toContainText("Day 2");
  // The raw tool output is ~1.5 KB of JSON on the wire and none of it belongs
  // on screen — true expanded as well as collapsed, which is what this now says.
  await expect(log).not.toContainText("{");

  // Turn 2. The whole thread goes back up, which is what gives a follow-up
  // something to refine (Ruling R1 — conversation state is client-held).
  // Day 2 is focused, so the composer says so — it used to say "this day"
  // in every scope, contradicting the context line above it.
  await page.getByPlaceholder("Ask about this day…").fill("and where is the free time?");
  // Deliberately the BUTTON, not Enter. The unscheduled rack is `position:
  // fixed` across the bottom of the viewport and its right-inset compensation
  // silently matched nothing, so its bar covered the Ask button while the
  // keyboard path kept working — a defect only a real click can catch. By its
  // full name: the header's `Ask` pill stays beside an open rail (M39 D3).
  const [secondAsk] = await Promise.all([
    page.waitForRequest((r) => /\/api\/trips\/[^/]+\/ask$/.test(new URL(r.url()).pathname)),
    page.getByRole("button", { name: "Ask the assistant" }).click(),
  ]);
  const secondBody = JSON.parse(secondAsk.postData() ?? "{}") as {
    messages: { role: string; parts: { text: string }[] }[];
  };
  expect(secondBody.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(secondBody.messages[0]!.parts[0]!.text).toBe("What's the plan for day 2?");
  expect(secondBody.messages[2]!.parts[0]!.text).toBe("and where is the free time?");

  await expect(log).toContainText("and where is the free time?");
  await expect(log).toContainText("The biggest open stretch between");

  // And it can be put down.
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.getByRole("log", { name: "Conversation" })).toHaveCount(0);
  await expect(suggestions).toContainText("What's the plan for day 2?");

  // Back to the whole trip. Half of M16's gate is "no day selected, same
  // question", so this has to be reachable from the UI and not only on a fresh
  // load — clicking the already-focused chip clears it.
  const dayTwoChip = page.getByRole("group", { name: "Days" }).getByRole("button").nth(1);
  await expect(dayTwoChip).toHaveAttribute("aria-pressed", "true");
  await dayTwoChip.click();
  await expect(dayTwoChip).toHaveAttribute("aria-pressed", "false");
  await expect(rail).toContainText(`Looking at ${tripName}`);
  await expect(suggestions).toContainText("How is the trip looking?");

  // …and back at trip scope it follows.
  await page.getByPlaceholder("Ask about this trip…").fill("how is the trip looking?");
  const [tripAsk] = await Promise.all([
    page.waitForRequest((r) => /\/api\/trips\/[^/]+\/ask$/.test(new URL(r.url()).pathname)),
    page.keyboard.press("Enter"),
  ]);
  expect((JSON.parse(tripAsk.postData() ?? "{}") as { scope: unknown }).scope).toEqual({ kind: "trip" });
  await expect(log).toContainText("runs to 3 days");
});

// M45 D4 and D5 (ADR-072): the assistant moves you around by naming ⌘K
// commands, which the page runs, and a change to the app waits for Approve.
// Against the simulated model, which answers these phrases with `go_to` and
// `propose_notebook_editing` (simulatedModel.ts).
test("the assistant takes you to the map and to a notebook, and turns editing on only after Approve", async ({ page }) => {
  const tripName = e2eTripName("TakeMe");
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 2);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();

  await openAssistantRail(page);
  const log = page.getByRole("log", { name: "Conversation" });
  const askTrip = async (text: string) => {
    await page.getByPlaceholder(/^Ask about this/).fill(text);
    await page.getByRole("button", { name: "Ask the assistant" }).click();
  };

  await askTrip("show this on the map");
  await expect(log).toContainText("Taking you there now.");
  await expect(page).toHaveURL(/view=Map/);
  await expect(page.getByRole("tab", { name: "Map" })).toHaveAttribute("aria-selected", "true");

  // A new trip has a Bookings notebook; *Go to › Notebook* opens it.
  await askTrip("open the bookings notebook");
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}/pages/`));
  await expect(page.getByRole("heading", { level: 1, name: "Bookings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit page" })).toHaveAttribute("aria-pressed", "false");

  await openAssistantRail(page);
  await page.getByPlaceholder("Ask AI to add to this page…").fill("turn on editing");
  await page.getByRole("button", { name: "Ask the assistant" }).click();
  const card = page.getByRole("group", { name: "Suggested action" });
  await expect(card).toContainText("Turn editing on");
  // Asked, not done: the page is still in Reading until Approve.
  await expect(page.getByRole("button", { name: "Edit page" })).toHaveAttribute("aria-pressed", "false");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("button", { name: "Done editing" })).toHaveAttribute("aria-pressed", "true");
  await expect(card).toContainText("Done.");
});

// The four chips the final branch review found were dead ends. Every one is
// derived from real trip state, and every one used to be answered by something
// that ignored the question — on the ONLY path a deployment runs, since
// `ai-live` is off in every deployed environment.
//
// `askChipCoverage.test.ts` enumerates the chips and pins the answers. What only
// a browser can add is that the chip is a control you can CLICK: the Ask button
// has been covered by the fixed unscheduled rack before, and every test that
// used the keyboard missed it.
test("the chips that used to be dead ends are clickable and answered", async ({ page }) => {
  const tripName = e2eTripName("Chips");
  await page.goto("/home");
  // Zero days: the empty-trip chip is the whole of the rail's opening offer,
  // and it is literally the first step of "plan a trip from start to finish".
  const tripId = await createMappedTrip(page, tripName, 0);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();

  await openAssistantRail(page);
  const rail = page.getByRole("complementary", { name: "Assistant" });
  const suggestions = rail.getByRole("list", { name: "Suggested questions" });
  const log = page.getByRole("log", { name: "Conversation" });

  await suggestions
    .getByRole("button", { name: "There are no days yet — how should I start planning this trip?" })
    .click();
  // A draft, not "the trip runs to 0 days and has no open time" — which is what
  // it said before, and which is the assistant refusing the question it offered.
  await expect(log).toContainText("Nothing is applied yet");
  // A day and two stops are three changes, so they go on the board as
  // suggestions rather than on a card (ADR-067). The trip starts at 0 days —
  // day 1 only exists once they are accepted and the board has taken the new
  // state, so the accept's response is waited for before "New conversation"
  // and the first day chip below.
  const note = page.getByRole("group", { name: "Suggestions on the board" });
  await expect(note).toContainText("I put 3 suggestions on the board");
  // Accepted from the chat's own note (M40): the chip's Accept all is the
  // same call, and with the note on screen a page-wide button name is two.
  const [applied] = await Promise.all([
    page.waitForResponse((r) => /\/suggestions\/changes\/accept$/.test(new URL(r.url()).pathname)),
    note.getByRole("button", { name: "Accept all" }).click(),
  ]);
  expect(applied.status()).toBe(200);

  // M18 landed on `main` while this spec was in flight: a freshly-added
  // stop's default `kind` is `planned`, and `needsBooking` (KI-86) does not
  // count a `planned`/untagged stop as outstanding — only `hold`/`idea`, or a
  // `ticketed` `planned` one. So the AI's own "Sample: coffee stop" no longer
  // offers the booking chip on its own; mark it `hold` (a user setting it
  // deliberately "not settled yet") so the chip below has something real to
  // answer.
  //
  // The AI's stops carry no time, so since PR #269 they are drawn in the
  // Unscheduled rack under Day 1 rather than on the column's "Any time"
  // shelf — the day's "2 Unscheduled" chip opens the rack on them.
  await page.getByTestId("day-column").first().getByRole("button", { name: /^2 Unscheduled/ }).click();
  await page.getByTestId("unscheduled-rack").getByRole("button", { name: "Edit Sample: coffee stop" }).click();
  await page.getByRole("radiogroup", { name: "Kind" }).getByRole("radio", { name: "Pending" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  // Shut again, so the open drawer's height is not what the rest of this walk
  // is clicking through.
  const rackToggle = page.getByTestId("unscheduled-rack").getByRole("button", { name: /^Unscheduled/ });
  await rackToggle.click();
  await expect(rackToggle).toHaveAttribute("aria-expanded", "false");

  // Now the trip has a day with stops on it. Focus it, and the day-scoped chips
  // are the other three.
  await page.getByRole("button", { name: "New conversation" }).click();
  await page.getByRole("group", { name: "Days" }).getByRole("button").first().click();
  await expect(rail).toContainText("Looking at Day 1");

  await suggestions.getByRole("button", { name: "What on day 1 still needs booking?" }).click();
  // Names the stops, from their own `kind` — the answer used to list times and
  // never mention booking at all.
  await expect(log).toContainText("Still to book:");
  await expect(log).toContainText("Sample: coffee stop");
});

// **The composer's two controls are the same height.** Reported on the preview,
// 2026-09-15: *"This ask button in the AI agent should be same height as the
// text input"*. `Input` is `h-9` and the button was `size="sm"` (`h-7`), so it
// sat 2px clear of the box top and bottom.
//
// Geometry rather than the class, for the reason the phone tab bar's own
// equal-distance test gives: the claim is about where the controls sit, and it
// should hold for any implementation that puts them there. A class assertion
// would also be rejected by the test-quality lint wall, correctly — it restates
// the source rather than testing it.
//
// Desktop only. The phone sheet pairs `h-11` with `min-h-11`, which already
// matched; asserting it here would be asserting the same thing twice at the one
// viewport this file does not run.
test("the Ask button is exactly as tall as the box beside it", async ({ page }) => {
  const tripName = e2eTripName("Composer");
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 1);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await openAssistantRail(page);

  const input = page.getByPlaceholder(/Ask about this/);
  const ask = page.getByRole("button", { name: "Ask the assistant" });
  await expect(input).toBeVisible();
  await expect(ask).toBeVisible();

  // `toBeTruthy()` rather than a null check: the lint lane forbids a
  // conditional in a test body, and an assertion is the better narrowing
  // anyway — a control with no box is a failure worth its own message.
  const inputBox = await input.boundingBox();
  const askBox = await ask.boundingBox();
  expect(inputBox, "the composer input has no box").toBeTruthy();
  expect(askBox, "the Ask button has no box").toBeTruthy();

  // Exactly, not approximately: both are a fixed `h-*` on the same row, so any
  // difference at all means they were given different sizes.
  expect(askBox!.height).toBe(inputBox!.height);
  // And they share a baseline — equal heights on different rows would satisfy
  // the line above while looking exactly as wrong as the report described.
  expect(Math.abs(askBox!.y - inputBox!.y)).toBeLessThan(1);
});

// M68 decision 2: while a turn streams the Ask button reads Stop, and a message
// typed meanwhile is held, shown under the box, and sent when the turn ends.
// The first ask is held at the network (`route.continue()` later hands it to the
// real simulated server) so "while a turn streams" lasts as long as the test
// needs; the simulated model alone answers too fast to catch. The proposal a
// Stop keeps is covered below this layer (the route int test and the hook's own
// suite), because a held request has no turn id yet and so Stop hangs up here.
test("a message typed during a turn is held and sent when the answer finishes", async ({ page }) => {
  const tripName = e2eTripName("HeldMsg");
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 2);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await openAssistantRail(page);

  const askPath = /\/api\/trips\/[^/]+\/ask$/;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = true;
  await page.route(askPath, async (route) => {
    if (held) {
      held = false;
      await gate;
    }
    await route.continue();
  });

  const input = page.getByPlaceholder(/^Ask about this/);
  const log = page.getByRole("log", { name: "Conversation" });
  await input.fill("how is the trip looking?");
  await page.getByRole("button", { name: "Ask the assistant" }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  await input.fill("what is on day 1?");
  const [second] = await Promise.all([
    page.waitForRequest((r) => askPath.test(new URL(r.url()).pathname) && (r.postData() ?? "").includes("what is on day 1?")),
    (async () => {
      await input.press("Enter");
      await expect(page.getByText("Sends when this answer finishes")).toBeVisible();
      await expect(input).toHaveValue("");
      release();
    })(),
  ]);
  expect(second).toBeTruthy();
  await expect(page.getByText("Sends when this answer finishes")).toBeHidden();
  await expect(log).toContainText("what is on day 1?");
  await expect(page.getByRole("button", { name: "Ask the assistant" })).toBeVisible();
});

test("Stop ends a turn that has not answered, and the box is ready again", async ({ page }) => {
  const tripName = e2eTripName("StopTurn");
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 1);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await openAssistantRail(page);

  // Never answered: the request is parked until the page goes.
  await page.route(/\/api\/trips\/[^/]+\/ask$/, () => new Promise<void>(() => {}));
  await page.getByPlaceholder(/^Ask about this/).fill("plan days 1 to 5");
  await page.getByRole("button", { name: "Ask the assistant" }).click();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ask the assistant" })).toBeVisible();
});

// M68 decision 4: a card waiting on a decision is previewed on the board, with
// an eye on the card to hide it, and Not now takes the preview away with the
// card's buttons. The simulated model's one-change proposal is untimed, which
// the river draws nowhere, so the ghosts themselves are the board test's
// (`suggestions.test.tsx`); what only a browser can show is the control on the
// real rail, and that it is gone with the card.
test("a waiting proposal has its preview toggle on the card, until Not now", async ({ page }) => {
  const tripName = e2eTripName("ProposalEye");
  await page.goto("/home");
  const tripId = await createMappedTrip(page, tripName, 2);
  await page.goto(`/trips/${tripId}?view=Plan`);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await openAssistantRail(page);

  await page.getByPlaceholder("Ask about this trip…").fill("add a coffee stop to day 1");
  await page.getByRole("button", { name: "Ask the assistant" }).click();
  const card = page.getByRole("group", { name: "Suggested change" });
  await expect(card).toContainText("Ready when you are");

  const eye = card.getByRole("button", { name: "Preview on the board" });
  await expect(eye).toHaveAttribute("aria-pressed", "true");
  await eye.click();
  await expect(eye).toHaveAttribute("aria-pressed", "false");
  await eye.click();
  await expect(eye).toHaveAttribute("aria-pressed", "true");

  await card.getByRole("button", { name: "Not now" }).click();
  await expect(card).toContainText("Left as it is.");
  await expect(card.getByRole("button", { name: "Preview on the board" })).toHaveCount(0);
});
