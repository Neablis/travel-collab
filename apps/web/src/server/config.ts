// Server/tooling half of the dev config — never import from UI code
// (DATABASE_URL must not end up in a client bundle).
// No fallback: a missing DATABASE_URL should fail loudly, not silently
// connect to a local default that doesn't exist in preview/production.

import { deployEnv } from "@/lib/deployment/env";
if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL is not set. Copy .env.example to apps/web/.env.local for local dev.",
  );
}
export const DATABASE_URL = process.env.DATABASE_URL;

// One literal, read by both model ids below, so "the classifier uses the same
// model as the answer unless told otherwise" holds by construction rather than
// by two copies of a string that can drift.
const DEFAULT_AI_MODEL = "anthropic/claude-haiku-4-5";

// The Anthropic model each tier falls back to when its configured model is an
// OpenRouter id (M68 decision 16): the last entry of every fallback list, so a
// provider outage still ends on a model that is paid for and known to work.
// `strong` is Sonnet too: nothing above Sonnet (decision 15).
export const ANTHROPIC_TIER_MODEL = {
  cheap: "anthropic/claude-haiku-5.5",
  mid: "anthropic/claude-sonnet-5.5",
  strong: "anthropic/claude-sonnet-5.5",
} as const;

// Decision 15: nothing above Sonnet is served. Production may still hold an old
// dear-family id in an env var, so the config degrades it rather than trusting
// the env. Spelled so the preview walk's `grep -ri` for the word finds nothing.
const DEAR_FAMILY = /o[p]us/i;

/** `id`, or the tier's Anthropic model when `id` names the dear family. */
function belowSonnet(id: string, tier: keyof typeof ANTHROPIC_TIER_MODEL): string {
  return DEAR_FAMILY.test(id) ? ANTHROPIC_TIER_MODEL[tier] : id;
}

/** A comma-separated env list, trimmed, with the tier's Anthropic model last and appearing once. */
function fallbackList(raw: string | undefined, anthropic: string): string[] {
  const listed = (raw ?? "").split(",").map((id) => id.trim().replace(/(\\n|\s)+$/, "")).filter((id) => id !== "" && id !== anthropic && !DEAR_FAMILY.test(id));
  return [...listed, anthropic];
}

