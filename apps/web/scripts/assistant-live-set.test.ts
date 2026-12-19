// The live set spends real model calls, so its one guard is that it refuses
// any deployment that does not itself report preview or local development.
// The first version decided from the hostname, and a production deployment's
// own hashed URL passed it (Copilot on #301).
import { describe, expect, it, vi } from "vitest";
import { argValue, headersFor, isFatalStatus, runnablePrompts, targetVerdict, transportVerdict } from "./assistant-live-set.mjs";

describe("the live set's target guard", () => {
  it("allows a deployment that reports preview or development", () => {
    expect(targetVerdict("preview", "pr-12.preview.caesura.today").ok).toBe(true);
    expect(targetVerdict("development", "localhost").ok).toBe(true);
  });

  it("refuses production, and anything it could not read", () => {
    expect(targetVerdict("production", "pr-12.preview.caesura.today").ok).toBe(false);
    expect(targetVerdict(undefined, "pr-12.preview.caesura.today").ok).toBe(false);
    expect(targetVerdict("staging", "pr-12.preview.caesura.today").ok).toBe(false);
  });

  // A deployment that hides APP_ENV reports null; that is only safe when
  // the target is this machine (review of #301).
  it("allows an unknown environment only on localhost", () => {
    expect(targetVerdict(null, "localhost").ok).toBe(true);
    expect(targetVerdict(null, "caesura.today").ok).toBe(false);
  });
});

// CodeRabbit on #301: the health request is the first to carry the cookie, so
// the transport is checked before it, not left to `targetVerdict` after it.
describe("the live set's transport guard", () => {
  it("allows HTTPS anywhere, and plain HTTP only to this machine", () => {
    expect(transportVerdict(new URL("https://pr-12.preview.caesura.today")).ok).toBe(true);
    expect(transportVerdict(new URL("http://localhost:3000")).ok).toBe(true);
    expect(transportVerdict(new URL("http://127.0.0.1:3000")).ok).toBe(true);
  });

  it("refuses plain HTTP to a remote host", () => {
    expect(transportVerdict(new URL("http://pr-12.preview.caesura.today")).ok).toBe(false);
  });
});

describe("the live set's arguments", () => {
  it("reads a flag's operand", () => {
    expect(argValue("--trip", ["node", "s", "u", "--trip", "t1"])).toBe("t1");
  });

  it("treats a flag followed by another flag, or by nothing, as missing", () => {
    expect(argValue("--trip", ["node", "s", "u", "--trip", "--confirm"])).toBeNull();
    expect(argValue("--trip", ["node", "s", "u", "--trip"])).toBeNull();
    expect(argValue("--trip", ["node", "s", "u"])).toBeNull();
  });
});

describe("the live set's stop condition", () => {
  it("stops on an auth or trip-access failure, and not on other statuses", () => {
    expect(isFatalStatus(401)).toBe(true);
    expect(isFatalStatus(403)).toBe(true);
    expect(isFatalStatus(200)).toBe(false);
    expect(isFatalStatus(500)).toBe(false);
  });
});

// Previews on the Coolify box are public and NOINDEX, so there is no gate to
// bypass; a leftover Vercel secret in the shell must not be sent to the host.
describe("the live set's request headers", () => {
  it("sends the cookie and no protection-bypass header, even with a Vercel secret in the environment", () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "leftover");
    const headers = headersFor("authjs.session-token=abc");
    vi.unstubAllEnvs();
    expect(headers.Cookie).toBe("authjs.session-token=abc");
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("x-vercel-protection-bypass");
  });
});

// Copilot on PR 882: this runner sends every prompt at trip scope, so a prompt
// written for a day's page would be paid for and test nothing it was written for.
describe("the live set's prompts this runner can send", () => {
  it("skips a prompt asked from a day's page, and says why", () => {
    const prompts = [
      { id: "q-length", text: "how long is this trip?" },
      { id: "e-dinners-from-day-page", text: "fit some dinners in", scope: { kind: "day", day: 2 } },
    ];
    const { run, skipped } = runnablePrompts(prompts);
    expect(run.map((prompt: { id: string }) => prompt.id)).toEqual(["q-length"]);
    expect(skipped).toEqual([{ id: "e-dinners-from-day-page", reason: "asked from day 2's page; this runner sends trip scope only (run it with live.eval)" }]);
  });
});
