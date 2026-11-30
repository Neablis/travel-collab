import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { querySearchAnalytics, SITE_URL } from "./client";

// If the assertion were signed wrongly, Google would refuse it and the whole
// section would read "unavailable" with nothing local to blame. So the test
// verifies the signature with the public half, as Google does, and checks the
// query goes to the owned property with the token it was given.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const KEY = JSON.stringify({ client_email: "reader@example.iam.gserviceaccount.com", private_key: privateKey });

afterEach(() => vi.unstubAllEnvs());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("querySearchAnalytics", () => {
  it("exchanges an RS256 assertion for a token, then queries the domain property with it", async () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", KEY);
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return String(url).includes("oauth2")
        ? json({ access_token: "tok-1", expires_in: 3600 })
        : json({ rows: [{ keys: ["a"], clicks: 3, impressions: 9, ctr: 0.33, position: 4 }] });
    });

    const rows = await querySearchAnalytics(
      { startDate: "2026-01-01", endDate: "2026-01-28", dimensions: ["query"] },
      { fetch: fake as unknown as typeof fetch, now: () => Date.UTC(2026, 1, 1) },
    );

    expect(rows).toEqual([{ keys: ["a"], clicks: 3, impressions: 9, ctr: 0.33, position: 4 }]);
    const assertion = new URLSearchParams(String(calls[0]!.init.body)).get("assertion")!;
    const [header, claims, signature] = assertion.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({ alg: "RS256" });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({
      iss: "reader@example.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/webmasters.readonly",
    });
    const verified = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(createPublicKey(publicKey), Buffer.from(signature, "base64url"));
    expect(verified).toBe(true);
    expect(calls[1]!.url).toContain(encodeURIComponent(SITE_URL));
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok-1");
  });

  it("throws when the key is missing, for the report to read as unavailable", async () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", "");
    await expect(
      querySearchAnalytics({ startDate: "2026-01-01", endDate: "2026-01-02" }, { fetch: vi.fn() as unknown as typeof fetch }),
    ).rejects.toThrow(/GSC_SERVICE_ACCOUNT_JSON is not set/);
  });

  // Five queries run at once per report; each used to find the token cache empty
  // and exchange its own. `now` is past the first test's token, so the cache starts cold.
  it("makes one token exchange for queries that start together, and bounds every call", async () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", KEY);
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return String(url).includes("oauth2") ? json({ access_token: "tok-2", expires_in: 3600 }) : json({ rows: [] });
    });
    const deps = { fetch: fake as unknown as typeof fetch, now: () => Date.UTC(2027, 1, 1) };

    await Promise.all(
      Array.from({ length: 5 }, () => querySearchAnalytics({ startDate: "2026-01-01", endDate: "2026-01-28" }, deps)),
    );

    expect(calls.filter((call) => call.url.includes("oauth2"))).toHaveLength(1);
    expect(calls).toHaveLength(6);
    // A hung Google must not hold the console's page: every call carries a timeout.
    expect(calls.every((call) => call.init.signal instanceof AbortSignal)).toBe(true);
  });

  it("never quotes the key's text in the error for one that is not JSON", async () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", '{"private_key":"SECRET-KEY-TEXT');
    const failure = querySearchAnalytics(
      { startDate: "2026-01-01", endDate: "2026-01-02" },
      { fetch: vi.fn() as unknown as typeof fetch, now: () => Date.UTC(2028, 1, 1) },
    );
    await expect(failure).rejects.toThrow(/not valid JSON/);
    await expect(failure).rejects.not.toThrow(/SECRET-KEY-TEXT/);
  });
});
