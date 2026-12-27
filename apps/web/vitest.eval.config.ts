import { defineConfig } from "vitest/config";
import { existsSync, globSync, readFileSync } from "node:fs";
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
// The bake-off's OpenRouter key, kept apart from the app's `OPENROUTER_API_KEY`
// for the same reason (M68 part 12): the app's own key is what production holds,
// and a bake-off's spend must not land on it.
const openrouterEvalKey = process.env.OPENROUTER_EVAL_KEY ?? "";
// Every positional filter must name the recall eval: vitest ORs filters, so
// `eval -- live planRetrieval.recall` would otherwise slip past without a key.
// These flags are skipped with their values, which are not filters.
const VALUED = ["-c", "--config", "--exclude", "-t", "--testNamePattern", "--reporter"];
const filters = process.argv.slice(2).filter((arg, i, all) => {
  if (arg.startsWith("-") || arg === "run" || arg === "list") return false;
  return !VALUED.includes(all[i - 1] ?? "");
});
const recallOnly = filters.length > 0 && filters.every((arg) => arg.includes("planRetrieval.recall"));
// The live set alone unless a file is named: the two retrieval gates refuse to run
// without their own confirmation, which failed every run that never asked for them
// (KI-2026-12-13-f). Chosen here, not left to vitest: it takes what follows `--`,
// as in `pnpm --filter web eval -- live.eval`, for no filter at all.
const named = filters.length > 0 ? filters : ["src/server/ai/eval/live.eval.ts"];
const evalFiles = globSync("src/**/*.eval.ts", { cwd: __dirname }).filter((file) =>
  named.some((filter) => path.resolve(__dirname, file).includes(filter.replace(/^\.\//, ""))),
);
if (evalFiles.length === 0) throw new Error(`No eval file matches ${named.join(", ")}.`);
if (process.env.EVAL_BAKEOFF === "1" && !openrouterEvalKey) {
  throw new Error("OPENROUTER_EVAL_KEY is not set. The bake-off spends on OpenRouter and uses its own key, never the app's.");
}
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
  // `server-only` is a Next build marker, not an installed package; see serverOnlyStub.ts.
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "server-only": path.resolve(__dirname, "src/test-support/serverOnlyStub.ts"),
    },
  },
  test: {
    include: evalFiles,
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
      // Only the bake-off's candidates are served through OpenRouter (M68), and on
      // its own key; empty otherwise, for the same reason as above.
      OPENROUTER_API_KEY: openrouterEvalKey,
      // Blank, so `.env.local` or the shell cannot add models to a tier's fallback
      // chain: it ends on the tier's Anthropic model, and the bake-off empties it.
      AI_FALLBACK_CHEAP: "",
      AI_FALLBACK_MID: "",
      AI_FALLBACK_STRONG: "",
      AI_MODEL_CHEAP: modelFor("cheap"),
      AI_MODEL_MID: modelFor("mid"),
      AI_MODEL_STRONG: modelFor("strong"),
      AI_CLASSIFIER_MODEL: modelFor("classifier"),
      API_TOKEN_PEPPER: process.env.API_TOKEN_PEPPER || "eval-pepper-not-a-real-key-but-32-bytes-long",
      CACHE_DRIVER: "off",
    },
  },
});
