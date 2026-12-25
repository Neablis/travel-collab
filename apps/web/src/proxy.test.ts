import { NextRequest } from "next/server";
import type { Session } from "next-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGNED_IN_HINT_COOKIE } from "@/lib/sessionHint";
import { SIGNUP_REF_COOKIE } from "@/lib/signupRef";

// The Auth.js wrapper is replaced by one that only counts, so a test decides
// what `req.auth` holds and can see whether a request reached `auth()` at all.
// What is under test is this file's own branching, not Auth.js's JWT reading.
// `envOrigin` stands in for `AUTH_URL`: like Auth.js's `reqWithEnvURL`, the
// handler is then handed the request rebuilt on that origin.
// `sessionCookies` stands in for what Auth.js's own session lookup mints: the
// real wrapper appends those to whatever the handler answered (`handleAuth`).
const authCalls = vi.hoisted(() => ({ count: 0, envOrigin: null as string | null, sessionCookies: [] as string[] }));
vi.mock("next-auth", async () => {
  const { NextRequest } = await import("next/server");
  const withSessionCookies = (res: Response) => {
    for (const line of authCalls.sessionCookies) res.headers.append("set-cookie", line);
    return res;
  };
  return {
    default: () => ({
      auth: (handler: (req: unknown) => Response) => (req: NextRequest & { auth?: unknown }) => {
        authCalls.count += 1;
        if (authCalls.envOrigin === null) return withSessionCookies(handler(req));
        const { href, origin } = req.nextUrl;
        const moved = new NextRequest(href.replace(origin, authCalls.envOrigin), req);
        return withSessionCookies(handler(Object.assign(moved, { auth: req.auth })));
      },
    }),
  };
});

const { default: proxy, config } = await import("./proxy");
const handle = proxy as unknown as (req: NextRequest) => Response;

// The matcher as Next itself compiles it, transport forms and all. Vercel
// matches a route source case-insensitively, hence the flag. Next exports
// `getMiddlewareMatchers` at runtime but leaves it out of its `.d.ts`.
const { getMiddlewareMatchers } = (await import("next/dist/build/analysis/get-page-static-info")) as unknown as {
  getMiddlewareMatchers: (matchers: (typeof config.matcher)[number][], nextConfig: object) => { regexp: string }[];
};
function nextMatches(entries: typeof config.matcher, pathname: string): boolean {
  return getMiddlewareMatchers([...entries], {}).some((m) => new RegExp(m.regexp, "i").test(pathname));
}

function request(
  path: string,
  { session, hint, dest, ref }: { session: boolean; hint: boolean; dest?: string; ref?: string },
) {
  const headers = new Headers();
  const cookies = [hint ? `${SIGNED_IN_HINT_COOKIE}=1` : null, ref ? `${SIGNUP_REF_COOKIE}=${ref}` : null];
  if (cookies.some(Boolean)) headers.set("cookie", cookies.filter(Boolean).join("; "));
  if (dest) headers.set("sec-fetch-dest", dest);
  const req = new NextRequest(new URL(path, "https://caesura.test"), { headers });
  const auth: Session | null = session ? { user: { id: "u1" }, expires: "2099-01-01T00:00:00.000Z" } : null;
  return Object.assign(req, { auth });
}

function hintSetCookie(res: Response): string | undefined {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${SIGNED_IN_HINT_COOKIE}=`));
}

function refSetCookie(res: Response): string | undefined {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${SIGNUP_REF_COOKIE}=`));
}

