import { describe, expect, it } from "vitest";
import { ActivityTag, ActivityTagCategory, ActivityTagModifier } from "@tc/contracts";
import { ACTIVITY_TAGS, ACTIVITY_TAG_DESCRIBED, ACTIVITY_TAG_MODIFIERS } from "@tc/contracts/activityTags";
import { SPEND_SERIES_COLOR } from "@/components/pages/blocks/spendColors";
import { TAG_CHIP_CLASS, TAG_GROUPS, TAG_LABEL, toggleTag } from "./activityTags";
import type { LucideIcon } from "lucide-react";
import { ACTIVITY_TAG_ICON } from "./activityTagIcons";
import { AVATAR_GLYPHS } from "./avatarGlyphs";

// ADR-070: every tag the contract carries can be read, seen and picked. The
// `Record<ActivityTag, …>` maps fail to compile on a missing key, but the
// picker's groups are a hand-ordered list that compiles with a tag left out,
// and a tag missing from it is a tag nobody can set.
describe("the tag vocabulary", () => {
  it("splits every tag into exactly one of category or modifier", () => {
    const categories: readonly string[] = ActivityTagCategory.options;
    const modifiers: readonly string[] = ActivityTagModifier.options;
    expect(categories.filter((tag) => modifiers.includes(tag))).toEqual([]);
    expect([...categories, ...modifiers].sort()).toEqual([...ActivityTag.options].sort());
    expect(modifiers).toEqual(["ticketed"]);
  });

  // The zod-free const lists are the schemas' single source of truth, and the
  // picker and `toggleTag` read the lists, not the schemas — so a list that
  // drifted from its schema would silently drop (or invent) a tag. The
  // schemas derive from the lists, but this holds the two equal from the
  // other direction too, in case that derivation is ever bypassed — except
  // the described list, pinned literally below, since its schema derives
  // from the list itself and comparing the two would prove nothing.
  it("keeps the zod-free const lists equal to the zod enums they derive", () => {
    expect([...ACTIVITY_TAGS].sort()).toEqual([...ActivityTag.options].sort());
    expect([...ACTIVITY_TAG_MODIFIERS].sort()).toEqual([...ActivityTagModifier.options].sort());
    expect([...ACTIVITY_TAG_DESCRIBED]).toEqual([
      "meal", "outdoors",
      "drinks", "nightlife", "museum", "sight", "beach", "shopping", "show", "tour", "wellness",
      "sports",
    ]);
  });

  it.each(ActivityTag.options)("gives %s a label, a chip colour and exactly one picker group", (tag) => {
    expect(TAG_LABEL[tag], `label for ${tag}`).toMatch(/\S/);
    expect(TAG_CHIP_CLASS[tag], `chip class for ${tag}`).toMatch(/\S/);
    const groups = TAG_GROUPS.filter((group) => group.tags.includes(tag)).map((group) => group.label);
    expect(groups, `picker groups holding ${tag}`).toHaveLength(1);
    const isModifier = (ActivityTagModifier.options as readonly string[]).includes(tag);
    expect(groups[0]).toBe(isModifier ? "Needs" : "What it is");
  });

  // M56 D8: the icon is how a tag reads without its colour, so two tags
  // sharing one would be told apart by tint alone. And a stop draws its
  // people's avatar chips beside its tag chips, so a tag wearing an avatar's
  // glyph reads as a person.
  it("paints no two tags' chips or icons, and no two spend series, alike", () => {
    const chips = Object.values(TAG_CHIP_CLASS);
    expect(new Set(chips).size).toBe(chips.length);
    const icons = Object.values(ACTIVITY_TAG_ICON);
    expect(new Set(icons).size).toBe(icons.length);
    const avatars: readonly LucideIcon[] = Object.values(AVATAR_GLYPHS);
    expect(icons.filter((icon) => avatars.includes(icon)).map((icon) => icon.displayName)).toEqual([]);
    const series = Object.values(SPEND_SERIES_COLOR);
    expect(new Set(series).size).toBe(series.length);
  });

  // `sameTags` compares in order, so a toggle that returned picker order would
  // turn one set of tags into two arrays and write an event for a reorder.
  it("toggles into contract order, not the picker's", () => {
    expect(toggleTag(["wellness"], "lodging")).toEqual(["lodging", "wellness"]);
    expect(toggleTag(["drinks", "tour"], "outdoors")).toEqual(["outdoors", "drinks", "tour"]);
    expect(toggleTag(["meal", "ticketed", "museum"], "ticketed")).toEqual(["meal", "museum"]);
  });
});
