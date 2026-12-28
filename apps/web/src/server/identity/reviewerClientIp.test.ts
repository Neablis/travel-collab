import { describe, expect, it } from "vitest";
import { reviewerClientIp, sanitizeReviewerIp } from "./reviewerClientIp";

// The audit row's source address. Only the last `X-Forwarded-For` hop is
// written by our own proxy; everything to its left is browser-supplied, so a
// spoofed chain must not let an attacker label the row with someone else's
// address (or with a megabyte of text).
describe("reviewerClientIp", () => {
  const headers = (forwarded?: string) =>
    new Headers(forwarded === undefined ? {} : { "x-forwarded-for": forwarded });

  it("takes the last hop, never a browser-supplied earlier one", () => {
    expect(reviewerClientIp(headers("198.51.100.9, 203.0.113.7"))).toBe("203.0.113.7");
    expect(reviewerClientIp(headers("203.0.113.7"))).toBe("203.0.113.7");
    expect(reviewerClientIp(headers("2001:db8::1, 2001:db8::2"))).toBe("2001:db8::2");
  });

  it("returns null for a missing, malformed or oversize hop", () => {
    expect(reviewerClientIp(headers())).toBeNull();
    expect(reviewerClientIp(headers(""))).toBeNull();
    expect(reviewerClientIp(headers("not-an-ip"))).toBeNull();
    expect(reviewerClientIp(headers("203.0.113.7, garbage"))).toBeNull();
    expect(reviewerClientIp(headers("x".repeat(10_000)))).toBeNull();
  });
});

describe("sanitizeReviewerIp", () => {
  it("keeps a real address and drops anything else before it is stored", () => {
    expect(sanitizeReviewerIp("203.0.113.7")).toBe("203.0.113.7");
    expect(sanitizeReviewerIp(" 2001:db8::1 ")).toBe("2001:db8::1");
    expect(sanitizeReviewerIp(null)).toBeNull();
    expect(sanitizeReviewerIp(undefined)).toBeNull();
    expect(sanitizeReviewerIp("203.0.113.7, 198.51.100.9")).toBeNull();
    expect(sanitizeReviewerIp("x".repeat(10_000))).toBeNull();
  });
});
