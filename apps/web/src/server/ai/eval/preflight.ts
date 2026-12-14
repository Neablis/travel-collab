// **The bake-off's preflight** (M68 part 12 follow-up, 2026-12-13). Mitchell paid
// for a run to learn that its calls could not be made. This asks OpenRouter four
// FREE questions before any turn is sent, with a fetch the caller hands in so a
// test answers from canned JSON and nothing here can reach the network on its own:
//
//   GET /api/v1/auth/key                  the key works; its limit and what is left
//   GET /api/v1/models                    each candidate exists and lists tools + tool_choice
//   GET /api/v1/models/user               this account can see it
//   GET /api/v1/models/{author}/{slug}/endpoints
//                                         a healthy endpoint (status 0) that supports tools
//
// A candidate that fails a question is dropped, with the reason, and costs no
// turn. A key that is refused, a key with less left than the run's cap, or a run
// with no candidate left, throws before a cent is spent. What a free check CANNOT see: routing. minimax/minimax-m4 is
// listed, visible to the account and has an endpoint, and a billed call still
// failed with "No eligible endpoint remains ... outside provisional providers".
// Only a billed call proves routing, and the report says so.
import { z } from "zod";

/** The part of `fetch` the preflight uses: a GET with headers, answered with a status and JSON. */
export type PreflightFetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** A candidate the preflight removed from the run, and why. */
export interface PreflightDropped {
  tier: string;
  model: string;
  reason: string;
}

/** What the preflight found: the key's headroom, who is left per tier, who was dropped, and lines for the log. */
export interface PreflightReport {
  /** The key's spending limit in dollars; null when it has none. */
  limit: number | null;
  /** What is left of it in dollars; null when the key has no limit. */
  remaining: number | null;
  /** The candidates that passed, per tier, in the order given; a tier with none is an empty list. */
  survivors: Record<string, string[]>;
  dropped: PreflightDropped[];
  lines: string[];
}

const BASE = "https://openrouter.ai/api/v1";
const REQUIRED_PARAMETERS = ["tools", "tool_choice"] as const;

const AuthKey = z.object({ data: z.object({ limit: z.number().nullish(), limit_remaining: z.number().nullish() }) });
// A null or missing supported_parameters reads as none: that model then lacks tools and is dropped on its own,
// where one null in a catalogue of hundreds used to refuse the whole run (PR 868 review).
const Parameters = z
  .array(z.string())
  .nullish()
  .transform((list) => list ?? []);
const Models = z.object({ data: z.array(z.object({ id: z.string(), supported_parameters: Parameters })) });
const UserModels = z.object({ data: z.array(z.object({ id: z.string() })) });
const Endpoints = z.object({ data: z.object({ endpoints: z.array(z.object({ status: z.number().nullish(), supported_parameters: Parameters })) }) });

/** A refusal before anything was spent; the message always ends "Nothing was sent." */
export class PreflightError extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Asks OpenRouter's free endpoints about every candidate in `candidates` (tier
 * to model ids). Resolves with who survived; throws a `PreflightError` when
 * the key is refused or has less left than `budgetUsd`, a list endpoint cannot be read, no candidate survives, or
 * a tier that had candidates loses every one of them (unless `allowEmptyTier`):
 * the run would pay for that tier's baseline turns and learn nothing of it.
 */
