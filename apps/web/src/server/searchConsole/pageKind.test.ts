import { describe, expect, it } from "vitest";
import { pageKindOf, type PageKind } from "./pageKind";

// If a route moves or a new one appears and this grouping is not told, the SEO
// strategy's group totals quietly misfile pages. One known URL per kind, from
// the paths `lib/playbookUrls.ts` builds.
const ORIGIN = "https://caesura.today";

describe("pageKindOf", () => {
  const cases: [string, PageKind][] = [
    [`${ORIGIN}/`, "home"],
    [`${ORIGIN}/playbooks/country/japan`, "country"],
    [`${ORIGIN}/playbooks/city/kyoto`, "city"],
    [`${ORIGIN}/playbooks/country/japan/city/kyoto`, "city"],
    [`${ORIGIN}/playbooks/tag/meal`, "tag"],
    [`${ORIGIN}/playbooks/city/kyoto/meal`, "tag"],
    [`${ORIGIN}/playbooks/country/japan/city/kyoto/tag/meal`, "tag"],
    [`${ORIGIN}/playbooks/day/kyoto-in-a-day-0b5e3f64-6c44-4d9e-9f0a-3f6f5a1d2c7e`, "playbook"],
    [`${ORIGIN}/playbooks`, "playbook"],
    [`${ORIGIN}/playbooks/length/2-3-days`, "length"],
    [`${ORIGIN}/playbooks/city/kyoto/length/2-3-days`, "length"],
    [`${ORIGIN}/playbooks/country/japan/length/4-6-days`, "length"],
    [`${ORIGIN}/ai`, "other"],
    [`${ORIGIN}/demo/lisbon`, "other"],
  ];
  it.each(cases)("%s is %s", (url, kind) => {
    expect(pageKindOf(url)).toBe(kind);
  });

  it("ignores a query string, a fragment and a trailing slash", () => {
    expect(pageKindOf(`${ORIGIN}/playbooks/city/kyoto/?page=2#top`)).toBe("city");
  });

  it("reads an unparseable value as other rather than throwing", () => {
    expect(pageKindOf("http://")).toBe("other");
  });
});
