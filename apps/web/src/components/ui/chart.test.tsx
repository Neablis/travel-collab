import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderMacro } from "@tc/pages";
import type { TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import { spendChartConfig } from "../pages/blocks/SpendByDayBlock";
import { SpendByDayChart } from "../pages/blocks/SpendByDayChart";
import { breakdownChartConfig } from "../pages/blocks/SpendBreakdownBlock";
import { SpendBreakdownChart } from "../pages/blocks/SpendBreakdownChart";
import { ContextByStepChart, TurnsADayChart } from "../admin/AiModelsCharts";
import SearchPerformance from "../admin/SearchPerformance";
import { TierGrowthCharts } from "../admin/TierGrowthCharts";
import { tagBreakdownConfig } from "../pages/blocks/TagBreakdownBlock";
import { tagsByDayConfig } from "../pages/blocks/TagsByDayBlock";
import { TagBreakdownChart, TagsByDayChart } from "../pages/blocks/TagCharts";

// The M14 gate box, as a test: *"Charts go through the one adopted chart
// component, and none carries a colour or font outside the design-system
// tokens."*
//
// Two halves, because each misses what the other catches:
//
// - **The source**: every file that imports Recharts also draws through
//   `ChartContainer`, and writes no colour or font as a literal. The colour
//   wall (`scripts/check-color-wall.mjs`) already refuses hex/rgb/hsl in
//   `apps/web/src`; it does not know `oklch()`, a named colour or a font stack.
// - **The render**: Recharts has defaults — grey gridlines and tick text, a
//   blue bar, a font stack on its labels — that no source grep can see,
//   because they are in `node_modules` and appear only once a chart draws. So
//   every chart is rendered and every paint and font on its DOM is checked.

const SRC = join(__dirname, "../..");
const globalsCss = readFileSync(join(SRC, "app/globals.css"), "utf8");
const TOKENS = new Set([...globalsCss.matchAll(/^\s*--color-([a-z0-9-]+)\s*:/gm)].map((m) => m[1]!));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const importsRecharts = (source: string) => /from\s+["']recharts["']/.test(source);
const CHART_COMPONENT = "components/ui/chart.tsx";

// One fixture per chart, keyed by file. The static half below fails when a file
// starts importing Recharts without an entry here, so a new chart cannot skip
// the render sweep by not being listed.
function spendTrip(): TripDetail {
  const trip = tripDetailFactory.build({}, { transient: { dayCount: 3, activitiesPerDay: 3 } });
  trip.budget = { amountMinor: 60000, currency: "USD" };
  const tags = [["meal"], ["lodging"], ["ticketed"], ["outdoors"], [], ["meal"]] as const;
  trip.days.flatMap((day) => day.activityIds).slice(0, tags.length).forEach((id, i) => {
    trip.activities[id] = { ...trip.activities[id]!, cost: { amountMinor: 2500 * (i + 1), currency: "USD" }, tags: [...tags[i]!] };
  });
  return trip;
}

function spendChart(params: Record<string, unknown>): ReactElement {
  const trip = spendTrip();
  const outcome = renderMacro({ trip, page: { tripId: trip.tripId }, user: null, globals: null, today: null }, "cost.chart", params);
  if (outcome.status !== "ok" || outcome.rendered.kind !== "block" || outcome.rendered.block.kind !== "spend-by-day") {
    throw new Error(`expected a spend-by-day block, got ${outcome.status}`);
  }
  const payload = outcome.rendered.block;
  return <SpendByDayChart payload={payload} config={spendChartConfig(payload)} height={224} />;
}

// Every way a chart file can draw, keyed by file then by variant. A variant is
// swept here because a file drawing one Recharts chart per variant can size one
// and not the other: the burn-down drew NOTHING on the PR 221 preview (Mitchell:
// *"Burn down isnt working"*) while the bars, the only variant this listed,
// passed.
const CHARTS: Record<string, Record<string, () => ReactElement>> = {
  // The chart itself, not `SpendByDayBlock`, which loads it lazily: rendering
  // the block would sweep a placeholder.
  "components/pages/blocks/SpendByDayChart.tsx": {
    bars: () => spendChart({}),
    "burn down": () => spendChart({ view: "burndown" }),
  },
  "components/pages/blocks/SpendBreakdownChart.tsx": {
    "by kind": () => breakdownChart({}),
    "by tag": () => breakdownChart({ by: "tag" }),
  },
  "components/pages/blocks/TagCharts.tsx": {
    "activities, pie": () => tagChart("tag.breakdown", {}),
    "activities, bars": () => tagChart("tag.breakdown", { view: "bars" }),
    "tags by day": () => tagChart("tag.byDay", {}),
  },
  // The operator console's AI models tab (M36 link 4).
  "components/admin/AiModelsCharts.tsx": {
    "turns a day": () => (
      <TurnsADayChart
        days={Array.from({ length: 30 }, (_, i) => ({
          day: new Date(Date.UTC(2026, 8, 6 + i)).toISOString(),
          turns: 200 + i * 4,
          failed: i === 21 ? 20 : 3,
        }))}
        height={120}
      />
    ),
    "context by step": () => (
      <ContextByStepChart
        steps={["1", "2", "3", "4", "5", "6", "7", "8+"].map((step, i) => ({
          step,
          median: 3000 + i * 1900,
          p95: 5000 + i * 4500,
          turns: 8000 >> i,
        }))}
        height={184}
      />
    ),
  },
  // The operator console's Users tab (M47 part 4). One tier, so one chart for
  // the sweep's single `img`; the other cards draw the same area.
  "components/admin/TierGrowthCharts.tsx": {
    "one tier": () => (
      <TierGrowthCharts
        thisWeek="2026-10-12"
        tiers={[
          {
            planId: "plus",
            firstWeek: "2026-09-07",
            lastWeek: "2026-10-12",
            points: [2, 15, 20, 9, 14, 12].map((accounts, i) => ({
              weekStart: new Date(Date.UTC(2026, 8, 7 + i * 7)).toISOString().slice(0, 10),
              accounts,
            })),
          },
        ]}
      />
    ),
  },
  // The operator console's Analytics tab (M65 part 6): the weekly clicks line
  // under the Search board, with one release marker inside the drawn weeks.
  "components/admin/SearchPerformance.tsx": {
    "weekly clicks": () => {
      const totals = (clicks: number) => ({ clicks, impressions: clicks * 20, ctr: 0.05, position: 4.2 });
      return (
        <SearchPerformance
          report={{
            unavailable: false,
            current: { start: "2026-11-01", end: "2026-11-28", totals: totals(120) },
            previous: { start: "2026-10-04", end: "2026-10-31", totals: totals(100) },
            weekly: [
              { week: "2026-11-02", clicks: 12, impressions: 240 },
              { week: "2026-11-09", clicks: 20, impressions: 400 },
              { week: "2026-11-16", clicks: 30, impressions: 600 },
            ],
            markers: [{ date: "2026-11-12", note: "Add Kyoto tag pages" }],
            queries: [],
            pages: [],
            kinds: [],
            kindsTruncated: false,
          }}
        />
      );
    },
  },
};

// A chart that draws far fewer marks than the bars gets its own floor below.
const PAINTED_FLOOR: Record<string, number> = {
  "components/pages/blocks/SpendBreakdownChart.tsx": 2,
  // The donut draws one sector per tag and nothing else: measured at 4, against
  // 14 for the bars and 19 by day. Half the smallest, as the spend donut.
  "components/pages/blocks/TagCharts.tsx": 2,
  // Two areas (fill and stroke for turns, fill for failed) and the baseline:
  // measured at 4, no axis by design. 3 still fails a chart missing an area.
  "components/admin/AiModelsCharts.tsx": 3,
  // The area's fill and its stroke, and nothing else: both axes are hidden and
  // there is no grid. Measured at 2, so an area missing either half fails.
  "components/admin/TierGrowthCharts.tsx": 2,
  // One line with its grid and axes: measured at 7, so a line that never drew
  // (or lost its axes) falls below half of that.
  "components/admin/SearchPerformance.tsx": 3,
};

// Every kind priced, and stops tagged as `spendTrip` tags them, so each split
// draws several slices.
function breakdownChart(params: Record<string, unknown>): ReactElement {
  const trip = spendTrip();
  const kinds = ["planned", "pending", "transit", "planned", "pending", "transit"] as const;
  trip.days.flatMap((day) => day.activityIds).slice(0, kinds.length).forEach((id, i) => {
    trip.activities[id] = { ...trip.activities[id]!, kind: kinds[i]! };
  });
  const outcome = renderMacro({ trip, page: { tripId: trip.tripId }, user: null, globals: null, today: null }, "cost.breakdown", params);
  if (outcome.status !== "ok" || outcome.rendered.kind !== "block" || outcome.rendered.block.kind !== "spend-breakdown") {
    throw new Error(`expected a spend-breakdown block, got ${outcome.status}`);
  }
  const payload = outcome.rendered.block;
  return <SpendBreakdownChart payload={payload} config={breakdownChartConfig(payload)} height={176} />;
}

// `spendTrip`'s tags, so each tag chart draws several tags.
function tagChart(name: "tag.breakdown" | "tag.byDay", params: Record<string, unknown>): ReactElement {
  const trip = spendTrip();
  const outcome = renderMacro({ trip, page: { tripId: trip.tripId }, user: null, globals: null, today: null }, name, params);
  if (outcome.status !== "ok" || outcome.rendered.kind !== "block") throw new Error(`expected a block, got ${outcome.status}`);
  const payload = outcome.rendered.block;
  if (payload.kind === "tag-breakdown") {
    return <TagBreakdownChart payload={payload} config={tagBreakdownConfig(payload)} height={176} />;
  }
  if (payload.kind === "tags-by-day") return <TagsByDayChart payload={payload} config={tagsByDayConfig(payload)} height={224} />;
  throw new Error(`expected a tag chart, got ${payload.kind}`);
}

// A paint is a token, a series property that `ChartContainer` sets FROM a
// token, or one of the four keywords that are not a colour at all.
const PAINT_OK = /^(?:var\(--(?:color|chart)-[a-z0-9-]+\)|none|transparent|currentColor|inherit)$/;
const FONT_OK = /^var\(--font-mono\)$/;
const PAINT_ATTRS = ["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"];
const PAINT_STYLES = ["color", "background-color", "fill", "stroke", "border-color", "outline-color"];

/**
 * Every paint and font under `root` that is not a token, and how many
 * elements carried a paint at all — the witness that the sweep saw a drawn
 * chart rather than an empty frame.
 */
function sweep(root: HTMLElement): { offences: string[]; painted: number } {
  const found: string[] = [];
  let painted = 0;
  for (const el of [root, ...root.querySelectorAll<HTMLElement | SVGElement>("*")]) {
    const where = `<${el.tagName.toLowerCase()} class="${el.getAttribute("class") ?? ""}">`;
    if (PAINT_ATTRS.some((attr) => el.hasAttribute(attr))) painted += 1;
    for (const attr of PAINT_ATTRS) {
      const value = el.getAttribute(attr);
      if (value !== null && !PAINT_OK.test(value)) found.push(`${where} ${attr}="${value}"`);
    }
    const font = el.getAttribute("font-family");
    if (font !== null && !FONT_OK.test(font)) found.push(`${where} font-family="${font}"`);
    for (const prop of PAINT_STYLES) {
      const value = el.style.getPropertyValue(prop);
      if (value && !PAINT_OK.test(value)) found.push(`${where} style ${prop}: ${value}`);
    }
    const styleFont = el.style.getPropertyValue("font-family");
    if (styleFont && !FONT_OK.test(styleFont)) found.push(`${where} style font-family: ${styleFont}`);
    // The series properties themselves must each be a token.
    for (const prop of Array.from(el.style)) {
      if (!prop.startsWith("--chart-")) continue;
      const value = el.style.getPropertyValue(prop).trim();
      const token = /^var\(--color-([a-z0-9-]+)\)$/.exec(value)?.[1];
      if (!token || !TOKENS.has(token)) found.push(`${where} ${prop}: ${value}`);
    }
    for (const value of [el.getAttribute("fill"), el.getAttribute("stroke")]) {
      const token = value && /^var\(--color-([a-z0-9-]+)\)$/.exec(value)?.[1];
      if (token && !TOKENS.has(token)) found.push(`${where} --color-${token} is not a token`);
    }
  }
  return { offences: found, painted };
}

describe("charts go through the one chart component, in tokens only", () => {
  const files = sourceFiles(SRC).map((path) => ({ path: relative(SRC, path), source: readFileSync(path, "utf8") }));
  const chartFiles = files.filter(({ path, source }) => path === CHART_COMPONENT || importsRecharts(source));

  it("finds the chart component and at least one chart", () => {
    expect(TOKENS.size, "parsed no tokens out of globals.css").toBeGreaterThan(10);
    expect(chartFiles.map((f) => f.path)).toContain(CHART_COMPONENT);
    expect(chartFiles.length).toBeGreaterThan(1);
  });

  it("draws every Recharts chart through ChartContainer, and renders each one below", () => {
    const charts = chartFiles.filter((f) => f.path !== CHART_COMPONENT);
    for (const { path, source } of charts) {
      expect(source, `${path} imports Recharts without ChartContainer`).toMatch(/\bChartContainer\b/);
    }
    expect(charts.map((f) => f.path).sort()).toEqual(Object.keys(CHARTS).sort());
  });

  it("writes no colour or font as a literal in any chart file", () => {
    const literal = [
      /#[0-9a-fA-F]{3,8}\b/,
      /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/,
      // A named colour where a paint goes: `fill="red"`, `stroke: "black"`.
      /\b(?:fill|stroke|color|stopColor|backgroundColor)\s*[=:]\s*["'](?!var\(|none|transparent|currentColor)[a-zA-Z]+["']/,
      // A font stack anywhere, rather than the mono token.
      /\bfont(?:Family|-family)\s*[=:]\s*["'](?!var\(--font-)/,
    ];
    let checked = 0;
    for (const { path, source } of chartFiles) {
      // Comments are where this repo explains what a literal was; the rule is
      // about code.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const pattern of literal) {
        expect(code, `${path} carries a literal matching ${pattern}`).not.toMatch(pattern);
        checked += 1;
      }
    }
    expect(checked).toBe(chartFiles.length * literal.length);
  });

  for (const [path, variants] of Object.entries(CHARTS)) {
    for (const [variant, chart] of Object.entries(variants)) {
      it(`${path} (${variant}): every paint and font it renders is a token`, () => {
        render(chart());
        const { offences, painted } = sweep(screen.getByRole("img"));
        expect(offences).toEqual([]);
        // Measured at 27 painted elements for the spend fixture (bars, grid,
        // axis, ticks, labels, budget line). Half of that, so a Recharts upgrade
        // that draws a few marks differently does not flap, while a chart that
        // never drew — an empty span passes the check above — fails here.
        // The donut has no axis or grid: measured at 3 by kind and 5 by tag
        // (one sector each), so its floor is 2 on the same rule.
        expect(painted, "the sweep saw no drawn chart").toBeGreaterThanOrEqual(PAINTED_FLOOR[path] ?? 13);
      });
    }
  }
});
