"use client";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { TEMPLATE_LIBRARY, isUndeletablePage, missingDefaultTemplates, type TemplateSeed } from "@tc/pages";
import { newPageDoc } from "@tc/contracts";
import type { AssistantSuggested, PageContext, PageDoc, PageListEntry, SavedNotebookSummary, TripDetail, TripRole } from "@tc/contracts";
import { addMissingDefaultNotebooks, createPage, deletePage, fetchPages, type NotebookList } from "@/lib/pagesClient";
import { deleteSavedNotebook, fetchSavedNotebooks, instantiateSavedNotebook } from "@/lib/savedNotebooksClient";
import { RegionError, Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { PHONE_TOUCH } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { fetchTripAccess, fetchTripDetail, type ApiError } from "@/lib/apiClient";
import { DEDUPE, cachedRead } from "@/lib/queryCache";
import { useCachedValue } from "@/lib/useCachedValue";
import { tripKeys } from "@/lib/queryKeys";
import { provenanceLabel } from "@/lib/pageScope";
import { formatRelativeInstant } from "@/lib/formatDate";
import { canEditNotebook } from "@/lib/tripRole";
import { PageContainer } from "@/components/ui/page-container";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { EmptyState } from "@/components/ui/empty-state";
import { useDeclinePhoneAsk, usePhoneAskEntry } from "@/components/nav/phoneAsk";
import { AssistantRail } from "@/components/assistant/AssistantRail";
import { phoneAskContext } from "@/components/assistant/phoneAskContext";
import { useAskThread } from "@/components/assistant/useAskThread";
import { suggestedWords } from "@/components/assistant/SuggestedNote";
import { useIsPhone } from "@/lib/useIsPhone";
import { HOME_PATH } from "@/lib/homePath";
import { NoTripAccess } from "@/components/no-access/NoTripAccess";
import { isDemoTripId } from "@/lib/demoTrip";

type Status = "loading" | "ready" | "error";

// A starter offered by the "Start from a template" gallery. All but the last
// are `@tc/pages`'s `TEMPLATE_LIBRARY` — which OPENS with the two
// `instantiateDefaults` already plants in every new trip, so a returning reader
// recognises the first two cards from their own trips — meaning the gallery is
// a second way to reach content that exists rather than a second definition of
// it. "Blank page" is `handleCreate` as it already behaved, given a name and a
// description so it reads as a peer of the others instead of as a button
// wearing a different shape in a different corner.
interface Starter {
  key: string;
  title: string;
  description: string;
  build(tripId: string): { title: string; context: PageContext; content: PageDoc };
}

const BLANK_TITLE = "Untitled notebook";

// The description comes off the SEED now, not out of a map keyed here by
// template key. That map returned `""` for a key it had not heard of, so adding
// a template to `@tc/pages` shipped a card with a title and a blank line under
// it and nothing failed — `TemplateSeed.description` is required, so the same
// mistake no longer compiles.
function starterFrom(seed: TemplateSeed): Starter {
  return {
    key: seed.key,
    title: seed.title,
    description: seed.description,
    build: (tripId) => ({ title: seed.title, context: seed.buildContext(tripId), content: seed.content }),
  };
}

// "Blank notebook", where SPEC §7 writes "Blank page" and M14 link 6 quotes the
// build's existing "Untitled page". **This is a deliberate one-word deviation
// from §7, not an oversight**: §11 (2026-08-25, the later pass) sets the rule
// that this product says "notebook" everywhere a person reads, and §7 predates
// it — the M14 milestone file already records the build's "page" nouns as the
// defect §11 created. Applying §11 here and leaving §7's literal string in the
// other two cards would be the same inconsistency one level down.
//
// The template cards below take their names from the seeds themselves rather
// than from §7's "Trip overview" / "One day", so that what you click and what
// you get agree, and so that a trip seeded before today does not list a "Trip
// Overview" under a gallery card called something else. Renaming a seed is
// `templates.ts`'s to do, which is M14 link 6's file — and it did rename one
// on 2026-09-06: "Day Sheet" is "Day overview" there now, and this card follows
// it without an edit here, which is the whole point of reading the seed.
const BLANK_STARTER: Starter = {
  key: "blank",
  title: "Blank notebook",
  description: "Start from nothing and write your own.",
  build: (tripId) => ({ title: BLANK_TITLE, context: { tripId }, content: newPageDoc() }),
};

// **Grouped by the one thing the seeds already say about themselves.**
// Mitchell, PR #269 preview: *"Find a better way to show these 'Start from a
// template', its just a wall of templates, its ugly and hard to navigate"*. Nine
// equal cards in a 3-up grid gave every starter the same weight, so nothing
// said where to look first. `seedIntoNewTrips` is the split the library is
// built on (`templates.ts`'s "Two lists" header): the ones every trip comes
// with, which is how a deleted one comes back, and the ones you choose. Read
// off the seed rather than out of a map keyed here by template key, for the
// reason `starterFrom` gives — a new template lands in a group without an edit
// to this file.
const ESSENTIAL_STARTERS: Starter[] = TEMPLATE_LIBRARY.filter((t) => t.seedIntoNewTrips).map(starterFrom);
const MORE_STARTERS: Starter[] = TEMPLATE_LIBRARY.filter((t) => !t.seedIntoNewTrips).map(starterFrom);

// Which group the gallery's filter is showing — exactly one, always. "yours" is
// offered only while there is a saved template to show, so it is never a
// filter onto nothing. There is no "all": Mitchell, PR #269 preview: *"Make the
// options, Essential and More, no all, and more shouldnt include essentials"*.
// All was the same wall of templates the filter was added to break up, one
// click away and selected by default, so the page opened on the wall.
type TemplateFilter = "essentials" | "more" | "yours";

// **One row per template, not one card.** Title, the description on ONE line,
// and the action at the end — so a group reads as a list you run your eye down
// rather than a grid you read tile by tile (PR #269 preview). `min-w-0` on the
// text column is what lets `truncate` work inside a flex row; without it the
// description pushes the button off a 320px phone and the page scrolls
// sideways.
const TEMPLATE_ROW = "flex items-center gap-3 px-3 py-2";

// A named group of template rows. A `section` so each group is a region a
// screen reader can jump between and a test can name — "Your templates" has
// been one since M14 link 10, and the two seed groups follow its shape.
//
// **Named, not titled.** Mitchell, PR #269 preview: *"Remove More templates,
// the tabs do the same"* and, of the Essentials note, *"Remove this line, and
// the Title"*. The filter above shows one group at a time and already says
// which, so a visible heading repeated it. The name stays for assistive tech.
function TemplateGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section aria-label={label} className="mt-5">
      <ul className="flex flex-col divide-y divide-hairline rounded-md border border-hairline bg-surface">
        {children}
      </ul>
    </section>
  );
}

