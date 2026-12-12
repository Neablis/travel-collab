import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonLdNode } from "@/lib/jsonLd";

// The page's JSON-LD, captured as data rather than parsed out of a script tag.
const jsonLd = vi.fn<(data: JsonLdNode | JsonLdNode[]) => void>();
vi.mock("@/components/JsonLd", () => ({
  JsonLd: ({ data }: { data: JsonLdNode | JsonLdNode[] }) => {
    jsonLd(data);
    return null;
  },
}));

import SecurityPage, { metadata } from "./page";

afterEach(() => {
  cleanup();
  jsonLd.mockReset();
});

// Out of the Next file convention on purpose: in the (front) group the convention serves a hashed URL, and the unhashed one 404s.
const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../public");

describe("/security metadata", () => {
  it("keeps the title to 60 characters and the description to 160", () => {
    const title =
      typeof metadata.title === "object" && metadata.title !== null && "absolute" in metadata.title
        ? metadata.title.absolute
        : String(metadata.title);
    expect(title.length).toBeGreaterThan(0);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(String(metadata.description).length).toBeGreaterThan(0);
    expect(String(metadata.description).length).toBeLessThanOrEqual(160);
  });

  it("has a canonical and an og:url for /security", () => {
    expect(metadata.alternates?.canonical).toBe("/security");
    expect(metadata.openGraph?.url).toBe("/security");
  });

  it("ships its own share image from public/, with alt text, and points og:image at it", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    expect(first).toMatchObject({ url: "/og/security.png", alt: expect.stringMatching(/\S/) });
    expect(readFileSync(path.join(PUBLIC, "og/security.png")).length).toBeGreaterThan(0);
  });

  // The picture reads "Your account, your data" over "Security at Caesura"; the alt must say the same.
  it("describes the image it ships, and names no AI line the picture lacks", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    const alt = typeof first === "object" && first !== null && "alt" in first ? String(first.alt) : "";
    expect(alt).toBe("Security at Caesura. Your account, your data.");
    expect(alt).not.toContain("AI");
  });
});

describe("/security structured data", () => {
  it("is a WebPage plus a FAQPage whose questions are the visible ones", () => {
    render(<SecurityPage />);
    const nodes = jsonLd.mock.calls[0]![0] as JsonLdNode[];
    expect(nodes.map((node) => node["@type"])).toEqual(["WebPage", "FAQPage"]);

    const visible = within(screen.getByRole("region", { name: "Questions" }))
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    const marked = (nodes[1]!.mainEntity as { name: string }[]).map((q) => q.name);
    expect(visible.length).toBeGreaterThan(0);
    expect(marked).toEqual(visible);
  });
});

// M65 decision 13: one plain sentence on what Caesura measures and that no name
// or email reaches its analytics, in the words of the person, never naming the tool.
describe("/security on measurement", () => {
  it("says what is counted, that no name or email is sent, and that Do Not Track and Global Privacy Control are honoured", () => {
    render(<SecurityPage />);
    const data = screen.getByRole("region", { name: "Your data" }).textContent!;
    expect(data).toContain("never includes your name or email address");
    expect(data).toContain("Do Not Track");
    expect(data).toContain("Global Privacy Control");
  });

  it("does not name the analytics tool", () => {
    render(<SecurityPage />);
    const text = (document.body.textContent ?? "").toLowerCase();
    for (const word of ["umami", "plausible", "google analytics"]) expect(text, word).not.toContain(word);
  });
});

// M68 decision 12: the cheapest model for the value wins, so the page says
// truthfully where inference runs and what is sent there.
describe("/security on where the assistant runs", () => {
  it("names the gateway, every host that may serve a model, that some are in China, and what is sent", () => {
    render(<SecurityPage />);
    const data = screen.getByRole("region", { name: "Your data" }).textContent!;
    expect(data).toContain("OpenRouter");
    for (const host of ["DeepSeek", "Alibaba (Qwen)", "Moonshot (Kimi)", "Zhipu (GLM)", "Anthropic"]) {
      expect(data, host).toContain(host);
    }
    expect(data).toContain("some of them in China");
    expect(data).toContain("trip text and your messages");
  });
});
