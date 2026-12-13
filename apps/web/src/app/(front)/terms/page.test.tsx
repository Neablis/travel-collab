import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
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

import TermsPage, { metadata } from "./page";

afterEach(() => {
  cleanup();
  jsonLd.mockReset();
});

// Out of the Next file convention on purpose: in the (front) group the convention serves a hashed URL, and the unhashed one 404s.
const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../public");

describe("/terms metadata", () => {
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

  it("has a canonical and an og:url for /terms", () => {
    expect(metadata.alternates?.canonical).toBe("/terms");
    expect(metadata.openGraph?.url).toBe("/terms");
  });

  it("ships its own share image from public/, with alt text, and points og:image at it", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    expect(first).toMatchObject({ url: "/og/terms.png", alt: expect.stringMatching(/\S/) });
    expect(readFileSync(path.join(PUBLIC, "og/terms.png")).length).toBeGreaterThan(0);
  });
});

describe("/terms structured data and content", () => {
  it("is a WebPage whose name is the visible heading", () => {
    render(<TermsPage />);
    const nodes = jsonLd.mock.calls[0]![0] as JsonLdNode[];
    expect(nodes.map((node) => node["@type"])).toEqual(["WebPage"]);
    expect(nodes[0]!.name).toContain(screen.getByRole("heading", { level: 1 }).textContent);
    expect(String(nodes[0]!.url)).toMatch(/\/terms$/);
  });

  it("covers billing, publishing, AI tools, and the support contact", () => {
    render(<TermsPage />);
    const text = document.body.textContent ?? "";
    for (const phrase of ["Stripe", "Premium", "Playbook", "AI tool"]) {
      expect(text, phrase).toContain(phrase);
    }
    const contacts = screen.getAllByRole("link", { name: /mitchell@demarcosoftware\.com/ });
    expect(contacts.length).toBeGreaterThan(0);
    for (const contact of contacts) expect(contact.getAttribute("href")).toBe("mailto:mitchell@demarcosoftware.com");
    for (const decided of [
      "individual sole proprietor doing business as Caesura",
      "take effect on the day they are published on caesura.today",
      "at least 13 years old to have a Caesura account",
      "under 13 are not allowed",
      "account will be closed",
      "permission from a parent or guardian",
      "available worldwide, except where prohibited by law",
      "does not let Caesura sell your content",
      "may use anonymized data to improve the service",
      "at least 18 years old to buy a paid plan",
      "price shown at checkout is the price that applies",
      "renew automatically until you cancel",
      "at least 30 days of notice of a price change",
      "applies from your next renewal",
      "Taxes are added where required",
      "cancel a paid plan online in your account at any time",
      "full refund if you ask within 30 days of a charge",
      "When a refund is issued, the paid access it covers ends right away, including Premium access",
      "renewal is cancelled automatically",
      "Your account and your data remain",
      "close your account yourself under Account",
      "flags it as closed and ends access",
      "does not delete your data",
      "retains your data after closing",
      "greater of $100 or the amount you paid Caesura in the 12 months before the claim",
      "fraud or willful misconduct",
      "governed by California law",
      "state or federal courts located in Alameda County, California",
      "small claims court",
      "no questions asked",
      "original payment method",
      "duplicate or erroneous charges",
      "material outage that prevented you from using what you paid for",
      "consumer rights that cannot be waived where you live",
      "do not require arbitration",
      "keep what you have until the end of the period you paid for",
      "posted on this page with a new effective date, and takes effect when it is posted",
    ]) {
      expect(text, decided).toContain(decided);
    }
    for (const gone of [
      "[TO CONFIRM:",
      "DeMarco",
      "Mitchell",
      "advertising",
      "model training",
      "delete your account",
      "—",
    ]) {
      expect(text, gone).not.toContain(gone);
    }
  });

  it("links the privacy page from its footer", () => {
    render(<TermsPage />);
    expect(screen.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
  });
});
