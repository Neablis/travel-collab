import { randomUUID } from "node:crypto";
import { createServer, request as forward, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { newPageDoc } from "@tc/contracts";
import { boardHydrated, createMappedTrip, signInAsDevUser } from "./helpers";
import { e2eTripName } from "./tripNames";

// M70 part 4 (ADR-100 decisions 4, 5 and 8): the installed app opens from scratch
// with no signal, to the saved trip. "From scratch" is every page closed, the
// network off for the worker too, and a new page opening the address.
//
// `context.setOffline` does not cover a service worker's own requests, so the app
// is reached through a small forwarder this file owns, and going offline closes
// it. It is a second origin (another port), so its worker, caches and device copy
// are this test's alone.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const LIFECYCLE =
  'self.addEventListener("install", () => self.skipWaiting());\nself.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));\n';
/** A worker with no listener. */
const PLAIN_WORKER = LIFECYCLE;
/** A stand-in for part 2's (PR 912): a page load that fails is answered with `/offline-shell`. */
const EARLIER_WORKER = `${LIFECYCLE}self.addEventListener("fetch", (e) => {
  if (e.request.mode === "navigate") e.respondWith(fetch(e.request).catch(() => caches.match("/offline-shell")));
});\n`;

/** The app behind a port that can be shut, and whose `sw.js` can be swapped. */
async function forwarder(target: string) {
  const to = new URL(target);
  const sockets = new Set<Socket>();
  // Served in place of `sw.js`, with the file list unreadable, so a page saves no set of its own.
  let worker: string | null = null;
  let silent: ((path: string) => boolean) | null = null;
  let unlisted = false;
  let pageDelay = 0;
  const server: Server = createServer((incoming, answer) => {
    if (worker !== null && incoming.url === "/sw.js") {
      answer.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-cache" });
      answer.end(worker);
      return;
    }
    if ((unlisted || worker === EARLIER_WORKER) && incoming.url === "/offline-files.json") {
      answer.writeHead(404);
      answer.end();
      return;
    }
    // A weak signal: the request leaves and nothing ever comes back.
    if (silent?.(incoming.url ?? "")) return;
    const pass = () => {
      const outgoing = forward(
        { host: to.hostname, port: to.port, path: incoming.url, method: incoming.method, headers: incoming.headers },
        (response) => {
          answer.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(answer);
        },
      );
      outgoing.on("error", () => answer.destroy());
      incoming.pipe(outgoing);
    };
    // A slow signal: pages arrive late, and the small requests in time.
    const page = incoming.headers.accept?.includes("text/html");
    if (page && pageDelay > 0) setTimeout(pass, pageDelay);
    else pass();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const listen = (port: number) => new Promise<void>((resolve) => server.listen(port, to.hostname, resolve));
  await listen(0);
  const port = (server.address() as AddressInfo).port;
  const shut = () =>
    new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      sockets.forEach((socket) => socket.destroy());
    });
  return {
    origin: `http://${to.hostname}:${port}`,
    shut,
    reopen: () => listen(port),
    serveWorker: (script: string | null) => void (worker = script),
    goSilent: (path: (path: string) => boolean = () => true) => void (silent = path),
    hideFileList: () => void (unlisted = true),
    slowPages: (ms: number) => void (pageDelay = ms),
  };
}

type App = Awaited<ReturnType<typeof forwarder>>;

/** A dev user nobody else has: which trip is saved depends on every trip the account has. */
async function signInAsNewUser(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  await signInAsDevUser(page, `cold${randomUUID().replace(/-/g, "").slice(0, 12)}`);
  await page.close();
}

/** A context on the forwarder's origin, signed in as a user of its own. */
async function phone(browser: Browser, app: App): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: app.origin, storageState: { cookies: [], origins: [] } });
  await signInAsNewUser(context);
  context.on("page", (page) => page.on("pageerror", (error) => void (watching && pageErrors.push(`${page.url()} ${error.message}`))));
  return context;
}

