import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { db } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { upsertUser } from "@/server/users";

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

vi.mock("@/server/auth", () => ({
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
