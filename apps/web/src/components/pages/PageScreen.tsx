"use client";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Page as PageShape, PAGE_CHANGED_CODE, type Page, type PageDoc, type ResetPageResult, type TripDetail, type TripGlobals, type TripMemberProfile, type TripRole } from "@tc/contracts";
import { readPageView, restorePageVersion, updatePage } from "@/lib/pagesClient";
import { QUEUED_CODE } from "@/lib/net";
import { conflicts, useConflict } from "@/lib/offline/conflicts";
import { outbox, useOutboxWaiting } from "@/lib/offline/outbox";
import { ConflictBar } from "@/components/offline/ConflictBar";
import { fetchTripAccess, fetchTripDetail, fetchTripGlobals, fetchTripHistory } from "@/lib/apiClient";
import { cachedRead, DEDUPE, invalidate } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { PeopleProvider, personasOf } from "./people";
import { headSeqOf, useTripBroadcast } from "@/components/trip/context/broadcast";
import { usePreferences } from "@/components/account/PreferencesProvider";
import { PageContainer } from "@/components/ui/page-container";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Heading } from "@/components/ui/heading";
import { publicNotebookLink } from "@/lib/publicNotebookLink";
import { MakePublicDialog } from "./MakePublicDialog";
import { PageTitle } from "./PageTitle";
import { SaveAsTemplate } from "./SaveAsTemplate";
import { ResetToDefault } from "./ResetToDefault";
import { Banner } from "@/components/ui/banner";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { PageEditor, sameDocument } from "@/components/pages/editor/PageEditor";
import { insertRepeatAt, repeatAt } from "@/components/pages/editor/RepeatNodeExtension";
import { WidgetSettings } from "@/components/pages/editor/WidgetSettings";
import { winningReport, type SelectedWidget } from "@/components/pages/editor/MacroEditorContext";
import { WidgetInsert, type InsertedNode } from "@/components/pages/WidgetInsert";
import { NO_WIDGET_FILTER, type WidgetFilter } from "@/components/pages/WidgetPicker";
import { Button } from "@/components/ui/button";
import type { Editor } from "@tiptap/react";
import { ReadOnlyPageDoc } from "@/components/pages/editor/ReadOnlyPageDoc";
import {
  inspectStoredPageDoc,
  toStoredPageDoc,
  type StoredPageDoc,
} from "@/components/pages/editor/storedPageDoc";
import { AssistantRail, type RailTab } from "@/components/assistant/AssistantRail";
import { readLastRailTab, rememberRailTab } from "@/components/assistant/lastTab";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { hasTripChat, tripHasChat, tripIsSolo, useTripChat } from "@/components/chat/useTripChat";
import { AssistantBubble } from "@/components/assistant/AssistantBubble";
import { useDeclinePhoneAsk, usePhoneAskEntry } from "@/components/nav/phoneAsk";
import { phoneAskContext } from "@/components/assistant/phoneAskContext";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/cn";
import { Sheet } from "@/components/ui/sheet";
import { useIsPhone } from "@/lib/useIsPhone";
import { useAskThread } from "@/components/assistant/useAskThread";
import { useEditSession } from "./useEditSession";
import { forgetPageDraft, pageDocText, readPageDraft, rememberPageDraft, type PageDraft } from "./pageDraft";
import type { ApiError } from "@/lib/apiClient";
import { usePublishSaveState } from "@/components/SaveLight";
import { boardMode, canEditNotebook } from "@/lib/tripRole";
import { useAssistantVisibility } from "@/components/assistant/useAssistantVisibility";
import { useTripSuggestions } from "@/components/trip/context/useTripSuggestions";
import { chatCommand, notebookEditingCommand } from "@/components/palette/commands";
import { PAGE_SOURCES, usePaletteSource } from "@/components/palette/paletteRegistry";
import type { DroppedInsert, PageNode } from "@tc/contracts";
import type { AskEventHandler } from "@/components/assistant/useAskThread";
import { getMacro } from "@tc/pages";

type Status = "loading" | "ready" | "error";

// What the assistant says when a turn wanted to write into a page that is being
// read rather than edited. It names the control that would let it through,
// because "I can't do that here" without one is a dead end.
// Since 2026-09-27 it reaches only a reader who may NOT edit: an editor's page
// is switched to Editing and the insert lands.
const READING_REFUSAL = "I drafted that, but you can only read this page, so it was not put in.";

// The same refusal for the moment there is no editor to insert into at all.
const NO_EDITOR_REFUSAL = "I drafted that, but the page was not ready to take it — ask again to put it in.";

/** One turn's nodes waiting to land, and how the chat should describe them. */
interface PendingInsert {
  nodes: PageNode[];
  patchAnswer: Parameters<AskEventHandler>[1];
  stopped: boolean;
  switched: boolean;
}

/** How long a Reading turn's inserts wait for the editor to become editable before the turn says so. */
const EDITOR_READY_TIMEOUT_MS = 5_000;
/** How long *Make public* waits for the edit it would preview to be saved. */
const MAKE_PUBLIC_SAVE_WAIT_MS = 5_000;

/** What the chat says when the assistant turned Editing on to do its job. */
function switchedToEditing(blocks: number): string {
  return `Switched to Editing to add ${blocks} block${blocks === 1 ? "" : "s"}.`;
}

/**
 * What a turn that was cut short says about what it DID put in (S1 of #252's
 * review): the page changed, so the chat has to say by how much, or the edit
 * reads as a mystery and asking again inserts it twice.
 */
function stoppedPartway(blocks: number): string {
  return `Stopped partway — ${blocks} block${blocks === 1 ? " was" : "s were"} added to the page.`;
}

/**
 * The line the SERVER's account of a turn adds under the model's own
 * (KI-2026-09-26-r): what it asked for and did not land. On 2026-09-26 a turn
 * whose every widget was refused told the reader "I've added…", and nothing on
 * screen said otherwise. The name is the widget's own title where the registry
 * knows it, and the reason is the refusal's own words.
 */
function droppedNotice(dropped: readonly DroppedInsert[]): string {
  const lines = dropped.map((entry) => `${getMacro(entry.name)?.title ?? entry.name}: ${entry.reason}`);
  return `Not added to the page — ${lines.join("; ")}`;
}

// Why this screen is the place ADR-038 decision 4 lives: it owns the write.
// The loss the ADR is about is not a bad migration, it is this component
// writing `getJSON()` back over a document the editor never understood, at the
// end of the first edit session after mounting it. The refusal has to happen before `PageEditor` renders,
// because by the time TipTap has fallen back to an empty document the content
// is already gone from memory.
//
/**
 * **An open notebook's shape while its reads are in flight** — the toolbar row
 * (back link left, the mode toggle right) and the document card with its title
 * and a few lines of prose, at the loaded card's own padding, so nothing jumps
 * when the real page replaces it. No widget rail: it only exists in Editing,
 * which a notebook does not open in.
 */
/**
 * **The page's own toolbar and card, row for row** (Mitchell, Vercel Toolbar
 * on a phone: *"The skeleton for a notebook page looks nothing like the real
 * page … the header and breadcrumbs, can fit more"*).
 *
 * The toolbar is the loaded one's classes and its controls' boxes: the
 * breadcrumb as three crumbs — the trip's name a bone, *Notebook* written out
 * (it is the same words and the same destination on every page, so it is
 * chrome, not data), the page's title a bone — then *Edit page* at the 44px
 * floor it has there (a phone's Ask is the tab bar's, not this row's). The card is
 * `Card`'s raised box with the title row (an `h1` line box and the pennant's
 * square) and the document's lines under it.
 */
function NotebookSkeleton({ tripId }: { tripId: string }) {
  return (
    <PageContainer as="main">
      <SkeletonRegion label="Loading this notebook" className="flex flex-col">
        <div className="mt-3 mb-3 flex flex-wrap items-center justify-between gap-3 md:my-0 md:py-3" data-testid="notebook-skeleton">
          <div className="flex min-w-0 items-center gap-1.5 text-sm">
            <span className="flex min-w-0 items-center py-1.5">
              <Skeleton circle className="h-3 w-20" />
            </span>
            <span aria-hidden className="text-border-strong">
              /
            </span>
            <Link href={`/trips/${tripId}/pages`} className="shrink-0 whitespace-nowrap text-slate no-underline hover:text-ink">
              Notebook
            </Link>
            <span aria-hidden className="text-border-strong">
              /
            </span>
            <Skeleton circle className="h-3 w-16" delay={2} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-11 w-24 fine:h-9" delay={2} />
          </div>
        </div>
        <div className="rounded-md border border-hairline bg-surface px-5 py-6 shadow-raised sm:px-12 sm:py-10">
          <div className="flex items-start gap-3">
            <span className="block min-w-0 flex-1 font-display text-2xl">
              <Skeleton className="inline-block h-7 w-1/2 align-middle" delay={2} />
            </span>
            <span className="flex size-11 shrink-0 items-center justify-center fine:size-7.5">
              <Skeleton circle className="size-7.5" delay={2} />
            </span>
          </div>
          <div className="mt-6 flex flex-col gap-3">
            {["w-full", "w-11/12", "w-4/5", "w-full", "w-2/3"].map((width, line) => (
              <Skeleton key={line} className={`h-3.5 ${width}`} delay={3} data-testid="notebook-skeleton-line" />
            ))}
          </div>
        </div>
      </SkeletonRegion>
    </PageContainer>
  );
}

// `Banner` rather than a hand-rolled box: it already carries `role="status"`
// and the palette's own `warning` tokens. The first draft of this used
// `bg-amber-50`, which renders as nothing at all — `globals.css` sets
// `--color-*: initial`, so Tailwind's default palette does not exist here.
function LockedNotice({ children }: { children: ReactNode }) {
  return <Banner variant="warning" className="mb-3">{children}</Banner>;
}

// SPEC §35.3: *"Editing a notebook page always has a way back to the trip."*
// It used to be "← Notebooks", which went one level up and left the trip two
// clicks away. Now `← Japan / Notebook / <page>`: the first crumb is the way
// out and is drawn like it (brand, 600); the page is where you are, so it is
// `aria-current` and not a link.
//
// The trip's name up to its first ':' — "[Seed] Japan: Tokyo → Kyoto" is a
// title and a subtitle, and a crumb only has room for the title. From
// Overview's Edit it says "overview" too, and both go to `/trips/:id` because
// Overview is what a bare trip URL opens on. Before the trip has loaded (only
// the error branch can be reached that way) it says "Trip", which is true and
// still leads out.
//
// The trip crumb is the one that gives way on a narrow screen: a long trip
// name was one unbreakable run, and at 390px it pushed the page 140px wide
// and the fixed tab bar with it (PR #367's preview walk). It truncates; the
// link's text — so its accessible name — stays whole, and `title` shows it.
function PageBreadcrumb({
  tripId,
  tripName,
  from,
  title,
}: {
  tripId: string;
  tripName: string | null;
  from: "overview" | null;
  title: string | null;
}) {
  const name = tripName === null ? "Trip" : (tripName.split(":")[0] ?? tripName).trim();
  const first = from === "overview" && tripName !== null ? `${name} overview` : name;
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
      <Link href={`/trips/${tripId}`} title={first} className="min-w-0 truncate py-1.5 font-semibold text-brand no-underline">
        {`← ${first}`}
      </Link>
      <span aria-hidden className="text-border-strong">
        /
      </span>
      <Link href={`/trips/${tripId}/pages`} className="shrink-0 whitespace-nowrap text-slate no-underline hover:text-ink">
        Notebook
      </Link>
      {title !== null && (
        <>
          <span aria-hidden className="text-border-strong">
            /
          </span>
          <span aria-current="page" className="max-w-65 truncate whitespace-nowrap text-ink">
            {title}
          </span>
        </>
      )}
    </nav>
  );
}

// Renders one page's editor. Fetches the page + the trip's detail (the same
// `fetchTripDetail` the board/lens system uses — pages don't need
// `TripProvider`'s optimistic-update machinery, they never write planning
// data) and wires `PageEditor`'s `value`/`onChange` to
/**
 * Displays a trip page and supports safe editing, widget insertion, autosaving, and assistant interactions.
 *
 * @param tripId - Identifier of the trip containing the page
 * @param pageId - Identifier of the page to display
 */
