// The first-party Umami proxy behind `/m/s.js` and `/m/e` (M65 decision 11).
//
// **Why a route handler and not a `next.config.ts` rewrite:** a rewrite's
// destination is fixed at build, so it had to be Umami's public origin, which
// is an A record to this same box. That request re-entered the box's reverse
// proxy, which replaced X-Forwarded-For with the box's own address (every
// visitor filed under the box's country, anonymous sessions collapsed into
// one), and httpxy copied the browser's headers, so the Auth.js session cookie
// reached Umami. Here the destination is `UMAMI_INTERNAL_URL`, read at runtime
// (container to container, no re-entry), and only an allow-list of headers is
// built by hand: never `Cookie`, never `Authorization`.
//
// **Fails soft:** an Umami that is down or slow costs events, never a page:
// the script tag and the tracker's post both get an empty 204.

import { isIP } from "node:net";
import { serverConfig } from "@/server/config";

export const PROXY_TIMEOUT_MS = 3000;
// A collect payload is a few hundred bytes; anything near this is not one.
const MAX_BODY_BYTES = 64 * 1024;

// Request headers Umami needs, and nothing else. `User-Agent` and
// `Accept-Language` feed its device and language reports, `Referer` its
// referrer report, `Content-Type` the JSON body.
const FORWARDED = ["user-agent", "accept-language", "content-type", "referer"] as const;

/** The visitor's address as Cloudflare saw it, or undefined when it is not one. */
function clientIp(request: Request): string | undefined {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip && isIP(ip) ? ip : undefined;
}

function outgoingHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Only Cloudflare's header: a browser-supplied X-Forwarded-For is spoofable
  // and is never passed on. Without it (local, a preview off Cloudflare)
  // Umami sees this container, which is the honest answer.
  const ip = clientIp(request);
  if (ip) {
    headers.set("x-forwarded-for", ip);
    headers.set("x-real-ip", ip);
  }
  return headers;
}

/**
 * Forward one `/m/…` request to Umami at the same path and return its answer.
 * 404 when `UMAMI_INTERNAL_URL` is unset (nothing is mounted then); 204 on any
 * failure, timeout or oversized body.
 */
export async function proxyToUmami(request: Request, path: string): Promise<Response> {
  const base = serverConfig.umamiInternalUrl;
  if (!base) return new Response(null, { status: 404 });
  const isScript = request.method === "GET";
  try {
    let body: ArrayBuffer | undefined;
    if (!isScript) {
      body = await request.arrayBuffer();
      if (body.byteLength > MAX_BODY_BYTES) return new Response(null, { status: 204 });
    }
    const upstream = await fetch(`${base}${path}`, {
      method: request.method,
      headers: outgoingHeaders(request),
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return new Response(null, { status: 204 });
    }
    // Content-Type only: Umami's `Set-Cookie` or anything else stays behind.
    const headers = new Headers({
      // The script changes with Umami's release, not by URL: an hour is the
      // staleness we accept. A collect answer is per event.
      "Cache-Control": isScript ? "public, max-age=3600" : "no-store",
    });
    const type = upstream.headers.get("content-type");
    if (type) headers.set("content-type", type);
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (error) {
    console.warn(`[analytics] ${path} not proxied: ${error instanceof Error ? error.message : String(error)}`);
    return new Response(null, { status: 204 });
  }
}
