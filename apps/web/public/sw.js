// Caesura's service worker (M39 Part 4; M70, ADR-100 decisions 2 and 3).
// Hand-written, because the build is Turbopack and no PWA plugin supports it;
// served as a plain public file. It makes the app installable and opens it with
// no signal.
//
// **It answers two kinds of request, and nothing else** (`src/lib/serviceWorker.test.ts`
// runs THIS file and pins them):
//
// - A page load of an app address, `/` or Playbooks: the network first. If that
//   fails, or no response headers arrive in 5 seconds, the saved trip's page
//   (`app/offline-trip`), in place: the address stays. A body that then stalls is
//   waited for (KI-2026-12-24-d). The one load after a `wait-for-page` message has
//   no time limit: the person asked for it, and the server had just answered.
//   Playbooks, which is public and only linked from the tab bar, waits for a real
//   failure. `/offline-trip` itself is the saved copy first, so a weak signal does
//   not hold its button. `/offline-status` answers with its own saved page.
//   Sign-in, invites, shared pages, `/admin`, `/api` and `/monitoring` are left to
//   the browser. The server's answer is never saved, so a redirect to sign-in never
//   is. A 502, 503 or 504 (a deploy, a gateway) is no answer. Maintenance mode's 503
//   says what it is in a header, and its notice is shown.
// - Build files under `/_next/static/`, the saved copy first: their names change
//   with their content. The page saves them as one set
//   (`lib/offline/codeSet.ts`); this file only reads a set that is complete.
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
// That does not stop pages saving the file set, which is turned off apart
// (`ServiceWorkerRegistration`).
//
// A page load or build file that got no answer (and was not called off) is noted (`lib/offline/lastFailure.ts`
// reads it for `/offline-status`): a phone has no console to look in.
//
// Activation deletes every `caesura-static-*` cache, which M39's first worker
// filled and nothing reads.

const CODE_PREFIX = "caesura-code-";
// Written last into a set: without it the set is half saved and is not read.
const COMPLETE = "/offline-complete";
const SHELL = "/offline-trip";
// The same page in a set saved by the worker before this one, which is what a phone holds until
// its first whole set of this kind. Drop once no such set is left.
const EARLIER_SHELL = "/offline-shell";
const NETWORK_WAIT_MS = 5000;
// A `wait-for-page` is for the load that follows it, never one made much later.
const ASKED_MS = 10_000;
let askedAt = 0;
const APP_ADDRESS = /^\/(?:$|(?:home|plans|account|trips\/[^/]+)(?:\/|$))/;
const STATUS = "/offline-status";
const PLAYBOOKS = /^\/playbooks(?:\/|$)/;
const HASHED_FILE = /^\/_next\/static\//;
const NO_ANSWER = [502, 503, 504];
// Shared with `lib/offline/lastFailure.ts`.
const LOG = "caesura-offline-log";
const LAST_PAGE = "/last-page";
// Apart, so that a load that worked from the copy never replaces the one that showed nothing.
const LAST_SAVED_PAGE = "/last-saved-page";
const LAST_REQUEST = "/last-request";
// Set by `lib/maintenance.ts`. The saved trip drawn over it would hide the notice.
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
    // Vary is ignored: the saved page answers for every address, and a build file is one file.
    if (!set) return undefined;
    const found = await set.match(address, { ignoreVary: true });
    return found || address !== SHELL ? found : await set.match(EARLIER_SHELL, { ignoreVary: true });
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

async function pageLoad(request, address, copied, missed, options) {
  const saved = await savedFile(address);
  // Nothing saved: the browser does what it always did, with no time limit of ours.
  return saved ? networkFirst(request, saved, copied, options) : fromNetwork(request, missed);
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
    if (url.pathname === SHELL) event.respondWith(savedFile(SHELL).then((saved) => saved ?? fromNetwork(request, page)));
    else if (APP_ADDRESS.test(url.pathname)) {
      const asked = Date.now() - askedAt < ASKED_MS;
      askedAt = 0;
      event.respondWith(pageLoad(request, SHELL, copied, page, { timed: !asked }));
    }
    // Not noted: the page that shows the note would replace it with itself.
    else if (url.pathname === STATUS) event.respondWith(pageLoad(request, STATUS, () => undefined, () => undefined));
    else if (PLAYBOOKS.test(url.pathname)) event.respondWith(pageLoad(request, SHELL, copied, page, { timed: false, gateways: false }));
    else if (self.navigator.onLine === false) page("left to the browser: the app does not open this address with no signal");
    return;
  }
  if (HASHED_FILE.test(url.pathname)) event.respondWith(savedFile(request.url).then((saved) => saved ?? fromNetwork(request, failed(LAST_REQUEST))));
});

// `/offline-status` asks which build this worker would open with, and the saved page asks it to
// wait for the next page. A worker from before either says nothing.
self.addEventListener("message", (event) => {
  // Only our own pages can reach a worker; checked anyway, tolerating a browser that leaves `origin` empty.
  if (event.origin && event.origin !== self.location.origin) return;
  if (event.data === "wait-for-page") {
    askedAt = Date.now();
    event.ports[0]?.postMessage(null);
    return;
  }
  if (event.data !== "which-build") return;
  event.waitUntil(
    (async () => {
      const marker = await savedFile(COMPLETE);
      event.ports[0]?.postMessage({ build: marker ? await marker.text() : null });
    })(),
  );
});