/**
 * Uncaught errors on a phone's pages from the moment it has no server; a screen can still draw around
 * one, so each test ends on none. Not while it is online and being set up: a trip opened just after a
 * sign-in can throw React 418 there with or without a worker (KI-2026-12-24-b).
 */
let pageErrors: string[] = [];
let watching = false;

test.beforeEach(() => {
  pageErrors = [];
  watching = false;
});

test.afterEach(() => expect(pageErrors).toEqual([]));

async function goOffline(context: BrowserContext, app: App): Promise<void> {
  await Promise.all(context.pages().map((page) => page.close()));
  watching = true;
  await context.setOffline(true);
  await app.shut();
  // The witness: the worker itself has no network, or everything below proves nothing.
  const [worker] = context.serviceWorkers();
  expect(worker).toBeDefined();
  const reached = await worker!.evaluate(() =>
    fetch("/api/health?cold", { cache: "no-store" }).then(
      () => "reached",
      () => "failed",
    ),
  );
  expect(reached).toBe("failed");
}

/** Waits until the worker is in control, the code is saved as a whole set, and the trip's copy is on the device. */
async function saved(page: Page, tripId: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect.poll(() => completeSets(page), { timeout: 60_000 }).toBe(1);
  await expect.poll(() => page.evaluate(missingFor, tripId), { timeout: 30_000 }).toEqual([]);
}

function completeSets(page: Page): Promise<number> {
  return page.evaluate(async () => {
    let complete = 0;
    for (const name of await caches.keys()) {
      if (name.startsWith("caesura-code-") && (await (await caches.open(name)).match("/offline-complete"))) complete += 1;
    }
    return complete;
  });
}

/** What the saved view reads of the trip that the device copy does not hold yet. */
function missingFor(tripId: string): Promise<string[]> {
  const held = ["trips:list", ...["detail", "globals", "pages", "access"].map((part) => `trip:${tripId}:${part}`)];
  return new Promise<string[]>((resolve, reject) => {
    const open = indexedDB.open("tc-device");
    open.onerror = () => reject(new Error(open.error?.message ?? "indexedDB.open failed"));
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("entries")) return resolve(held);
      const keys = db.transaction("entries").objectStore("entries").getAllKeys();
      keys.onsuccess = () => {
        const all = keys.result.map(String);
        const views = all.filter((key) => key.startsWith(`trip:${tripId}:pageView:`)).length;
        // The trip's own notebook, and the one the server adds when the trip is first opened.
        resolve([...held.filter((key) => !all.includes(key)), ...(views < 2 ? [`notebook pages (${views} of 2)`] : [])]);
      };
      keys.onerror = () => reject(new Error(keys.error?.message ?? "getAllKeys failed"));
    };
  });
}

/** A trip under way with a notebook of its own, and that notebook's address. */
async function tripUnderWay(context: BrowserContext, name: string): Promise<{ tripName: string; tripId: string; notebook: string }> {
  const page = await context.newPage();
  const tripName = e2eTripName(name);
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  const created = await page.request.post(`/api/trips/${tripId}/pages`, {
    data: { title: "Packing", context: { tripId }, content: newPageDoc([{ type: "paragraph", content: [{ type: "text", text: "Bring a coat." }] }]) },
  });
  expect(created.ok()).toBe(true);
  const { page: made } = (await created.json()) as { page: { id: string } };
  await page.close();
  return { tripName, tripId, notebook: `/trips/${tripId}/pages/${made.id}` };
}

/** Home, then the trip, so that its copy is kept, then the wait for both sets. */
async function openOnce(context: BrowserContext, tripName: string, tripId: string): Promise<void> {
  const page = await context.newPage();
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  // A trip's first open adds a page, and a write overtakes the reads around it, so the next open keeps them.
  await page.reload();
  await boardHydrated(page);
  await saved(page, tripId);
}

