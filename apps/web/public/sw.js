// Caesura's service worker (M39 Part 4; M70, ADR-100 decisions 2 and 3).
// Hand-written, because the build is Turbopack and no PWA plugin supports it;
// served as a plain public file. It makes the app installable and opens it with
// no signal.
//
// **It answers three kinds of request, and nothing else** (`src/lib/serviceWorker.test.ts`
// runs THIS file and pins them):
//
// - A page load of an app address: the network first. If that fails, or gives no
//   answer in 5 seconds, the saved offline shell (`app/offline-shell`), which
//   draws the address from the device copy. Sign-in, invites, shared pages,
//   `/admin`, `/api` and `/monitoring` are left to the browser. The server's
//   answer is never saved, so a redirect to sign-in never is. A 502, 503 or 504
//   (a deploy, a gateway) is no answer: the shell beats it. Maintenance mode's 503
//   says what it is in a header, and its notice is shown.
// - A page load the installed app itself leads to, only once it has failed: `/`,
//   which is where an older install starts and nothing the server says can move
//   (it goes on to Home), and Playbooks, which the tab bar links to. Left alone,
//   each ends on the browser's own "You're offline", with no way to a saved trip.
//   `/offline-status` answers with its own saved page. `/` also waits only 5 seconds, so a weak signal
//   does not hold an older install on it.
// - Build files. The page saves them as one set (`lib/offline/codeSet.ts`); this
//   file only reads a set that is complete. `/_next/static/` names change with
//   their content, so the saved copy comes first. MapLibre's worker, the icons
//   and the covers keep their names, so the network comes first, and a
//   `no-store` request (the save's own) is left to the browser.
//
// **A listener is in the path of every request**, even one it declines
// (KI-2026-10-09-e: the `pagehide` flush was lost on 13 of 20 reloads). Where the
// browser has static routes (`addRoutes`), the API never reaches the listener.
// Elsewhere it passes through undelayed, and what makes that safe is that a unit
// is on the device until the server answers (ADR-100 decision 1): a dropped
// unload request is sent at the next open. Do not add work ahead of a `return`
// in the listener.
//
// **To turn all of this off, ship this file with no `fetch` listener.** It is
// never cached (`updateViaCache: "none"`), it skips the wait and claims the open
// pages, so the next navigation of every installed copy drops the listener.
//
// A page load or build file that got no answer (and was not called off) is noted (`lib/offline/lastFailure.ts`
// reads it for `/offline-status`): a phone has no console to look in.
//
// Activation deletes every `caesura-static-*` cache, which M39's first worker
// filled and nothing reads.

const CODE_PREFIX = "caesura-code-";
// Written last into a set: without it the set is half saved and is not read.
const COMPLETE = "/offline-complete";
const SHELL = "/offline-shell";
const NETWORK_WAIT_MS = 5000;
const APP_ADDRESS = /^\/(?:home|plans|account|trips\/[^/]+)(?:\/|$)/;
const HOME = "/home";
const STATUS = "/offline-status";
const PLAYBOOKS = /^\/playbooks(?:\/|$)/;
const HASHED_FILE = /^\/_next\/static\//;
const NAMED_FILE = /^\/(?:maplibre|icons|offline-covers)\//;
const NO_ANSWER = [502, 503, 504];
// Shared with `lib/offline/lastFailure.ts`.
const LOG = "caesura-offline-log";
const LAST_PAGE = "/last-page";
// Apart, so that a load that worked from the copy never replaces the one that showed nothing.
const LAST_SAVED_PAGE = "/last-saved-page";
const LAST_REQUEST = "/last-request";
// Set by `lib/maintenance.ts`. A shell drawn over it would hide the notice and reload against it.
const MAINTENANCE = "x-caesura-maintenance";

