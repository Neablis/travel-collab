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
});
