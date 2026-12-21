import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { forget, publishedDay } from "./helpers";

// M69 D8: the author of a playbook day repositions its cover from the band's
// own menu, as an editor does on a trip (`m49-cover-reposition.spec.ts`): by
// mouse, by keyboard, and by finger on a phone. The saved framing holds after
// a reload and on the day's Discover card. The cover comes from the offline
// source (`EXTERNAL_DATA_OFFLINE=true`, playwright.config.ts), as in
// `m37-playbook-cover.spec.ts`; a city is minted per test for its reason.

const PHOTO = "Sand dunes under a pale sun";

const mintCity = () => `Reposde2e${randomUUID().replace(/-/g, "").slice(0, 8)}`;

/** The author opens their day, presses Add cover and picks Ada Offline's dunes. */
async function addCover(page: Page, savedDayId: string): Promise<Locator> {
  await page.goto(`/playbooks/day/${savedDayId}`);
  await page.getByRole("button", { name: "Add cover" }).click();
  const dialog = page.getByRole("dialog", { name: "Cover photo" });
  await dialog.getByRole("searchbox", { name: "Search photos" }).fill("dunes");
  await dialog.getByRole("button", { name: "Search" }).click();
  const pick = dialog.getByRole("button", { name: "Use photo by Ada Offline" });
  await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/api/saved-days/${savedDayId}/cover` && r.request().method() === "PUT" && r.ok(),
    ),
    pick.click(),
  ]);
  await dialog.getByRole("button", { name: "Close" }).click();
  return page.getByTestId("day-cover");
}

/** The `object-position` percentage a cover photo is drawn at: the second value is the vertical one. */
async function framing(photo: Locator): Promise<number> {
  const position = await photo.evaluate((img) => getComputedStyle(img).objectPosition);
  return Number(position.split(" ")[1]?.replace("%", ""));
}

const bandPhoto = (band: Locator) => band.getByRole("img", { name: PHOTO }).first();

/** Opens the cover's menu and chooses Reposition: by click, or by Enter and ArrowDown on the focused cover. */
async function startRepositioning(page: Page, band: Locator, by: "mouse" | "keyboard"): Promise<Locator> {
  const edit = band.getByRole("button", { name: "Edit cover" });
  if (by === "mouse") {
    await edit.hover();
    await edit.click();
    await page.getByRole("menuitem", { name: "Reposition" }).click();
  } else {
    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Change cover" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Reposition" })).toBeFocused();
    await page.keyboard.press("Enter");
  }
  const slider = band.getByRole("slider", { name: "Cover position" });
  await expect(slider).toBeVisible();
  // The next key is the move itself, so focus has to be on the slider first.
  if (by === "keyboard") await expect(slider).toBeFocused();
  return slider;
}

test("the author drags a day's cover, saves, and it holds after a reload and on its Discover card", async ({ page }) => {
  test.slow();
  const city = mintCity();
  const savedDayId = await publishedDay(page, city, `Reposition day ${randomUUID().slice(0, 8)}`);
  try {
    const band = await addCover(page, savedDayId);
    await expect.poll(() => framing(bandPhoto(band))).toBe(50);

    const slider = await startRepositioning(page, band, "mouse");
    const box = (await slider.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 200, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => framing(bandPhoto(band))).toBeLessThan(50);
    const dragged = await framing(bandPhoto(band));

    await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === `/api/saved-days/${savedDayId}/cover` &&
          r.request().method() === "PATCH" &&
          r.ok(),
      ),
      page.getByRole("button", { name: "Save position" }).click(),
    ]);
    await expect(slider).toBeHidden();
    await expect(band.getByRole("button", { name: "Edit cover" })).toBeFocused();

    await page.reload();
    await expect.poll(() => framing(bandPhoto(page.getByTestId("day-cover")))).toBe(dragged);

    // The day's card on its city page frames it the same way.
    await page.goto(`/playbooks/city/${city.toLowerCase()}`);
    const card = page.locator(`[data-testid="discover-card"][data-saved-day-id="${savedDayId}"]`);
    await expect(card.getByRole("img", { name: PHOTO })).toBeAttached();
    await expect.poll(() => framing(card.getByRole("img", { name: PHOTO }))).toBe(dragged);
  } finally {
    await forget(page, savedDayId);
  }
});

test("the author moves a day's cover by keyboard and saves with Enter; Esc puts a move back and sends no PATCH", async ({
  page,
}) => {
  test.slow();
  const savedDayId = await publishedDay(page, mintCity(), `Reposition keys ${randomUUID().slice(0, 8)}`);
  try {
    const band = await addCover(page, savedDayId);
    const slider = await startRepositioning(page, band, "keyboard");
    // Shift+Up is 10% and Up 1%: the photo moves up, showing more of its foot.
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => framing(bandPhoto(band))).toBe(61);
    await page.keyboard.press("Enter");
    await expect(slider).toBeHidden();
    await expect(band.getByRole("button", { name: "Edit cover" })).toBeFocused();

    await page.reload();
    await expect.poll(() => framing(bandPhoto(page.getByTestId("day-cover")))).toBe(61);

    const patches: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH") patches.push(request.url());
    });
    const again = page.getByTestId("day-cover");
    await startRepositioning(page, again, "keyboard");
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => framing(bandPhoto(again))).toBe(60);
    await page.keyboard.press("Escape");
    await expect(again.getByRole("slider", { name: "Cover position" })).toBeHidden();
    await expect(again.getByRole("button", { name: "Edit cover" })).toBeFocused();
    await expect.poll(() => framing(bandPhoto(again))).toBe(61);
    expect(patches).toEqual([]);
  } finally {
    await forget(page, savedDayId);
  }
});

test.describe("on a 390px phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the author drags a day's cover with a finger, and saving it holds", async ({ page }) => {
    test.slow();
    const savedDayId = await publishedDay(page, mintCity(), `Reposition phone ${randomUUID().slice(0, 8)}`);
    try {
      const band = await addCover(page, savedDayId);
      await band.getByRole("button", { name: "Edit cover" }).click();
      await page.getByRole("menuitem", { name: "Reposition" }).click();
      const slider = band.getByRole("slider", { name: "Cover position" });
      await expect(slider).toBeVisible();

      // A touch drag: the slider listens for pointer events, which a finger raises.
      const box = (await slider.boundingBox())!;
      const x = box.x + box.width / 2;
      const session = await page.context().newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) =>
        session.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x, y }],
        });
      await touch("touchStart", box.y + 120);
      for (const dy of [160, 200, 240]) await touch("touchMove", box.y + dy);
      await touch("touchEnd", box.y + 240);
      await expect.poll(() => framing(bandPhoto(band))).toBeLessThan(50);
      const dragged = await framing(bandPhoto(band));

      await band.getByRole("button", { name: "Save position" }).click();
      await expect(slider).toBeHidden();
      await page.reload();
      await expect.poll(() => framing(bandPhoto(page.getByTestId("day-cover")))).toBe(dragged);
    } finally {
      await forget(page, savedDayId);
    }
  });
});