self.addEventListener("install", (event) => {
  self.skipWaiting();
  if (!event.addRoutes) return;
  // A browser that refuses the rule only loses the shortcut: the listener below declines these too.
  event.waitUntil(
    (async () => {
      try {
        await event.addRoutes(["/api/*", "/monitoring*"].map((urlPattern) => ({ condition: { urlPattern }, source: "network" })));
      } catch {}
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("caesura-static-")) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** The newest complete set, or undefined. */
async function savedSet() {
  for (const name of (await caches.keys()).reverse()) {
    if (!name.startsWith(CODE_PREFIX)) continue;
    const cache = await caches.open(name);
    if (await cache.match(COMPLETE)) return cache;
  }
  return undefined;
}

/** The saved copy, or `undefined`: a full or damaged disk must cost the copy, never a load with signal. */
async function savedFile(address) {
  try {
    const set = await savedSet();
    // Vary is ignored: the shell answers for every address, and a build file is one file.
    return set ? await set.match(address, { ignoreVary: true }) : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps the last thing that got no answer. Best effort: it must never cost the answer. */
async function note(slot, request, reason) {
  try {
    // No query, and no share or invite token (43 characters; an id is 36): the note is shown on screen.
    const address = new URL(request.url).pathname.replace(/[^/]{40,}/g, "…");
    await (await caches.open(LOG)).put(slot, new Response(JSON.stringify({ address, reason, at: Date.now() })));
  } catch {}
}

const why = (error) => `no answer (${error?.message ?? "unknown"})`;

/**
 * The network's answer, or `saved` when there is none: in time (with `timed`), and, with `gateways`,
 * when the answer is a gateway's.
 */
function networkFirst(request, saved, failed, { timed = true, gateways = true } = {}) {
  return new Promise((resolve) => {
    let shown = false;
    const useSaved = (reason, error) => {
      // The wait ran out first: the event is over, and takes no more work.
      if (shown) return;
      shown = true;
      clearTimeout(timer);
      failed(`${reason}; showed the saved copy`, error);
      resolve(saved);
    };
    const timer = timed ? setTimeout(() => useSaved("no answer in 5 seconds"), NETWORK_WAIT_MS) : undefined;
    fetch(request).then(
      (response) => {
        if (gateways && NO_ANSWER.includes(response.status) && !response.headers.has(MAINTENANCE)) return useSaved(`the server answered ${response.status}`);
        clearTimeout(timer);
        resolve(response);
      },
      (error) => useSaved(why(error), error),
    );
  });
}

/** The network's answer, whatever and whenever it is; a failure is noted and stays a failure. */
async function fromNetwork(request, failed) {
  try {
    return await fetch(request);
  } catch (error) {
    failed(`${why(error)}; nothing was saved to show`, error);
    throw error;
  }
}

async function pageLoad(request, address, copied, missed) {
  const saved = await savedFile(address);
  // Nothing saved: the browser does what it always did, with no time limit of ours.
  return saved ? networkFirst(request, saved, copied) : fromNetwork(request, missed);
}

/** A public page: `instead` stands in only for a load that failed (or, `timed`, got no answer), never a refused one. */
async function publicPage(request, instead, copied, missed, timed) {
  const shell = await savedFile(SHELL);
  return shell ? networkFirst(request, instead(shell), copied, { timed, gateways: false }) : fromNetwork(request, missed);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Called off (the person stopped the load, or left): nothing failed.
  const failed = (slot) => (reason, error) => {
    if (error?.name !== "AbortError") event.waitUntil(note(slot, request, reason));
  };
  if (request.mode === "navigate") {
    const page = failed(LAST_PAGE);
    const copied = failed(LAST_SAVED_PAGE);
    if (APP_ADDRESS.test(url.pathname)) event.respondWith(pageLoad(request, SHELL, copied, page));
    // Not noted: the page that shows the note would replace it with itself.
    else if (url.pathname === STATUS) event.respondWith(pageLoad(request, STATUS, () => undefined, () => undefined));
    else if (url.pathname === "/") event.respondWith(publicPage(request, () => Response.redirect(new URL(HOME, self.location.href), 302), copied, page, true));
    else if (PLAYBOOKS.test(url.pathname)) event.respondWith(publicPage(request, (shell) => shell, copied, page, false));
    else if (self.navigator.onLine === false) page("left to the browser: the app does not open this address with no signal");
    return;
  }
  if (HASHED_FILE.test(url.pathname)) {
    event.respondWith(savedFile(request.url).then((saved) => saved ?? fromNetwork(request, failed(LAST_REQUEST))));
  } else if (NAMED_FILE.test(url.pathname) && request.cache !== "no-store") {
    event.respondWith(
      savedFile(request.url).then((saved) => (saved ? networkFirst(request, saved, failed(LAST_REQUEST)) : fromNetwork(request, failed(LAST_REQUEST)))),
    );
  }
});

// `/offline-status` asks which build this worker would open with. A worker from before this says nothing.
self.addEventListener("message", (event) => {
  // Only our own pages can reach a worker; checked anyway, tolerating a browser that leaves `origin` empty.
  if (event.origin && event.origin !== self.location.origin) return;
  if (event.data !== "which-build") return;
  event.waitUntil(
    (async () => {
      const marker = await savedFile(COMPLETE);
      event.ports[0]?.postMessage({ build: marker ? await marker.text() : null });
    })(),
  );
});
