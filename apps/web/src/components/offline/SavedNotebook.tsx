"use client";

import { useMemo, type Ref } from "react";
import { repeatTemplate, resolveRepeat, sentenceLines, type ExternalInputs } from "@tc/pages";
import { parsePageDoc, type Page, type PageDoc } from "@tc/contracts";
import { SpendBreakdownChart } from "@/components/pages/blocks/SpendBreakdownChart";
import { SpendByDayChart } from "@/components/pages/blocks/SpendByDayChart";
import { TagBreakdownChart, TagsByDayChart } from "@/components/pages/blocks/TagCharts";
import { MacroView } from "@/components/pages/MacroView";
import { SavedReader } from "@/components/pages/savedReader";
import { MacroEditorContext } from "@/components/pages/editor/MacroEditorContext";
import { ReadOnlyPageDoc, type ReadOnlyWidgets } from "@/components/pages/editor/ReadOnlyPageDoc";
import { EmptyChip } from "@/components/pages/EmptyChip";
import { NO_ONE, PeopleContext, namesOf, personasOf } from "@/components/pages/peopleCore";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import type { SavedTrip } from "@/lib/offline/savedTrip";
import { localTodayIso } from "@/lib/today";
import { useMinuteClock } from "@/lib/useMinuteClock";

const SAVED_READER = { SpendByDayChart, SpendBreakdownChart, TagBreakdownChart, TagsByDayChart };

/** A notebook of the saved trip, its widgets answered from the copy. */
export function SavedNotebook({
  trip,
  pageId,
  headingRef,
}: {
  trip: SavedTrip;
  pageId: string;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const page = trip.views.get(pageId);
  if (page === undefined) {
    // Listed, but its page was not kept. The heading is still what focus moves to.
    return (
      <>
        <Heading level={2} ref={headingRef} tabIndex={-1}>
          {trip.pages.find((listed) => listed.id === pageId)?.title ?? "Notebook"}
        </Heading>
        <Text variant="secondary">This notebook is not saved on this phone.</Text>
      </>
    );
  }
  return (
    <>
      <Heading level={2} ref={headingRef} tabIndex={-1}>
        {page.title}
      </Heading>
      <SavedDocument trip={trip} page={page} />
    </>
  );
}

function SavedDocument({ trip, page }: { trip: SavedTrip; page: Page }) {
  const now = useMinuteClock();
  const external = useMemo<ExternalInputs>(() => {
    const weather = page.context.dateScope === "today" ? (trip.weatherToday ?? trip.weather) : trip.weather;
    return {
      weather: weather === null ? { state: "failed" } : { state: "ready", value: weather },
      notebooks: {
        state: "ready",
        value: {
          pages: trip.pages.map((p) => ({
            id: p.id,
            seedKey: p.seedKey ?? null,
            title: p.title,
            firstLine: p.preview?.firstLine ?? null,
            widgetCount: p.preview?.widgetCount ?? 0,
          })),
        },
      },
    };
  }, [trip, page]);
  const people = useMemo(() => {
    const personas = trip.access === null ? null : personasOf(trip.access.members);
    const names = personas === null ? null : namesOf(personas);
    return { names, personas, guests: trip.access?.guests ?? null, rechecked: NO_ONE, recheck: () => {} };
  }, [trip]);
  const { detail, globals } = trip;
  const { context } = page;
  const widgets: ReadOnlyWidgets = {
    widget: (name, params) => (
      <MacroView detail={detail} context={context} globals={globals} external={external} name={name} params={params} />
    ),
    repeat: (name, params) => {
      const today = localTodayIso(now === null ? new Date() : new Date(now.at));
      const ctx = { trip: detail, page: context, user: null, globals, today, now, external, people: people.names };
      const outcome = resolveRepeat(ctx, name, params);
      if (outcome.status !== "ok") {
        return outcome.status === "empty" ? <EmptyChip tone="muted" label={outcome.emptyText} /> : null;
      }
      const template = repeatTemplate(params);
      if (template === "") return null;
      return sentenceLines(ctx, outcome.over, outcome.items, template).map((line, i) => (
        <p key={i} data-repeat-line className="my-1">
          {line}
        </p>
      ));
    },
  };
  // Also throws on a document from a newer build than this cached page.
  let doc: PageDoc;
  try {
    doc = parsePageDoc(page.content);
  } catch {
    return <Text variant="secondary">This notebook could not be read.</Text>;
  }
  return (
    <MacroEditorContext.Provider value={{ detail, context, user: null, globals, external, now, editing: false }}>
      <PeopleContext.Provider value={people}>
        <SavedReader.Provider value={SAVED_READER}>
          <ReadOnlyPageDoc doc={doc} widgets={widgets} />
        </SavedReader.Provider>
      </PeopleContext.Provider>
    </MacroEditorContext.Provider>
  );
}
