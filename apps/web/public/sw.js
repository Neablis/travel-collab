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
//   waited for (KI-2026-12-24-c). The one load after a `wait-for-page` message has
//   no time limit: the person asked for it, and the server had just answered.
//   Playbooks, which is public and only linked from the tab bar, waits for a real
//   failure. `/offline-trip` itself is the saved copy first, so a weak signal does
//   not hold its button.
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
// Activation deletes every `caesura-static-*` cache, which M39's first worker
// filled, and the failure notes an earlier one kept; nothing reads either.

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
const PLAYBOOKS = /^\/playbooks(?:\/|$)/;
const HASHED_FILE = /^\/_next\/static\//;
const NO_ANSWER = [502, 503, 504];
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
        if (key.startsWith("caesura-static-") || key === "caesura-offline-log") await caches.delete(key);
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

/**
 * The network's answer, or `saved` when there is none: in time (with `timed`), and, with `gateways`,
 * when the answer is a gateway's.
 */
function networkFirst(request, saved, { timed = true, gateways = true } = {}) {
  return new Promise((resolve) => {
    const useSaved = () => {
      clearTimeout(timer);
      resolve(saved);
    };
    const timer = timed ? setTimeout(useSaved, NETWORK_WAIT_MS) : undefined;
    fetch(request).then((response) => {
      if (gateways && NO_ANSWER.includes(response.status) && !response.headers.has(MAINTENANCE)) return useSaved();
      clearTimeout(timer);
      resolve(response);
    }, useSaved);
  });
}

async function pageLoad(request, address, options) {
  const saved = await savedFile(address);
  // Nothing saved: the browser does what it always did, with no time limit of ours.
  return saved ? networkFirst(request, saved, options) : fetch(request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (url.pathname === SHELL) event.respondWith(savedFile(SHELL).then((saved) => saved ?? fetch(request)));
    else if (APP_ADDRESS.test(url.pathname)) {
      const asked = Date.now() - askedAt < ASKED_MS;
      askedAt = 0;
      event.respondWith(pageLoad(request, SHELL, { timed: !asked }));
    } else if (PLAYBOOKS.test(url.pathname)) event.respondWith(pageLoad(request, SHELL, { timed: false, gateways: false }));
    return;
  }
  if (HASHED_FILE.test(url.pathname)) event.respondWith(savedFile(request.url).then((saved) => saved ?? fetch(request)));
});

// The saved page asks this worker to wait for the next page. One from before the question says nothing.
self.addEventListener("message", (event) => {
  // Only our own pages can reach a worker; checked anyway, tolerating a browser that leaves `origin` empty.
  if (event.origin && event.origin !== self.location.origin) return;
  if (event.data !== "wait-for-page") return;
  askedAt = Date.now();
  event.ports[0]?.postMessage(null);
});
