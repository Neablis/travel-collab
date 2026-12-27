import { webManifest } from "@/lib/webManifest";

// A route rather than Next's `manifest.ts`: that convention writes the page's link itself, without
// `use-credentials`, and the root layout has to write it (`app/layout.tsx`).
export const dynamic = "force-static";

/** The web app manifest, built once. */
export function GET(): Response {
  return new Response(JSON.stringify(webManifest()), { headers: { "Content-Type": "application/manifest+json" } });
}
