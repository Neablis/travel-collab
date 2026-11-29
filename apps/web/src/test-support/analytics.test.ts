import { describe, expect, it } from "vitest";
import { captureAnalytics } from "./analytics";

// The helper's own promise: the stubs do not outlive the test that took them,
// even when that test never reaches a `restore()` of its own (a failing
// assertion skips the last line). Two tests in order, the second looking at
// what the first left behind.
describe("captureAnalytics", () => {
  const realFetch = globalThis.fetch;
  const before = process.env.UMAMI_INTERNAL_URL;

  it("replaces fetch and points Umami at a fake host while the test runs", () => {
    captureAnalytics();
    expect(globalThis.fetch).not.toBe(realFetch);
    expect(process.env.UMAMI_INTERNAL_URL).toBe("http://umami.test");
  });

  it("has put both back by the next test, with no restore() called", () => {
    expect(globalThis.fetch).toBe(realFetch);
    expect(process.env.UMAMI_INTERNAL_URL).toBe(before);
  });
});