/** A new page on `address`, as a phone that closed the app opens it. */
async function open(context: BrowserContext, address: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(address);
  return page;
}

/** The saved trip is what is on screen, at the address that was asked for. */
async function expectSavedTrip(page: Page, address: string, tripName: string): Promise<void> {
  await expect(page.getByRole("tablist", { name: "Saved trip" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  // The root layout sends a signed-in browser from `/` on to Home, which is the saved trip again.
  await expect.poll(() => new URL(page.url()).pathname).toBe(address === "/" ? "/home" : address);
}

/** The app itself, with a server behind it: its header has what the saved trip never does. */
async function expectTheApp(page: Page, tripName: string): Promise<void> {
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Notebooks" })).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Saved trip" })).toHaveCount(0);
}

function setNames(page: Page): Promise<string[]> {
  return page.evaluate(async () => (await caches.keys()).filter((name) => name.startsWith("caesura-code-")));
}

/** Runs `body` against its own origin, signed in. */
async function onPhone(browser: Browser, baseURL: string, body: (context: BrowserContext, app: App) => Promise<void>): Promise<void> {
  test.slow();
  const app = await forwarder(baseURL);
  const context = await phone(browser, app);
  try {
    await body(context, app);
  } finally {
    await context.close();
    await app.shut();
  }
}

test("from scratch with no signal: /, Home, the trip and a notebook page are the saved trip, and it leads back", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId, notebook } = await tripUnderWay(context, "ColdStart");
    await openOnce(context, tripName, tripId);
    await goOffline(context, app);

    // `/` is where an install made before Home moved still starts.
    for (const address of ["/", "/home", `/trips/${tripId}`, notebook]) {
      const cold = await open(context, address);
      await expectSavedTrip(cold, address, tripName);
      await cold.close();
    }

    const trip = await open(context, `/trips/${tripId}`);
    await trip.getByRole("tab", { name: "Notebooks" }).click();
    await trip.getByRole("link", { name: "Packing" }).click();
    await expect(trip.getByRole("heading", { name: "Packing", level: 2 })).toBeVisible();
    await expect(trip.getByText("Bring a coat.")).toBeVisible();
    await trip.getByRole("button", { name: "Try again" }).click();
    await expect(trip.getByText("Still no connection.")).toBeVisible();
    const button = await open(context, "/offline-trip");
    await expectSavedTrip(button, "/offline-trip", tripName);
    const status = await open(context, "/offline-status");
    await expect(status.getByRole("status")).toHaveText("Offline files saved");

    // The signal returns: nothing moves until asked.
    await app.reopen();
    await context.setOffline(false);
    await expect(trip.getByText("You're back online.")).toBeVisible();
    await expect(trip.getByRole("heading", { name: "Packing", level: 2 })).toBeVisible();
    await trip.getByRole("button", { name: "Open Caesura" }).click();
    await expectTheApp(trip, tripName);
    // And from the saved trip's own address, to the trip.
    await button.getByRole("button", { name: /Try again|Open Caesura/ }).click();
    await expect(button).toHaveURL(new RegExp(`/trips/${tripId}`));
    await expectTheApp(button, tripName);

    // Everything the saved page loads is in the set: the browser's own HTTP cache would hide a gap offline.
    const own = await context.newPage();
    const loaded = new Set<string>();
    own.on("request", (r) => void (new URL(r.url()).pathname.startsWith("/_next/static/") && loaded.add(r.url())));
    // The save's own request for the list: everything the page imports to make it has been asked for.
    const saving = own.waitForRequest((r) => r.url().endsWith("/offline-files.json"));
    await own.goto("/offline-trip");
    await expectSavedTrip(own, "/offline-trip", tripName);
    await saving;
    expect(loaded.size).toBeGreaterThan(5);
    const missing = await own.evaluate(async (urls) => {
      const gaps: string[] = [];
      for (const url of urls) if (!(await caches.match(url, { ignoreVary: true }))) gaps.push(new URL(url).pathname);
      return gaps;
    }, [...loaded]);
    expect(missing).toEqual([]);
  });
});

