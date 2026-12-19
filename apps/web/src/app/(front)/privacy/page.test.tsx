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

import PrivacyPage, { metadata } from "./page";

afterEach(() => {
  cleanup();
  jsonLd.mockReset();
});

// Out of the Next file convention on purpose: in the (front) group the convention serves a hashed URL, and the unhashed one 404s.
const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../public");

describe("/privacy metadata", () => {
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

  it("has a canonical and an og:url for /privacy", () => {
    expect(metadata.alternates?.canonical).toBe("/privacy");
    expect(metadata.openGraph?.url).toBe("/privacy");
  });

  it("ships its own share image from public/, with alt text, and points og:image at it", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    expect(first).toMatchObject({ url: "/og/privacy.png", alt: expect.stringMatching(/\S/) });
    expect(readFileSync(path.join(PUBLIC, "og/privacy.png")).length).toBeGreaterThan(0);
  });
});

describe("/privacy structured data and content", () => {
  it("is a WebPage whose name is the visible heading", () => {
    render(<PrivacyPage />);
    const nodes = jsonLd.mock.calls[0]![0] as JsonLdNode[];
    expect(nodes.map((node) => node["@type"])).toEqual(["WebPage"]);
    expect(nodes[0]!.name).toContain(screen.getByRole("heading", { level: 1 }).textContent);
    expect(String(nodes[0]!.url)).toMatch(/\/privacy$/);
  });

  it("names the processors, the support contact, and the deletion limits honestly", () => {
    render(<PrivacyPage />);
    const text = document.body.textContent ?? "";
    for (const name of [
      "Google",
      "LocationIQ",
      "Stripe",
      "Resend",
      "Sentry",
      "Umami",
      "Anthropic",
      "MET Norway",
      "NASA POWER",
      "Unsplash",
      "Cloudflare",
      "Netcup",
      "Coolify",
    ]) {
      expect(text, name).toContain(name);
    }
    const contacts = screen.getAllByRole("link", { name: /mitchell@demarcosoftware\.com/ });
    expect(contacts.length).toBeGreaterThan(0);
    for (const contact of contacts) expect(contact.getAttribute("href")).toBe("mailto:mitchell@demarcosoftware.com");
    expect(text).toContain("operated by an individual sole proprietor doing business as Caesura");
    for (const decided of [
      "takes effect on the day it is published on caesura.today",
      "at least 13 years old to have a Caesura account",
      "under 13 are not allowed",
      "account will be closed",
      "permission from a parent or guardian",
      "at least 18 years old to buy a paid plan",
      "available worldwide, except where prohibited by law",
      "does not sell your personal data",
      "may use anonymized data to improve the service",
      "close your account yourself under Account",
      "flags it as closed and ends access",
      "does not delete your data",
      "retains your data after closing",
      "erase it where the law requires",
      "posted on this page with a new effective date, and takes effect when it is posted",
    ]) {
      expect(text, decided).toContain(decided);
    }
    for (const limit of [
      "14 days",
      "90 days",
      "60 days",
      "not yet a whole-account export",
      "cached for up to 30 days",
      "images.unsplash.com",
    ]) {
      expect(text, limit).toContain(limit);
    }
    for (const gone of [
      "[TO CONFIRM:",
      "DeMarco",
      "Mitchell",
      "Manassas",
      "Virginia",
      "model training",
      "delete your account",
      "hotlinked, never copied",
      "—",
    ]) {
      expect(text, gone).not.toContain(gone);
    }
  });

  it("links the terms page from its footer", () => {
    render(<PrivacyPage />);
    expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/terms");
  });
});
