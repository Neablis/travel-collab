"use client";

import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltipContent, chartGrid, tokenColor, type ChartConfig } from "@/components/ui/chart";
import { DataText } from "@/components/ui/data-text";
import { Heading } from "@/components/ui/heading";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { Text } from "@/components/ui/text";
import { weekOf, type SearchPerformance as Report, type Totals } from "@/lib/adminSearchPerformance";
import { count, percent, shortDay } from "./aiFormat";

// **Search performance** (M65 decision 16): Google's side of search, under the
// Search board. The data arrives as a prop from the page, read behind
// `requireAdmin`; this only draws it. Its shape comes from `lib/`; nothing here reads Google or the cache.
//
// Unavailable, for any reason, it says so in this section alone: the boards above
// it are the tab's, and still render.

const CHART_HEIGHT = 160;
const lineConfig = { clicks: { label: "Clicks", color: "--color-ink" } } satisfies ChartConfig;

type Ready = Extract<Report, { unavailable: false }>;

const position = (value: number) => (value === 0 ? "—" : value.toFixed(1));

const signed = (delta: number, unit: string) =>
  `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${Math.abs(delta).toFixed(delta === 0 ? 0 : 1)}${unit}`;

function change(now: number, before: number): string {
  if (before === 0) return now === 0 ? "no change" : "new";
  return signed(((now - before) / before) * 100, "%");
}

/** Position is a rank, lower better, so it moves in places rather than a percentage. */
function places(now: number, before: number): string {
  return now === 0 || before === 0 ? "no change" : `${signed(now - before, "")} places`;
}

function Figure({ label, value, delta, previous }: { label: string; value: string; delta: string; previous: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-hairline bg-surface px-3.5 py-3">
      <Text as="span" className="text-xs text-slate">
        {label}
      </Text>
      <DataText className="text-xl font-semibold text-ink">{value}</DataText>
      <DataText size="xs">
        {delta} vs {previous}
      </DataText>
    </div>
  );
}

function Figures({ current, previous }: { current: Totals; previous: Totals }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="search-figures">
      <Figure
        label="Clicks"
        value={count(current.clicks)}
        delta={change(current.clicks, previous.clicks)}
        previous={count(previous.clicks)}
      />
      <Figure
        label="Impressions"
        value={count(current.impressions)}
        delta={change(current.impressions, previous.impressions)}
        previous={count(previous.impressions)}
      />
      <Figure label="CTR" value={percent(current.ctr)} delta={change(current.ctr, previous.ctr)} previous={percent(previous.ctr)} />
      <Figure
        label="Average position"
        value={position(current.position)}
        delta={places(current.position, previous.position)}
        previous={position(previous.position)}
      />
    </div>
  );
}

type Hover = { active?: boolean; payload?: readonly { payload?: unknown }[] };

function WeekTooltip({ active, payload }: Hover) {
  const point = payload?.[0]?.payload as Ready["weekly"][number] | undefined;
  if (!active || !point) return null;
  return (
    <ChartTooltipContent
      title={`Week of ${shortDay(point.week)}`}
      lines={[
        { label: "Clicks", value: count(point.clicks), color: tokenColor("--color-ink") },
        { label: "Impressions", value: count(point.impressions), color: tokenColor("--color-slate") },
      ]}
    />
  );
}

