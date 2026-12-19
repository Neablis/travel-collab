import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { dayPath } from "@/lib/playbookUrls";

// **Every Playbook answer says where the Playbook lives** (M55 D11, M66 D10).
// The v1 Playbook carries its `url`; this makes the tools hold to that
// whatever the answer's wrapper, and keeps the top-level `url` publish has
// always answered. The path is the one the app links to, from the same function.

type Named = { savedDayId: string; name: string; url?: string };

const isPlaybook = (value: unknown): value is Named =>
  typeof value === "object" && value !== null && "savedDayId" in value && "name" in value;

const urlOf = (day: Named) => day.url ?? `${deploymentOrigin()}${dayPath(day)}`;

/**
 * A Playbook, a page of them, or `{ playbook, warnings }`, each Playbook with
 * its `url`. A `{ playbook }` answer also carries the `url` at its top level.
 */
export function withUrl(body: unknown): unknown {
  if (isPlaybook(body)) return { ...body, url: urlOf(body) };
  const answer = body as { playbook?: unknown; items?: unknown };
  if (isPlaybook(answer.playbook)) {
    const playbook = { ...answer.playbook, url: urlOf(answer.playbook) };
    return { ...answer, playbook, url: playbook.url };
  }
  if (Array.isArray(answer.items)) {
    return { ...answer, items: answer.items.map((item) => (isPlaybook(item) ? { ...item, url: urlOf(item) } : item)) };
  }
  return body;
}
