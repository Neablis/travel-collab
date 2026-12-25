import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "@playwright/test";
import { newPageDoc } from "@tc/contracts";
import { expect, test } from "./fixtures/test";
import { forwarder, type App } from "./forwarder";
import { createMappedTrip, signInAsDevUser } from "./helpers";
import { e2eTripName } from "./tripNames";

// M70 part 6 (D4, D5, D15, ADR-100 decisions 7 and 9): the trip is saved from
// whatever screen is open, and kept current, and says so. Neither the trip nor a
// notebook is ever opened here.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Whether the device holds each of `texts` somewhere in what it keeps of the trip. */
function deviceHolds([tripId, texts]: [string, string[]]): Promise<boolean> {
  return new Promise((resolve) => {
    const open = indexedDB.open("tc-device");
    open.onsuccess = () => {
      if (!open.result.objectStoreNames.contains("entries")) return resolve(false);
      const all = open.result.transaction("entries").objectStore("entries").getAll();
      all.onsuccess = () => {
        const kept = JSON.stringify((all.result as { key: string; value: unknown }[]).filter((e) => e.key.startsWith(`trip:${tripId}:`)));
        resolve(texts.every((text) => kept.includes(text)));
      };
    };
  });
}

/** When the server last confirmed the whole copy, or 0. */
function confirmedAt(): Promise<number> {
  return new Promise((resolve) => {
    const open = indexedDB.open("tc-device");
    open.onsuccess = () => {
      const record = open.result.transaction("entries").objectStore("entries").get("kept:trip");
      record.onsuccess = () => resolve((record.result as { value: { confirmedAt: number | null } } | undefined)?.value.confirmedAt ?? 0);
    };
  });
}

async function goOffline(context: BrowserContext, app: App): Promise<void> {
  await context.setOffline(true);
  await app.shut();
  // The witness: the worker itself has no network.
  const [worker] = context.serviceWorkers();
  const reached = await worker!.evaluate(() =>
    fetch("/api/health?saved", { cache: "no-store" }).then(
      () => "reached",
      () => "failed",
    ),
  );
  expect(reached).toBe("failed");
}

async function savedView(context: BrowserContext, tripName: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/offline-trip");
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible({ timeout: 15_000 });
  return page;
}

test("opening only Home saves the trip, and a change made by someone else arrives there", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await browser.newContext({ baseURL: app.origin, storageState: { cookies: [], origins: [] } });
  try {
    // A user of their own: which trip is saved depends on every trip the account has.
    const setup = await context.newPage();
    await signInAsDevUser(setup, `saved${randomUUID().replace(/-/g, "").slice(0, 12)}`);
    const tripName = e2eTripName("Saved");
    const tripId = await createMappedTrip(setup, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
    const created = await setup.request.post(`/api/trips/${tripId}/pages`, {
      data: { title: "Packing", context: { tripId }, content: newPageDoc([{ type: "paragraph", content: [{ type: "text", text: "Bring a coat." }] }]) },
    });
    expect(created.ok()).toBe(true);
    const { page: packing } = (await created.json()) as { page: { id: string } };
    await setup.close();

    const home = await context.newPage();
    await home.clock.install();
    await home.goto("/home");
    const hero = home.getByTestId("next-trip-hero");
    await expect(hero.getByText(/^✓ Saved for offline · /)).toBeVisible({ timeout: 60_000 });

    const before = await home.evaluate(confirmedAt);
    await goOffline(context, app);
    const cold = await savedView(context, tripName);
    await cold.getByRole("tab", { name: "Notebooks" }).click();
    await cold.getByRole("link", { name: "Packing" }).click();
    await expect(cold.getByText("Bring a coat.")).toBeVisible();
    await cold.close();

    await app.reopen();
    await context.setOffline(false);
    // The return of the signal saves too. Let that save finish, so only a later one can bring the change.
    await expect.poll(() => home.evaluate(confirmedAt), { timeout: 30_000 }).toBeGreaterThan(before);
    // Somebody else's change: it reaches the server, not this page.
    const added = await context.request.post(`/api/trips/${tripId}/commands`, {
      data: {
        type: "AddActivity",
        tripId,
        activityId: randomUUID(),
        title: "Glacier walk",
        timeKind: "flexible",
      },
    });
    expect(added.ok()).toBe(true);
    const edited = await context.request.patch(`/api/trips/${tripId}/pages/${packing.id}`, {
      data: { content: newPageDoc([{ type: "paragraph", content: [{ type: "text", text: "Bring boots." }] }]) },
    });
    expect(edited.ok()).toBe(true);
    // Each poll is another five minutes: one that lands while a save is still running joins it.
    await expect
      .poll(
        async () => {
          await home.clock.fastForward("05:01");
          return home.evaluate(deviceHolds, [tripId, ["Glacier walk", "Bring boots."]] as [string, string[]]);
        },
        { timeout: 30_000, intervals: [3_000] },
      )
      .toBe(true);
  } finally {
    await context.close();
    await app.shut();
  }
});