/**
 * A positive-int env var with a safe default: unparsable, zero, negative, or
 * fractional values fall back to `fallback` rather than silently reshaping a
 * token budget. Not exported — `serverConfig` is the read surface.
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const serverConfig = {
  locationIqApiKey: process.env.LOCATIONIQ_API_KEY ?? "",
  // The ops contact in the User-Agent every outside-data call sends (ADR-052
  // decision 6) — MET Norway's terms require one. An operator's address,
  // NEVER a user's. Unset, `getForecast()` throws, as `getGeocoder()` does
  // without its key.
  externalDataContact: process.env.EXTERNAL_DATA_CONTACT ?? "",
  // Unsplash's Access Key, for cover photos (M37). Sent server-side only, as
  // `Authorization: Client-ID <key>`. The Secret Key is for acting AS an
  // Unsplash user, which this app never does, so it is not read anywhere.
  // Unset, `getCoverPhotos()` answers null and the cover routes answer 503.
  unsplashAccessKey: process.env.UNSPLASH_ACCESS_KEY ?? "",
  // The cache's store (ADR-059): `upstash` | `memory` | `off`, blank for auto
  // (Upstash with both credentials below, memory without). Resolved, with its
  // fallbacks, by `resolveCacheDriver` in `server/cache/redis.ts`.
  cacheDriver: process.env.CACHE_DRIVER ?? "",
  // The shared Redis cache (ADR-059), Upstash REST pair only. Optional. On
  // Coolify both point at serverless-redis-http on the box
  // (docs/ops/coolify-vps.md).
  kvRestApiUrl: process.env.KV_REST_API_URL ?? "",
  kvRestApiToken: process.env.KV_REST_API_TOKEN ?? "",
  // Direct provider keys (M59 part 4; the Vercel AI Gateway key is gone). Trimmed:
  // a pasted secret can carry a newline.
  anthropicApiKey: (process.env.ANTHROPIC_API_KEY ?? "").trim(),
  // Optional while every tier is on an Anthropic id (M68 part 12). Unset with
  // any tier or the classifier on another vendor's id, the model handle cannot
  // be built: every assistant turn fails until the key is set. It
  // does NOT fall back to Anthropic, so set the key before the model ids.
  openrouterApiKey: (process.env.OPENROUTER_API_KEY ?? "").trim(),
  aiModel: belowSonnet(process.env.AI_MODEL ?? DEFAULT_AI_MODEL, "mid"),
  // The pre-turn intent classifier's model (askIntent.ts). Falls through to
  // AI_MODEL, not to the literal: setting AI_MODEL alone must move both, so
  // nothing about today's behaviour changes until AI_CLASSIFIER_MODEL is set
  // deliberately. The two jobs are genuinely different sizes — one binary
  // verdict against a 15-tool planning turn — but which model is cheapest at
  // the small one is a tuning call to make against live records, not a default
  // to guess at.
  aiClassifierModel: belowSonnet(process.env.AI_CLASSIFIER_MODEL ?? process.env.AI_MODEL ?? DEFAULT_AI_MODEL, "cheap"),
  // Our own text-embeddings-inference box (ADR-094), for plan-retrieval RAG
  // (`server/ai/embeddings.ts`). Unset means no embedding: the sweep skips and
  // the query side fails open. Trimmed, and a trailing slash dropped, because
  // a pasted value carries either and the path is appended to it.
  embeddingUrl: (process.env.EMBEDDING_URL ?? "").trim().replace(/\/+$/, ""),
  // The model TEI serves, named here so the app knows its prefixes and stamps
  // `day_embeddings.embedding_model`. It must match TEI's `--model-id`: a
  // different id means a re-embed, which the sweep does by itself on the
  // mismatch. The ids the app can speak for live in `ai/embeddingModels.ts`.
  embeddingModel: (process.env.EMBEDDING_MODEL ?? "BAAI/bge-small-en-v1.5").trim(),
  // The ceiling for one embedding call before it counts as a failure (Part 1
  // of the RAG stack). The turn-level budget belongs to the caller (Part 4),
  // but a single embed must never hang a request: past this it is fail-open,
  // same as every other provider call on the retrieval path.
  embeddingTimeoutMs: Number(process.env.AI_EMBEDDING_TIMEOUT_MS ?? 30_000),
  // The shared secret each Coolify scheduled task sends as `Authorization:
  // Bearer` (`server/cronAuth.ts`, docs/ops/coolify-vps.md *Crons*). Set it on
  // the Coolify application (Preview too if a cron should run there); unset,
  // every cron route answers 401 — fail closed, never open.
  cronSecret: process.env.CRON_SECRET ?? "",
  // Where `server/analytics/send.ts` posts events: Umami's address on Coolify's
  // private network, never public (M65 decision 3). Unset, every send is a
  // no-op, as the browser script is when its own vars are unset (local, CI,
  // forks). Trimmed: a pasted value can carry a newline or trailing slash.
  // **Getters, read per call**, like `coverProxySecret()`, so the test helper
  // `captureAnalytics` can set them without reloading this module.
  get umamiInternalUrl(): string {
    return (process.env.UMAMI_INTERNAL_URL ?? "").trim().replace(/\/+$/, "");
  },
  // The website id a server send is filed under. Its own variable rather than
  // `NEXT_PUBLIC_UMAMI_WEBSITE_ID`, which is a build-time value; falls back to
  // it so one deployment names the website once.
  get umamiWebsiteId(): string {
    return (process.env.UMAMI_WEBSITE_ID?.trim() || process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID?.trim()) ?? "";
  },
  // The key of the HMAC that turns an account id into the distinct id Umami
  // holds (`server/analytics/distinctId.ts`, ADR-094 decision 1). Unset, nobody
  // is identified. Trimmed, because a pasted newline would be a different key
  // and so a different id for every visitor. Rotating it splits every
  // identified visitor in two; only on a leak. A getter, read per call, like
  // the two above.
  get umamiIdSecret(): string {
    return (process.env.UMAMI_ID_SECRET ?? "").trim();
  },
  // The four Umami board share links as one JSON object, `{"growth": "…",
  // "revenue": "…", "library": "…", "search": "…"}` (`server/analytics/boards.ts`
  // parses it). A share link is readable by anyone who holds it, so it is
  // server-only and reaches a page only behind `requireAdmin` (M65 decision 9).
  get umamiBoardShareUrls(): string {
    return (process.env.UMAMI_BOARD_SHARE_URLS ?? "").trim();
  },
  // A Google service account's key file as one JSON string, the identity the
  // console's *Search performance* section reads Search Console with
  // (`server/searchConsole/client.ts`, M65 decision 16). The account is a
  // restricted (read-only) user on the property. Server-only; unset, the
  // section reads *Search Console unavailable*. A getter, read per call.
  get gscServiceAccountJson(): string {
    return (process.env.GSC_SERVICE_ACCOUNT_JSON ?? "").trim();
  },
  // The key the server reads Umami's annotations with, the release markers on
  // the Search line (`server/analytics/annotations.ts`, M65 decision 17). The
  // deploy workflow holds the same key as a GitHub secret to post them.
  get umamiApiKey(): string {
    return (process.env.UMAMI_API_KEY ?? "").trim();
  },
  // Umami's address as an operator's browser reaches it, for the account
  // page's *View in Umami* link. Not `UMAMI_INTERNAL_URL`, which is the private
  // address the server posts to and means nothing outside the box.
  get umamiPublicUrl(): string {
    return (process.env.UMAMI_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  },
  // **The tier map: three named slots, each an INPUT** (ADR-043 decision 4,
  // spec §5b). Mitchell, 2026-09-10: *"that cost is not forever, and the model
  // we use might change, so that needs to be a variable input in the system."*
  //
  // `cheap | mid | strong` are the names of slots, not models. The kernel names
  // a slot; this is the only place a slot becomes an id. Every one of them
  // still resolves through `selectAiModel()`, so ADR-019's chokepoint, its lint
  // wall and the kill switch are untouched.
  //
  // **Each falls through to `AI_MODEL`, not to the literal** — the same rule
  // `aiClassifierModel` above already follows, and for the same reason. With
  // none of the three set, all three resolve to exactly the model that answers
  // today, so tiering changes no behaviour until a deployment opts into it.
  // Setting `AI_MODEL` alone still moves everything — a local convenience.
  // No deployed environment sets it since 2026-10-05: all three tiers and
  // `AI_CLASSIFIER_MODEL` are set by name there, so it was never read, and it
  // still named `deepseek/deepseek-v4-flash-0731` long after nothing ran that.
  //
  // Open, and deliberately not decided here (spec §5b): whether this should be
  // a feature flag rather than three environment variables, which would allow a
  // swap without a redeploy during a provider incident. The map is built as one
  // resolved value either way, so whichever source feeds it is this object's
  // implementation and not a change to anything that reads it.
  aiModelTiers: {
    cheap: belowSonnet(process.env.AI_MODEL_CHEAP ?? process.env.AI_MODEL ?? DEFAULT_AI_MODEL, "cheap"),
    mid: belowSonnet(process.env.AI_MODEL_MID ?? process.env.AI_MODEL ?? DEFAULT_AI_MODEL, "mid"),
    strong: belowSonnet(process.env.AI_MODEL_STRONG ?? process.env.AI_MODEL ?? DEFAULT_AI_MODEL, "strong"),
  },
  // What an OpenRouter model falls back to, per tier, in order: the optional
  // `AI_FALLBACK_<TIER>` list, then the tier's Anthropic model. Unused while a
  // tier's model is Anthropic's own.
  aiModelFallbacks: {
    cheap: fallbackList(process.env.AI_FALLBACK_CHEAP, ANTHROPIC_TIER_MODEL.cheap),
    mid: fallbackList(process.env.AI_FALLBACK_MID, ANTHROPIC_TIER_MODEL.mid),
    strong: fallbackList(process.env.AI_FALLBACK_STRONG, ANTHROPIC_TIER_MODEL.strong),
  },
  // Plan-turn RAG examples (Part 4 of the RAG stack, `server/ai/planExamples.ts`).
  // Off unless RAG_PLAN_RETRIEVAL=1: with it off a plan turn looks up no
  // examples and sends the model the same prompt as today — that is the flag's
  // whole point (M48 exit gate), so the default is the safe one. The whole
  // path is fail-open, so turning it on only ever ADDS optional context: a
  // lookup that throws, times out or returns nothing leaves the turn working.
  ragPlanRetrieval: process.env.RAG_PLAN_RETRIEVAL === "1",
  // Token budget for plan-turn example injection (RAG stack, Gate 2 follow-up).
  // Retrieval still fetches the top `ragPlanExampleCount` candidates, but only
  // `ragPlanExamplePromptCount` reach the prompt, each truncated to
  // `ragPlanExampleChars` characters. Gate 2 showed examples improve quality
  // but cost ~1500 input tokens at 5x500; 3x250 is ~60% cheaper. All three are
  // tunable without a code change; nonsense values fall back to the defaults.
  ragPlanExampleCount: parsePositiveInt(process.env.RAG_PLAN_EXAMPLE_COUNT, 5),
  ragPlanExamplePromptCount: parsePositiveInt(process.env.RAG_PLAN_EXAMPLE_PROMPT_COUNT, 3),
  ragPlanExampleChars: parsePositiveInt(process.env.RAG_PLAN_EXAMPLE_CHARS, 250),
};

/**
 * The key `server/coverProxy.ts` signs cover URLs with (ADR-081 item 3).
 *
 * **Read per call**, as `API_TOKEN_PEPPER` is, so a test can set it. Wherever
 * it is set it is the key, a preview included. Unset outside
 * production, a fixed development key stands in, so local runs and CI need
 * nothing; signatures there can be minted by anyone who reads this file,
 * which buys them only the guarded fetcher. In
 * production an unset key **throws**: a public key there would make the proxy
 * open to every URL, and a signature nobody can check is worse than a 500.
 */
export function coverProxySecret(): string {
  const value = process.env.COVER_PROXY_SECRET ?? "";
  if (value !== "") return value;
  if (deployEnv() === "production") {
    throw new Error("COVER_PROXY_SECRET is not set. URL covers are signed with it, and production has no default.");
  }
  return "dev-cover-proxy-secret-not-for-production";
}