function WeeklyLine({ weekly, markers }: Pick<Ready, "weekly" | "markers">) {
  if (weekly.length === 0) return <Text variant="secondary" className="text-sm">No weekly data yet</Text>;
  const weeks = new Set(weekly.map((point) => point.week));
  // Only markers inside the drawn range; one outside would have no x to sit on.
  const drawn = markers.filter((marker) => weeks.has(weekOf(marker.date)));
  const first = weekly[0]!;
  const last = weekly[weekly.length - 1]!;
  return (
    <div className="flex flex-col gap-1.5">
      <ChartContainer
        config={lineConfig}
        height={CHART_HEIGHT}
        label={`Clicks a week from ${shortDay(first.week)} to ${shortDay(last.week)}, with ${drawn.length} SEO release marker${drawn.length === 1 ? "" : "s"}.`}
      >
        <LineChart data={[...weekly]} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} accessibilityLayer={false}>
          <CartesianGrid {...chartGrid} />
          <XAxis dataKey="week" hide />
          <YAxis hide domain={[0, "dataMax"]} />
          <Tooltip content={WeekTooltip} isAnimationActive={false} />
          {drawn.map((marker) => (
            <ReferenceLine
              key={`${marker.date}-${marker.note}`}
              x={weekOf(marker.date)}
              stroke={tokenColor("--color-brand")}
              strokeDasharray="3 3"
            />
          ))}
          <Line dataKey="clicks" type="linear" stroke={tokenColor("--color-ink")} strokeWidth={1.6} dot={false} isAnimationActive={false} />
        </LineChart>
      </ChartContainer>
      <span className="flex justify-between">
        <DataText size="xs">{shortDay(first.week)}</DataText>
        <DataText size="xs">{shortDay(last.week)}</DataText>
      </span>
      {drawn.length > 0 && (
        <ul className="flex flex-col gap-0.5" aria-label="SEO releases">
          {drawn.map((marker) => (
            <li key={`${marker.date}-${marker.note}`}>
              <DataText size="xs">
                {shortDay(marker.date)} · {marker.note}
              </DataText>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Rows({
  label,
  rows,
  note,
}: {
  label: string;
  rows: { name: string; totals: Totals; extra?: string }[];
  note?: string;
}) {
  return (
    <section aria-label={label} className="flex flex-col gap-1">
      <Text as="span" className="text-sm font-semibold text-ink">
        {label}
      </Text>
      {rows.length === 0 ? (
        <Text variant="secondary" className="text-sm">
          No rows in this period
        </Text>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{label.startsWith("Pages by") ? "Kind" : label === "Top queries" ? "Query" : "Page"}</TH>
              <TH>Clicks</TH>
              <TH>Impressions</TH>
              <TH>CTR</TH>
              <TH>Position</TH>
            </TR>
          </THead>
          <TBody>
            {rows.map(({ name, totals, extra }) => (
              <TR key={name}>
                <TD className="max-w-80 truncate" title={name}>
                  {name}
                  {extra ? ` (${extra})` : ""}
                </TD>
                <TD>{count(totals.clicks)}</TD>
                <TD>{count(totals.impressions)}</TD>
                <TD>{percent(totals.ctr)}</TD>
                <TD>{position(totals.position)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      {note && (
        <Text variant="secondary" className="text-xs">
          {note}
        </Text>
      )}
    </section>
  );
}

/** A page's path, since every row is on the one host. */
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

/**
 * Google's side of search for the Search board: the 28-day totals against the
 * 28 before, a weekly line, and the top queries, pages and page kinds. When
 * Search Console cannot be reached it says so in place, so the Umami embed
 * above it is never taken down by Google's outage.
 */
export default function SearchPerformance({ report }: { report: Report }) {
  return (
    <section aria-label="Search performance" className="mt-4 flex flex-col gap-4 border-t border-hairline pt-4">
      <Heading level={4}>Search performance</Heading>
      {report.unavailable ? (
        <Text variant="secondary" className="text-sm">
          Search Console unavailable
        </Text>
      ) : (
        <>
          <Text variant="secondary" className="text-xs">
            {shortDay(report.current.start)} to {shortDay(report.current.end)}, against the 28 days before. Google
            reports two to three days late.
          </Text>
          <Figures current={report.current.totals} previous={report.previous.totals} />
          <WeeklyLine weekly={report.weekly} markers={report.markers} />
          <Rows label="Top queries" rows={report.queries.map((row) => ({ name: row.query, totals: row }))} />
          <Rows label="Top pages" rows={report.pages.map((row) => ({ name: pathOf(row.page), totals: row }))} />
          <Rows
            label="Pages by kind"
            rows={report.kinds.map((row) => ({ name: row.label, totals: row, extra: `${count(row.pages)} pages` }))}
            note={report.kindsTruncated ? "Counts only the top 1,000 pages by clicks; Google returns no more in one query." : undefined}
          />
        </>
      )}
    </section>
  );
}
