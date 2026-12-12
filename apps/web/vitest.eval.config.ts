import { defineConfig } from "vitest/config";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// **The eval lane** (M33): the live set against a REAL model, through the real
// `/ask` pipeline, on a private Postgres. `pnpm --filter web eval`.
//
// It is not in CI and not in `pnpm check`: every turn is a paid model call.
// It refuses to start without `TRAVEL_COLLAB_EVAL_KEY`, an Anthropic key kept for
// evals so their spend never lands on production's key. The recall eval alone
// calls no chat model (its embeddings are our own TEI box, ADR-094), so a run
// naming only it needs no key.
const envLocalPath = path.resolve(__dirname, ".env.local");
if (existsSync(envLocalPath)) process.loadEnvFile(envLocalPath);

const evalKey = process.env.TRAVEL_COLLAB_EVAL_KEY ?? "";
// Every positional filter must name the recall eval: vitest ORs filters, so
// `eval -- live planRetrieval.recall` would otherwise slip past without a key.
// `-c <file>` and `--exclude <glob>` are skipped with their values, which are not filters.
const filters = process.argv.slice(2).filter((arg, i, all) => {
  if (arg.startsWith("-") || arg === "run") return false;
  return !["-c", "--config", "--exclude"].includes(all[i - 1] ?? "");
});
const recallOnly = filters.length > 0 && filters.every((arg) => arg.includes("planRetrieval.recall"));
if (!evalKey && !recallOnly) {
  throw new Error("TRAVEL_COLLAB_EVAL_KEY is not set. The eval calls a real model and uses its own Anthropic key.");
}

// Production's models, per tier, from `models.json` (read from what production
// actually ran). An `EVAL_MODEL_<TIER>` variable overrides one, which is how a
// candidate model is compared against production's.
type Tier = "cheap" | "mid" | "strong" | "classifier";
const models = JSON.parse(readFileSync(path.resolve(__dirname, "src/server/ai/eval/models.json"), "utf8")) as {
  tiers: Record<Tier, { model: string | null }>;
};
const UNCONFIGURED = "unconfigured/no-production-model-for-this-tier";
const modelFor = (tier: Tier): string =>
  process.env[`EVAL_MODEL_${tier.toUpperCase()}`] || models.tiers[tier].model || UNCONFIGURED;

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    include: ["src/**/*.eval.ts"],
    fileParallelism: false,
    setupFiles: ["./src/test-support/evalNetworkGuard.setup.ts"],
    // A whole-trip plan on the strong tier is allowed four minutes; the run
    // is sequential, so the file needs the sum.
    testTimeout: 300_000,
    hookTimeout: 120_000,
    reporters: ["default"],
    env: {
      AI_LIVE: "true",
      // Empty when unset, on purpose: it overrides `.env.local` and the shell, so
      // a run that got past the check above without a key fails at the gateway
      // instead of spending production's key.
      ANTHROPIC_API_KEY: evalKey,
      // Only the bake-off's candidates are served through OpenRouter (M68); empty otherwise, for the same reason.
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "",
      AI_MODEL_CHEAP: modelFor("cheap"),
      AI_MODEL_MID: modelFor("mid"),
      AI_MODEL_STRONG: modelFor("strong"),
      AI_CLASSIFIER_MODEL: modelFor("classifier"),
      API_TOKEN_PEPPER: process.env.API_TOKEN_PEPPER || "eval-pepper-not-a-real-key-but-32-bytes-long",
      CACHE_DRIVER: "off",
    },
  },
});