function StarterRow({
  starter,
  disabled,
  onUse,
}: {
  starter: Starter;
  disabled: boolean;
  onUse: (starter: Starter) => void;
}) {
  return (
    <li className={TEMPLATE_ROW}>
      <div className="min-w-0 flex-1">
        <Text className="truncate font-medium text-ink">{starter.title}</Text>
        {/* The full sentence stays one hover away; the row keeps one line. */}
        <Text variant="secondary" className="truncate" title={starter.description}>
          {starter.description}
        </Text>
      </div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => onUse(starter)}
        disabled={disabled}
        className="shrink-0"
        // The starter's own title is in the accessible name because nine
        // buttons all labelled "Use this" is nine buttons a screen-reader user
        // cannot tell apart, and because the e2e suite has to be able to name
        // the one it means.
        aria-label={`Start from ${starter.title}`}
      >
        Use this
      </Button>
    </li>
  );
}

// What the assistant says when a turn opened from this surface came back with
// a proposal.
//
// This screen's scope is the whole trip (no page is open), and a trip-scoped
// turn reaches the WRITE tools — so "move dinner to Tuesday" really does come
// back with a proposal here, unlike on a notebook page, whose tools only
// insert. What this screen does not have is the other half of the ghost path:
// approving reconciles authoritative server state onto the board, and only
// `TripBoardScreen` holds a board to reconcile onto (`AssistantRail`'s own note
// on `onApproveProposal`).
//
// It SAYS so rather than dropping the proposal on the floor, for the reason
// `PageScreen`'s `READING_REFUSAL` gives: attaching no proposal leaves an
// answer that promises a change and shows nothing, which reads as the
// assistant being broken rather than as this surface declining. The note names
// the way through, because a refusal without one is a dead end.
const PROPOSE_ON_THE_PLAN =
  "I drafted that change, but it can only be applied from the trip's plan — open Plan and ask again to put it in.";

// The same surface, when the turn's several changes were STORED (ADR-067):
// they are already on the plan as suggestions, so the way through is to open
// Plan and review them there, not to ask again. Not `SuggestedNote`, whose
// pointer is the board's own header chip, which this screen does not have.
const suggestedOnThePlan = (suggested: AssistantSuggested) =>
  `${suggestedWords(suggested)} They are on the trip's plan — open Plan to review them, and accept or dismiss each.`;

