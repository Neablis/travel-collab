import { serverConfig } from "@/server/platform/config";
import type { ReleaseMarker } from "@/lib/adminSearchPerformance";

// **SEO release markers**, read from Umami's annotations (M65 decision 17). The
// production deploy workflow posts one for each deploy whose PR carries the
// `seo` label; the console's Search line draws them so a change in clicks can be
// set beside the day the change shipped.
//
// Read server-side with `UMAMI_API_KEY`, and **never throws**: a marker is
// decoration on a chart, so an unset key, an Umami outage or an answer in a shape
// this does not know gives no markers, as an analytics send never fails a request
// (ADR-094 decision 4). "No markers" is `[]` when nothing is configured and `null`
// when it could not be asked, so the report does not cache the second for hours.

const TIMEOUT_MS = 5_000;

// The annotation list's field names are read leniently: the endpoint is new in
// Umami 3.x and was not exercised against 3.5 from the build environment
// (`docs/ops/analytics.md`), so the date may arrive as `date`, `timestamp` or
// `createdAt` and the text as `note` or `text`.
function toMarker(item: unknown): ReleaseMarker | null {
  if (typeof item !== "object" || item === null) return null;
  const record = item as Record<string, unknown>;
  const rawDate = record.date ?? record.timestamp ?? record.createdAt;
  const note = record.note ?? record.text;
  if ((typeof rawDate !== "string" && typeof rawDate !== "number") || typeof note !== "string") return null;
  const at = new Date(rawDate);
  return Number.isNaN(at.getTime()) ? null : { date: at.toISOString().slice(0, 10), note };
}

/** The markers, oldest first; `[]` when unconfigured, `null` on any failure. */
export async function seoReleaseMarkers(doFetch: typeof fetch = fetch): Promise<ReleaseMarker[] | null> {
  const base = serverConfig.umamiInternalUrl;
  const websiteId = serverConfig.umamiWebsiteId;
  const key = serverConfig.umamiApiKey;
  if (!base || !websiteId || !key) return [];
  try {
    const res = await doFetch(`${base}/api/websites/${encodeURIComponent(websiteId)}/annotations`, {
      // A self-hosted Umami takes a bearer token and Umami Cloud an API-key
      // header; the one key is offered both ways.
      headers: { authorization: `Bearer ${key}`, "x-umami-api-key": key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    const list = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(list)) return null;
    return list
      .map(toMarker)
      .filter((marker): marker is ReleaseMarker => marker !== null)
      .sort((a, b) => a.date.localeCompare(b.date));
  } catch {
    return null;
  }
}
