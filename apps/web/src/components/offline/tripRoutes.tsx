import type { ReactElement } from "react";
import { TripBoardScreen } from "@/components/board/TripBoardScreen";
import { NotebookScreen } from "@/components/pages/NotebookScreen";
import { PageScreen } from "@/components/pages/PageScreen";
import { PageContainer } from "@/components/ui/page-container";
import { EditorHost } from "@/components/trip/context/EditorHost";
import { FocusProvider } from "@/components/trip/context/FocusProvider";
import { LensRouter } from "@/components/trip/context/LensRouter";
import { TripProvider } from "@/components/trip/context/TripProvider";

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
export function drawTripRoute(tripId: string, url: URL): ReactElement | null {
  const base = `/trips/${tripId}`;
  const path = url.pathname.replace(/\/+$/, "");
  if (path === base) return board(tripId);
  if (path === `${base}/pages`) return <NotebookScreen tripId={tripId} />;
  const page = new RegExp(`^${base}/pages/([^/]+)$`).exec(path);
  if (page !== null) {
    const from = url.searchParams.get("from") === "overview" ? "overview" : null;
    return <PageScreen tripId={tripId} pageId={decodeURIComponent(page[1] ?? "")} from={from} />;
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
