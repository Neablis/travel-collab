import type { ReactElement } from "react";
import { HomeScreen } from "@/components/home/HomeScreen";
import { TripBoardScreen } from "@/components/board/TripBoardScreen";
import { NotebookScreen } from "@/components/pages/NotebookScreen";
import { PageScreen } from "@/components/pages/PageScreen";
import { PageContainer } from "@/components/ui/page-container";
import { EditorHost } from "@/components/trip/context/EditorHost";
import { FocusProvider } from "@/components/trip/context/FocusProvider";
import { LensRouter } from "@/components/trip/context/LensRouter";
import { TripProvider } from "@/components/trip/context/TripProvider";
import { HOME_PATH } from "@/lib/homePath";
import { SITE_NAME } from "@/lib/siteMetadata";

/** A screen the router can draw: what to put on screen, what identifies it, and the tab's title. */
export type DrawnRoute = {
  screen: ReactElement;
  /** The screen's identity: the path only, so a `?view=` or `?day=` change keeps the screen mounted. */
  key: string;
  title: string;
};

/**
 * **The client screens the offline router draws** (ADR-098 decision 5, M69 D2):
 * Home, and under `/trips/<id>` the board, the notebook list and a page. One row
 * per route whose screen is a client component that reads through the cache.
 * Each is the same tree the route's `page.tsx` renders, minus what only the
 * server can supply: Home's list and the board's first reads are left out, so
 * the screen reads for itself and, with no signal, from the device copy.
 *
 * A route not in this table is not drawn offline; the browser does what it
 * always did with it. Keep each row beside its `page.tsx`: a screen added there
 * and not here simply stays online-only.
 *
 * The router loads this module after it mounts, so that pages which never go
 * offline do not parse every screen first.
 */
export function drawRoute(url: URL): DrawnRoute | null {
  const path = url.pathname.replace(/\/+$/, "");
  if (path === HOME_PATH) return { screen: <HomeScreen />, key: path, title: SITE_NAME };
  const trip = /^\/trips\/([^/]+)(\/pages(?:\/([^/]+))?)?$/.exec(path);
  if (trip === null) return null;
  const tripId = decodeURIComponent(trip[1] ?? "");
  const [, , pages, pageId] = trip;
  // The titles are what each route's `metadata` gives online (the board's own; the root's default for the rest).
  if (pages === undefined) return { screen: board(tripId), key: path, title: `Trip plan — ${SITE_NAME}` };
  if (pageId === undefined) return { screen: <NotebookScreen tripId={tripId} />, key: path, title: SITE_NAME };
  const from = url.searchParams.get("from") === "overview" ? "overview" : null;
  return {
    screen: <PageScreen tripId={tripId} pageId={decodeURIComponent(pageId)} from={from} />,
    key: path,
    title: SITE_NAME,
  };
}

/** `(board)/page.tsx`, with `initial={null}` and without the invite toast (it reads the join the server saw). */
function board(tripId: string): ReactElement {
  return (
    <PageContainer as="main" width="full" className="px-0">
      <TripProvider tripId={tripId} initial={null}>
        <FocusProvider>
          <EditorHost>
            <LensRouter>
              <TripBoardScreen tripId={tripId} />
            </LensRouter>
          </EditorHost>
        </FocusProvider>
      </TripProvider>
    </PageContainer>
  );
}
