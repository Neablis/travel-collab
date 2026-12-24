import { describe, expect, it } from "vitest";
import { chunksNamed, offlineFiles } from "./offline-files.mjs";

// What is missing from this list is a screen that does not open with no signal.
describe("offlineFiles", () => {
  it("lists the shell, every built file but the console's own, and the public files the app draws with", () => {
    const list = offlineFiles({
      staticFiles: [
        "static/chunks/lazy.js",
        "static/chunks/admin.js",
        "static/chunks/shared.js",
        "static/chunks/lazy.js.map",
        "static/media/font.woff2",
        "static/media/maplibre-gl-worker-dev.abc.mjs",
      ],
      publicFiles: ["sw.js", "offline-files.json", "icons/icon-192-v2.png", "icons/startup-1x1.png", "maplibre/w.mjs", "og/ai.png", "offline-covers/ridge.svg"],
      admin: ["static/chunks/admin.js", "static/chunks/shared.js"],
      others: ["static/chunks/shared.js"],
    });
    expect(list).toEqual([
      "/offline-shell",
      "/offline-status",
      "/_next/static/chunks/lazy.js",
      "/_next/static/chunks/shared.js",
      "/_next/static/media/font.woff2",
      "/icons/icon-192-v2.png",
      "/maplibre/w.mjs",
      "/offline-covers/ridge.svg",
    ]);
  });

  // Recharts: `lazy()` chunks are in no route's manifest, so one the console also imports looked like the console's own.
  it("keeps a chunk the console names when a kept file loads it, and what that one loads", () => {
    const refs: Record<string, string[]> = {
      "static/chunks/screen.js": ["static/chunks/chart.js"],
      "static/chunks/chart.js": ["static/chunks/charting.js"],
    };
    const list = offlineFiles({
      staticFiles: ["static/chunks/screen.js", "static/chunks/chart.js", "static/chunks/charting.js", "static/chunks/admin.js"],
      publicFiles: [],
      admin: ["static/chunks/chart.js", "static/chunks/charting.js", "static/chunks/admin.js"],
      others: ["static/chunks/screen.js"],
      named: (file: string) => refs[file] ?? [],
    });
    expect(list).toEqual(["/offline-shell", "/offline-status", "/_next/static/chunks/chart.js", "/_next/static/chunks/charting.js", "/_next/static/chunks/screen.js"]);
  });

  it("reads chunk names out of a manifest's text, with or without the /_next prefix", () => {
    expect(chunksNamed('{"a":["/_next/static/chunks/a.js","static/chunks/b.css"],"s":"server/chunks/ssr/c.js"}')).toEqual([
      "static/chunks/a.js",
      "static/chunks/b.css",
    ]);
  });
});
