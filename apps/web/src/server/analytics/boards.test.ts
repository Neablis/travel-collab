import { afterEach, describe, expect, it, vi } from "vitest";
import { distinctIdFor } from "./distinctId";
import { boardShareUrls, umamiSessionsUrl } from "./boards";

afterEach(() => vi.unstubAllEnvs());

const ALL_NULL = { growth: null, revenue: null, library: null, search: null };

describe("boardShareUrls", () => {
  it("reads the four named share links", () => {
    vi.stubEnv(
      "UMAMI_BOARD_SHARE_URLS",
      JSON.stringify({
        growth: "https://stats.example.com/share/a/growth",
        revenue: "https://stats.example.com/share/b/revenue",
        library: "https://stats.example.com/share/c/library",
        search: "https://stats.example.com/share/d/search",
      }),
    );
    expect(boardShareUrls()).toEqual({
      growth: "https://stats.example.com/share/a/growth",
      revenue: "https://stats.example.com/share/b/revenue",
      library: "https://stats.example.com/share/c/library",
      search: "https://stats.example.com/share/d/search",
    });
  });

  it("leaves a board unset when it is missing, so the tab says so rather than failing", () => {
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", JSON.stringify({ growth: "https://stats.example.com/share/a/growth" }));
    expect(boardShareUrls()).toEqual({ ...ALL_NULL, growth: "https://stats.example.com/share/a/growth" });
  });

  it.each(["", "not json", "[]", "null", '"https://x.example"'])("is all unset for %o", (raw) => {
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", raw);
    expect(boardShareUrls()).toEqual(ALL_NULL);
  });

  it("drops a value that is not an http(s) URL, since it becomes an iframe src and a link", () => {
    vi.stubEnv(
      "UMAMI_BOARD_SHARE_URLS",
      JSON.stringify({
        growth: "javascript:alert(1)",
        revenue: "not a url",
        library: 7,
        search: "http://umami.internal/share/d/search",
      }),
    );
    expect(boardShareUrls()).toEqual({ ...ALL_NULL, search: "http://umami.internal/share/d/search" });
  });
});

describe("umamiSessionsUrl", () => {
  function configure() {
    vi.stubEnv("UMAMI_PUBLIC_URL", "https://stats.example.com");
    vi.stubEnv("UMAMI_WEBSITE_ID", "site-1");
    vi.stubEnv("UMAMI_ID_SECRET", "s3cret");
  }

  it("opens the website's sessions filtered by the HMAC distinct id, never the account id", () => {
    configure();
    const url = umamiSessionsUrl("user-42");
    expect(url).toBe(`https://stats.example.com/websites/site-1/sessions?distinctId=${distinctIdFor("user-42")}`);
    expect(url).not.toContain("user-42");
  });

  it.each(["javascript:alert(1)//", "not a url", "ftp://stats.example.com"])(
    "is null for a public URL that is not http(s): %s",
    (base) => {
      configure();
      vi.stubEnv("UMAMI_PUBLIC_URL", base);
      expect(umamiSessionsUrl("user-42")).toBeNull();
    },
  );

  it.each(["UMAMI_PUBLIC_URL", "UMAMI_WEBSITE_ID", "UMAMI_ID_SECRET"])("is null without %s", (name) => {
    configure();
    vi.stubEnv(name, "");
    // The website id also falls back to the public build variable.
    vi.stubEnv("NEXT_PUBLIC_UMAMI_WEBSITE_ID", "");
    expect(umamiSessionsUrl("user-42")).toBeNull();
  });
});