test("from scratch on a signal that neither answers nor fails: the saved trip, within seconds", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId, notebook } = await tripUnderWay(context, "ColdWeak");
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));
    watching = true;
    app.goSilent();

    const [first] = await Promise.all(
      ["/", "/home", `/trips/${tripId}`, notebook].map(async (address) => {
        const page = await open(context, address);
        await expectSavedTrip(page, address, tripName);
        return page;
      }),
    );
    // The browser still says it is online, and asking the server gets nothing back either.
    await first!.getByRole("button", { name: "Try again" }).click();
    await expect(first!.getByText("Caesura did not answer. The connection may be too weak.")).toBeVisible({ timeout: 10_000 });
  });
});

// Without the worker this page would have opened, late: the saved trip must not be all there is.
test("on a signal too slow for a page in 5 seconds, Try again still reaches the app", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdSlow");
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));
    app.slowPages(7_000);

    const slow = await open(context, `/trips/${tripId}`);
    await expectSavedTrip(slow, `/trips/${tripId}`, tripName);
    await slow.getByRole("button", { name: "Try again" }).click();
    await expect(slow.getByRole("button", { name: "Notebooks" })).toBeVisible({ timeout: 30_000 });
    await expectTheApp(slow, tripName);
  });
});

test("past the idle time, a start with no signal is locked", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdLock");
    await openOnce(context, tripName, tripId);
    // The installed app, last used longer ago than its setting.
    await context.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        const list = real(query);
        if (query === "(display-mode: standalone)") Object.defineProperty(list, "matches", { value: true });
        return list;
      };
      // This script also runs in the new page's first, blank document, which has no storage.
      if (window.location.protocol === "about:") return;
      localStorage.setItem("caesura_lock_after", "15m");
      localStorage.setItem("caesura_last_active", String(Date.now() - 3_600_000));
    });
    await goOffline(context, app);

    const locked = await open(context, "/home");
    await expect(locked.getByRole("dialog", { name: "Caesura is locked" })).toBeVisible();
  });
});

test("after signing out, or another account signing in, a start with no signal draws none of the earlier trip", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdSignOut");
    await openOnce(context, tripName, tripId);

    const menu = await open(context, "/home");
    await menu.getByRole("button", { name: "Account menu" }).click();
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expect(menu.getByRole("heading", { name: "Plan the trip together." })).toBeVisible();
    await goOffline(context, app);

    for (const address of ["/home", `/trips/${tripId}`]) {
      const signedOut = await open(context, address);
      await expect(signedOut.getByText(/^No trip is saved on this phone/)).toBeVisible();
      await expect(signedOut.getByText(tripName)).toHaveCount(0);
      await signedOut.close();
    }

    // Somebody else signs in here: their start draws their own copy, not this one.
    watching = false;
    await app.reopen();
    await context.setOffline(false);
    await signInAsNewUser(context);
    const theirs = await tripUnderWay(context, "ColdOther");
    await openOnce(context, theirs.tripName, theirs.tripId);
    await goOffline(context, app);

    const after = await open(context, `/trips/${tripId}`);
    await expectSavedTrip(after, `/trips/${tripId}`, theirs.tripName);
    await expect(after.getByText(tripName)).toHaveCount(0);
  });
});

test("with a new build half saved, the whole set before it still opens", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdHalf");
    await openOnce(context, tripName, tripId);
    const [page] = context.pages().slice(-1);
    await page!.evaluate(async () => {
      await (await caches.open("caesura-code-a-newer-build")).put("/offline-trip", new Response("half saved"));
    });
    // The witness: the newer set is there, and is the last one made.
    expect((await setNames(page!)).at(-1)).toBe("caesura-code-a-newer-build");
    await goOffline(context, app);

    await expectSavedTrip(await open(context, "/home"), "/home", tripName);
  });
});

