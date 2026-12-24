import { createServer, request as forward, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { boardHydrated, createMappedTrip, signInAsDevUser } from "./helpers";
import { e2eTripName } from "./tripNames";

// M70 part 2 (ADR-100 decisions 2 to 4): the installed app opens from scratch
// with no signal. "From scratch" is every page closed, the network off for the
// worker too, and a new page opening the address.
//
// `context.setOffline` does not cover a service worker's own requests, so the app
// is reached through a small forwarder this file owns, and going offline closes
// it. It is a second origin (another port), so its worker, caches and device copy
// are this test's alone.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The app behind a port that can be shut, and whose `sw.js` can be swapped for one with no listener. */
async function forwarder(target: string) {
  const to = new URL(target);
  const sockets = new Set<Socket>();
  let plainWorker = false;
  let silent: ((path: string) => boolean) | null = null;
  const server: Server = createServer((incoming, answer) => {
    if (plainWorker && incoming.url === "/sw.js") {
      answer.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-cache" });
      answer.end('self.addEventListener("install", () => self.skipWaiting());\nself.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));\n');
      return;
    }
    // A weak signal: the request leaves and nothing ever comes back.
    if (silent?.(incoming.url ?? "")) return;
    const outgoing = forward(
      { host: to.hostname, port: to.port, path: incoming.url, method: incoming.method, headers: incoming.headers },
      (response) => {
        answer.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(answer);
      },
    );
    outgoing.on("error", () => answer.destroy());
    incoming.pipe(outgoing);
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
    servePlainWorker: (plain = true) => void (plainWorker = plain),
    goSilent: (path: (path: string) => boolean = () => true) => void (silent = path),
  };
}

type App = Awaited<ReturnType<typeof forwarder>>;

/** A context on the forwarder's origin, signed in as the suite's shared user (cookies are not per port). */
async function phone(browser: Browser, app: App): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: app.origin, storageState: ".auth/alice.json" });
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
  await expect.poll(() => page.evaluate(keptFor, tripId)).toBe(true);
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

/** Whether the device copy holds the trip list, the trip and a notebook page. */
function keptFor(tripId: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open("tc-device");
    open.onerror = () => reject(new Error(open.error?.message ?? "indexedDB.open failed"));
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("entries")) return resolve(false);
      const keys = db.transaction("entries").objectStore("entries").getAllKeys();
      keys.onsuccess = () => {
        const all = keys.result.map(String);
        resolve(all.includes("trips:list") && all.some((key) => key.startsWith(`trip:${tripId}:pageView:`)));
      };
      keys.onerror = () => reject(new Error(keys.error?.message ?? "getAllKeys failed"));
    };
  });
}

/** Home, then the trip, so that its copy is kept, then the wait for both sets. */
async function openOnce(context: BrowserContext, tripName: string, tripId: string): Promise<void> {
  const page = await context.newPage();
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  await saved(page, tripId);
}

/** A new page on `address`, as a phone that closed the app opens it. */
async function open(context: BrowserContext, address: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(address);
  return page;
}

const underWay = () => ({ startDate: dateOnly(Date.now() - DAY) });

test("from scratch with no signal: Home, the trip, each view, the notebook list and a page", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdStart");
    const tripId = await createMappedTrip(setup, tripName, 3, underWay());
    await openOnce(context, tripName, tripId);
    await goOffline(context, app);

    const home = await open(context, "/home");
    await expect(home.getByRole("heading", { name: "Your trips", level: 1 })).toBeVisible();
    await expect(home.getByRole("link", { name: tripName })).toBeVisible();
    // And a link in it moves, with nothing to load.
    await home.getByRole("link", { name: tripName }).click();
    await expect(home.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();

    for (const view of ["", "?view=Plan", "?view=Calendar", "?view=Map"]) {
      const board = await open(context, `/trips/${tripId}${view}`);
      await expect(board.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
      await expect(board.getByRole("tab", { selected: true })).toHaveAccessibleName(view === "" ? "Overview" : view.slice(6));
      await expect(board.getByText(/^Offline — showing your trip as saved at \d\d:\d\d$/)).toBeVisible();
      await board.close();
    }

    const list = await open(context, `/trips/${tripId}/pages`);
    await expect(list.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
    const href = await list.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ }).getAttribute("href");
    const notebook = await open(context, href!);
    await expect(notebook.getByRole("heading", { name: /^Overview/, level: 1 })).toBeVisible();

    // The signal returns: the address is loaded properly, from the server.
    const loaded = notebook.waitForResponse((r) => r.request().isNavigationRequest() && r.ok());
    await app.reopen();
    await context.setOffline(false);
    await loaded;
    await expect(notebook.getByRole("heading", { name: /^Overview/, level: 1 })).toBeVisible();
    await expect(notebook.getByText(/^Offline — /)).toHaveCount(0);
  } finally {
    await context.close();
    await app.shut();
  }
});

