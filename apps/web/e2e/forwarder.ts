import { createServer, request as forward, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";

// `context.setOffline` does not cover a service worker's own requests, so a spec
// that needs the worker to have no network reaches the app through this.

const LIFECYCLE =
  'self.addEventListener("install", () => self.skipWaiting());\nself.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));\n';
/** A worker with no listener. */
export const PLAIN_WORKER = LIFECYCLE;
/** A stand-in for part 2's (PR 912): a page load that fails is answered with `/offline-shell`. */
export const EARLIER_WORKER = `${LIFECYCLE}self.addEventListener("fetch", (e) => {
  if (e.request.mode === "navigate") e.respondWith(fetch(e.request).catch(() => caches.match("/offline-shell")));
});\n`;

/** The app behind a port that can be shut, and whose `sw.js` can be swapped. */
export async function forwarder(target: string) {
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

export type App = Awaited<ReturnType<typeof forwarder>>;
