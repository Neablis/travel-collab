import { describe, expect, it } from "vitest";
import { withUrl } from "./publishUrl";

const day = { savedDayId: "5027e1bd-86d3-43d2-a8d6-eedfe70f8fcc", name: "Lisbon trams" };
const PATH = /\/playbooks\/day\/lisbon-trams-5027e1bd-86d3-43d2-a8d6-eedfe70f8fcc$/;

describe("withUrl", () => {
  it("adds a url to a bare Playbook", () => {
    expect((withUrl(day) as { url: string }).url).toMatch(PATH);
  });

  it("adds a url to every item of a list, whatever else the list carries", () => {
    const out = withUrl({ items: [day, { ...day, savedDayId: "6027e1bd-86d3-43d2-a8d6-eedfe70f8fcc" }], nextCursor: "c" }) as {
      items: { url: string }[];
      nextCursor: string;
    };
    expect(out.items.map((i) => i.url)).toEqual([expect.stringMatching(PATH), expect.stringMatching(/6027e1bd/)]);
    expect(out.nextCursor).toBe("c");
  });

  it("puts the url on a written Playbook and at the top of its answer, keeping its warnings", () => {
    const out = withUrl({ playbook: day, warnings: [{ code: "date-anchor-removed" }] }) as {
      playbook: { url: string };
      url: string;
      warnings: unknown[];
    };
    expect(out.playbook.url).toMatch(PATH);
    expect(out.url).toBe(out.playbook.url);
    expect(out.warnings).toHaveLength(1);
  });

  it("keeps the url the Playbook already carries", () => {
    expect((withUrl({ ...day, url: "https://example.test/mine" }) as { url: string }).url).toBe("https://example.test/mine");
  });
});
