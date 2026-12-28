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

import { BlockList, isIP } from "node:net";
import { serverConfig } from "@/server/platform/config";
import { readCapped, TOO_LARGE } from "@/server/platform/readBody";

export const PROXY_TIMEOUT_MS = 3000;
// A collect payload is a few hundred bytes; anything near this is not one.
const MAX_BODY_BYTES = 64 * 1024;

// A failure answer must never be cached: on 2026-12-04 Cloudflare cached a
// bare 204 from this proxy for four hours, so one edge kept serving "no
// tracker" long after Umami was back. Every soft-fail answer says no-store.
const FAIL_HEADERS = { "Cache-Control": "no-store" };

// Request headers Umami needs, and nothing else. `User-Agent` and
// `Accept-Language` feed its device and language reports, `Content-Type` the
// JSON body. Not `Referer`: on a same-origin post it is our own page URL, and
// the tracker puts `document.referrer` in the payload itself.
const FORWARDED = ["user-agent", "accept-language", "content-type"] as const;

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips/). They
// change rarely; a range missing here only costs geography (the visitor is then
// filed under the edge address), never trust.
const CLOUDFLARE = new BlockList();
for (const [net, bits] of [
  ["173.245.48.0", 20],
  ["103.21.244.0", 22],
  ["103.22.200.0", 22],
  ["103.31.4.0", 22],
  ["141.101.64.0", 18],
  ["108.162.192.0", 18],
  ["190.93.240.0", 20],
  ["188.114.96.0", 20],
  ["197.234.240.0", 22],
  ["198.41.128.0", 17],
  ["162.158.0.0", 15],
  ["104.16.0.0", 13],
  ["104.24.0.0", 14],
  ["172.64.0.0", 13],
  ["131.0.72.0", 22],
] as const)
  CLOUDFLARE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["2400:cb00::", 32],
  ["2606:4700::", 32],
  ["2803:f800::", 32],
  ["2405:b500::", 32],
  ["2405:8100::", 32],
  ["2a06:98c0::", 29],
  ["2c0f:f248::", 32],
] as const)
  CLOUDFLARE.addSubnet(net, bits, "ipv6");

function isCloudflare(ip: string): boolean {
  const family = isIP(ip);
  return family !== 0 && CLOUDFLARE.check(ip, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The visitor's address, from the one hop we trust: the RIGHT-most
 * `X-Forwarded-For` entry, which Coolify's Traefik writes from the connection
 * it accepted. Every entry to its left, and `X-Real-IP` (Traefik passes the
 * browser's through), is browser-supplied and never read.
 *
 * Production's apex and `www` are orange-clouded (M64), so that connection is a
 * Cloudflare edge and the visitor is in `CF-Connecting-IP`. It is believed only
 * when the trusted hop is itself in Cloudflare's ranges, so a request sent
 * straight to the box with a forged header is not. The grey-clouded hosts
 * (`preview.`, `staging.`) have the visitor as the trusted hop directly.
 * Undefined when the hop is missing or not an address.
 */
function clientIp(request: Request): string | undefined {
  const hop = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (!hop || !isIP(hop)) return undefined;
  if (isCloudflare(hop)) {
    const visitor = request.headers.get("cf-connecting-ip")?.trim();
    if (visitor && isIP(visitor)) return visitor;
  }
  return hop;
}

function outgoingHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Without a trusted hop (local, no proxy in front) Umami sees this
  // container, which is the honest answer.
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
  if (!base) return new Response(null, { status: 404, headers: FAIL_HEADERS });
  const isScript = request.method === "GET";
  try {
    let body: string | undefined;
    if (!isScript) {
      // Content-Length is the cheap early out; `readCapped` is the answer, and
      // cancels the upload as soon as it passes the cap.
      const claimed = Number(request.headers.get("content-length"));
      if (Number.isFinite(claimed) && claimed > MAX_BODY_BYTES)
        return new Response(null, { status: 204, headers: FAIL_HEADERS });
      const read = await readCapped(request, MAX_BODY_BYTES);
      if (read === TOO_LARGE) return new Response(null, { status: 204, headers: FAIL_HEADERS });
      body = read;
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
      return new Response(null, { status: 204, headers: FAIL_HEADERS });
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
    return new Response(null, { status: 204, headers: FAIL_HEADERS });
  }
}