/** Puts part 2's worker in charge, with a set of its shape, and the trip's copy on the device. */
async function earlierPhone(context: BrowserContext, app: App, tripName: string, tripId: string): Promise<void> {
  app.serveWorker(EARLIER_WORKER);
  const before = await context.newPage();
  await before.goto("/home");
  await before.getByRole("link", { name: tripName }).click();
  await boardHydrated(before);
  await expect.poll(() => before.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await before.reload();
  await boardHydrated(before);
  await expect.poll(() => before.evaluate(missingFor, tripId), { timeout: 30_000 }).toEqual([]);
  await before.evaluate(async () => {
    const set = await caches.open("caesura-code-earlier");
    await set.put("/offline-shell", new Response("the earlier shell"));
    for (let i = 0; i < 305; i += 1) await set.put(`/_next/static/chunks/earlier-${i}.js`, new Response(""));
    await set.put("/offline-complete", new Response("earlier"));
  });
  await Promise.all(context.pages().map((page) => page.close()));
}

test("the earlier set still opens under this worker, while no new set is whole", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdEarlier");
    await earlierPhone(context, app, tripName, tripId);

    app.hideFileList();
    app.serveWorker(null);
    const home = await open(context, "/home");
    await home.evaluate(async () => {
      const replaced = new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
      await (await navigator.serviceWorker.getRegistration())!.update();
      // The page asks for it too, on load, and may have it already.
      await Promise.race([replaced, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    });
    expect(await setNames(home)).toEqual(["caesura-code-earlier"]);
    await goOffline(context, app);

    await expect((await open(context, "/home")).getByText("the earlier shell")).toBeVisible();
  });
});

// Mitchell's phone holds part 2's worker and its set. Opening the app once with a signal is all it takes.
test("a phone holding the earlier worker and set moves to this one by itself", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdMove");
    await earlierPhone(context, app, tripName, tripId);

    app.serveWorker(null);
    const home = await open(context, "/home");
    await expect.poll(async () => (await setNames(home)).filter((name) => name !== "caesura-code-earlier").length, { timeout: 60_000 }).toBe(1);
    await expect.poll(() => setNames(home), { timeout: 60_000 }).toHaveLength(1);
    await goOffline(context, app);

    await expectSavedTrip(await open(context, "/home"), "/home", tripName);
  });
});

// The browser looks for a newer worker only once a page has been quiet for a while, and the files were
// saved well before that: "saved" was said while a worker that answers nothing was still in charge.
test("once the status page says the files are saved, the app opens, though the phone had an older worker", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdOldWorker");
    app.serveWorker(PLAIN_WORKER);
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));

    app.serveWorker(null);
    const status = await open(context, "/offline-status");
    await expect(status.getByRole("status")).toHaveText("Offline files saved", { timeout: 20_000 });
    await goOffline(context, app);
    await expectSavedTrip(await open(context, "/home"), "/home", tripName);
  });
});

test("a worker shipped with no listener turns the offline start off", async ({ browser, baseURL }) => {
  await onPhone(browser, baseURL!, async (context, app) => {
    const { tripName, tripId } = await tripUnderWay(context, "ColdOff");
    await openOnce(context, tripName, tripId);

    app.serveWorker(PLAIN_WORKER);
    const page = await open(context, "/home");
    await page.evaluate(async () => {
      const replaced = new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
      await (await navigator.serviceWorker.getRegistration())!.update();
      await replaced;
    });
    const fromWorker: string[] = [];
    page.on("response", (r) => void (r.fromServiceWorker() && fromWorker.push(r.url())));
    await page.reload();
    await expect(page.getByRole("heading", { name: "Your trips", level: 1 })).toBeVisible();
    expect(fromWorker).toEqual([]);

    await Promise.all(context.pages().map((p) => p.close()));
    await context.setOffline(true);
    await app.shut();
    const cold = await context.newPage();
    await expect(cold.goto("/home")).rejects.toThrow(/net::ERR_/);
  });
});
