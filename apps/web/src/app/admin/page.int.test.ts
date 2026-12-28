import { generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { upsertUser } from "@/server/identity/users";

// **The Analytics tab is the operator's alone** (M65 part 5, and the gate box
// *a non-admin reaches no admin route*). It carries Umami's share links, which
// anyone who holds one can open, so the proof is against the real gate and the
// real `users.is_admin`: `notFound()` for a signed-out caller and for a signed-in
// non-operator, and the tab, with the configured links, for an operator.
const RUN = randomUUID().slice(0, 8);
const OPERATOR = `an-operator-${RUN}`;
const MEMBER = `an-member-${RUN}`;
const SHARE = "https://stats.example.test/share/abc/growth";

let currentUserId: string | null = null;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
}));

// The integration lane has no React plugin, so `page.tsx`'s JSX compiles to the
// classic `React.createElement`; this is the one test that renders a page.
vi.stubGlobal("React", React);

const { default: AdminPage } = await import("./page");

const analytics = () => AdminPage({ searchParams: Promise.resolve({ tab: "analytics" }) });

async function seed() {
  for (const id of [OPERATOR, MEMBER]) {
    await upsertUser({ id, email: `${id}@example.test`, name: null, image: null });
  }
  await db.update(users).set({ isAdmin: true }).where(eq(users.id, OPERATOR));
}

describe("/admin?tab=analytics", () => {
  it("is a 404 for a signed-out caller and for a signed-in non-admin, and a page for an operator", async () => {
    await seed();
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", JSON.stringify({ growth: SHARE }));
    try {
      currentUserId = null;
      await expect(analytics()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);

      currentUserId = MEMBER;
      await expect(analytics()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);

      currentUserId = OPERATOR;
      const element = await analytics();
      // The share link reaches the tree only on this branch.
      expect(JSON.stringify(element)).toContain(SHARE);
    } finally {
      vi.unstubAllEnvs();
      currentUserId = null;
    }
  });
});

// **Search performance sits in that tab** (M65 part 6): Google is asked only after
// the gate, and when Google fails the section says so while the boards, in the
// same tab, still render. A real service-account-shaped key, so the failure is
// Google's answer and not a missing key.
describe("/admin?tab=analytics, Search performance", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  const realFetch = globalThis.fetch;
  afterEach(() => {
    vi.unstubAllEnvs();
    // Not `unstubAllGlobals`: that would drop the `React` stub above too.
    vi.stubGlobal("fetch", realFetch);
    vi.restoreAllMocks();
    currentUserId = null;
  });

  it("is a 404 to a non-admin without a call to Google", async () => {
    await seed();
    const google = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", google);
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", JSON.stringify({ client_email: "r@x.test", private_key: privateKey }));
    currentUserId = MEMBER;
    await expect(analytics()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
    expect(google).not.toHaveBeenCalled();
  });

  it("reads Search Console unavailable when Google errors, and the tab's boards still render", async () => {
    await seed();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", JSON.stringify({ growth: SHARE }));
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", JSON.stringify({ client_email: "r@x.test", private_key: privateKey }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    currentUserId = OPERATOR;
    const html = renderToStaticMarkup(await analytics());
    expect(html).toContain("Search Console unavailable");
    expect(html).toContain(SHARE);
  });
});
