import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertUser } from "@/server/identity/users";
import { distinctIdFor } from "@/server/analytics/distinctId";

let currentUserId: string | null = null;
vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

import { GET } from "./route";

// The static pages read no session (ADR-078), so who a visitor is reaches the
// Umami script through this route, which only a signed-in browser calls. The
// raw account id never appears in its answer (ADR-094 decision 1).
describe("GET /api/analytics/identity", () => {
  const userId = `analytics-${randomUUID()}`;

  beforeEach(async () => {
    vi.stubEnv("UMAMI_ID_SECRET", "route-secret");
    await upsertUser({ id: userId, email: `${userId}@example.com`, name: "Route", image: null });
    currentUserId = userId;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    currentUserId = null;
  });

  it("answers a signed-in browser with its distinct id and the three identity properties, uncached", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["distinctId", "identity"]);
    expect(body.distinctId).toBe(distinctIdFor(userId));
    expect(Object.keys(body.identity).sort()).toEqual(["plan", "ref", "signup_week"]);
    expect(JSON.stringify(body)).not.toContain(userId);
  });

  it("answers 204 with nothing to a signed-out browser", async () => {
    currentUserId = null;
    const response = await GET();
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("");
  });

  it("answers 204 when there is no secret, so nobody is identified", async () => {
    vi.stubEnv("UMAMI_ID_SECRET", "");
    const response = await GET();
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("answers 204 for a session whose account row has gone", async () => {
    currentUserId = `analytics-${randomUUID()}`;
    const response = await GET();
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