// PR 794: maintenance mode needs the proxy in front of every path, and the
// proxy's other branches must not notice while it is off.
describe("maintenance mode", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("answers a page with the 503 notice, before auth()", async () => {
    vi.stubEnv("MAINTENANCE_MODE", "true");
    authCalls.count = 0;
    const res = handle(request("/trips/x", { session: true, hint: true }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("600");
    expect(await res.text()).toContain("We're moving to a new home.");
    expect(authCalls.count).toBe(0);
  });

  it("answers an unguarded page, and a discovery document in JSON", async () => {
    vi.stubEnv("MAINTENANCE_MODE", "true");
    expect(handle(request("/", { session: false, hint: false })).status).toBe(503);
    const doc = handle(request("/.well-known/oauth-authorization-server", { session: false, hint: false }));
    expect(doc.status).toBe(503);
    expect(await doc.json()).toEqual({ error: "maintenance" });
  });

  // Behind the notice, a worker that must be turned off could not be replaced.
  it("lets the service worker's file through, so its off switch still works", () => {
    vi.stubEnv("MAINTENANCE_MODE", "true");
    const res = handle(request("/sw.js", { session: false, hint: false }));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  // The failure D9 exists to prevent: with this entry gone, `/` and `/signin`
  // keep running through the cutover and the notice shows on eight routes only.
  // `/api` is deliberately outside it (see `proxy.ts`), as is `/_next`.
  it("matches every page and discovery path by a catch-all entry, and never /api or /_next", () => {
    const catchAll = config.matcher.filter((entry) => typeof entry !== "string" && entry.has === undefined);
    for (const page of ["/", "/signin", "/.well-known/oauth-authorization-server", "/oauth/authorize"]) {
      expect(nextMatches(catchAll, page)).toBe(true);
    }
    for (const other of ["/api/v1/trips", "/api/mcp", "/api/health", "/_next/static/chunk.js", "/_next/image"]) {
      expect(nextMatches(catchAll, other)).toBe(false);
    }
  });

  // The matcher now reaches every path, so a path it never matched before has
  // to come out as it did then: no auth(), no cookie, not even a ref's.
  it("passes a path the matcher never reached through untouched while off", () => {
    authCalls.count = 0;
    for (const path of ["/signin", "/admin.php", "/account.json", "/trips.bak", "/robots.txt"]) {
      const res = handle(request(path, { session: false, hint: false }));
      expect(res.headers.get("x-middleware-next")).toBe("1");
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(authCalls.count).toBe(0);
  });
});

// ADR-078: `/` is static, so it leaves the matcher, and of the hint the
// landing reads, the proxy only ever takes it away.
describe("proxy", () => {
  it("matches Home at /home, and no longer matches /", () => {
    expect(config.matcher).toContain("/home");
    expect(config.matcher).not.toContain("/");
  });

  // ADR-078: the app shell is the hint's only setter. A set here needed a
  // page load told apart from the client router's prefetch, and a prefetch
  // answered after sign-out's clear put the hint back (proxy.ts says when).
  it.each([undefined, "document", "empty"])(
    "never sets the hint on a signed-in matched request (Sec-Fetch-Dest %s)",
    (dest) => {
      const res = handle(request("/home", { session: true, hint: false, dest }));
      expect(res.headers.get("location")).toBeNull();
      expect(hintSetCookie(res)).toBeUndefined();
    },
  );

  // M70: the service worker keeps this page to open the app with no signal, so it must
  // be the page itself for anyone, never a redirect to sign in.
  it("serves the saved trip's page to a signed-out browser, without asking who they are", () => {
    authCalls.count = 0;
    const res = handle(request("/offline-trip", { session: false, hint: false }));
    expect(res.headers.get("location")).toBeNull();
    expect(res.status).toBe(200);
    expect(authCalls.count).toBe(0);
  });

  it("leaves a signed-in browser's hint alone", () => {
    const res = handle(request("/trips/t1", { session: true, hint: true, dest: "document" }));
    expect(hintSetCookie(res)).toBeUndefined();
  });

  it("sends a signed-out /home to sign in and clears a stale hint", () => {
    const res = handle(request("/home", { session: false, hint: true }));
    expect(res.headers.get("location")).toBe("https://caesura.test/signin?callbackUrl=%2Fhome");
    expect(hintSetCookie(res)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
  });

  // KI-2026-10-11-b: `/plans` was outside the matcher, so a signed-out visitor
  // was served the page, whose plan read answered 401, and saw "Your plan
  // could not be loaded just now".
  it("matches /plans and sends a signed-out one to sign in, query and all", () => {
    const paths = config.matcher.filter((entry) => typeof entry === "string");
    expect(nextMatches(paths, "/plans")).toBe(true);
    const res = handle(request("/plans?checkout=cs_test_1", { session: false, hint: false }));
    expect(res.headers.get("location")).toBe(
      "https://caesura.test/signin?callbackUrl=%2Fplans%3Fcheckout%3Dcs_test_1",
    );
  });

  // Found beside KI-2026-10-11-b: `/account`, the other `(app)` route, was
  // outside the matcher too, so a stranger was served the account shell.
  it("matches /account and sends a signed-out one to sign in, tab and all", () => {
    const paths = config.matcher.filter((entry) => typeof entry === "string");
    expect(nextMatches(paths, "/account")).toBe(true);
    const res = handle(request("/account?tab=billing", { session: false, hint: false }));
    expect(res.headers.get("location")).toBe("https://caesura.test/signin?callbackUrl=%2Faccount%3Ftab%3Dbilling");
  });

  // `/admin` is 404 for anyone who is not an operator, signed out included
  // (`requireAdmin.ts`); a sign-in redirect would confirm the console exists.
  it("answers a signed-out /admin with a 404, not a sign-in redirect", () => {
    const res = handle(request("/admin", { session: false, hint: false }));
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
  });

  // `servedForApp` is not told its URL, and sends a cookie the server refuses
  // back to the page it asked for; the proxy is what tells it.
  it("hands the page being read to the server on a signed-in request", () => {
    const res = handle(request("/plans?checkout=cs_test_1", { session: true, hint: false }));
    expect(res.headers.get("x-middleware-request-x-tc-path")).toBe("/plans?checkout=cs_test_1");
  });

  it("serves a signed-in /plans as it is", () => {
    const res = handle(request("/plans", { session: true, hint: true }));
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("leaves a signed-out visitor with no hint without one", () => {
    const res = handle(request("/trips/t1", { session: false, hint: false }));
    expect(hintSetCookie(res)).toBeUndefined();
  });

  // The library is matched to pick its copy (ADR-077), never to send anyone
  // to sign in; a signed-out request sheds the hint there as everywhere else.
  it("serves a signed-out reader the library's cached copy, and sheds a stale hint", () => {
    const res = handle(request("/playbooks/board", { session: false, hint: true }));
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toBe("https://caesura.test/playbooks/cached/board");
    expect(hintSetCookie(res)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
  });

  // 2026-11-17. Auth.js mints a CSRF token and a callback URL on every request
  // it wraps, and a response that sets a cookie is one no CDN keeps, so the
  // cached copy was cached by nothing in front of the server.
  describe("Auth.js's sign-in cookies", () => {
    const MINTED = [
      "__Host-authjs.csrf-token=abc%7Cdef; Path=/; HttpOnly; Secure; SameSite=Lax",
      "__Secure-authjs.callback-url=https%3A%2F%2Fcaesura.test; Path=/; HttpOnly; Secure; SameSite=Lax",
    ];
    const authFlow = (res: Response) => res.headers.getSetCookie().filter((line) => line.includes("authjs."));

    it("are taken off the signed-out cached copy, so a CDN can keep the page", () => {
      authCalls.sessionCookies = MINTED;
      try {
        const res = handle(request("/playbooks/board", { session: false, hint: false }));
        expect(res.headers.get("x-middleware-rewrite")).toBe("https://caesura.test/playbooks/cached/board");
        expect(res.headers.getSetCookie()).toEqual([]);
      } finally {
        authCalls.sessionCookies = [];
      }
    });

    it("leave the cached copy's other cookies, such as a shed hint", () => {
      authCalls.sessionCookies = MINTED;
      try {
        const res = handle(request("/playbooks", { session: false, hint: true }));
        expect(authFlow(res)).toEqual([]);
        expect(hintSetCookie(res)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
      } finally {
        authCalls.sessionCookies = [];
      }
    });

    it.each([
      ["the live copy", "/playbooks", true],
      ["a page that sends a signed-out reader to sign in", "/home", false],
    ])("stay on %s", (_name, path, session) => {
      authCalls.sessionCookies = MINTED;
      try {
        expect(authFlow(handle(request(path, { session, hint: false })))).toEqual(MINTED);
      } finally {
        authCalls.sessionCookies = [];
      }
    });
  });

  // The copies' own URLs are internal. Rewritten again they were an endless
  // supply of `/playbooks/cached/cached/…` 404s; unrewritten they would serve
  // the page a second time, as a duplicate. Both readers get the same answer.
  it.each([
    [false, "/playbooks/cached"],
    [true, "/playbooks/live/day/a-b"],
    [false, "/playbooks/cached/cached/cached"],
  ])("answers 404 for the internal path (signed in: %s) %s, rewriting nothing", (session, path) => {
    const res = handle(request(path, { session, hint: false }));
    expect(res.status).toBe(404);
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
  });

  // The live copy renders the app shell, which sets the hint; this does not.
  it("serves a signed-in reader the library's live copy, without setting the hint", () => {
    expect(config.matcher).toContain("/playbooks/:path*");
    const res = handle(request("/playbooks", { session: true, hint: false, dest: "document" }));
    expect(res.headers.get("x-middleware-rewrite")).toBe("https://caesura.test/playbooks/live");
    expect(hintSetCookie(res)).toBeUndefined();
  });

  // 2026-11-09, on the Coolify box: with `AUTH_URL` set, Auth.js hands the
  // handler the request on that origin, and a rewrite built from it named
  // another host, which Next proxies out instead of serving. Every library page
  // answered "Internal Server Error". A redirect may use that origin; a rewrite
  // must stay on the one the server was asked on.
  describe("with AUTH_URL on another origin than the server's own", () => {
    function onServer(path: string, session: boolean) {
      const req = new NextRequest(new URL(path, "http://0.0.0.0:3000"));
      return Object.assign(req, { auth: session ? { user: { id: "u1" }, expires: "2099-01-01T00:00:00.000Z" } : null });
    }
    function withAuthUrl(run: () => Response): Response {
      authCalls.envOrigin = "https://caesura.today";
      try {
        return run();
      } finally {
        authCalls.envOrigin = null;
      }
    }

    it.each([
      [false, "/playbooks/country/peru", "http://0.0.0.0:3000/playbooks/cached/country/peru"],
      [true, "/playbooks/country/peru", "http://0.0.0.0:3000/playbooks/live/country/peru"],
      [false, "/playbooks?sort=new", "http://0.0.0.0:3000/playbooks/live?sort=new"],
    ])("rewrites the library on the server's own origin (signed in %s, %s)", (session, path, rewrite) => {
      const res = withAuthUrl(() => handle(onServer(path, session)));
      expect(res.headers.get("x-middleware-rewrite")).toBe(rewrite);
    });

    it("still sends a signed-out /home to sign in", () => {
      const res = withAuthUrl(() => handle(onServer("/home", false)));
      expect(res.headers.get("location")).toBe("https://caesura.today/signin?callbackUrl=%2Fhome");
    });
  });

  // ADR-079: a launch link's `?ref=` is banked for signup, first touch only.
  describe("a ?ref= link", () => {
    it("is matched on any page by a query condition, never under /api or /_next", () => {
      const refEntry = config.matcher.filter((entry) => typeof entry !== "string" && entry.has !== undefined);
      expect(refEntry).toEqual([expect.objectContaining({ has: [{ type: "query", key: "ref" }] })]);
      expect(config.matcher).not.toContain("/");
      for (const page of ["/", "/signin", "/places/kyoto"]) expect(nextMatches(refEntry, page)).toBe(true);
      for (const other of ["/api/trips", "/_next/static/chunk.js"]) expect(nextMatches(refEntry, other)).toBe(false);
    });

    it("banks the channel on the landing, without auth() or a rewrite, on a response no CDN keeps", () => {
      authCalls.count = 0;
      const res = handle(request("/?ref=ShowHN", { session: false, hint: false }));
      expect(authCalls.count).toBe(0);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
      const cookie = refSetCookie(res);
      expect(cookie).toMatch(/^caesura_ref=showhn;/);
      expect(cookie).toMatch(/Max-Age=2592000/);
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=lax/i);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    });

    // The ref branch skips `auth()`, so a path-matched route must never be
    // mistaken for a ref-only one, with or without a ref.
    it.each(["/home", "/trips/t1", "/invite/tok", "/playbooks", "/home?ref=showhn"])(
      "still sends %s through auth()",
      (path) => {
        authCalls.count = 0;
        handle(request(path, { session: false, hint: false }));
        expect(authCalls.count).toBe(1);
      },
    );

    // Next lets a path entry in by any case and in its transport forms, so
    // the ref branch must not read those as unguarded.
    it.each(["/Trips/x?ref=a", "/HOME?ref=a", "/home.segments/_tree.segment.rsc?ref=a"])(
      "still sends %s, which a path entry matches, through auth()",
      (path) => {
        const { pathname } = new URL(path, "https://caesura.test");
        expect(nextMatches(config.matcher.filter((entry) => typeof entry === "string"), pathname)).toBe(true);
        authCalls.count = 0;
        handle(request(path, { session: false, hint: false }));
        expect(authCalls.count).toBe(1);
      },
    );

    // M58: a public notebook is read by people with no account, so matching it
    // would bounce every recipient to /signin (the `/s/` reasoning). Even with
    // a `?ref=` it banks the channel and asks nobody who they are.
    it.each(["/n/tok", "/n/tok.segments/_tree.segment.rsc"])("never matches %s on a path entry", (pathname) => {
      expect(nextMatches(config.matcher.filter((entry) => typeof entry === "string"), pathname)).toBe(false);
    });

    it("lets a public notebook through without auth(), ref or not", () => {
      authCalls.count = 0;
      handle(request("/n/tok?ref=showhn", { session: false, hint: false }));
      expect(authCalls.count).toBe(0);
    });

    it("answers a path that only shares a guarded prefix without auth()", () => {
      authCalls.count = 0;
      handle(request("/homeless?ref=a", { session: false, hint: false }));
      expect(authCalls.count).toBe(0);
    });

    it("keeps the first channel: a later ref does not overwrite it", () => {
      const res = handle(request("/?ref=other", { session: false, hint: false, ref: "showhn" }));
      expect(refSetCookie(res)).toBeUndefined();
    });

    it("drops a ref that is not a channel label", () => {
      const res = handle(request("/?ref=%3Cscript%3E", { session: false, hint: false }));
      expect(refSetCookie(res)).toBeUndefined();
    });

    // A launch link can open a playbook, which is matched for its own reason.
    // No playbook page reads `ref`, so it still gets the cached copy.
    it("banks it beside a guarded route's own answer", () => {
      const res = handle(request("/playbooks/board?ref=showhn", { session: false, hint: false }));
      expect(res.headers.get("x-middleware-rewrite")).toBe("https://caesura.test/playbooks/cached/board?ref=showhn");
      expect(refSetCookie(res)).toMatch(/^caesura_ref=showhn;/);
    });
  });
});
