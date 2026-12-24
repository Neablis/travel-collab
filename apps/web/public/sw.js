// Caesura's service worker (M39 Part 4; M70, ADR-100 decisions 2 and 3).
// Hand-written, because the build is Turbopack and no PWA plugin supports it;
// served as a plain public file. It makes the app installable and opens it with
// no signal.
//
// **It answers two kinds of request, and nothing else** (`src/lib/serviceWorker.test.ts`
// runs THIS file and pins them):
//
// - A page load of an app address: the network first. If that fails, or gives no
//   answer in 5 seconds, the saved offline shell (`app/offline-shell`), which
//   draws the address from the device copy. Sign-in, invites, public pages,
//   `/admin`, `/api` and `/monitoring` are left to the browser. The server's
//   answer is never saved, so a redirect to sign-in never is. A 502, 503 or 504
//   (a deploy, a gateway) is no answer: the shell beats it. Maintenance mode's 503
//   says what it is in a header, and its notice is shown.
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
// Activation deletes every `caesura-static-*` cache, which M39's first worker
// filled and nothing reads.

const CODE_PREFIX = "caesura-code-";
// Written last into a set: without it the set is half saved and is not read.
const COMPLETE = "/offline-complete";
const SHELL = "/offline-shell";
const NETWORK_WAIT_MS = 5000;
const APP_ADDRESS = /^\/(?:home|plans|account|trips\/[^/]+)(?:\/|$)/;
const HASHED_FILE = /^\/_next\/static\//;
const NAMED_FILE = /^\/(?:maplibre|icons|offline-covers)\//;
const NO_ANSWER = [502, 503, 504];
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

/** The network's answer, or `saved` when there is none in time, or it is a gateway's. */
function networkFirst(request, saved) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(saved), NETWORK_WAIT_MS);
    const answer = (response) => {
      clearTimeout(timer);
      resolve(response);
    };
    fetch(request).then(
      (response) => answer(NO_ANSWER.includes(response.status) && !response.headers.has(MAINTENANCE) ? saved : response),
      () => answer(saved),
    );
  });
}

async function pageLoad(request) {
  const shell = await savedFile(SHELL);
  // Nothing saved: the browser does what it always did, with no time limit of ours.
  return shell ? networkFirst(request, shell) : fetch(request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (APP_ADDRESS.test(url.pathname)) event.respondWith(pageLoad(request));
    return;
  }
  if (HASHED_FILE.test(url.pathname)) {
    event.respondWith(savedFile(request.url).then((saved) => saved ?? fetch(request)));
  } else if (NAMED_FILE.test(url.pathname) && request.cache !== "no-store") {
    event.respondWith(savedFile(request.url).then((saved) => (saved ? networkFirst(request, saved) : fetch(request))));
  }
});
