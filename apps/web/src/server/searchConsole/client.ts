import { createSign } from "node:crypto";
import { serverConfig } from "@/server/platform/config";

// **Search Console's `searchanalytics.query`, on a service account** (M65
// decision 16). The account is a restricted (read-only) user on the property;
// its key is `GSC_SERVICE_ACCOUNT_JSON`. The JWT bearer grant is a signed
// assertion exchanged for a token, which is what a Google SDK does with a
// service account, in thirty lines of `node:crypto`: an SDK's weight is not
// worth it for one endpoint.
//
// Server-only, and it **throws** on any failure (a missing key, a refused
// grant, a non-2xx): `report.ts` is where an error becomes *Search Console
// unavailable*, so this stays honest about what went wrong.

/** The property the app owns: a domain property, covering every host and scheme. */
export const SITE_URL = "sc-domain:caesura.today";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const QUERY_URL = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE_URL)}/searchAnalytics/query`;
/** A Google call is bounded: a hung one must not hold the console's page. */
export const GOOGLE_TIMEOUT_MS = 10_000;

export type SearchAnalyticsRequest = {
  /** `YYYY-MM-DD`, inclusive. */
  startDate: string;
  endDate: string;
  dimensions?: ("date" | "query" | "page")[];
  rowLimit?: number;
};

export type SearchAnalyticsRow = {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

type ServiceAccount = { client_email: string; private_key: string };

type Deps = { fetch?: typeof fetch; now?: () => number };

function serviceAccount(): ServiceAccount {
  const raw = serverConfig.gscServiceAccountJson;
  if (raw === "") throw new Error("GSC_SERVICE_ACCOUNT_JSON is not set");
  let parsed: Partial<ServiceAccount>;
  try {
    parsed = JSON.parse(raw) as Partial<ServiceAccount>;
  } catch {
    // Not the parser's own message: it quotes the text around the fault, and this
    // text is a private key that `report.ts` writes to the log.
    throw new Error("GSC_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
  if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw new Error("GSC_SERVICE_ACCOUNT_JSON has no client_email and private_key");
  }
  return { client_email: parsed.client_email, private_key: parsed.private_key };
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** The signed assertion Google exchanges for a token: RS256 over header and claims. */
export function signAssertion(account: ServiceAccount, nowMs: number): string {
  const issued = Math.floor(nowMs / 1000);
  const claims = { iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: issued, exp: issued + 3600 };
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key);
  return `${unsigned}.${base64url(signature)}`;
}

// One token serves the section's several queries and the next report an hour
// on; per instance, and expendable like every cache here: losing it costs one
// more exchange. A report's queries start together, so the exchange in flight is
// kept too, or each of them would find the cache empty and make its own.
let token: { value: string; expiresAt: number } | null = null;
let exchanging: Promise<string> | null = null;

function accessToken(doFetch: typeof fetch, now: () => number): Promise<string> {
  if (token !== null && token.expiresAt > now()) return Promise.resolve(token.value);
  exchanging ??= exchange(doFetch, now).finally(() => {
    exchanging = null;
  });
  return exchanging;
}

async function exchange(doFetch: typeof fetch, now: () => number): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: signAssertion(serviceAccount(), now()),
  });
  const res = await doFetch(TOKEN_URL, { method: "POST", body, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Google token exchange answered ${res.status}`);
  const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof json.access_token !== "string") throw new Error("Google token exchange returned no access_token");
  const seconds = typeof json.expires_in === "number" ? json.expires_in : 3600;
  // A minute early, so a token never expires between being read and being used.
  token = { value: json.access_token, expiresAt: now() + (seconds - 60) * 1000 };
  return json.access_token;
}

/** The rows `searchanalytics.query` returns for `request`; none is an empty list. */
export async function querySearchAnalytics(
  request: SearchAnalyticsRequest,
  { fetch: doFetch = fetch, now = Date.now }: Deps = {},
): Promise<SearchAnalyticsRow[]> {
  const bearer = await accessToken(doFetch, now);
  const res = await doFetch(QUERY_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ ...request, rowLimit: request.rowLimit ?? 25 }),
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Search Console answered ${res.status}`);
  const json = (await res.json()) as { rows?: SearchAnalyticsRow[] };
  return json.rows ?? [];
}