// An installed app opens at the address its install recorded, which the server cannot change: `/` for one
// made before Home moved. Found on a phone: the browser's own "You're offline", and no way to a trip.
test("from scratch at the root, where an older install starts: Home, and what the status page says", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdRoot");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);

    await goOffline(context, app);
    const root = await open(context, "/");
    await expect(root).toHaveURL(/\/home$/);
    await expect(root.getByRole("link", { name: tripName })).toBeVisible();

    const status = await open(context, "/offline-status");
    await expect(status.getByRole("status")).toHaveText("Offline files saved");
    await expect(status.getByRole("listitem").filter({ hasText: tripName })).toBeVisible();
  } finally {
    await context.close();
    await app.shut();
  }
});

test("a tab that leads out of what is saved says it needs a connection, and leads back", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdTabs");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);

    // Only the server goes: the browser still says it is online, as a phone does for a while.
    const tabs = await open(context, "/home");
    await tabs.setViewportSize({ width: 411, height: 852 });
    await expect(tabs.getByRole("link", { name: tripName })).toBeVisible();
    watching = true;
    await app.shut();
    const bar = tabs.getByRole("navigation", { name: "Phone navigation" });
    await bar.getByRole("link", { name: "Playbooks" }).click();
    await expect(tabs.getByText("This screen needs a connection.")).toBeVisible();
    await bar.getByRole("link", { name: "Trips" }).click();
    await expect(tabs.getByRole("link", { name: tripName })).toBeVisible();
  } finally {
    await context.close();
    await app.shut();
  }
});

// The browser looks for a newer worker only once a page has been quiet for a while, and the files were
// saved well before that: "saved" was said while a worker that answers nothing was still in charge.
test("once the status page says the files are saved, the app opens, though the phone had an older worker", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    app.servePlainWorker();
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdOldWorker");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));

    app.servePlainWorker(false);
    const status = await open(context, "/offline-status");
    await expect(status.getByRole("status")).toHaveText("Offline files saved", { timeout: 20_000 });
    await goOffline(context, app);
    const home = await open(context, "/home");
    await expect(home.getByRole("link", { name: tripName })).toBeVisible();
  } finally {
    await context.close();
    await app.shut();
  }
});

test("from scratch on a signal that neither answers nor fails: the kept trip, within seconds", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdWeak");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));
    watching = true;
    app.goSilent();

    const board = await open(context, `/trips/${tripId}`);
    // The worker waits 5 seconds for the page, then the shell's reads come from the copy.
    await expect(board.getByRole("heading", { name: tripName, level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(board.getByText(/^Offline — showing your trip as saved at \d\d:\d\d$/)).toBeVisible();
  } finally {
    await context.close();
    await app.shut();
  }
});

// The session is read from the cookie alone, so it can answer while nothing that needs the database does.
test("a signal that answers the session and nothing else: the kept trip and its notebooks, within seconds", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdSession");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);
    await Promise.all(context.pages().map((page) => page.close()));
    watching = true;
    app.goSilent((path) => !path.startsWith("/api/auth/session"));

    const board = await context.newPage();
    const asked = board.waitForResponse((r) => r.url().includes("/api/auth/session") && r.ok(), { timeout: 30_000 });
    await board.goto(`/trips/${tripId}`);
    await asked;
    await expect(board.getByRole("heading", { name: tripName, level: 1 })).toBeVisible({ timeout: 15_000 });
    // And a screen reached from it, whose reads start after the session's answer.
    await board.getByRole("button", { name: "Notebooks" }).click();
    await board.getByRole("link", { name: /^Browse all notebooks/ }).click();
    await expect(board.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ })).toBeVisible({ timeout: 10_000 });
  } finally {
    await context.close();
    await app.shut();
  }
});

test("past the idle time, a start with no signal is locked", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdLock");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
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
  } finally {
    await context.close();
    await app.shut();
  }
});

test("after signing out, or another account signing in, a start with no signal draws none of the earlier trip", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdSignOut");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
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
    const other = await context.newPage();
    await signInAsDevUser(other, "bob");
    const theirName = e2eTripName("ColdOther");
    const theirId = await createMappedTrip(other, theirName, 2, underWay());
    await openOnce(context, theirName, theirId);
    await goOffline(context, app);

    const theirs = await open(context, "/home");
    await expect(theirs.getByRole("link", { name: theirName })).toBeVisible();
    await expect(theirs.getByText(tripName)).toHaveCount(0);
    const earlier = await open(context, `/trips/${tripId}`);
    await expect(earlier.getByText(/(?:^Offline — )|(?:No trip is saved)/).first()).toBeVisible();
    await expect(earlier.getByText(tripName)).toHaveCount(0);
  } finally {
    await context.close();
    await app.shut();
  }
});

test("a worker shipped with no listener turns the offline start off", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await phone(browser, app);
  try {
    const setup = await context.newPage();
    const tripName = e2eTripName("ColdOff");
    const tripId = await createMappedTrip(setup, tripName, 2, underWay());
    await openOnce(context, tripName, tripId);

    app.servePlainWorker();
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
  } finally {
    await context.close();
    await app.shut();
  }
});
