import type { ReactElement } from "react";
import { TripBoardScreen } from "@/components/board/TripBoardScreen";
import { NotebookScreen } from "@/components/pages/NotebookScreen";
import { PageScreen } from "@/components/pages/PageScreen";
import { PageContainer } from "@/components/ui/page-container";
import { EditorHost } from "@/components/trip/context/EditorHost";
import { FocusProvider } from "@/components/trip/context/FocusProvider";
import { LensRouter } from "@/components/trip/context/LensRouter";
import { TripProvider } from "@/components/trip/context/TripProvider";
import { SITE_NAME } from "@/lib/siteMetadata";

/** A screen of the trip the router can draw: what to put on screen, what identifies it, and the tab's title. */
export type DrawnRoute = {
  screen: ReactElement;
  /** The screen's identity: the path only, so a `?view=` or `?day=` change keeps the screen mounted. */
  key: string;
  title: string;
};

/**
 * **The trip's client screens, as the offline router draws them** (ADR-098
 * decision 5, M69 D2). One row per route under `/trips/<id>` whose screen is a
 * client component that reads through the cache: the board, the notebook list
 * and a page. Each is the same tree the route's `page.tsx` renders, minus what
 * only the server can supply: the board's first reads are `initial={null}`, so
 * `TripProvider` reads for itself and, with no signal, from the device copy.
 *
 * A route not in this table is not drawn offline; the browser does what it
 * always did with it. Keep each row beside its `page.tsx`: a screen added there
 * and not here simply stays online-only.
 */
export function drawTripRoute(tripId: string, url: URL): DrawnRoute | null {
  const base = `/trips/${tripId}`;
  const path = url.pathname.replace(/\/+$/, "");
  // The titles are what each route's `metadata` gives online (the board's own; the root's default for the rest).
  if (path === base) return { screen: board(tripId), key: path, title: `Trip plan — ${SITE_NAME}` };
  if (path === `${base}/pages`) return { screen: <NotebookScreen tripId={tripId} />, key: path, title: SITE_NAME };
  const page = new RegExp(`^${base}/pages/([^/]+)$`).exec(path);
  if (page !== null) {
    const from = url.searchParams.get("from") === "overview" ? "overview" : null;
    return {
      screen: <PageScreen tripId={tripId} pageId={decodeURIComponent(page[1] ?? "")} from={from} />,
      key: path,
      title: SITE_NAME,
    };
  }
  return null;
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