// The Notebook index — SPEC §7's list half. A separate route subtree (design
// spec decision 11, refined 2026-07-20), reached from the Notebooks menu in the
// board's view row rather than from a lens tab.
//
// **The noun is "notebook", not "page"** (SPEC §11: one noun in all three
// places, and the menu that leads here says notebook). The contract type is
// still `PageSummary` and the route is still `/pages`; only what a person reads
// changed.
//
// What the design asks this list for, beyond the titles: each notebook's scope,
// where it came from, and how fresh it is — the three things that let you pick
// between two notebooks without opening both.
export function NotebookScreen({ tripId }: { tripId: string }) {
  const router = useRouter();
  // What this screen read or was answered; `pages` below is that with the writes still on their way.
  const [read, setPages] = useState<PageListEntry[] | null>(null);
  // The trip itself, for the title block's meta line (SPEC §23: *"the Notebook
  // index gained a title block — 'Notebook' at title scale with the trip name
  // as its meta line… That is where the trip name lives now"*).
  //
  // **Required, not fail-soft**, which is a deliberate change to this screen's
  // failure modes. `PageScreen` — the sibling this list links into — already
  // treats `fetchTripDetail` as load-bearing and shows this same one-line
  // error, and both requests are gated by the same membership check, so a
  // pages-succeeded / trip-failed split is transient rather than a state worth
  // rendering. Two adjacent notebook screens answering "the trip did not load"
  // differently is the drift that costs more than the failure does.
  const [trip, setTrip] = useState<TripDetail | null>(null);
  // Who is reading, so the provenance line can say "Yours" without guessing.
  const [viewerId, setViewerId] = useState<string | null>(null);
  const list = useMemo(() => (read === null ? undefined : { pages: read, viewerId }), [read, viewerId]);
  const pages = useCachedValue<NotebookList>(tripKeys.pages(tripId), list)?.pages ?? null;
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<string | null>(null);
  // The read was a 403: not on this trip, or no longer.
  const [refused, setRefused] = useState(false);
  const [creating, setCreating] = useState(false);
  // M26 link 7, §3b: a failed region retries IN PLACE. Bumping this re-runs
  // the effect below — the same pair of reads the first attempt made, not a
  // second code path. `cachedRead` never stores a failure
  // (`queryCache.ts:189`), so the retry genuinely goes back to the network.
  const [attempt, setAttempt] = useState(0);
  // The reader's own saved notebooks (M14 link 10), offered beside the seeded
  // starters. **Fail-soft, and not part of the `nbPages` region**: they are the
  // person's library, not this trip's data, so a failed read leaves the
  // gallery exactly as it was before templates existed rather than taking the
  // trip's list down with it. `null` until known, and nothing renders for it.
  const [savedTemplates, setSavedTemplates] = useState<SavedNotebookSummary[] | null>(null);
  const hasSaved = savedTemplates !== null && savedTemplates.length > 0;
  // Until the reader picks, it opens on YOURS when there are any — a template
  // you kept is one you already chose once, the likeliest pick — and on
  // Essentials otherwise, the notebooks every trip starts with.
  const [chosenFilter, setTemplateFilter] = useState<TemplateFilter | null>(null);
  // Removing your last saved template takes the "Yours" chip away; falling back
  // to Essentials here, rather than in the remove handler, keeps the chip and
  // the list from ever disagreeing about what is selected.
  const templateFilter: TemplateFilter =
    chosenFilter === null || (chosenFilter === "yours" && !hasSaved)
      ? hasSaved
        ? "yours"
        : "essentials"
      : chosenFilter;
  const showing = (group: TemplateFilter) => templateFilter === group;
  useEffect(() => {
    let cancelled = false;
    void fetchSavedNotebooks().then((result) => {
      if (!cancelled && result.ok) setSavedTemplates(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Both cached (ADR-046): this screen is a separate ROUTE from the board,
    // so moving between the trip and its notebook remounted it and re-read a
    // notebook list and a trip detail that the board had already fetched.
    // Page writes invalidate the list from inside `pagesClient`.
    void Promise.all([
      cachedRead(tripKeys.pages(tripId), () => fetchPages(tripId), { dedupeMs: DEDUPE.DOCUMENT, stored: true }),
      cachedRead(tripKeys.detail(tripId), () => fetchTripDetail(tripId)),
    ]).then(([pagesResult, tripResult]) => {
      if (cancelled) return;
      if (!pagesResult.ok) {
        setError(pagesResult.error.message);
        setRefused(pagesResult.error.status === 403);
        setStatus("error");
        return;
      }
      if (!tripResult.ok) {
        setError(tripResult.error.message);
        setRefused(tripResult.error.status === 403);
        setStatus("error");
        return;
      }
      setPages(pagesResult.value.pages);
      setViewerId(pagesResult.value.viewerId);
      setTrip(tripResult.value);
      setStatus("ready");
    });
    return () => {
      cancelled = true;
    };
  }, [tripId, attempt]);

  // **SPEC §23's phone entry point, and this screen had none of it.** Plan, Map
  // and an open page all reached the assistant before today; the Notebook index
  // is the one surface where §23's *"no entry point at all"* was literally true
  // (KI-2026-09-05-aa has the audit). So the whole path lands here at once —
  // pill, open state, sheet, thread — shaped like `PageScreen`'s rather than as
  // a second pattern.
  //
  // The scope is the TRIP, because that is what this surface is showing: a list
  // of the trip's notebooks, with none of them open. §23's load-bearing claim
  // is that the pill inherits the surface's scope instead of inventing one, and
  // `phoneAskContext` is where that derivation lives — not here.
  const ask = useAskThread({
    tripId,
    scope: { kind: "trip" },
    // Identity, for the reason `PageScreen` gives: /ask's own refusals are
    // already the words a reader needs — the demo-trip 403's prose is
    // byte-identical to the board's rewrite of it, and the not-entitled one
    // carries the server's own reason. The board's `askErrorMessage` is private
    // to `TripBoardScreen`; a copy of it here would be a second place those two
    // strings live, which is worse than the strings themselves.
    errorMessage: (error: ApiError) => error.message,
    // `proposal` is the one event this surface has to answer for. Everything
    // else `useAskThread` already handles; a proposal it does not handle is
    // silently dropped, which is the failure `PROPOSE_ON_THE_PLAN` exists to
    // prevent. **Not a phone-only proposal path** (§23 forbids one, for the
    // same reason the widget framework has no second chip renderer) — it is
    // this surface saying it is not the one that lands changes.
    onEvent: (event, patchAnswer) => {
      if (event.type === "suggested") {
        patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${suggestedOnThePlan(event.suggested)}` }));
        return;
      }
      if (event.type !== "proposal") return;
      patchAnswer((turn) => ({ ...turn, text: `${turn.text}\n\n${PROPOSE_ON_THE_PLAN}` }));
    },
  });
  const [assistantOpen, setAssistantOpen] = useState(false);
  // The ONLY thing width decides on this screen — see the effect below. The
  // entry point is not gated on it (the tab bar's Ask item is `md:hidden`) and
  // neither is the sheet's dress, which is unconditional because there is only
  // one presentation here to have.
  const isPhone = useIsPhone();
  // ⌘K's *Ask: <text>* (M45 D6), as the board takes it: dropped once the
  // sheet has taken it, since it remounts on the next open and must not
  // find it again.
  const [handOff, setHandOff] = useState<{ text: string } | null>(null);
  // Closing hangs up on the turn in flight, the same as `PageScreen`: the
  // thread lives on this screen, so unmounting the sheet cancels nothing on its
  // own and a still-streaming answer would keep running against the server
  // behind a surface the user has put away.
  const closeAssistant = () => {
    ask.cancel();
    setAssistantOpen(false);
  };

  // **The sheet does not outlive the width that justifies it.** `assistantOpen`
  // only proves the viewport was phone-sized when the pill was tapped; a 411×852
  // phone turned landscape is 852px wide, so a rotation mid-conversation leaves a
  // phone bottom sheet — with its tab-bar scrim — pinned to a desktop-width
  // screen, and the tab bar's `md:hidden` has taken away the only control that
  // could have put it back (Copilot, PR #148).
  //
  // It CLOSES rather than re-dressing, and that is the one place this screen
  // differs from `PageScreen`: that screen has a desktop presentation to become
  // (`isPhone ? "sheet" : "floating"`, plus a bubble to reopen from), and this
  // one deliberately has none — see the rail below. A floating panel here would
  // be a surface with no way back once dismissed. Closing is `closeAssistant`,
  // not a render gate, because a gate would hide the sheet and leave the turn
  // streaming against the server behind it. The thread survives: rotate back and
  // the pill reopens the same conversation.
  //
  // **This cannot flash**, which is the standing objection to a JS width check
  // (`useIsPhone` starts `false` on the server and on the first client paint).
  // Nothing here gates what paints: `assistantOpen` is `false` on every load and
  // only a tap on the tab bar's Ask sets it, so the guard is unreachable until effects
  // have run and `isPhone` is already correct. There is no frame in which it can
  // close something a user opened.
  useEffect(() => {
    if (!assistantOpen || isPhone) return;
    closeAssistant();
    // `closeAssistant` is rebuilt every render and `ask` with it; both are
    // deliberately out of the dependency list, which is the width transition
    // alone. Re-running this on an unrelated render is harmless anyway — the
    // guard above is false the moment it has fired once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assistantOpen, isPhone]);

  // One create path for all three starters, blank included — the previous
  // `handleCreate` was this with the blank starter's arguments inlined, and
  // keeping two would mean the gallery's Blank page and any other create could
  // drift on title or navigation.
  const handleCreate = (starter: Starter) => {
    setCreating(true);
    void createPage(tripId, starter.build(tripId)).then((result) => {
      setCreating(false);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setPages((prev) => [...(prev ?? []), result.value]);
      router.push(`/trips/${tripId}/pages/${result.value.id}`);
    });
  };

  // A saved notebook becomes a page on the SERVER: it holds the snapshot, and
  // migrating it forward and re-binding its days to this trip is
  // `instantiateTemplate`'s job there, not a second copy of it here.
  const handleCreateFromSaved = (template: SavedNotebookSummary) => {
    setCreating(true);
    void instantiateSavedNotebook(tripId, template.savedNotebookId).then((result) => {
      setCreating(false);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setPages((prev) => [...(prev ?? []), result.value]);
      router.push(`/trips/${tripId}/pages/${result.value.id}`);
    });
  };

  const handleRemoveSaved = (savedNotebookId: string) => {
    void deleteSavedNotebook(savedNotebookId).then((result) => {
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setSavedTemplates((prev) => (prev ?? []).filter((t) => t.savedNotebookId !== savedNotebookId));
    });
  };

  // **"Add missing default notebooks"** (Mitchell, 2026-09-27; *"Only trip
  // owner"*). A trip is seeded once, the first time this list is read, so a
  // trip made before a seed existed never gets it — the M30 itinerary Overview
  // is the case that asked. Offered only while something is missing, by the
  // same `@tc/pages` rule the server seeds by, so the button never promises
  // what the server would answer "nothing to add" to.
  //
  // The role is read on every arrival now, not only when something is
  // missing: it also decides whether this index offers ANY write (below).
  const somethingMissing = pages !== null && missingDefaultTemplates(pages).length > 0;
  // **A viewer writes no notebook** (Mitchell, 2026-10-01): no Delete, no
  // blank notebook, no template gallery — every one of those is a write the
  // server refuses a viewer. `pending` offers none of them either, so a viewer
  // is never shown them for the moment before the read lands; a read that
  // FAILS (`unknown`) offers them, as the board stays live when its own read
  // fails (TripProvider), and the server refuses a real viewer regardless.
  // A suggester is a reader here too (spec §2.2: they suggest on the board).
  const [role, setRole] = useState<TripRole | "pending" | "unknown">("pending");
  const isOwner = role === "owner";
  const reader = role !== "pending" && role !== "unknown" && !canEditNotebook(role);
  const mayWrite = role !== "pending" && !reader;
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)).then((access) => {
      if (!cancelled) setRole(access.ok ? access.value.myRole : "unknown");
    });
    return () => {
      cancelled = true;
    };
  }, [tripId]);
  const handleAddMissing = () => {
    setAdding(true);
    void addMissingDefaultNotebooks(tripId).then((result) => {
      setAdding(false);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setError(null);
      setPages(result.value.pages);
    });
  };

  const handleDelete = (pageId: string) => {
    void deletePage(tripId, pageId).then((result) => {
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setPages((prev) => (prev ?? []).filter((p) => p.id !== pageId));
    });
  };

  // `page: null` IS the index — it is the only thing separating this surface
  // from an open page, and it is what makes the sheet trip-scoped here and
  // page-scoped one route down. `focusedDay` is `null` because it is: the
  // `FocusProvider` is mounted on the board route, not this one, and there is
  // no day open on a list of notebooks to point at.
  // `null` until the trip lands, which is also why the tab bar's Ask waits for it: the
  // assistant's whole scope IS this trip, and a pill that opens a sheet with
  // nothing to ask about is worse than a pill that is not there yet. The rest
  // of this screen's chrome — the way out, the heading, the standfirst — does
  // not depend on a read and so renders from the first frame (§3b rule 1).
  // A demo trip offers none, as its board does not: `/ask` refuses it (KI-079).
  const phoneAsk = trip === null || isDemoTripId(tripId) ? null : phoneAskContext(trip, null, { tab: "notebook", page: null });
  // The tab bar's Ask item is this screen's way in (Mitchell, 2026-10-10:
  // Ask moved from the phone's top rows into the bottom bar), offered once
  // the trip has landed for the reason above.
  // ⌘K's Ask: only at phone width: this screen has no desktop assistant (see
  // the rail below), and the guard above would close a sheet opened wider.
  usePhoneAskEntry(
    phoneAsk === null ? undefined : () => setAssistantOpen(true),
    assistantOpen,
    isPhone
      ? (text) => {
          setAssistantOpen(true);
          setHandOff({ text });
        }
      : undefined,
  );
  // A failed read or a demo trip offers none: the tab bar lets go of the
  // route's Ask it draws for this screen's before it registers.
  useDeclinePhoneAsk(status === "error" || isDemoTripId(tripId));

  if (status === "error" && refused) return <NoTripAccess as="main" />;
  return (
    <PageContainer as="main">
      <div className="mb-6">
        {/* SPEC §22 asks for this by name. Once the phone tab bar became
            scoped — Plan / Map / Notebook inside a trip, with Trips and
            Playbooks only outside one — this surface lost the Trips tab it had
            been relying on to get out, and "would otherwise have been a dead
            end". The Plan and Map screens already carry `← Your trips` through
            `TripHeader`; the notebook index does not render that header, so it
            needs its own.

            Shown at every width rather than `md:hidden`: on a desktop it is a
            second way out beside the header's, which is redundant but harmless,
            and a link that appears only under a breakpoint is the kind of thing
            that goes stale unseen. Styled as `TripHeader`'s is, so the two read
            as the same affordance. */}
        {/* The top row. `Ask` ended it on a phone until 2026-10-10; it is the
            tab bar's Ask item now (`usePhoneAskEntry` above), in the same
            place on every in-trip screen. */}
        <div className="mb-2 flex items-center justify-between gap-3">
          <Link href={HOME_PATH} className="inline-flex min-h-11 items-center text-xs text-slate no-underline hover:text-ink">
            ← Your trips
          </Link>
        </div>
        {/* The page's h1 (axe page-has-heading-one: this route had none), at the
            h2's size it always had; its two sections below are h2 at the h3 size. */}
        <Heading level={1} className="text-xl">Notebooks</Heading>
        {/* SPEC §23's meta line: *"'Notebook' at title scale with the trip name
            as its meta line, matching Plan's rhythm. That is where the trip
            name lives now."* It is not decoration — with the tab bar scoped
            (§22) this screen no longer sits under a trip header of any kind, so
            without this the phone Notebook names no trip at all and a user with
            two trips open in two tabs cannot tell them apart.

            The heading above it stays "Notebooks", plural, where §23 writes
            "Notebook" singular. Deliberate: §23 is describing the tab's name,
            and the plural is what this list has been called since §7 — three
            e2e specs name it exactly (`m7-solo-delight`, `m14-notebook-widgets`
            both assert `heading name "Notebooks" exact level 1`). Renaming a
            heading the design did not ask to rename, to a word that also has to
            be right in the tab bar, is a change to make in the design's own
            terms rather than as a side effect of adding a meta line. */}
        {/* Data, not chrome — so it is absent until it is known rather than
            placeholdered. §3b's rule 1 is about CONTROLS being real from the
            first frame; a breathing outline where a trip's name goes invents
            nothing useful and delays nothing. */}
        {trip !== null && (
          <Text variant="secondary" className="mt-1">
            {trip.name}
          </Text>
        )}
        {/* The standfirst, VERBATIM from SPEC §7, including its two uses of
            "page" where §11's one-noun rule would say notebook. Deliberate: it
            is the design's own sentence, and paraphrasing the one line a
            reviewer can diff against the spec costs more than the
            inconsistency. §11 governs the nouns this build chooses — the pill,
            the headings, the gallery card — not a quoted standfirst. Raised by
            Copilot on PR #126 and answered rather than applied.

            It is doing a job the list cannot: a notebook that follows the plan
            looks exactly like a notebook that does not until something moves,
            so the promise has to be stated before the reader has any reason to
            believe it. */}
        <Text variant="secondary" className="mt-1 max-w-prose">
          Pages that read like a document and stay true to the plan. Move a day or a stop and every page here follows
          it.
        </Text>
      </div>

      {/* Create/delete feedback about a page, with the list still on screen.
          Gated on `ready` because a FAILED READ puts its own message in the
          region below, and two alerts saying the same thing is one more than
          the reader can act on. */}
      {error !== null && status === "ready" && <p role="alert">{error}</p>}

      {/* A titled region, not a bare list. Two things made this necessary
          rather than decorative: the gallery above is itself a list of named
          things, so an untitled second list left the page with two peers and no
          way — for a screen reader walking regions, or for a test naming one —
          to say which is which; and a template card and a notebook seeded FROM
          that template carry the same name by design ("Trip Overview" is both),
          so the name alone can never disambiguate them. */}
      {/* **The `nbPages` region** — M26 link 7, §3b, `LOAD_PLAN.notebook`.
          This route used to answer a slow read with a bare `Loading…` for the
          WHOLE page, chrome included, and a failed one by replacing the page
          with a sentence. Now the heading stays, the way out stays, the
          templates below stay, and only this list changes shape.

          **One region covering both reads**, `fetchPages` and
          `fetchTripDetail`, rather than two. That is this screen's existing
          decision (see `trip`'s declaration: both requests are gated by the
          same membership check, so a pages-succeeded / trip-failed split is
          transient rather than a state worth rendering) and link 7 does not
          reopen it — §3b asks for regions that can fail independently, and
          these two cannot. */}
      <section aria-labelledby="your-notebooks" className="mb-8">
        <Heading level={2} id="your-notebooks" className="text-lg">
          Your notebooks
        </Heading>
        {status === "loading" ? (
          <SkeletonRegion label="Loading your notebooks" className="mt-3 flex flex-col gap-2">
            {["w-2/5", "w-1/2", "w-1/3"].map((titleWidth, row) => (
              <div
                key={row}
                className="flex items-center justify-between gap-3 rounded-lg border border-hairline bg-surface px-4 py-3.5"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className={`h-3.5 ${titleWidth}`} />
                  <Skeleton circle className="h-2.5 w-1/4" delay={2} />
                </div>
                <Skeleton circle className="h-2.5 w-16" delay={3} />
              </div>
            ))}
          </SkeletonRegion>
        ) : status === "error" || pages === null || trip === null ? (
          <RegionError
            className="mt-3"
            title={error ?? "Something went wrong"}
            note={
              reader
                ? "Only this list failed, and nothing was lost."
                : "Only this list failed — the templates below still work, and nothing was lost."
            }
            onRetry={() => {
              setError(null);
              setStatus("loading");
              setAttempt((n) => n + 1);
            }}
            data-testid="notebook-pages-error"
          />
        ) : pages.length === 0 ? (
          <EmptyState
            level={3}
            title="Nothing written down yet"
            body={
              reader
                ? "No one on this trip has started a notebook."
                : "Pick a template below, or start a blank one and write it your way."
            }
          />
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {pages.map((page) => (
              <Card as="li" key={page.id} className="flex items-center justify-between gap-3">
                {/* No inline rename here any more. Mitchell, 2026-09-06:
                    *"rename shouldn't be a button here, the title should be at
                    the top of the notebook as a h1 and when you edit the title
                    it does the actual edit/rename"*. The notebook's own `h1`
                    is the rename surface now (`PageTitle`), which is also the
                    only place the new name is visible while you type it. */}
                {/* §13.1's phone floor on a ROW ACTION — the link into the
                    page is what this row is for, and it measured 40px at 411px
                    (M26 link 14's sweep). `PHONE_TOUCH` rather than the Button
                    base, because a link is not a button.
                    `flex items-center` so the floor makes the row taller
                    rather than leaving the text at the top of an empty 44px. */}
                <Link
                  href={`/trips/${tripId}/pages/${page.id}`}
                  className={cn("flex flex-1 flex-col justify-center", PHONE_TOUCH)}
                >
                  <span className="flex items-center gap-2">
                    <Text as="span" className="font-medium text-ink">
                      {page.title}
                    </Text>
                  </span>
                  {/* What the notebook says, in its own first line (M30,
                      ADR-056) — with four notebooks per trip, a title alone no
                      longer says which one you want. Absent for a notebook that
                      opens on a widget or on nothing, and for a list from a
                      server that predates the preview. */}
                  {page.preview?.firstLine ? (
                    <Text as="span" variant="secondary" className="mt-0.5 block truncate">
                      {page.preview.firstLine}
                    </Text>
                  ) : null}
                  {/* Provenance and freshness, SPEC §7. The absolute timestamp
                      it replaces answered a question nobody asks of a notebook
                      ("at what second?") and buried the one they do ("is this
                      stale?") in a locale string that changes width per row. */}
                  <Text as="span" variant="secondary" className="mt-0.5 block">
                    {provenanceLabel(page, viewerId)} · edited {formatRelativeInstant(page.updatedAt) ?? "recently"}
                  </Text>
                </Link>

                <div className="flex shrink-0 items-center gap-1">
                  {/* **No Delete on the Overview** — Mitchell, on the preview:
                      *"should not have a delete button for the overview
                      notebook for a trip since it's not deletable"*.

                      The server has refused this since §25, in the DELETE's own
                      `WHERE` clause, so pressing it produced a message rather
                      than a loss — but offering a control that always refuses
                      is a worse answer than not offering it. §25 says the
                      Overview *"appears in the Notebook index like any other
                      page"*, which is about it being LISTED, not about it
                      carrying a control it cannot honour.
                      
                      Read through `isUndeletablePage` rather than by title: a
                      reader may rename this page, and the marker is what
                      identity means here. Today (M52) is the other page that
                      cannot go. */}
                  {isUndeletablePage(page) || !mayWrite ? null : (
                    <Button size="sm" variant="ghost" onClick={() => handleDelete(page.id)} aria-label={`Delete ${page.title}`}>
                      Delete
                    </Button>
                  )}
                </div>
              </Card>
            ))}
          </ul>
        )}
        {/* Under the list rather than beside the heading: it is about what the
            list lacks, and it reads as the answer to that once you have seen
            the list. Absent while loading or failed, when nothing is known to
            be missing. */}
        {status === "ready" && somethingMissing && isOwner ? (
          <div className="mt-3 flex items-center gap-3">
            <Button variant="secondary" size="sm" onClick={handleAddMissing} disabled={adding}>
              Add missing default notebooks
            </Button>
            <Text as="span" variant="secondary">
              This trip is missing some of the notebooks a new trip comes with.
            </Text>
          </div>
        ) : null}
      </section>

      {/* **Templates BELOW the notebooks you already have.** Mitchell,
          2026-09-06 on a 411px phone: *"start from template should be below
          existing notebooks"*. On a trip with notebooks in it, the gallery was
          a screenful of choices already made, sitting above the list of what
          those choices produced — so this route opened on the answer to a
          question nobody asks twice.

          `mb-8` moves with the order: the gap belongs under whichever section
          comes first, and templates are last now.

          **Outside every load branch, and that is deliberate rather than
          lucky.** The starters are module constants — no request produces them —
          so the gallery is real from the first frame and stays real through a failed
          read, which is why §3b's `nbTpl` region has no counterpart here.
          The handoff makes the same call for its own reason: *"Templates are
          not the account's data — an account with nothing in it still has
          them"* (`dc.html:6941`), so `nbTpl` is the one region it exempts from
          the empty state. Ours is exempt from all three states, and the test
          in `NotebookScreen.test.tsx` holds it there — a future reader who
          moves this inside the branch above takes away the only thing this
          page can still offer when its list will not load.

          **The one wait it does have is the reader's ROLE** (2026-10-01): it
          is a write, so it is withheld from a viewer and not offered until the
          role read (one cached request, raced with the list) has said they
          are not one. */}
      {/* Withheld from a viewer, and until the role is known — see `role`.
          Starting from any of these creates a notebook on THIS trip, which a
          viewer may not do; their own saved templates are reachable from any
          trip they can edit. */}
      {mayWrite ? (
      <section aria-labelledby="start-from-a-template">
        {/* **Blank beside the heading, not a tenth card in the grid.** It was
            dressed as a peer of the templates so it would not read as a button
            in a different corner — and that is part of what made the section
            a wall: every entry, blank included, the same size and the same
            weight. Mitchell, PR #269 preview: *"its just a wall of templates,
            its ugly and hard to navigate"*. Blank is the one starter that needs
            no reading, so it sits where the eye lands first and the list below
            is left to the ones worth comparing. Same `BLANK_STARTER`, same
            `handleCreate`, same accessible name the e2e suite clicks. */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Heading level={2} id="start-from-a-template" className="text-lg">
            Start from a template
          </Heading>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => handleCreate(BLANK_STARTER)}
            disabled={creating}
            aria-label={`Start from ${BLANK_STARTER.title}`}
          >
            {BLANK_STARTER.title}
          </Button>
        </div>
        {/* The filter, as a pill — what a filter looks like elsewhere in this
            app (`DiscoverScreen`) — and a radiogroup because exactly one group
            shows at a time. `SegmentedControl` brings the roving tab stop and
            the phone touch floor; three short labels fit a 320px row without
            wrapping. */}
        <div className="mt-3">
          <SegmentedControl
            aria-label="Show templates"
            value={templateFilter}
            onValueChange={setTemplateFilter}
            options={[
              ...(hasSaved ? [{ value: "yours" as const, label: "Yours" }] : []),
              { value: "essentials", label: "Essentials" },
              { value: "more", label: "More" },
            ]}
          />
        </div>
        {/* **Yours first, when you have any.** A template you kept from
            another trip is one you already chose once, so it is the likeliest
            pick; the Yours filter is what tells it apart from a seed of the
            same name, and its provenance line says which trip it came from.
            Absent when there are none — an empty "Your templates" is a group
            promising a feature before anyone has used it. */}
        {hasSaved && showing("yours") && (
          <TemplateGroup label="Your templates">
            {(savedTemplates ?? []).map((template) => (
              <li key={template.savedNotebookId} className={TEMPLATE_ROW}>
                <div className="min-w-0 flex-1">
                  <Text className="truncate font-medium text-ink">{template.title}</Text>
                  <Text variant="secondary" className="truncate">
                    From {template.provenance.sourceTripName} · saved{" "}
                    {formatRelativeInstant(template.provenance.savedAt) ?? "recently"}
                  </Text>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => handleCreateFromSaved(template)}
                    disabled={creating}
                    aria-label={`Start from your template ${template.title}`}
                  >
                    Use this
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleRemoveSaved(template.savedNotebookId)}
                    aria-label={`Remove your template ${template.title}`}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </TemplateGroup>
        )}
        {showing("essentials") && (
          <TemplateGroup label="Essentials">
            {ESSENTIAL_STARTERS.map((starter) => (
              <StarterRow key={starter.key} starter={starter} disabled={creating} onUse={handleCreate} />
            ))}
          </TemplateGroup>
        )}
        {showing("more") && (
          <TemplateGroup label="More templates">
            {MORE_STARTERS.map((starter) => (
              <StarterRow key={starter.key} starter={starter} disabled={creating} onUse={handleCreate} />
            ))}
          </TemplateGroup>
        )}
      </section>
      ) : null}

      {/* **`presentation="sheet"` unconditionally, because the sheet is the
          only presentation this screen has.** The one control that can set
          `assistantOpen` is the tab bar's Ask, which is `md:hidden`, so the sheet can
          only ever be OPENED at phone width — and the width guard above is what
          keeps that true afterwards, which is the half the open state cannot
          answer on its own (a rotation is not a tap).

          Nothing here can paint at the wrong width, which is the first-paint
          flash `AssistantRail`'s `presentation` note warns about: the rail
          cannot mount before a tap, and a tap cannot land before effects have
          run. There is no frame in which the wrong presentation paints, because
          there is no frame in which anything paints.

          The consequence, stated so it is not mistaken for an omission: this
          screen still has NO desktop assistant. It never had one, §23 adds the
          phone's entry point and not a desktop one, and inventing a bubble here
          would be build ahead of design. That is exactly why the guard above
          closes rather than swapping to `PageScreen`'s floating panel. */}
      {assistantOpen && phoneAsk !== null ? (
        <AssistantRail
          presentation="sheet"
          contextLine={phoneAsk.contextLine}
          scope={phoneAsk.scope}
          turns={ask.thread}
          suggestions={phoneAsk.quickAsks}
          emptyHint={phoneAsk.emptyHint}
          asksRemaining={ask.asksRemaining}
          restoreDraft={ask.restoredDraft}
          onRestoreTaken={ask.clearRestoredDraft}
          // Its own name, apart from the board's thread (KI-2026-10-12-g).
          rememberDraftAs={`notebook:${tripId}`}
          incoming={handOff}
          onIncomingTaken={() => setHandOff(null)}
          onNewConversation={ask.startNewConversation}
          heldMessage={ask.heldMessage}
          onAsk={(text, answer) => void ask.runAsk(text, answer)}
          asking={ask.asking}
          askError={ask.askError}
          simulated={ask.simulated}
          onHide={closeAssistant}
        />
      ) : null}
    </PageContainer>
  );
}
