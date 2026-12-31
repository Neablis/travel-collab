import { type ActivityTag, type ActivityTagCategory } from "@tc/contracts";
// The tag lists directly, not the `@tc/contracts` barrel: the barrel also
// re-exports the zod schemas, which would pull zod into any bundle that
// imports this module — including the homepage's first load, where only the
// value lists are used. The lists are the schemas' single source of truth
// (`@tc/contracts/activityTags`), so the values cannot drift from them.
import { ACTIVITY_TAGS, ACTIVITY_TAG_MODIFIERS } from "@tc/contracts/activityTags";
// The label table directly, not the `@tc/pages` barrel: the barrel also
// re-exports the macro registry, which would pull zod and every macro
// definition into any bundle that imports this module — including the
// homepage's first load, where only this table is used.
import { TAG_LABEL } from "@tc/pages/enumLabels";

/**
 * The stop editor's tag picker, in ADR-070's two groups: what a stop IS, then
 * what it NEEDS. The categories are in M42 decision 5's order, Food first and
 * Lodging last, which is not the contract's; `toggleTag` puts a pick back in
 * contract order.
 *
 * A hand-ordered list compiles with a tag left out, so `activityTags.test.ts`
 * enumerates `ActivityTag.options` and fails on any tag not in exactly one group.
 */
export const TAG_GROUPS: readonly { label: string; tags: readonly ActivityTag[] }[] = [
  {
    label: "What it is",
    tags: [
      "meal", "drinks", "nightlife", "museum", "sight", "outdoors",
      "beach", "shopping", "show", "tour", "wellness", "sports", "lodging",
    ] satisfies ActivityTagCategory[],
  },
  { label: "Needs", tags: ACTIVITY_TAG_MODIFIERS },
];

// One source with the notebook's `field` widget and filter selects.
export { TAG_LABEL };

/**
 * Chip colours. The first four are the handoff's `TAGS` array (`Trip Planner
 * Redesign.dc.html:3703`), with one deviation: `outdoors` is given there as
 * `--color-surface` on `--color-slate`, and a stop card's own background IS
 * surface, so that chip would be invisible on it. It falls back to moss —
 * which is the handoff's own `TAG()` default background for a tag it cannot
 * find, so the deviation stays inside the design's vocabulary.
 *
 * ADR-070's nine have no handoff colour; each takes its own `tag-<key>-tint`
 * and `-ink` (design-system.md, "Tag colours").
 */
export const TAG_CHIP_CLASS: Record<ActivityTag, string> = {
  meal: "bg-warning-tint text-warning-ink",
  lodging: "bg-info-tint text-info-ink",
  ticketed: "bg-success-tint text-success-ink",
  outdoors: "bg-moss text-slate",
  drinks: "bg-tag-drinks-tint text-tag-drinks-ink",
  nightlife: "bg-tag-nightlife-tint text-tag-nightlife-ink",
  museum: "bg-tag-museum-tint text-tag-museum-ink",
  sight: "bg-tag-sight-tint text-tag-sight-ink",
  beach: "bg-tag-beach-tint text-tag-beach-ink",
  shopping: "bg-tag-shopping-tint text-tag-shopping-ink",
  show: "bg-tag-show-tint text-tag-show-ink",
  tour: "bg-tag-tour-tint text-tag-tour-ink",
  wellness: "bg-tag-wellness-tint text-tag-wellness-ink",
  sports: "bg-tag-sports-tint text-tag-sports-ink",
};

/** A tag's own ink without its tint, for an icon beside plain text. Read off `TAG_CHIP_CLASS`, so the two agree. */
export function tagInkClass(tag: ActivityTag): string {
  return TAG_CHIP_CLASS[tag].split(" ").find((name) => name.startsWith("text-")) ?? "";
}

/**
 * Add or drop one tag, always returning the whole set in contract order.
 *
 * Whole-array, because `UpdateActivity.tags` is a whole-array replace, not a
 * delta; canonical order, because otherwise the same tags picked in two
 * orders are two different arrays, and `activityStatesEqual` would call a
 * reorder a real change and write an event for it. Contract order rather than
 * the picker's, because it is the order every stop saved before ADR-070 is
 * already in, and the one spend charts read a stop's first tag from.
 */
export function toggleTag(tags: readonly ActivityTag[], tag: ActivityTag): ActivityTag[] {
  const next = new Set(tags);
  if (!next.delete(tag)) next.add(tag);
  return ACTIVITY_TAGS.filter((t) => next.has(t));
}

/**
 * The opacity an off-tag stop renders at while a tag is focused (SPEC §11).
 *
 * **Dim, never hide.** The filter row this replaced removed non-matching
 * stops, and the whole argument for replacing it was that the shape of a day
 * has to survive the filter — a day with one matching stop still shows all its
 * stops, just faint. Anything that returns `display: none` here is rebuilding
 * the filter row (M18b, "Explicitly not in scope").
 *
 * A number rather than an opacity class because it is applied through an
 * inline style in several places (a maplibre Marker takes a string, not a
 * class) and one constant is what keeps those agreeing.
 */
export const TAG_DIM_OPACITY = 0.32;

/**
 * SPEC §12's Calendar rule is a different number on purpose: a city card is a
 * bigger, tinted surface than a stop row, so the same 0.32 left it reading as
 * "slightly quieter" rather than "not what you asked for".
 */
export const CALENDAR_DIM_OPACITY = 0.28;

/** True when this stop should be dimmed — i.e. a tag is focused and it lacks it. */
export function isOffTag(tags: readonly ActivityTag[], focusedTag: ActivityTag | null): boolean {
  return focusedTag !== null && !tags.includes(focusedTag);
}

/**
 * The opacity to render a stop at: 1 unless a tag is focused and this stop
 * does not carry it. Written as a function rather than a ternary at each call
 * site so "dim, never hide" has exactly one implementation to audit.
 */
export function tagFocusOpacity(tags: readonly ActivityTag[], focusedTag: ActivityTag | null): number {
  return isOffTag(tags, focusedTag) ? TAG_DIM_OPACITY : 1;
}

/**
 * The chip's hover hint and accessible name, from M18b's scope ("the hover
 * hint the handoff writes"): `Dim everything that is not food`.
 *
 * It names the tag as the chip prints it, `TAG_LABEL`, lowercased as the
 * handoff wrote it (the tag, not a proper noun). It used to name the raw key,
 * so the `Food` chip was named for `meal`; WCAG 2.5.3 (Label in Name; axe
 * 4.14's `label-content-name-mismatch`) wants the printed word in the name, so
 * a voice-control user can say the word they see.
 */
export function tagFocusHint(tag: ActivityTag, isFocused: boolean): string {
  const label = TAG_LABEL[tag].toLowerCase();
  return isFocused ? `Stop focusing on ${label}` : `Dim everything that is not ${label}`;
}