export async function preflightCandidates(input: {
  fetch: PreflightFetch;
  apiKey: string;
  candidates: Record<string, string[]>;
  /** Let the run go on when a tier that had candidates lost all of them (`EVAL_ALLOW_EMPTY_TIER=1`); that tier then gets no table. Default: refuse. */
  allowEmptyTier?: boolean;
  /**
   * The run's cap in dollars (`EVAL_MAX_USD`). A key with less than this left is refused: the run could stop part-way on OpenRouter's limit, with turns already paid for.
   * Conservative: the cap also covers the baseline's and the classifier's turns, which are not billed to this key, so a key that would just have been enough can be refused.
   */
  budgetUsd?: number;
}): Promise<PreflightReport> {
  const headers = { Authorization: `Bearer ${input.apiKey}` };
  const get = async (path: string): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const response = await input.fetch(`${BASE}${path}`, { headers });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // A body that is not JSON is read as no body: the status is what is judged.
    }
    return { status: response.status, ok: response.ok, body };
  };
  const refuse = (what: string): never => {
    throw new PreflightError(`${what} Nothing was sent.`);
  };
  const listed = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
    const response = await get(path).catch((error: unknown) => refuse(`GET ${path} failed: ${messageOf(error)}.`));
    if (!response.ok) refuse(`GET ${path} answered HTTP ${response.status}, so the candidates cannot be checked.`);
    const parsed = schema.safeParse(response.body);
    if (!parsed.success) return refuse(`GET ${path} answered in a shape the preflight does not know.`);
    return parsed.data;
  };

  // 1. The key. A refused key ends the run before it looks at a model.
  const auth = await get("/auth/key").catch((error: unknown) => refuse(`GET /auth/key failed: ${messageOf(error)}.`));
  if (auth.status === 401 || auth.status === 403) refuse(`OpenRouter refused the key (HTTP ${auth.status}): check OPENROUTER_EVAL_KEY.`);
  if (!auth.ok) refuse(`GET /auth/key answered HTTP ${auth.status}.`);
  const key = AuthKey.safeParse(auth.body);
  if (!key.success) return refuse("GET /auth/key answered in a shape the preflight does not know.");
  const limit = key.data.data.limit ?? null;
  const remaining = key.data.data.limit_remaining ?? null;
  const budget = input.budgetUsd;
  // Printed and never compared, the remaining figure let a run start on a key that could run dry mid-table (PR 868 review).
  if (remaining !== null && budget !== undefined && remaining < budget) {
    refuse(
      `The OpenRouter key has $${remaining} left of its limit, under this run's cap of $${budget} (EVAL_MAX_USD), so the run could stop part-way with turns already paid for. Raise the key's limit, or lower EVAL_MAX_USD to at most ${remaining} (the cap also counts spend not billed to this key, so this errs on the safe side).`,
    );
  }
  const headroom = remaining === null || budget === undefined ? "" : `, covering the run's $${budget} cap`;
  const lines = [`preflight: OpenRouter key accepted; limit ${limit === null ? "none" : `$${limit}`}, ${remaining === null ? "no key limit (the account's credit balance is not checked)" : `$${remaining} remaining`}${headroom}`];

  const catalogue = new Map((await listed("/models", Models)).data.map((entry) => [entry.id, entry.supported_parameters]));
  const visible = new Set((await listed("/models/user", UserModels)).data.map((entry) => entry.id));

  /** The first reason a candidate cannot run, or null when every free check passes. */
  const whyNot = async (model: string): Promise<string | null> => {
    const parameters = catalogue.get(model);
    if (parameters === undefined) return "not in OpenRouter's /models list";
    const missing = REQUIRED_PARAMETERS.filter((name) => !parameters.includes(name));
    if (missing.length > 0) return `/models says it does not support: ${missing.join(", ")}`;
    if (!visible.has(model)) return "not visible to this account (absent from /models/user)";
    const [author, ...slug] = model.split("/");
    const path = `/models/${encodeURIComponent(author ?? "")}/${slug.map(encodeURIComponent).join("/")}/endpoints`;
    let response;
    try {
      response = await get(path);
    } catch (error) {
      return `the endpoints request failed: ${messageOf(error)}`;
    }
    if (!response.ok) return `the endpoints request answered HTTP ${response.status}`;
    const parsed = Endpoints.safeParse(response.body);
    if (!parsed.success) return "the endpoints answer was in a shape the preflight does not know";
    const endpoints = parsed.data.data.endpoints;
    if (endpoints.length === 0) return "no endpoints listed";
    const healthy = endpoints.filter((endpoint) => endpoint.status === 0);
    if (!healthy.some((endpoint) => endpoint.supported_parameters.includes("tools"))) {
      return `no endpoint with status 0 supports tools (${healthy.length} of ${endpoints.length} are status 0)`;
    }
    return null;
  };

  const survivors: Record<string, string[]> = {};
  const dropped: PreflightDropped[] = [];
  for (const [tier, models] of Object.entries(input.candidates)) {
    const kept: string[] = [];
    survivors[tier] = kept;
    for (const model of models) {
      const reason = await whyNot(model);
      if (reason === null) {
        kept.push(model);
        lines.push(`  preflight ok: ${model} (${tier})`);
      } else {
        dropped.push({ tier, model, reason });
        lines.push(`  preflight DROPPED: ${model} (${tier}): ${reason}`);
      }
    }
  }

  if (Object.values(survivors).every((kept) => kept.length === 0)) {
    refuse(`No candidate passed the preflight: ${dropped.map((entry) => `${entry.model}: ${entry.reason}`).join("; ") || "none were named"}.`);
  }
  const emptied = Object.entries(input.candidates).filter(([tier, models]) => models.length > 0 && survivors[tier]?.length === 0);
  if (emptied.length > 0 && input.allowEmptyTier !== true) {
    const why = emptied.map(([tier]) => `${tier} tier (${dropped.filter((entry) => entry.tier === tier).map((entry) => `${entry.model}: ${entry.reason}`).join("; ")})`).join("; ");
    refuse(`Every candidate of the ${why} was dropped, so that tier's baseline turns would be paid for and its table would have no candidate to rank. Fix the candidates, or set EVAL_ALLOW_EMPTY_TIER=1 to run the other tiers without it.`);
  }
  for (const [tier] of emptied) lines.push(`  preflight: no ${tier} candidate survived; EVAL_ALLOW_EMPTY_TIER=1 lets the run go on without a ${tier} table`);
  lines.push(
    '  preflight cannot see routing: only a billed call proves routing (minimax/minimax-m4 passed these checks on 2026-12-13 and still failed with "No eligible endpoint remains")',
  );
  return { limit, remaining, survivors, dropped, lines };
}
