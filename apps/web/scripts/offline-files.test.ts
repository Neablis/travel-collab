import { describe, expect, it } from "vitest";
import { filesNamed, MOST_FILES, offlineFiles } from "./offline-files.mjs";

// What is missing from this list is a saved trip that does not open with no signal; what is extra is
// data a phone pays for, and one more file whose failure means nothing opens.

// As a prerendered page writes them: tags, and the payload's escaped strings.
const PAGE = `<link rel="stylesheet" href="/_next/static/chunks/app.css"/>
<link rel="preload" href="/_next/static/media/body.woff2" as="font"/>
<link rel="manifest" href="/manifest.webmanifest"/>
<script src="/_next/static/chunks/a.js" async=""></script>
<script>self.__next_f.push([1,"[\\"/_next/static/chunks/b.js\\",\\"static/chunks/a.js\\"]"])</script>`;
const CSS = `@font-face{src:url(../media/bold.woff2)format("woff2")}.a{background:url("/_next/static/media/sea.svg")}.b{src:url(data:font/woff2;base64,AA==)}`;

describe("offlineFiles", () => {
  it("is the two pages, what each names, and what their stylesheets name", () => {
    const list = offlineFiles({
      pages: [PAGE, `<script src="/_next/static/chunks/status.js"></script>`],
      read: (file: string) => (file === "static/chunks/app.css" ? CSS : ""),
    });
    expect(list).toEqual([
      "/offline-trip",
      "/offline-status",
      "/_next/static/chunks/a.js",
      "/_next/static/chunks/app.css",
      "/_next/static/chunks/b.js",
      "/_next/static/chunks/status.js",
      "/_next/static/media/body.woff2",
      "/_next/static/media/bold.woff2",
      "/_next/static/media/sea.svg",
    ]);
  });

  it(`refuses a list above ${MOST_FILES}`, () => {
    const page = (count: number) => Array.from({ length: count }, (_, i) => `"/_next/static/chunks/c${i}.js"`).join();
    expect(offlineFiles({ pages: [page(MOST_FILES - 2), ""], read: () => "" })).toHaveLength(MOST_FILES);
    expect(() => offlineFiles({ pages: [page(MOST_FILES - 1), ""], read: () => "" })).toThrow(`${MOST_FILES + 1} files`);
  });

  it("names no file for a server chunk", () => {
    expect(filesNamed('"server/chunks/ssr/c.js" "/_next/static/chunks/a.js"')).toEqual(["static/chunks/a.js"]);
  });
});