export function PageScreen({
  tripId,
  pageId,
  from = null,
}: {
  tripId: string;
  pageId: string;
  /**
   * Where the reader came from, off the route's `?from=` (M27 D6). Only
   * `"overview"` means anything: Overview's **Edit** sent them, so the page
   * opens in Editing and the first crumb goes back to Overview by name. A
   * prop rather than `useSearchParams` so the route decides what it trusts
   * and this component stays renderable without a router.
   */
  from?: "overview" | null;
}) {
  const [page, setPage] = useState<Page | null>(null);
  // M58: the live public link's token, from the page's own read so a viewer
  // sees the chip too, and whether the server lets this notebook be public at
  // all. The dialog moves the token as the editor publishes or retracts.
  const [publicToken, setPublicToken] = useState<string | null>(null);
  const [publishable, setPublishable] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [trip, setTrip] = useState<TripDetail | null>(null);
  // Names the document card after its own `h1`, so the card is an `article`
  // with the notebook's title — what a screen reader lands on, and how a test
  // says a control is ON the notebook rather than in the toolbar above it.
  const titleId = useId();
  // The account, for account-scope widgets (ADR-037 open question 2), READ FROM
  // THE PROVIDER the whole app shell already mounts (`(app)/layout.tsx`).
  //
  // It used to be a `fetchPreferences()` of its own into local state, which was
  // wrong twice: it duplicated the request on every notebook page, and — the
  // part that showed — `PreferencesProvider` updates the moment someone saves
  // in Account settings while this snapshot only refreshed on a route change,
  // so `account.name` went stale against a value the same session had just
  // changed. Found by Copilot on PR 139.
  //
  // `usePreferences` answers the defaults rather than throwing when no provider
  // is above it, which keeps the fail-soft rule the old comment described: a
  // notebook that will not open because a preferences read failed is a worse
  // outcome than one widget rendering "not set up", and the defaults
  // (`displayName: null`) are exactly what "not set up" renders from.
  const user = usePreferences();
  // The assistant's PRESENTATION turns on this, and after §23 that is the only
  // thing left that does. `AssistantRail` gates itself on nothing, so choosing
  // sheet-or-floating is the caller's and there is no CSS breakpoint that can
  // make the choice — which is the one job this hook still has here. The entry
  // point no longer needs it: it is the tab bar's Ask item on a phone, so it is
  // right at first paint where an `isPhone` branch around it was one frame
  // late on every phone load. SPEC §13.5 still forbids anything floating over
  // data on a phone, which is why the bubble below stays desktop-only.
  const isPhone = useIsPhone();
  // Reading vs Editing — §18's one control with two states. Reading is the
  // traveller's view: no sidebar, no chrome row, no compose box, and the
  // document is read-only.
  //
  // **Opens in READING**, on Mitchell's call after walking the preview
  // (2026-09-04): *"reading should be default state, it opened in editing for
  // me"*. This reverses an earlier correction of mine, and the reason that
  // correction existed is worth keeping: making Reading the default the first
  // time broke `m7-solo-delight.spec.ts`'s hand-typed-prose walk, which clicks
  // into the page and types. That spec now clicks "Edit page" first — the right
  // fix, since a test that walks authoring should say so, rather than the
  // default silently being whatever an old spec assumed.
  //
  // **Except when Overview's Edit sent you here** (M27 D6): the button said
  // Edit, so the page it opens is being edited. Only for someone who can — the
  // link is withheld from viewers, but a URL can be typed — so it opens in
  // Reading like any page and switches to Editing once the role read says the
  // reader is not a viewer. Not before: opening in Editing and switching off
  // put a viewer in the editor until the read landed. A read that fails is no
  // answer, so it stays in Reading.
  //
  // **A viewer cannot edit a notebook at all** (Mitchell, 2026-10-01). The
  // toggle used to be offered to everyone, "the server is the boundary" — and
  // the server is, but that put a viewer in an editor whose every save came
  // back 403. So the role is read on EVERY arrival now, and `editRole` decides
  // whether there is a way into Editing:
  //
  // - `pending`: no answer yet. The toggle renders NOTHING — offering "Edit
  //   page" and then withdrawing it is a flash of a control a viewer may not
  //   use, and an editor's toggle appearing a beat late (usually with the page
  //   itself, the reads run together) is the less jarring of the two.
  // - `reader`: a viewer, or a suggester (spec §2.2: they suggest on the board
  //   only). No toggle, and Editing can never be entered — the assistant's
  //   switch below asks the same question (`canEditNotebook`).
  // - `unknown`: the read failed. Not an answer that says viewer, so the toggle
  //   is offered, exactly as the board stays live when TripProvider's read
  //   fails; the server refuses whatever a real viewer then tries.
  // - `writer`: owner or editor.
  const [editing, setEditing] = useState(false);
  const [editRole, setEditRole] = useState<"pending" | "reader" | "unknown" | "writer">("pending");
  // The same read's members and role, for the chat: whether there is one, who
  // wrote each line, and what this reader may do to it (M52).
  const [members, setMembers] = useState<readonly TripMemberProfile[] | null>(null);
  const [myRole, setMyRole] = useState<TripRole | null>(null);
  // Whether that read refused this reader, null until it settles. A 4xx is
  // the server saying no; a 5xx or a dropped connection says nothing of who
  // this is, so it is no refusal.
  const [accessRefused, setAccessRefused] = useState<boolean | null>(null);
  // An invite still out: the poll runs on a solo trip for it, as the board's
  // does, so the one who accepts is seen within an interval.
  const [inviteOut, setInviteOut] = useState(false);
  // The load's read and a poll's re-read can cross. A re-read lands only if it
  // is the newest read STARTED; the load's, only if no re-read has ANSWERED
  // since it started (PR 537 round 13). The load's is the one that settles
  // `editRole` from pending, so a re-read that fails or never lands must not
  // drop it: that left an editor with no way into Editing until a reload.
  const accessTicket = useRef(0);
  const answeredTicket = useRef(0);
  // Whether a read has settled the role since this load began. Overview's Edit
  // enters Editing on the FIRST answer, whichever read gives it (round 14): a
  // later re-read must not pull back into Editing someone who left it.
  const roleSettled = useRef(false);
  // For the save, whose callback is the one captured when the typing happened.
  const editRoleRef = useRef(editRole);
  editRoleRef.current = editRole;
  // The `accessRev` the members above are from, so the poll re-reads them
  // only when someone has joined or left (`onAccessRevision`).
  const seenAccessRev = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    ++accessTicket.current;
    const ticket = ++answeredTicket.current;
    roleSettled.current = false;
    setEditRole("pending");
    void cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)).then((access) => {
      if (cancelled || ticket !== answeredTicket.current) return;
      setMembers(access.ok ? access.value.members : null);
      setMyRole(access.ok ? access.value.myRole : null);
      setAccessRefused(!access.ok && access.error.status >= 400 && access.error.status < 500);
      setInviteOut(access.ok && access.value.invites.some((i) => i.status === "pending"));
      if (access.ok) seenAccessRev.current = access.value.accessRev ?? null;
      const role = !access.ok ? "unknown" : canEditNotebook(access.value.myRole) ? "writer" : "reader";
      setEditRole(role);
      roleSettled.current = true;
      if (role === "reader") setEditing(false);
      if (role === "writer" && from === "overview") setEditing(true);
    });
    return () => {
      cancelled = true;
    };
  }, [from, tripId]);
  // **Joins and leaves, as the board sees them** (PR 537 round 12): whether
  // there is a chat at all hangs on the member count, so a count read once
  // left the notebook offering Chat on a trip gone solo, and none to the one
  // someone just joined. The board's rule (`TripProvider`'s
  // `onAccessRevision`): with no baseline the first rev becomes it, and a
  // failed re-read keeps the last good answer and leaves the rev unseen, so
  // the next poll retries.
  //
  // **And the role, so the page holds one answer to it** (round 13): an editor
  // made a viewer leaves Editing and loses the toggle, as a load would have
  // left them. Leaving Editing commits the session, and a save refused for the
  // role keeps the document in this browser like any refused save, held for
  // a later visit with the role given back (the held-draft rule below).
  const onAccessRevision = (rev: string) => {
    if (seenAccessRev.current === null) {
      seenAccessRev.current = rev;
      return;
    }
    if (rev === seenAccessRev.current) return;
    const ticket = ++accessTicket.current;
    invalidate(tripKeys.access(tripId));
    void cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)).then((access) => {
      if (ticket !== accessTicket.current || !access.ok) return;
      setMembers(access.value.members);
      setMyRole(access.value.myRole);
      setAccessRefused(false);
      setInviteOut(access.value.invites.some((i) => i.status === "pending"));
      seenAccessRev.current = access.value.accessRev ?? rev;
      answeredTicket.current++;
      const writes = canEditNotebook(access.value.myRole);
      setEditRole(writes ? "writer" : "reader");
      if (!writes) setEditing(false);
      else if (!roleSettled.current && from === "overview") setEditing(true);
      roleSettled.current = true;
    });
  };
  const mayToggleEditing = editRole === "writer" || editRole === "unknown";
  // **The rail's filter lives here because the rail does not.** §26 gives the
  // right column two states, and selecting a widget swaps the insert rail out
  // for that widget's settings — unmounting the picker. Owned inside it, the
  // kind filter reset to All on every return, so working through one kind meant
  // re-picking it after each insert (Mitchell, 2026-09-20). This component
  // spans both column states, so it is the nearest thing that survives the
  // swap.
  //
  // It deliberately does NOT reset when Editing closes: coming back to a page
  // you were part-way through narrowing should find it as you left it, and the
  // filter is fully visible in the control, so nothing is hidden by remembering
  // it.
  const [widgetFilter, setWidgetFilter] = useState<WidgetFilter>(NO_WIDGET_FILTER);
  // The live editor, handed up by `PageEditor` so the sidebar — which sits
  // beside the editor, not inside it — can insert at the cursor.
  const [editor, setEditor] = useState<Editor | null>(null);
  // Same fail-soft rule as `user` above, and for the same reason.
  const [globals, setGlobals] = useState<TripGlobals | null>(null);
  // Whether the first globals read has answered, either way: the page keeps
  // its skeleton until then, so the widgets that read places and zones from
  // the globals are drawn once at their final height, not twice on screen.
  const [globalsSettled, setGlobalsSettled] = useState(false);

  // SPEC §26: the widget whose settings the side channel is showing.
  //
  // **Cleared by KEY, not by the null the reporter sends.** Every mounted node
  // view runs the same effect, so on a click that moves the selection from A to
  // B, A's effect (`selected` went false -> report null) and B's (`selected`
  // went true -> report B) both run, in an order React decides. Dropping the
  // selection on any null would let A's clear land after B's set and close the
  // panel that had just opened. Matching the key means a clear only wins if the
  // widget currently being shown is the one saying it lost selection.
  const [selectedWidget, setSelectedWidget] = useState<SelectedWidget | null>(null);
  // **Every report lands in a queue, and the queue is resolved once, after all
  // of this commit's effects have run.**
  //
  // Each mounted node view reports independently, so a click that moves the
  // selection from A to B fires A's "lost it" and B's "have it" in an order
  // React decides — which is DOCUMENT order, not the order the user did
  // anything in. Three shapes of this have now failed:
  //
  //  - Applying a bare `null` immediately let A's clear land after B's set and
  //    close the panel that had just opened.
  //  - Ignoring a `null` unless its key matched the widget on show fixed that
  //    and introduced a worse one: a node view REMOUNTS when its attrs change,
  //    which is every rebind, so afterwards it reported a different `useId`
  //    than the panel was holding — and its clear was discarded forever. The
  //    symptom was a settings panel that would not close once you had used it.
  //  - Deferring to a microtask and taking the LAST writer fixed both of those
  //    and left the first one half-alive. Last-writer-wins is still document
  //    order: selecting a widget that sits EARLIER in the page than the one
  //    already open means B reports first and A's clear lands second, so the
  //    panel closes instead of moving. Mitchell, on the preview: *"opening edit
  //    ui is inconsistent, not sure why it sometimes works and sometimes
  //    doesnt"* — the thing that decides is which of the two widgets is higher
  //    up the document. CodeRabbit found the same race from the other end.
  //
  // **The rule is: a non-null report beats a null one in the same flush.** Not
  // key matching, which the remount defeats — a claim always wins over a
  // release, because the only way to get both in one commit is a selection
  // MOVING, and the claim is where it moved to. Every report being null is the
  // only state that means nothing is selected: a click into the prose, or the
  // selected widget being deleted (which `MacroNodeView`'s unmount cleanup
  // reports, or the panel would go on showing a widget that is gone).
  const pendingReports = useRef<(SelectedWidget | null)[]>([]);
  const flushScheduled = useRef(false);
  const handleWidgetSelected = useCallback((selection: SelectedWidget | null, _reporterKey: string) => {
    pendingReports.current.push(selection);
    if (flushScheduled.current) return;
    flushScheduled.current = true;
    queueMicrotask(() => {
      flushScheduled.current = false;
      const reports = pendingReports.current;
      pendingReports.current = [];
      // The last CLAIM, or null when nobody claimed it this flush. The rule and
      // its reasoning live beside the type — `winningReport`.
      const next = winningReport(reports);
      setSelectedWidget((current) => {
        if (next === null) return null;
        // **Keep the existing object when nothing has actually changed.**
        //
        // The reporter is a node view effect, and the `params` it sends is
        // `node.attrs.params ?? {}` — a fresh object on every render. Storing
        // it unconditionally re-renders this screen, which re-renders the node
        // view, which reports a new object: a loop that does not settle, and
        // the panel it is rendering flickers out of the DOM between frames.
        if (
          current !== null &&
          current.name === next.name &&
          JSON.stringify(current.params) === JSON.stringify(next.params)
        ) {
          return current;
        }
        return next;
      });
    });
  }, []);
  // **A click anywhere but the widget or its settings deselects it** (Mitchell,
  // PR 221 preview: *"Selecting anywhere other than the widget or the widget
  // sidebar editor should deselect the widget"*). A widget is selected as a
  // ProseMirror node selection, and a click outside the editor leaves that
  // selection where it was, so the panel stayed open until a free spot in the
  // prose was clicked. Clicks inside the editor are ProseMirror's own; the
  // settings column, and the popovers and sheet its controls open (portalled
  // to the body), keep the selection, because they are how it is changed.
  useEffect(() => {
    if (!editing || editor === null) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || editor.isDestroyed) return;
      if (editor.view.dom.contains(target)) return;
      if (target.closest('[data-widget-panel], [role="dialog"], [data-radix-popper-content-wrapper]')) return;
      const { selection, doc, tr } = editor.state;
      if (!(selection instanceof NodeSelection)) return;
      editor.view.dispatch(tr.setSelection(TextSelection.near(doc.resolve(selection.to))));
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [editing, editor]);
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<string | null>(null);
  // The verdict on the document AS LOADED, taken once. It is deliberately not
  // recomputed from `page.content` as the user types: the question decision 4
  // asks is "was the thing we were handed safe to open", and re-asking it of
  // the editor's own output would let a session that started locked silently
  // unlock itself the moment TipTap emitted a document we happen to like.
  const [stored, setStored] = useState<StoredPageDoc | null>(null);
  // Set when the editor hands back something `PageDoc` cannot parse. It latches
  // for the session: whatever produced one unstorable document will produce the
  // next one too, and a screen that resumes autosaving after a single refusal
  // is a screen that eventually writes one.
  const [unstorable, setUnstorable] = useState(false);
  // The same latch, readable before the re-render that shows it: the editor
  // can emit again in the gap, and that document must not reach the session.
  const unstorableRef = useRef(false);
  // The server's `updatedAt` for the version this screen last knew, which a
  // browser-local draft records as its base (`pageDraft.ts`) and every
  // ordinary commit names as `expectedUpdatedAt`. `baseDocRef` is that
  // version's document, which is how a refusal caused only by a rename is told
  // apart from one caused by somebody else's words.
  const baseRef = useRef<string | null>(null);
  const baseDocRef = useRef<unknown>(null);
  // The newest document handed to the session, so a refused save keeps what
  // was typed while it was in flight as well as what it sent.
  const latestDocRef = useRef<PageDoc | null>(null);
  // The last document this screen put in the outbox: what a replayed refusal holds, if nothing else queued since.
  const queuedDocRef = useRef<PageDoc | null>(null);
  // A draft that cannot simply be applied, because the page has been written
  // since it was typed: from an earlier visit, or `refused` by the server just
  // now. Offered, never applied unasked.
  const [offeredDraft, setOfferedDraft] = useState<(PageDraft & { demoted?: boolean }) | null>(null);
  // A draft the load found, held until the role is known (Copilot, PR #280).
  // See the effect after `restoreDraft`.
  const heldDraft = useRef<PageDraft | null>(null);
  // The edit session, for the load effect below, which is declared before it.
  const sessionRef = useRef<{ change: (doc: PageDoc) => void; flush: (maxWaitMs?: number) => Promise<boolean> } | null>(null);

  // The trip's head as far as this screen knows it — the cursor
  // `useTripBroadcast` polls from. See the subscription below.
  const headSeq = useRef(0);
  useEffect(() => {
    let cancelled = false;
    // Through the cache `OverviewLens` reads, at its window (PR #384 review):
    // a page opened from the board's Overview finds the globals it just read,
    // and the skeleton is not held for a second round trip.
    void cachedRead(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), {
      dedupeMs: DEDUPE.DOCUMENT,
    }).then((r) => {
      if (cancelled) return;
      if (r.ok) setGlobals(r.value);
      setGlobalsSettled(true);
    });
    // Through the cache TripProvider reads, so arriving from the board reuses
    // the history it just fetched. A stale or failed read can only put the
    // cursor BEHIND the detail, which costs one redundant refetch on the first
    // poll — the safe direction, where ahead would hide a change.
    void cachedRead(tripKeys.history(tripId), () => fetchTripHistory(tripId)).then((r) => {
      if (!cancelled && r.ok) headSeq.current = headSeqOf(r.value);
    });
    // Both through the read cache, and at no window: this screen has always read
    // them anew on open. Going through it is what lets the device copy hold them
    // and answer when the network cannot (ADR-098); nothing here knows that.
    void Promise.all([
      readPageView(tripId, pageId, { dedupeMs: 0 }),
      cachedRead(tripKeys.detail(tripId), () => fetchTripDetail(tripId), { dedupeMs: 0 }),
    ]).then(([viewResult, tripResult]) => {
      if (cancelled) return;
      if (!viewResult.ok) {
        setError(viewResult.error.message);
        setStatus("error");
        return;
      }
      if (!tripResult.ok) {
        setError(tripResult.error.message);
        setStatus("error");
        return;
      }
      const loaded = viewResult.value.page;
      const inspected = inspectStoredPageDoc(loaded.content);
      baseRef.current = loaded.updatedAt;
      baseDocRef.current = loaded.content;
      latestDocRef.current = null;
      // A draft only ever meets an editable page: a locked one is locked
      // precisely so nothing gets written over it.
      let draft = inspected.status === "mountable" ? readPageDraft(pageId) : null;
      if (draft !== null && sameDocument(draft.doc, toStoredPageDoc(loaded.content))) {
        // The write it was kept against landed after all.
        forgetPageDraft(pageId);
        draft = null;
      }
      // What to DO with it waits for the role — see `heldDraft`. The page
      // opens on what the server holds meanwhile.
      heldDraft.current = draft;
      setPage(loaded);
      setPublicToken(viewResult.value.publicToken);
      setPublishable(viewResult.value.publishable);
      setStored(inspected);
      setTrip(tripResult.value);
      setStatus("ready");
    });
    return () => {
      cancelled = true;
    };
  }, [tripId, pageId]);

  // **Live chips: the trip moving re-resolves every widget, with nobody
  // editing the page** (M14 gate; KI-2026-09-05-i item 5). This screen used to
  // read the trip once, so a stop moved in another tab or by a co-traveller
  // kept rendering until a reload.
  //
  // **The board's poll, not a second refresh model.** `useTripBroadcast` is
  // the one seam that knows how news of this trip arrives (ADR-049 Decision 3),
  // and it is gated the way the board is: a timer only when there is a second
  // member, one read on coming back to the tab regardless. The KI's warning was
  // that a notebook-only refresh would create the asymmetry it described, so
  // this subscribes to the same source rather than growing its own.
  //
  // **Only `trip` and `globals` are refetched — never the page.** The
  // document is not what moved, and replacing it would clobber an author
  // mid-edit (KI-2026-09-22-d is where a remote edit to the DOCUMENT stays
  // deliberately unshown). Widget values resolve from `trip` on every render
  // through `MacroEditorContext`, so new detail is all a chip needs, in Reading
  // and in Editing alike.
  const refreshes = useRef(0);
  const [chatRev, setChatRev] = useState<string | null>(null);
  const [accessLost, setAccessLost] = useState(false);
  const refreshTrip = useCallback(
    (head: number) => {
      // Latest wins. Two polls' refetches can land out of order, and the older
      // one arriving second would put back the trip the newer one replaced.
      const mine = ++refreshes.current;
      // So the next arrival at the board is not answered out of a cache entry
      // this poll has just proved stale.
      invalidate(tripKeys.all(tripId));
      void Promise.all([fetchTripDetail(tripId), fetchTripGlobals(tripId)]).then(([tripResult, globalsResult]) => {
        if (mine !== refreshes.current) return;
        // Silent on failure, as the board's refetch is: the cursor stays put,
        // so the next poll reports the same news and this tries again.
        if (!tripResult.ok) return;
        setTrip(tripResult.value);
        // The detail was read after the poll saw `head`, so it is at least
        // that new — a later poll from here reports only what is newer.
        headSeq.current = Math.max(headSeq.current, head);
        if (globalsResult.ok) setGlobals(globalsResult.value);
      });
    },
    [tripId],
  );

  // **One write per editing session**, not one per pause (ADR-036, M14 link 9):
  // the document is committed when the author leaves Editing, when this screen
  // unmounts, on `pagehide`, or after a minute idle. `useEditSession` holds the
  // triggers and the reasons. What it costs is written down in ADR-036
  // decision 3: prose typed since the session last settled is lost on a crash.
  //
  // What the server has not confirmed is also kept in this browser
  // (`pageDraft.ts`): on a failure, and on EVERY `pagehide` commit, before it
  // is sent. A request made while the page unloads may never complete, and no
  // one is left to read its result, whatever its size (CodeRabbit, PR #222).
  // When it did land, the next load finds the page already matching the draft
  // and drops it unsent.
  //
  // A result is acted on only while its commit is the latest started. The
  // session sends one ordinary commit at a time, but the unload one goes past
  // it, so an older answer can arrive last; its draft or its `updatedAt` would
  // be written over a newer state.
  //
  // **Every commit names the revision it was typed against** (`expectedUpdatedAt`),
  // so of two saves racing from this screen the OLDER is refused rather than
  // landing last and winning (CodeRabbit, PR #222). The exception is a
  // keepalive `overtaking` an ordinary commit still in flight: the revision it
  // would name is about to be moved by that commit, so it names none and wins
  // by arriving, while the commit it passed still names its own and is refused
  // if it arrives second. A keepalive behind another keepalive is held by the
  // session instead, and its document kept here as a draft meanwhile (the last
  // argument). The server answers a no-op before it looks at the revision, so
  // a commit repeating what a keepalive already landed is not a conflict.
  const commitSeq = useRef(0);
  const pageKey = tripKeys.page(tripId, pageId);
  const conflict = useConflict(pageKey);
  const waiting = useOutboxWaiting(pageKey);
  const session = useEditSession(editing, (content, { keepalive, overtaking }) => {
    const seq = ++commitSeq.current;
    const draft = { base: baseRef.current ?? "", doc: content };
    if (keepalive) rememberPageDraft(pageId, draft);
    const send = (attempt: number): Promise<boolean | "superseded" | "queued"> => {
      const expected = overtaking ? null : baseRef.current;
      const patch = expected === null ? { content } : { content, expectedUpdatedAt: expected };
      return updatePage(tripId, pageId, patch, { keepalive }).then(async (result) => {
        if (seq !== commitSeq.current) return result.ok;
        // No signal, and the shared write path kept it on the device (the outbox): not a failure, and
        // not for this screen to retry. The draft stays as the second copy until the server takes it.
        if (!result.ok && result.error.code === QUEUED_CODE) {
          rememberPageDraft(pageId, draft);
          queuedDocRef.current = draft.doc;
          return "queued";
        }
        if (!result.ok && result.error.code === PAGE_CHANGED_CODE) {
          const next = await pageChanged(seq, draft);
          return next === "rebased" ? (attempt < 3 ? send(attempt + 1) : false) : next;
        }
        if (!result.ok) {
          if (editRoleRef.current !== "reader") {
            rememberPageDraft(pageId, draft);
            return false;
          }
          // Refused to someone who is now a viewer: no retry can land, so the
          // session stops here and the draft waits, offered if the role comes
          // back (round 14). Read now, as `pageChanged` does: anything typed
          // while this was in flight is pending behind it, and `superseded`
          // drops it from the session (round 15).
          const mine: PageDraft = { base: draft.base, doc: latestDocRef.current ?? draft.doc };
          rememberPageDraft(pageId, mine);
          setOfferedDraft({ ...mine, demoted: true });
          return "superseded";
        }
        baseRef.current = result.value.updatedAt;
        baseDocRef.current = result.value.content;
        forgetPageDraft(pageId);
        return true;
      });
    };
    return send(1);
  }, (content) => rememberPageDraft(pageId, { base: baseRef.current ?? "", doc: content }));
  sessionRef.current = session;

  // A save refused as typed against an older page. What the page says NOW
  // decides what that means:
  //
  // - **the same document as the base**: only the title moved (a rename, ours
  //   or anyone's, landed between send and arrival). Nothing to choose between,
  //   so the save is `rebased` and sent again against the new revision;
  // - **a different document**: someone else's words. They are data, not
  //   something to overwrite unasked (invariant 3), so the page shows them and
  //   the author's are kept and offered, the offer a reload makes. `superseded`
  //   tells the session not to retry them as they stand: the same send would be
  //   refused again, and it would be the older document.
  //
  // A page that cannot be re-read says nothing either way, so it is an ordinary
  // failure: kept, reported, and tried again on the next idle.
  const pageChanged = async (seq: number, draft: PageDraft): Promise<"rebased" | "superseded" | false> => {
    // Authoritative: this checks whether the page moved, so only the server's own answer will do.
    const read = await readPageView(tripId, pageId, { dedupeMs: 0, authoritative: true });
    const fresh = read.ok ? { ok: true as const, value: read.value.page } : read;
    if (seq !== commitSeq.current) return false;
    // Read after the refetch, not before: the commit is still in flight until
    // this returns, so anything typed meanwhile is pending behind it, and
    // `superseded` is about to drop it from the session.
    const mine: PageDraft = { base: draft.base, doc: latestDocRef.current ?? draft.doc };
    if (!fresh.ok) {
      rememberPageDraft(pageId, mine);
      return false;
    }
    const was = baseDocRef.current;
    baseRef.current = fresh.value.updatedAt;
    baseDocRef.current = fresh.value.content;
    if (sameDocument(toStoredPageDoc(fresh.value.content), toStoredPageDoc(was))) {
      setPage((prev) => (prev === null ? prev : { ...prev, title: fresh.value.title, updatedAt: fresh.value.updatedAt }));
      return "rebased";
    }
    rememberPageDraft(pageId, mine);
    const inspected = adoptTheirs(fresh.value);
    // As on load: a draft only ever meets an editable page. The same record, and the same bar, a replay
    // from the outbox raises: what the person typed is data, and they choose.
    if (inspected.status === "mountable") {
      void conflicts.record({
        key: pageKey,
        kind: "changed",
        mine: { content: mine.doc, expectedUpdatedAt: mine.base },
        base: mine.base,
        message: "This page changed since you opened it.",
        at: new Date().toISOString(),
        adopted: true,
      });
    }
    return "superseded";
  };

  // The page as the server now has it takes the screen, and what the person typed is kept beside it
  // (the conflict record), never over it.
  const adoptTheirs = (theirs: Page) => {
    const inspected = inspectStoredPageDoc(theirs.content);
    setStored(inspected);
    setPage(theirs);
    editorRef.current?.commands.setContent(theirs.content as never, { emitUpdate: false });
    latestDocRef.current = null;
    return inspected;
  };

  // The preview is the stored page, so an edit still being saved (leaving
  // Editing settles it, but does not wait) would be left out of it, and the link
  // would then serve something other than what was shown. Wait for the session
  // to drain, but only so long: a save that fails or hangs leaves the stored
  // page without the edit, so the dialog stays shut and the save-failed banner
  // says why. A page navigated to meanwhile is not the one asked about.
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  const openMakePublic = async () => {
    const asked = pageId;
    const saved = await session.flush(MAKE_PUBLIC_SAVE_WAIT_MS);
    if (!saved || asked !== pageIdRef.current) return;
    setPublishing(true);
  };

  // Puts an earlier visit's draft back, over what the page now says: only ever
  // from the reader pressing Restore. `setContent` directly as well as the
  // prop, because the editor ignores a new `value` while it is editable.
  const restoreDraft = (draft: PageDraft) => {
    setOfferedDraft(null);
    setStored(inspectStoredPageDoc(draft.doc));
    setPage((prev) => (prev === null ? prev : { ...prev, content: draft.doc }));
    editorRef.current?.commands.setContent(draft.doc as never, { emitUpdate: false });
    latestDocRef.current = draft.doc;
    session.change(draft.doc);
    void session.flush();
  };
  // **A draft is replayed only for someone who may still edit** (Copilot,
  // PR #280). It used to be applied the moment the page loaded, role unasked —
  // so a reader made a viewer since they typed it sent a PATCH (refused) and
  // was shown words the page does not hold.
  //
  // Held until `editRole` lands, then:
  // - `reader`: neither applied nor offered, and LEFT in storage. A draft is
  //   left by an editing session, so its holder was an editor when they typed
  //   it; the role can be given back, and deleting unsaved words on a role
  //   read is the one step here that cannot be undone.
  // - anyone else, `unknown` included (the Edit toggle's rule, so an editor's
  //   draft is not lost to a failed read): nobody has written since it was
  //   typed, so it IS the newest version — open on it and send it, as the
  //   session it came from would have; otherwise offer it, never apply it.
  // - `pending`: nothing yet, so a read that never answers writes nothing.
  useEffect(() => {
    if (status !== "ready" || editRole === "pending" || heldDraft.current === null) return;
    const draft = heldDraft.current;
    heldDraft.current = null;
    if (editRole === "reader") return;
    if (draft.base === baseRef.current) restoreDraft(draft);
    else setOfferedDraft(draft);
    // `restoreDraft` is recreated every render and reads only refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, editRole]);
  const discardDraft = () => {
    setOfferedDraft(null);
    forgetPageDraft(pageId);
  };

  // **A write kept on the device lands** (the outbox replayed it): the server now holds the person's words
  // at a new revision, which is the one the next save must name, and the second copy has done its job.
  useEffect(
    () =>
      outbox.onDelivered(pageKey, (body) => {
        const delivered = PageShape.safeParse((body as { page?: unknown } | null)?.page);
        if (!delivered.success) return;
        baseRef.current = delivered.data.updatedAt;
        baseDocRef.current = delivered.data.content;
        forgetPageDraft(pageId);
      }),
    [pageKey, pageId],
  );

  // **One conflict record, one bar** (ADR-098 decision 3). The record is raised by a refusal made here
  // (`pageChanged`) or by the outbox replaying one made with no signal; the screen shows the server's
  // version beside the words it kept, once, and then the bar offers the choice.
  useEffect(() => void conflicts.hydrate(), []);
  useEffect(() => {
    if (conflict === null || conflict.adopted || status !== "ready") return;
    let live = true;
    void readPageView(tripId, pageId, { dedupeMs: 0, authoritative: true }).then((read) => {
      if (!live || !read.ok) return;
      baseRef.current = read.value.page.updatedAt;
      baseDocRef.current = read.value.page.content;
      // Typed here and not yet sent: the session lets it go, so it is not saved over theirs without being
      // asked for. It joins the record when that record is this screen's own earlier words, or holds none;
      // otherwise (another tab queued them) it is kept beside them.
      const typed = session.discard();
      if (typed === null) void conflicts.markAdopted(conflict.id!);
      else {
        rememberPageDraft(pageId, { base: conflict.base ?? "", doc: typed });
        const held = (conflict.mine as { content?: unknown } | null)?.content;
        if (held === undefined || (queuedDocRef.current !== null && sameDocument(toStoredPageDoc(held), queuedDocRef.current))) {
          void conflicts.record({ ...conflict, mine: { ...(conflict.mine as object), content: typed }, adopted: true });
        } else {
          void conflicts.markAdopted(conflict.id!);
          void conflicts.record({ ...conflict, id: undefined, mine: { content: typed, expectedUpdatedAt: conflict.base }, at: new Date().toISOString(), adopted: true });
        }
      }
      adoptTheirs(read.value.page);
    });
    return () => {
      live = false;
    };
    // `adoptTheirs` and `session` are recreated every render; the first reads only refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflict, status, tripId, pageId, pageKey]);
  const conflictMine = (conflict?.mine ?? {}) as { content?: unknown; title?: unknown };
  const mineTitle = typeof conflictMine.title === "string" ? conflictMine.title : null;
  const sideText = (title: string | null | undefined, content: unknown) =>
    [mineTitle === null ? "" : (title ?? ""), pageDocText(content)].filter((line) => line !== "").join("\n");
  const keepMine = (): boolean => {
    const mine = conflictMine.content === undefined ? null : toStoredPageDoc(conflictMine.content);
    // Words this build cannot store stay kept rather than going with the record.
    if (conflictMine.content !== undefined && mine === null) return false;
    void conflicts.resolve(conflict!.id!);
    setOfferedDraft(null);
    if (mine !== null) restoreDraft({ base: baseRef.current ?? "", doc: mine });
    if (mineTitle !== null) handleRename(mineTitle);
    return true;
  };
  const keepTheirs = () => {
    void conflicts.resolve(conflict!.id!);
    setOfferedDraft(null);
    forgetPageDraft(pageId);
  };

  // **Reset to default, and its Undo** (Mitchell, 2026-09-27; owner only). Both
  // are one more edit in the trip's log, and both answer with the page as the
  // server now has it — so the screen adopts that page whole, as a load would:
  // the revision the next save names, the document, and the editor's content
  // (set directly as well as through the prop, which `restoreDraft` explains).
  //
  // The Undo is offered right here because it is the only place a notebook
  // edit can be undone at all: board ⌘Z never touches prose (ADR-036
  // decision 2), and page undo is KI-2026-09-22-c's. It names the version the
  // reset's answer said came before it, and the revision the reset produced,
  // so it cannot put the old words back over an edit made since.
  const [undoResetTo, setUndoResetTo] = useState<{ toSeq: number; revision: string } | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const adoptPage = (next: Page) => {
    baseRef.current = next.updatedAt;
    baseDocRef.current = next.content;
    latestDocRef.current = null;
    setStored(inspectStoredPageDoc(next.content));
    setPage(next);
    editorRef.current?.commands.setContent(next.content as never, { emitUpdate: false });
  };
  const handleReset = (result: ResetPageResult) => {
    adoptPage(result.page);
    setResetError(null);
    // A reset that changed nothing wrote nothing, and has nothing to undo.
    setUndoResetTo(result.restoreSeq === null ? null : { toSeq: result.restoreSeq, revision: result.page.updatedAt });
  };
  const undoReset = ({ toSeq, revision }: { toSeq: number; revision: string }) => {
    void restorePageVersion(tripId, pageId, { toSeq, expectedUpdatedAt: revision }).then(
      (result) => {
        if (!result.ok) {
          setResetError(result.error.message);
          return;
        }
        adoptPage(result.value);
        setUndoResetTo(null);
        setResetError(null);
      },
    );
  };
  // Stable, so `PageEditor`'s effect does not re-run on every render and
  // re-publish the same editor.
  const handleEditorReady = useCallback((next: Editor | null) => setEditor(next), []);

  // The editor, held in a ref as well as in state, so the ask handler below —
  // which is created before `editor` exists and outlives several renders — can
  // reach the live one. Reading `editor` from the closure would insert into
  // whatever editor existed when the turn started.
  const editorRef = useRef<Editor | null>(null);
  editorRef.current = editor;
  // Editing, readable from a callback that outlives its render — see the
  // `page-inserts` guard below.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // Which rename is the current one. See `handleRename`.
  const renameSeq = useRef(0);
  // The last rename the server refused, and what it said. See `handleRename`.
  const [renameRefusal, setRenameRefusal] = useState<{ title: string; message: string; at: string } | null>(null);

  // **The notebook's AI surface is the assistant rail, not a prompt box.**
  // Mitchell, walking the preview (2026-09-04): *"This should be the same style
  // AI Assistant as on the trip page, not the top of the UI input box"*.
  //
  // It became possible in the same change that made it right. `ComposePanel`
  // sent one message and kept no thread, and its own header explained why it
  // could not do better: `compose_page` REPLACED the document, so *"a page that
  // accumulated turns would have to decide what 'draft this page' means the
  // second time"*. ADR-035 decision 5 made the tools insert-shaped, and
  // inserting has an obvious second time — every turn counts, in call order. So
  // the objection dissolved and the rail is simply the right surface.
  //
  // A page turn carries **no proposal**: the page tools insert, so there are no
  // write commands to collect and nothing to approve. That is why the rail's
  // two proposal callbacks are optional and omitted here rather than passed as
  // no-ops that would imply a review step exists.
  // The turns the server cut short — an error or its deadline — keyed by the
  // turn's own `patchAnswer`, which is minted once per turn. Their inserts
  // still arrive, AFTER the stop, and the reader is told what landed.
  const stoppedTurns = useRef(new WeakSet<object>());
  // Inserts waiting for Editing to switch on — see the Reading branch below.
  const pendingInserts = useRef<PendingInsert[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  // Turns whose inserts are still waiting on `mayEdit`, counted BEFORE it is
  // asked. A reply that also names a trip view runs that in the same
  // synchronous dispatch, long before the role read answers, so this is what
  // holds it: leaving now would unmount the page before the inserts were even
  // queued, and lose them without a word (ADR-072 §4; review round 3, PR 424).
  const insertsAwaitingRole = useRef(0);
  // Whether this reader may edit: the role read Overview's Edit path uses.
  const mayEdit = async (): Promise<boolean> => {
    const access = await cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId));
    return access.ok && canEditNotebook(access.value.myRole);
  };
  /**
   * Put a turn's nodes into the live editor, and say in the chat what that did.
   *
   * Already validated against the macro registry server-side and re-parsed
   * against `PageDoc` on the way in, so there is nothing left to check here.
   * It goes in through the SAME `insertContent` chain a click and a drop use —
   * one mechanism, so the AI cannot develop placement rules of its own.
   *
   * **The insert does not TAKE the caret; it only keeps it (KI-2026-09-06-b).**
   * An unconditional `focus()` here stole focus from the composer the user was
   * still typing a follow-up into, late, because tiptap's `focus` schedules
   * `view.focus()` in a `requestAnimationFrame`. `insertContent` lands at
   * `state.selection`, which a ProseMirror state always has whether or not the
   * view holds DOM focus, so placement is unchanged.
   *
   * `editorRef`, not `editor`: this runs from a callback that outlives its
   * render, whose closure holds a stale editor.
   */
  const landInserts = ({ nodes, patchAnswer, stopped, switched }: PendingInsert) => {
    const liveEditor = editorRef.current;
    // No editor to insert into says so: silence after "I added…" reads as done
    // (KI-2026-09-26-r).
    if (!liveEditor) {
      patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${NO_EDITOR_REFUSAL}` }));
      return;
    }
    const insert = liveEditor.chain();
    if (liveEditor.isFocused) insert.focus();
    insert.insertContent(nodes as never).run();
    if (switched) patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${switchedToEditing(nodes.length)}` }));
    if (stopped) patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${stoppedPartway(nodes.length)}` }));
  };
  const ask = useAskThread({
    tripId,
    scope: { kind: "page", pageId },
    // /ask's own 400s are specific and actionable ("your message must be 4000
    // characters or fewer"); rewriting them here would throw that away. The
    // board's `askErrorMessage` branches on two trip-level refusal codes that
    // cannot reach a page, so this is deliberately the identity rather than a
    // copy of it that would go stale.
    errorMessage: (error: ApiError) => error.message,
    holdsLeaving: () => (insertsAwaitingRole.current > 0 ? "what I wrote is still going into this page" : null),
    onEvent: (event, patchAnswer) => {
      // **The server's own refusal, which was being dropped on the floor.** A
      // page turn whose nodes fail registry validation finishes with
      // `page-error` and no content, and the request itself succeeds — so the
      // turn settled `idle` with an empty answer and the reader was told
      // nothing. `ComposePanel` surfaced this before it retired ("`Macro
      // "cost.day" params failed validation`" is a better answer than the
      // transport's, which will just say the turn worked); the machinery came
      // across and this did not. Found by Copilot on PR 139.
      //
      // It cannot go through `useAskThread`'s own `refuse`: this arrives on the
      // stream's FINAL chunk, and `runAsk` sets `idle` immediately afterwards
      // on a successful request, so the error status would be overwritten in
      // the same turn. Held here and merged into the rail's error slot instead.
      if (event.type === "error" || event.type === "stopped") {
        stoppedTurns.current.add(patchAnswer);
        return;
      }
      if (event.type === "page-error") {
        setTurnRefusal(event.message);
        return;
      }
      if (event.type !== "page-inserts") return;
      // Said before anything else is decided, so it reaches the reader in
      // Reading and in Editing alike: the model may have claimed these.
      if (event.dropped.length > 0) {
        patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${droppedNotice(event.dropped)}` }));
      }
      const stopped = stoppedTurns.current.has(patchAnswer);
      if (editingRef.current) {
        landInserts({ nodes: event.content.content, patchAnswer, stopped, switched: false });
        return;
      }
      // **In Reading, the assistant switches the page to Editing and then
      // inserts** (Mitchell, 2026-09-27: *"assistant should also be able to
      // switch page state so it can do its job"*; AGENTS.md invariant 7, ADR-058
      // decision 8). This used to decline with a
      // sentence under the answer — and a new notebook opens in Reading, so on
      // 2026-09-26 a whole notebook turn landed nothing (KI-2026-09-26-r).
      //
      // **Only for someone who may edit**, by the same role read Overview's
      // Edit link switches on (`from === "overview"` above): a viewer — or a
      // read that fails — keeps the old answer, and the page stays in Reading.
      // The inserts are queued rather than made here, because the edit session
      // only records changes made WHILE editing: the effect below lands them
      // once the render that turned Editing on has reached the editor.
      insertsAwaitingRole.current += 1;
      void mayEdit().then((allowed) => {
        insertsAwaitingRole.current -= 1;
        if (!allowed) {
          patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${READING_REFUSAL}` }));
          return;
        }
        const queued: PendingInsert = { nodes: event.content.content, patchAnswer, stopped, switched: true };
        pendingInserts.current.push(queued);
        setPendingCount((count) => count + 1);
        setEditing(true);
        // An editor that never becomes ready must not swallow the insert: the
        // turn says so, exactly as it does when there was no editor at all.
        setTimeout(() => {
          const index = pendingInserts.current.indexOf(queued);
          if (index === -1) return;
          pendingInserts.current.splice(index, 1);
          patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${NO_EDITOR_REFUSAL}` }));
        }, EDITOR_READY_TIMEOUT_MS);
      });
    },
  });
  // The inserts a Reading turn queued, landed once Editing is on and the
  // editor exists. Child effects run first, so by here `PageEditor` has already
  // made the editor editable for this render.
  useEffect(() => {
    if (!editing || editor === null || pendingInserts.current.length === 0) return;
    for (const queued of pendingInserts.current.splice(0)) landInserts(queued);
  }, [editing, editor, pendingCount]);
  // The board's open state, so an opener's focus moves into the panel and
  // comes back to it on Hide: the *Trip chat* card stays on screen, where the
  // bubble did not.
  const assistant = useAssistantVisibility();
  const assistantOpen = assistant.open;
  // **The trip's chat, a tab of this panel as of the board's** (Mitchell, PR
  // 537, reversing round 3's "no Chat tab here"): the same *Chat · Ask*
  // switch, for the same readers (`tripHasChat`), the same tab last open. A
  // solo trip has none, here as on the board. Nor has a reader the access read
  // refuses (a share link's), who is no member, nor one still waiting on it. A
  // read that failed (5xx, network) refuses no one and counts no one, so the
  // tab stays, as the board's does when its read fails. One read, held here,
  // feeds the tab and a notebook's *Trip chat*, which opens it in place.
  const memberCount = members !== null ? members.length : accessRefused === false ? null : 0;
  const offersChat = tripHasChat(tripId, memberCount);
  // **Still asking whether there is a chat** (PR 537 round 17): a cold load
  // draws the page before the access read answers, and a *Trip chat* card
  // arriving then pushed the page down under the reader. Until it answers the
  // card holds its place, opening nothing, and goes on holding it through the
  // chat's own first read (round 18), so it does not drop to its header and
  // grow again. Not on /demo, where it never comes:
  // `tripHasChat` with nothing known is "a trip that can have a chat".
  const accessPending = accessRefused === null && tripHasChat(tripId, null);
  const [railTab, setRailTab] = useState<RailTab>("ask");
  // As on the board: no Chat to be on without a chat.
  if (!offersChat && railTab === "chat") setRailTab("ask");
  const chooseTab = (tab: RailTab) => {
    setRailTab(tab);
    rememberRailTab(tab);
  };
  const chatShown = assistantOpen && railTab === "chat";
  const chat = useTripChat({ tripId, enabled: status === "ready" && offersChat, chatRev, reading: chatShown, accessLost });
  // Someone to chat with: the card, the count and a remembered Chat reopening.
  const hasChat = hasTripChat(tripId, chat.status, memberCount);
  const personas = useMemo(() => (members === null ? null : personasOf(members)), [members]);
  // **The reader the board's `TripProvider` would give the chat** (PR 537
  // round 10: an owner had no Delete on this tab, and an asker no Accept). The
  // role is the access read's; the suggestions are read only once a line
  // carries one, since nothing else on a notebook draws them.
  const suggestionsWanted = offersChat && myRole !== null && boardMode(myRole) !== "read" && chat.messages.some((m) => m.suggestionId !== null);
  const { suggestions, onRevision: onSuggestionsChanged } = useTripSuggestions({
    tripId,
    enabled: status === "ready" && suggestionsWanted,
    onAccepted: () => refreshTrip(headSeq.current),
  });
  const chatReader = useMemo(() => (myRole === null ? undefined : { myRole, boardMode: boardMode(myRole), suggestions }), [myRole, suggestions]);
  // The poll `refreshTrip` describes, down here since it feeds the suggestions too.
  useTripBroadcast({
    tripId,
    enabled: status === "ready",
    interval: (members ?? trip?.members ?? []).length > 1 || inviteOut,
    cursor: () => headSeq.current,
    onChanged: refreshTrip,
    onSuggestionsChanged,
    onAccessChanged: onAccessRevision,
    onChatChanged: setChatRev,
    onRefused: () => setAccessLost(true),
  });
  const openAsk = () => {
    chooseTab("ask");
    assistant.show();
  };
  const openChat = () => {
    chooseTab("chat");
    assistant.show();
  };
  const openLastTab = () => {
    setRailTab(hasChat ? readLastRailTab() : "ask");
    assistant.show();
  };
  // The server's refusal for the LAST page turn, or null. Separate from
  // `ask.askError` (which is the transport's) and merged with it at the rail,
  // because only one of the two can be true of any given turn.
  const [turnRefusal, setTurnRefusal] = useState<string | null>(null);

  // ⌘K's *Ask: <text>* (M45 D6), as the board takes it: dropped once the
  // rail has taken it, since it remounts on the next open and must not
  // find it again.
  const [handOff, setHandOff] = useState<{ text: string } | null>(null);
  // **Closing the surface hangs up on the turn.** Unmounting `AssistantRail`
  // does not: `useAskThread` lives HERE, so its cleanup runs only when the whole
  // screen goes, and a turn still streaming would land its `page-inserts` in a
  // document the user had just put back into Reading — and save it. Found
  // by Copilot and CodeRabbit on PR 139.
  const closeAssistant = () => {
    ask.cancel();
    assistant.hide();
  };
  // **A phone's Ask is the tab bar's** (Mitchell, 2026-10-10: "Dont forget this
  // 'Ask' element when moving ask to toolbar"). Offered only where the page's
  // own pill used to render — the mountable page, not the loading, error or
  // locked branches, which never offered an assistant (decision 4). Nor while
  // the skeleton is held for the globals (PR #384 review): that is the loading
  // branch too, with no assistant behind it yet.
  const offersAsk = status === "ready" && globalsSettled && page !== null && trip !== null && stored?.status === "mountable";
  usePhoneAskEntry(
    offersAsk ? openAsk : undefined,
    assistantOpen,
    (text) => {
      openAsk();
      setHandOff({ text });
    },
    openLastTab,
    hasChat ? chat.unread : undefined,
    chatShown,
    hasChat
      ? { onOpen: openChat, messages: chat.status === "ready" ? chat.messages : null, unread: chat.unread, pending: chat.status === "loading" }
      : accessPending
        ? { onOpen: openChat, messages: null, unread: 0, pending: true }
        : undefined,
    tripIsSolo(tripId, memberCount),
  );
  // Settled on none, the error or the locked branch: the tab bar lets go of
  // the route's Ask it draws for this page before it registers (PR 655).
  useDeclinePhoneAsk(status === "error" || (status === "ready" && globalsSettled && !offersAsk));
  // **Leaving Editing no longer hangs up, and that is a reversal.** It did,
  // because the assistant was an editing-only control and leaving Editing was
  // leaving the assistant. It is available in both modes now (Mitchell:
  // *"always available in both editing and reading mode"*), so cancelling here
  // would kill a conversation the user can still have — and the write it was
  // guarding against is refused by the `page-inserts` guard above, which is
  // where it always belonged: cancellation cannot close that window on its own.
  // **The rename, which used to be a button on the index list.** Mitchell,
  // 2026-09-06: *"rename shouldn't be a button here, the title should be at
  // the top of the notebook as a h1 and when you edit the title it does the
  // actual edit/rename"*. Same `updatePage` call the index's inline rename
  // made — only the surface moved.
  //
  // Written at once rather than held for the edit session: a title is already
  // committed once, on blur or Enter, rather than on every keystroke.
  const handleRename = (title: string) => {
    const previousTitle = page?.title ?? null;
    // A rename says nothing about the title once a later one has been sent.
    // Two edits in quick succession finish in whatever order the network gives
    // them, and without this counter the FIRST one's completion still runs:
    // its failure puts `previousTitle` back over the second name the user can
    // see, and its success writes the older title back over the newer one.
    // CodeRabbit found the failure half on #149; the success half is the same
    // race and is fixed by the same guard.
    const seq = ++renameSeq.current;
    setRenameRefusal(null);
    setPage((prev) => (prev === null ? prev : { ...prev, title }));
    void updatePage(tripId, pageId, { title }).then((result) => {
      if (seq !== renameSeq.current) return;
      // No signal, and the outbox has it: the new name stands, and is sent when the signal returns.
      if (!result.ok && result.error.code === QUEUED_CODE) return;
      if (!result.ok) {
        // Put the old name back rather than leaving the screen showing a name
        // the server never took — what a save refused as stale does too: the
        // page shows what is saved, and a banner says why. `setError`/
        // `setStatus("error")` replaces the whole document with an alert, the
        // right weight for "the notebook would not load" and much too heavy for
        // "the rename did not stick".
        //
        // And SAY so, in the server's words. This used to revert and nothing
        // else: renaming onto another notebook's name (`page-title-taken`,
        // 409) put the old title back with no message, while the header light
        // went on reading "All changes saved" (PR 258's preview walk). That
        // refusal is gone (titles are free since 2026-09-27); a rename can
        // still be refused, by a role taken away or a trip changed under it.
        // The refusal is held until the next rename or a Dismiss, and
        // published to the light for as long as it is held.
        setPage((prev) => (prev === null || previousTitle === null ? prev : { ...prev, title: previousTitle }));
        setRenameRefusal({ title, message: result.error.message, at: new Date().toISOString() });
        return;
      }
      baseRef.current = result.value.updatedAt;
      baseDocRef.current = result.value.content;
      setPage((prev) => (prev === null ? prev : { ...prev, title: result.value.title, updatedAt: result.value.updatedAt }));
    });
  };

  // The light's Retry sends the refused name again. Through a ref, so the
  // callback the light holds stays one identity across renders.
  const handleRenameRef = useRef(handleRename);
  handleRenameRef.current = handleRename;
  const renameRefusalRef = useRef(renameRefusal);
  renameRefusalRef.current = renameRefusal;
  const retryRename = useCallback(() => {
    const refused = renameRefusalRef.current;
    if (refused !== null) handleRenameRef.current(refused.title);
  }, []);

  // Guarded as well as hidden, so nothing that reaches this can open the
  // editor for a viewer.
  const toggleEditing = () => {
    if (!mayToggleEditing) return;
    setEditing((was) => !was);
  };
  // ⌘K's *Edit › Notebook*, which is this toggle (ADR-068 §1), offered when
  // the toolbar's button is.
  // And *Open chat*, wherever the panel has the tab, as the board offers it (ADR-069).
  // Nothing until the page is read, so ⌘K's Enter waits for it (M54 part 4).
  usePaletteSource(
    PAGE_SOURCES.notebook,
    status === "ready"
      ? [...(mayToggleEditing ? [notebookEditingCommand(editing, toggleEditing)] : []), ...(offersChat ? [chatCommand(openChat)] : [])]
      : status === "error"
        ? []
        : null,
  );

  // **The page's shape in outlines, never a word** (KI-2026-09-20-e). It used
  // to paint `Loading…` alone, the flicker on Overview → Edit Overview; then it
  // painted nothing, on Mitchell's *"dont even have the loading state"*. The
  // blank frame read as "no skeleton loading page when opening a notebook"
  // (Mitchell, PR #269 preview), so it is `ui/skeleton.tsx`'s outlines now —
  // still no word. The chrome cannot stand in for it: the breadcrumb's first
  // crumb is the trip's name and every button acts on a page that is not here
  // yet, so the toolbar row is outlined too.
  if (status === "loading" || (status === "ready" && !globalsSettled)) return <NotebookSkeleton tripId={tripId} />;
  if (status === "error" || page === null || trip === null || stored === null) {
    return (
      <PageContainer as="main">
        <p role="alert">{error ?? "Something went wrong"}</p>
        <PageBreadcrumb tripId={tripId} tripName={trip?.name ?? null} from={from} title={page?.title ?? null} />
      </PageContainer>
    );
  }

  // `getJSON()` in, a storable document out — or nothing written at all. The
  // parse is not a formality: it stamps `v` (decision 2) and it is the last
  // place a document the editor mangled can be stopped.
  //
  // On the first unstorable one, the last GOOD document is committed rather
  // than dropped — it is the session's work up to the step that broke — and
  // nothing after it reaches the session, which is what "saving has stopped"
  // promises.
  const handleContentChange = (content: unknown) => {
    if (unstorableRef.current) return;
    const storable = toStoredPageDoc(content);
    if (storable === null) {
      unstorableRef.current = true;
      void session.flush();
      setUnstorable(true);
      return;
    }
    setPage((prev) => (prev === null ? prev : { ...prev, content: storable }));
    latestDocRef.current = storable;
    session.change(storable);
  };

  // Click-to-insert. `insertContent` puts the node at the current selection,
  // which is what "it puts the widget inline at cursor" means (ADR-037 decision
  // 4); `focus()` first so a click in the popover — which moved focus out of
  // the editor — still lands where the caret was.
  //
// Drag-and-drop and the slash menu are the SAME command from a different
  // origin, and they live in `PageEditor` because both need a position the
  // editor computes (a drop point, a caret range) rather than the selection.
  //
  // It takes one node OR MANY, because the assistant inserts through it too
  // (ADR-035 decision 5): a turn's prose and widgets arrive as a node list and
  // land the same way a click does. One mechanism, so the AI path cannot
  // develop placement rules of its own.
  const insertAtCursor = (node: InsertedNode | readonly unknown[]) => {
    // **Selects what it just inserted**, which SPEC §26 makes load-bearing
    // rather than a nicety. Before §26 a widget arrived with its chrome row
    // already attached, so "inserted" and "configurable" were the same moment.
    // Now the settings live in the side channel and appear only for the
    // SELECTED widget — so an insert that left the selection in the text would
    // land a widget bound to everything and leave the column showing the insert
    // rail, with no indication that the thing to do next is point it somewhere.
    //
    // **Scans the inserted range for the macro rather than assuming it sits at
    // the start position**, and that distinction is the whole of whether this
    // works for block-shaped widgets.
    //
    // `insertContent` leaves the cursor after what it inserted, so the range
    // from the old `from` to the new selection is exactly what landed. For an
    // INLINE widget (`cost`) the macro is the first node in that range and
    // `nodeAt(from)` finds it. For a BLOCK one (`day.detail`, `stop.rows`) the
    // insert brings a paragraph with the macro inside it — so `nodeAt(from)` is
    // the paragraph, the check failed, and nothing was selected. Which meant
    // every block widget landed with its settings unopened while every inline
    // one opened them: a split nobody designed, found by an e2e walk on
    // `stop.rows` after the inline cases had all gone green.
    //
    // **On a phone it selects nothing, and that is not an omission.** The
    // reason above is a DESKTOP reason: settings appear in the side column for
    // the selected widget, so an insert that selected nothing would leave the
    // column showing the insert rail with no sign of what to do next. The phone
    // has no side column — its settings are a sheet — and its insert is already
    // "one sheet with a bind step" (§19), so the widget arrives POINTED. Select
    // it there and the sheet the user just dismissed is replaced by a second
    // sheet asking the question they have already answered: §19's "one sheet
    // deep, ever" served twice in a row. `m14-mobile-notebook` is what said so,
    // by watching the insert sheet never close.
    //
    // **A repeat is placed by `insertRepeatAt`, on phone and desktop alike**:
    // after the sentence the caret is in, never splitting it. It arrives
    // unwritten, and its sentence is written in its settings (PR #221 preview),
    // so it is selected on the phone too: the insert sheet asked nothing about
    // it, and the settings sheet that opens is the one question left.
    if (!Array.isArray(node) && (node as InsertedNode).type === "repeat") {
      editor
        ?.chain()
        .focus()
        .command(({ tr }) => {
          // From the selection's start only: the repeat goes after the host
          // sentence, so replacing selected text — or a selected widget —
          // would delete something the author did not ask to lose.
          const at = insertRepeatAt(tr, tr.doc.type.schema.nodeFromJSON(node), tr.selection.from);
          const landed = repeatAt(tr.doc, at, at + 1);
          if (landed !== null) tr.setSelection(NodeSelection.create(tr.doc, landed));
          return true;
        })
        .run();
      return;
    }
    if (isPhone) {
      editor
        ?.chain()
        .focus()
        .insertContent(node as never)
        .run();
      return;
    }
    const at = editor?.state.selection.from;
    editor
      ?.chain()
      .focus()
      .insertContent(node as never)
      .command(({ tr, dispatch }) => {
        if (at === undefined || dispatch === undefined) return true;
        let macroPos: number | null = null;
        tr.doc.nodesBetween(at, Math.max(at, tr.selection.to), (child, pos) => {
          if (macroPos !== null) return false;
          if (child.type.name === "macro") macroPos = pos;
          return macroPos === null;
        });
        if (macroPos === null) return true;
        dispatch(tr.setSelection(NodeSelection.create(tr.doc, macroPos)));
        return true;
      })
      .run();
  };

  // What the phone sheet says it is looking at, derived rather than written
  // here (SPEC §23, DRIFT §2i: the context line, the placeholder and the quick
  // asks are all a function of "which phone tab, and is a page open").
  //
  // **`unsetUpWidgets: null`, and that is the honest answer, not a placeholder
  // for zero.** It gates "What is not set up?", and `phoneAskContext` withholds
  // that ask on an unknown count precisely so it is never offered on a page
  // with nothing outstanding. Counting is possible in principle — `renderMacro`
  // is pure and reports `unbound` — but the count is only true once `globals`
  // has landed, and `globals` here is fail-soft and nullable, so a count taken
  // during (or after a failed) load would report widgets as unset up that are
  // bound. A wrong number is worse than no number when the number's whole job
  // is deciding whether to promise an answer. The doc-walk that would total it
  // belongs in `@tc/pages` beside `renderMacro`, not in a screen.
  const phoneAsk = phoneAskContext(trip, null, {
    tab: "notebook",
    page: { pageId, title: page.title, unsetUpWidgets: null },
  });

  // Bare, with no margin of its own: it is a flex item in the row above the
  // container, and a bottom margin there pushes it off the toggle's baseline.
  // The locked branch below, where it is the first block in normal flow,
  // supplies its own.
  const backLink = <PageBreadcrumb tripId={tripId} tripName={trip.name} from={from} title={page.title} />;

  // Read-only, and every write path off: no session write (nothing calls
  // `session.change`), and no ComposePanel — it inserts into an editor this
  // branch deliberately never mounts, and anything it did land would be
  // written over the content we just refused to risk.
  //
  // **No Edit toggle here either.** ADR-038 decision 4's whole point is that
  // this document must not be mounted in an editor at all, so offering a
  // control that promises editing would be a button that cannot keep its word.
  if (stored.status !== "mountable") {
    return (
      <PageContainer as="main">
        <div className="mb-2">{backLink}</div>
        {/* Plain, not a `PageTitle`: this branch exists precisely so nothing
            here can write to a document the app cannot safely read, and a
            rename is a write. It is still the page's `h1`. */}
        <Heading level={1}>{page.title}</Heading>
        <div className="mb-3 mt-3">
          {stored.status === "unsupported" ? (
            <LockedNotice>
              This notebook uses something this version of the app doesn&apos;t know how to edit
              ({stored.unsupportedTypes.join(", ")}). You can read it here — editing is off so
              nothing gets overwritten. Reloading once the app updates should bring it back.
            </LockedNotice>
          ) : (
            <LockedNotice>
              This notebook is stored in a format this version of the app can&apos;t read, so
              it&apos;s locked to protect it. Nothing has been lost. Reloading once the app
              updates should bring it back.
            </LockedNotice>
          )}
        </div>
        {stored.status === "unsupported" ? <ReadOnlyPageDoc doc={stored.doc} /> : null}
      </PageContainer>
    );
  }

  return (
    // Member names for every widget on the page, its settings and its insert
    // sheet alike — from the access read the effect above already makes.
    <PeopleProvider tripId={tripId}>
    {/* `main` on every branch's container (skeleton, error, locked, this):
        each returns exactly one, and nothing above this route draws one, so
        a notebook page has exactly one main landmark (axe landmark-one-main). */}
    <PageContainer as="main">
      {/* The row above the container: where you came from on the left, the one
          mode toggle on the right (dc.html:2326). Everything that acts on the
          document itself is inside the container with it. */}
      {/* `mt-3` because this row carried `mb-3` and nothing above it, and
          `PageContainer` is `mx-auto w-full px-6` — horizontal padding only —
          so the row landed hard against the global header (2026-09-06 preview
          feedback, finding 7). Spaced here rather than in `PageContainer`,
          which five other surfaces share. */}
      {/* **`md:sticky` (KI-2026-09-05-b).** Mitchell, on the PR 141 preview:
          *"togglable on a large page without having to scroll up and down"*.
          Below `md` this stays in normal flow — SPEC §13.5 rules out a
          floating control on a phone, and §19's phone Notebook keeps the
          toggle exactly where it already sits, at the top of the page it is
          reading or editing. `below-app-header` pins it directly under
          `AppHeader` — its 56px row plus the top safe-area inset since M39
          (globals.css) — so the two sticky bars stack rather than overlap.
          Unprefixed because `top` does nothing below `md`, where the row is
          not sticky, and a named rule takes no `md:` variant. `md:bg-paper`
          is the page's own background (`body`'s `bg-paper`), not the card's:
          without it the document's prose would show through and scroll
          underneath a see-through bar. The `mt-3 mb-3` MARGIN that spaces this
          row from the top bar and the card below is swapped for `md:my-0
          md:py-3` padding at the same breakpoint: a margin sits outside a
          sticky element's own painted box, so the background above would not
          cover it and the document would show through that strip while
          pinned. */}
      <div
        className="mt-3 mb-3 flex flex-wrap items-center justify-between gap-3 below-app-header md:sticky md:z-10 md:my-0 md:bg-paper md:py-3"
        data-testid="notebook-toolbar"
      >
        {backLink}
        <div className="flex flex-wrap items-center gap-2">
          {/* Absent for a viewer, and until the role is known — see
              `editRole`. */}
          {mayToggleEditing ? (
            <Button
              variant={editing ? "primary" : "secondary"}
              aria-pressed={editing}
              onClick={toggleEditing}
            >
              {editing ? "Done editing" : "Edit page"}
            </Button>
          ) : null}
          {/* "Save as template" is no longer in this row: it is the pennant at
              the top right of the notebook card below (Mitchell, PR #269
              preview). */}
          {/* Reading only, for the reason `ResetToDefault` gives; it hides
              itself — its `⋯` trigger included — from anyone but the owner, and
              on a notebook a person made. A small ghost `⋯` rather than a
              button beside "Edit page" (Mitchell, PR #269 preview: *"reset to
              default shouldnt be so prominent"*). */}
          {editing ? null : (
            <ResetToDefault
              tripId={tripId}
              page={page}
              onReset={handleReset}
              revision={() => baseRef.current ?? page.updatedAt}
              // Editors and the owner, on a notebook the server will make public.
              onMakePublic={editRole === "writer" && publishable ? () => void openMakePublic() : undefined}
            />
          )}
          {publishable ? (
            <MakePublicDialog
              tripId={tripId}
              pageId={pageId}
              title={page.title}
              open={publishing}
              onOpenChange={setPublishing}
              onChange={setPublicToken}
            />
          ) : null}
          {/* The phone's `Ask` pill ended this row until 2026-10-10; it is the
              tab bar's Ask item now (`usePhoneAskEntry` above), the same one
              Plan, Map and the Notebook index offer. It only OPENS, as the
              pill did: the sheet owns its own dismissals (the ✕ and the scrim),
              and closing still runs `closeAssistant`. Above 768px this page's
              launcher is still the floating `AssistantBubble` below. */}
        </div>
      </div>
      {/* Reading only, like the Reset it undoes: in Editing the session holds
          words the log has not seen, and the undo would replace the editor's
          document with the version before the reset, dropping them unsaved.
          Hidden rather than dismissed, so it is back when Editing ends; if that
          session saved, the server refuses the undo as a stale revision. */}
      {undoResetTo !== null && !editing ? (
        <Banner
          variant="info"
          className="mb-3"
          data-testid="page-reset-undo"
          actions={
            <>
              <Button variant="secondary" size="sm" onClick={() => undoReset(undoResetTo)}>
                Undo reset
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setUndoResetTo(null)}>
                Dismiss
              </Button>
            </>
          }
        >
          This notebook is back to its default.
          {resetError !== null ? <span role="alert"> {resetError}</span> : null}
        </Banner>
      ) : null}
      {unstorable ? (
        <div className="mb-3">
          <LockedNotice>
            Your last change produced something this version of the app can&apos;t save, so saving
            has stopped to protect what&apos;s already here. Copy anything new before reloading.
          </LockedNotice>
        </div>
      ) : null}
      {/* A write the server did not take. The session still holds the
          document and tries again on its own; Retry is the same send now.
          Shaped like the library's sync-failure banner (`ReadStates.tsx`):
          `warning`, since what is on screen is still the reader's work. */}
      {/* A rename the server refused. The title is back to the saved one;
          this says why, in the server's words (e.g. `forbidden`). An
          alert, not the Banner's default status: it answers something the
          reader just did, and it is the only trace the rename leaves. */}
      {renameRefusal !== null ? (
        <Banner
          variant="warning"
          role="alert"
          className="mb-3"
          data-testid="page-rename-failure"
          actions={
            <Button variant="ghost" size="sm" onClick={() => setRenameRefusal(null)}>
              Dismiss
            </Button>
          }
        >
          Couldn&apos;t rename this notebook. {renameRefusal.message}
        </Banner>
      ) : null}
      <PublishRenameRefusal refusal={renameRefusal} retry={retryRename} />
      {/* Where the last save is: on this device (no signal; the outbox sends it) or, once it has gone, saved.
          Both are UI of the shared record, `session.queued` and the outbox's, not an offline branch of a handler. */}
      {session.queued || (waiting && !editing) ? (
        <p role="status" data-testid="page-save-state" className="mb-3 text-sm">
          {waiting ? "Saved on this device" : "Saved"}
        </p>
      ) : null}
      {session.failed ? (
        <Banner
          variant="warning"
          className="mb-3"
          data-testid="page-save-failure"
          actions={
            <Button variant="secondary" size="sm" onClick={() => void session.flush()}>
              Retry saving
            </Button>
          }
        >
          Couldn&apos;t save your latest changes. They&apos;re still here, and saving will be tried again.
        </Banner>
      ) : null}
      {/* Only once the role is known and is not viewer — the Edit toggle's
          rule, `pending` included: "Restore mine" is a save, and a draft a
          viewer holds is one left from when they could edit. The load effect
          already declines to offer a viewer one; this covers the moment
          before `editRole` lands and any offer made later (a refused save). */}
      {/* A draft the conflict bar already holds is not offered twice. */}
      {offeredDraft !== null && mayToggleEditing && (conflict === null || offeredDraft.demoted) ? (
        <Banner
          variant="info"
          className="mb-3"
          data-testid="page-draft-offer"
          actions={
            <>
              <Button variant="secondary" size="sm" onClick={() => restoreDraft(offeredDraft)}>
                Restore mine
              </Button>
              <Button variant="ghost" size="sm" onClick={discardDraft}>
                Discard
              </Button>
            </>
          }
        >
          {offeredDraft.demoted
            ? "Your latest changes weren't saved while you couldn't edit this page."
            : "Changes you made here last time didn't reach the server, and the page has changed since."}
        </Banner>
      ) : null}
      {conflict !== null && mayToggleEditing ? (
        <ConflictBar
          // A choice pending on one record is never acted on against another.
          key={conflict.id}
          conflict={conflict}
          mineText={sideText(mineTitle, conflictMine.content)}
          theirsText={sideText(page?.title, page?.content)}
          onKeepMine={keepMine}
          onKeepTheirs={keepTheirs}
        />
      ) : null}
      {/* The same draft while its holder is a viewer: nothing to restore yet,
          so only why Editing closed and where their words are. */}
      {offeredDraft?.demoted && editRole === "reader" ? (
        <Banner variant="warning" className="mb-3" data-testid="page-save-role-changed">
          You can no longer edit this page. Your changes are kept in this browser.
        </Banner>
      ) : null}
      {/* **The document sits on a page, not on the app's background.**
          Mitchell, on the preview: *"There should be a contrainer over the
          page"* — with the design beside it (dc.html:2333), which puts the
          title and the whole document on one raised `Card`, generously padded,
          with nothing else inside it. A notebook page is a document you read,
          and a document has an edge; without one the prose ran flush into the
          trip chrome above it and there was nothing to say where the page
          began.

          `p-0` clears the Card's own 12px and the padding is set here instead,
          because the design's inset is a document margin (40/52px) rather than
          a card's — bigger than any card in the app, and the point. It steps
          down on a narrow viewport, where 52px of gutter is most of the
          column. */}
      {/* SPEC §26's desktop side channel. The page and the 320px column are
          flex siblings, and **the column exists only in Editing**:

          > The column is not reserved while reading: the page runs full width
          > until edit mode opens it. That means the measure changes when you
          > enter edit mode (lines rebreak once); switching between rail and
          > settings does not reflow, since both are 320px. This tradeoff was
          > chosen deliberately over an empty 320px gutter sitting there the
          > whole time you read.

          `items-start` so the column does not stretch to the document's height
          and pin its own sticky position to the bottom of a long page. */}
      <div className="flex items-start gap-6">
      <Card raised role="article" aria-labelledby={titleId} className="min-w-0 flex-1 overflow-hidden p-0">
        <div className="flex flex-col px-5 py-6 sm:px-12 sm:py-10">
          {/* `h1`, and the document's own — the trip's name is the app chrome
              above this card, not this page's heading. Editable only in
              Editing: Reading is the traveller's view (§18) and a title that
              accepts a caret there would be the one piece of chrome left in a
              mode whose whole point is not having any. */}
          {/* The title's row, with "Save as template" pinned at its right as the
              keep-a-day pennant — Mitchell, PR #269 preview: *"a flag like when
              saving a day for saving a notebook on the top right of the
              notebook"*. A flex row rather than an absolutely placed flag, so
              the title's box ends where the flag begins and a long title wraps
              before it on a 390px phone instead of running underneath it.
              `items-start` keeps the flag level with the first line of a
              wrapped title.

              Reading only: what is kept is the STORED document, and in Editing
              the session's changes have not been committed yet (M14 link 10).
              In Editing the title has the row to itself. */}
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1 break-words">
              <PageTitle
                id={titleId}
                title={page.title}
                editable={editing}
                onRename={handleRename}
                publicLink={publicToken === null ? null : publicNotebookLink(publicToken)}
              />
            </div>
            {editing ? null : <SaveAsTemplate tripId={tripId} pageId={pageId} title={page.title} />}
          </div>
          {/* `mt-4` is the seam between the title and the document. It used to
              be `mt-3` on a wrapper that also held the editor and the rail as
              flex siblings; the rail is neither a sibling nor in this box any
              more, so the row went with it. */}
          <div className="mt-4 min-w-0">
            <PageEditor
              detail={trip}
              context={page.context}
              user={user}
              globals={globals}
              value={stored.doc}
              onChange={handleContentChange}
              onEditorReady={handleEditorReady}
              editable={editing}
              onWidgetSelected={handleWidgetSelected}
            />
          </div>
          {/* dc.html:2443 — the insert affordance lives at the FOOT of the
              document, next to the sentence naming the other way in. It was in
              the header row beside "Edit page", which put a control that acts
              on the document outside the document.

              Reading shows neither (§18), and neither does an editor that has
              not mounted yet: `useEditor` returns null on the first render
              (`immediatelyRender: false`), so a click landing before it
              resolves reached `editor?.chain()` and was silently dropped — a
              button that looks ready and does nothing (CodeRabbit, PR 139). */}
          {/* **`md:hidden` since SPEC §26 gave the desktop a column.** The
              insert rail is now the column's resting state, and two buttons
              called "Insert a widget" on one screen is the duplication project
              rule 4 forbids — it was also, concretely, an ambiguous query in
              every test that reached for one.

              It stays at the foot on a PHONE, which has no column: §26's phone
              half is an inspector for a widget you already have, not a way to
              add one, so removing this outright would leave a phone with no
              insert affordance at all. The `/` hint goes with it, being about
              the keyboard.

              **`isPhone`, not a `md:hidden` class**, and the pair below is why:
              the two affordances are the SAME component with the same
              accessible name, so rendering both and hiding one in CSS leaves
              two controls called "Insert a widget" in the tree. That is a real
              ambiguity for assistive tech, not only for a test — unlike
              `AskPill`/`AssistantBubble`, where the CSS approach is right
              because the cost of guessing wrong for one paint is a floating
              button §13.5 forbids. Here a one-paint flash of the wrong
              affordance is harmless and duplicate naming is not. */}
          {editing && editor !== null && isPhone ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <WidgetInsert detail={trip} globals={globals} onInsert={insertAtCursor} dateScope={page.context.dateScope} />
              <span className="text-xs text-slate">
                or press <span className="rounded-sm bg-moss px-1 font-mono">/</span> anywhere in the page
              </span>
            </div>
          ) : null}
        </div>
      </Card>
      {/* The column's two states (§26): the insert rail when nothing is
          selected, the selected widget's settings when something is. One
          column, one place to look, no second panel to manage.

          `max-md:hidden` because at 390px a 320px column is the whole screen —
          the phone gets the sheet below instead, which is §26's other half.
          `sticky` so the settings stay beside the widget on a long page rather
          than scrolling away from the thing they configure.

          **`below-notebook-toolbar`, not `top-6`.** This column shares the
          page scroll, and 24px put it under both bars that are already pinned
          there: `AppHeader` (56px, plus the top safe-area inset since M39) and
          the editing toolbar above (`md:sticky md:py-3` around an `h-9`
          button — 12 + 36 + 12, so 60px). The rule in `globals.css` is where
          those two stop; it was `top-29`, 116px, until the header could grow
          (CodeRabbit, PR 170; KI-2026-10-09-a).

          The toolbar row can wrap, which would make it taller — but only at
          widths this column does not exist at: it renders on `!isPhone`, and a
          back link plus two buttons does not wrap at 768px and up. */}
      {editing && !isPhone ? (
        <aside
          data-widget-panel
          className="below-notebook-toolbar sticky w-80 shrink-0"
          aria-label={selectedWidget === null ? "Insert a widget" : "Widget settings"}
        >
          {/* **`tc-widget-rail` bounds the rail's height so its LIST scrolls,
              not the page.** The design gives the column
              `max-height: calc(100vh - 120px)` (`Trip Planner Redesign.dc.html:3956`)
              — 120px being what `AppHeader` and the editing toolbar already
              occupy, the same two bars `below-notebook-toolbar` clears. `calc()` of a viewport
              unit is an arbitrary Tailwind value the colour wall refuses and no
              token names a viewport-relative height, so it is a named utility in
              `globals.css` beside `.hero-grid`, which exists for exactly this.

              Only the rail state gets it. `WidgetSettings` is a short form that
              should size to its content — bounding it would strand a lone select
              at the top of a 700px box. */}
          <Card
            raised
            className={cn("p-4", selectedWidget === null && "tc-widget-rail flex flex-col")}
            data-testid="widget-rail"
          >
            {selectedWidget === null ? (
              <>
                {/* The rail's own heading (`:3958`), and it replaces
                    "Pick a widget to add, or select one on the page to change
                    it." That line was doing the job of a trigger button's
                    absence — explaining a list that was not on screen. The list
                    IS on screen now, and its count line says what to do with it,
                    so the sentence is two explanations of one thing. */}
                <Heading level={4} className="mb-3 shrink-0">Widgets</Heading>
                {editor !== null ? (
                  <WidgetInsert
                    detail={trip}
                    globals={globals}
                    onInsert={insertAtCursor}
                    dateScope={page.context.dateScope}
                    filter={widgetFilter}
                    onFilterChange={setWidgetFilter}
                  />
                ) : null}
              </>
            ) : (
              <WidgetSettings selection={selectedWidget} detail={trip} globals={globals} page={page.context} />
            )}
          </Card>
        </aside>
      ) : null}
      </div>
      {/* §26's phone inspector: the same rows, in the sheet the phone bind
          controls already used, opened by selecting the widget rather than by a
          44px button sitting in the document flow. The button was the last
          widget control left in the prose. */}
      <Sheet
        open={isPhone && editing && selectedWidget !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedWidget(null);
        }}
        size="bottom"
        title="Widget settings"
      >
        {selectedWidget === null ? null : (
          <WidgetSettings selection={selectedWidget} detail={trip} globals={globals} page={page.context} />
        )}
      </Sheet>
      {/* **The assistant floats in the corner and is available in both modes.**
          Mitchell, on the preview: *"Assistant shouldnt be at the top, it
          should be on the bottom right on desktop, floating till open, and
          always available in both editing and reading more"*. It was a header
          button that existed only while editing.

          Both of those changed, and the second is the one with a consequence:
          a page in Reading can now be asked to write. It is refused, by the
          `page-inserts` guard above rather than by hiding the surface — and the
          refusal SAYS so, because an assistant that answers nothing reads as
          broken rather than as declining.

          The panel unmounts between openings, but the thread is
          `useAskThread`'s, which lives on this screen: closing hangs up on the
          turn (`closeAssistant`) and the conversation survives being put away. */}
      {/* Hidden rather than unmounted while the panel is open, so the
          bubble that opened it is still the element Hide gives focus back to
          (PR 537 round 11). */}
      {!isPhone ? (
        <div hidden={assistantOpen}>
          <AssistantBubble open={assistantOpen} onOpen={openLastTab} />
        </div>
      ) : null}
      {assistantOpen ? (
        <AssistantRail
          // Floating on desktop; §23's bottom sheet on a phone. It used to be
          // `docked`, which below 768px was KI-84's full-screen takeover —
          // Mitchell was shown that conflict on 2026-09-05 and chose §23's
          // sheet, reversal and all (see `.assistant-sheet` in globals.css,
          // which carries the reasoning where the geometry is).
          //
          // The first-paint flash `AssistantRail`'s `presentation` note warns
          // about is not reachable here: `useIsPhone` starts `false` and
          // corrects in an effect, but this rail mounts only when
          // `assistantOpen` is true, `assistantOpen` starts `false`, and only
          // a user sets it: the bubble, the tab bar's Ask, the Trip chat card
          // or ⌘K.
          // Effects have run long before a user can tap, so there is no frame
          // in which `isPhone` is stale AND the rail is on screen.
          // **This surface offers no Dock, and that is a decision rather than
          // an omission** (M26 link 10a). §9's *"the user picks"* is built on
          // the trip board, where both shapes work; here only one does.
          //
          // §9's own table says what docked costs: *"real — a flex sibling, so
          // the plan shrinks instead of hiding"*. This screen is not a plan.
          // It renders inside `PageContainer`, a centred measure, and a docked
          // rail would have to become a flex sibling of the whole page and take
          // 356px off a column whose width is the reading experience. Mitchell
          // asked for floating here by name for that reason — *"it should be on
          // the bottom right on desktop, floating till open, and always
          // available in both editing and reading mode"*.
          //
          // Withholding `onShapeChange` is how that is said: the rail draws no
          // control it cannot honour, so there is no Dock button here to press
          // and no half-working rail behind it. Recorded in `DRIFT.md` so the
          // design side can accept it or ask for the restructure.
          presentation={isPhone ? "sheet" : "floating"}
          // §29 / M26 link 10c — see `useAssistantPosition`. Per PAGE, like
          // this screen's own thread: each document is its own reading surface.
          rememberPositionAs={`assistant:position:page:${pageId}`}
          // The unsent question, per page as well (KI-2026-10-12-g).
          rememberDraftAs={`page:${pageId}`}
          incoming={handOff}
          onIncomingTaken={() => setHandOff(null)}
          // The phone's line is derived from the surface (§23); the desktop's
          // is the panel's own and is deliberately left alone — "Looking at" is
          // the floating panel's voice, "Asking about" is the sheet's, and the
          // sheet is the one whose scope a user cannot otherwise see.
          contextLine={isPhone ? phoneAsk.contextLine : `Looking at ${page.title}`}
          scope={{ kind: "page", pageId }}
          turns={ask.thread}
          // Nothing on the desktop, for the reason this has always given: the
          // board derives its four from real trip state
          // (`suggestedQuestions.ts`), a page has no equivalent, and four fixed
          // prompts would be the hardcoded array M16 Wave 2 deleted wearing a
          // notebook badge. §23 asks the phone for two, and `phoneAskContext`
          // supplies them under the same rule — "What is not set up?" is
          // withheld until something can prove there is anything to set up.
          suggestions={isPhone ? phoneAsk.quickAsks : []}
          // Same branch, same way round, and for the reason directly above:
          // §23 rewrites the phone's copy and leaves the desktop panel's alone.
          emptyHint={isPhone ? phoneAsk.emptyHint : undefined}
          asksRemaining={ask.asksRemaining}
          restoreDraft={ask.restoredDraft}
          onRestoreTaken={ask.clearRestoredDraft}
          onNewConversation={() => {
            setTurnRefusal(null);
            ask.startNewConversation();
          }}
          heldMessage={ask.heldMessage}
          // Cleared before each turn, so a refusal is about the question just
          // asked and not the one before it.
          onAsk={(text, answer) => {
            setTurnRefusal(null);
            void ask.runAsk(text, answer);
          }}
          asking={ask.asking}
          askError={ask.askError ?? turnRefusal}
          simulated={ask.simulated}
          takeFocus={assistant.takeFocus}
          // The board's tab, by the board's rule (`offersChat`): on a solo
          // trip, or for a share link's reader, the assistant alone.
          {...(offersChat
            ? {
                chat: {
                  tab: railTab,
                  onTabChange: chooseTab,
                  panel: <ChatPanel chat={chat} personas={personas} touch={isPhone} reader={chatReader} />,
                  // Gated as the tab bar's count is, so a removed member's tab drops it too.
                  unread: hasChat ? chat.unread : 0,
                  ready: chat.status === "ready",
                },
              }
            : {})}
          onHide={closeAssistant}
        />
      ) : null}
    </PageContainer>
    </PeopleProvider>
  );
}

// **The header light, on this route.** The notebook page mounts no
// `TripProvider`, so nothing else publishes here and the light rested at
// "All changes saved" whatever became of a write. A refused rename is a change
// the server did not take, so for as long as the screen holds one the light
// says so, and its Retry sends the name again. A leaf, as `TripProvider`'s own
// publisher is, so a change of light re-renders this and not the screen.
function PublishRenameRefusal({
  refusal,
  retry,
}: {
  refusal: { message: string; at: string } | null;
  retry: () => void;
}) {
  const failure = useMemo(() => (refusal === null ? null : { at: refusal.at, message: refusal.message }), [refusal]);
  usePublishSaveState({ unsent: refusal === null ? 0 : 1, failure, retry });
  return null;
}
