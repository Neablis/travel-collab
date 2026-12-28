// What a tool may reach, and the only way it reaches it (ADR-043 decision 1).
//
// Before this module every tool received the SAME ambient context under every
// tool name, whether it read any of it or not — so no tool's dependencies were
// legible from its definition, and nothing in the type system stopped a new
// tool reaching something it had no business reaching. `AssistantDeps` is the
// registry those keys index into; `defineTool`'s `needs` is what selects from
// it, and `run`'s second parameter is `Pick<AssistantDeps, Needs[number]>`, so
// reaching an undeclared dep is a compile error rather than a convention.
//
// The keys are what the tools that exist TODAY actually need, read off them
// rather than guessed at: `trip` (four read tools now — `search_places`
// region-biases on it), `guests` (the read tools' traveller counts),
// `actor` (the two that reach the library as somebody), `scope` (the day-scope fallback that a model must not be able to omit its way
// out of), the three per-turn collectors, and the three library ports. A key
// nothing needs is a key nothing can audit.
import { currentCallId } from "./callScope";
import { z } from "zod";
import {
  isAssistantCommandId,
  type AssistantAsk,
  type AssistantHandOff,
  type AssistantOptions,
  type HandOffTo,
  type AssistantProposal,
  type ChatLink,
  type ChatMessageKind,
  type Guest,
  type PageNode,
  type PaletteCommandRef,
  type SavedDay,
  type TripDetail,
} from "@tc/contracts";
import type { DiscoverDay } from "@/lib/playbooks";
import type { RawToolIntent } from "@/server/assistant/batchResolver";
import type { AskScope, PlaybookPage, TurnNow } from "@/server/assistant/context";
import type { BoundingBox } from "@/server/geocoding/geocoder";
import type { TypedAddresses } from "@/server/assistant/typedAddresses";
import type { IntentLatch } from "@/server/assistant/intents";

/**
 * Who is asking, and about which trip.
 *
 * One value rather than two loose strings because it is one fact: identity
 * arrives at the tool boundary from the guard's answer, never from anything a
 * model can type (ADR-022 §3).
 */
export interface AssistantActor {
  tripId: string;
  userId: string;
}

/**
 * A day the turn asked to insert, resolved at PROPOSE time.
 *
 * `name` and `stopCount` ride along so the change sentence can be written
 * without a second read — and, more to the point, so the sentence the user
 * approves names the day the server actually found rather than whatever the
 * model called it.
 */
export interface CollectedInsert {
  savedDayId: string;
  name: string;
  stopCount: number;
  /** The day's author by their public name, for the card's provenance line (KI-2026-09-08-c). */
  author?: string;
}

/**
 * What one turn's page tools produced: an ordered list of nodes to insert.
 *
 * **This replaces `ComposedPage`, and the inversion is the whole point.**
 * `compose_page` documented itself as "last compose wins — a page is one
 * document, not an append log", which was right for a one-shot box. It is
 * exactly wrong for a conversation: `ComposePanel`'s own header names the
 * problem ("a page that accumulated turns would have to decide what 'draft this
 * page' means the second time"), and the answer ADR-035 decision 5 gives is to
 * stop composing documents and start inserting into one. Every call counts, in
 * call order, and the second turn adds to the first instead of erasing it.
 */
export interface PageInserts {
  nodes: PageNode[];
  /**
   * The widget calls this turn REFUSED and never replaced with one that
   * landed, in call order. The route tells the user about each
   * (KI-2026-09-26-r): a model that was told "no" can still write "I added
   * it", and the only thing that can contradict it is a line the server
   * writes itself.
   */
  refused: RefusedInsert[];
}

/** One `insert_widget` call that did not land, and the sentence it was refused with. */
export interface RefusedInsert {
  name: string;
  reason: string;
}

/**
 * Where a planning write tool puts what the model asked for.
 *
 * **A collector is a dependency, not a closure.** This used to be an array
 * captured by `buildWriteTools()`, which is why that builder returned
 * `{ tools, getCollected, getInserts }` rather than tools — the thing a write
 * tool could reach that a read tool could not was implied by which builder had
 * constructed it. As a declared `needs: ["proposalBuffer"]` it is stated on the
 * tool instead, which is the first place the `needs` rule pays for itself.
 *
 * Every record is copied in and copied out — the intents deeply, because
 * `RawToolIntent.args` is an open, nested object — so neither a reader nor
 * the caller that handed an intent in can mutate a turn's record of what the
 * model asked for (KI-2026-09-12-f). Copying the array alone shared every
 * record. A turn collects tens of intents at most, so the clone costs nothing
 * that matters.
 */
export interface ProposalBuffer {
  collect(intent: RawToolIntent): void;
  /**
   * Why the trip would refuse `intent` if it were collected next — resolved
   * after everything already collected, the order `resolveBatch` applies — or
   * null when it would land (or would be a no-op). Lets a write tool answer
   * the model with the refusal at the moment it calls, rather than "queued"
   * and a proposal that later comes back empty (2026-10-10: six writes on a
   * deleted trip, each told it was queued). Null for every intent when the
   * buffer was made without a dry run.
   */
  refusalOf(intent: RawToolIntent): string | null;
  collected(): RawToolIntent[];
  addInsert(insert: CollectedInsert): void;
  inserts(): CollectedInsert[];
  /**
   * The library days a waiting card's draft already carries (M68 part 5). They
   * are the turn's too, in the proposal that keeps them, so they count toward
   * `MAX_PROPOSAL_INSERTS` with `inserts()` and a day named here is not
   * inserted a second time. Empty when the turn has no draft.
   */
  heldInserts(): string[];
  /**
   * The tool call that collected each intent, index for index with
   * `collected()` — null for one collected outside any call. Read by the
   * ledger's `reachedProposal` (M31 Phase 1); see `callScope.ts` for why the
   * buffer, and not the tool, knows it.
   */
  collectedBy(): (string | null)[];
  /** The same, for `inserts()`. */
  insertsBy(): (string | null)[];
}

/**
 * Where a page tool puts the nodes it wants inserted.
 *
 * The collector exists because the inserts leave on the stream's `finish` part
 * as message metadata, and by then the tool result is several SDK frames behind
 * — the same reason the proposal buffer collects. `run` still returns, so the
 * model sees its own result and can talk about what it added.
 */
export interface PageBuffer {
  insert(nodes: readonly PageNode[]): void;
  inserted(): PageInserts;
  /**
   * Whether this turn already inserted this exact widget: same name, same
   * effective params. A model that retries a whole batch otherwise inserts
   * every widget twice (KI-2026-09-26-r). Keyed on the VALIDATED node, so two
   * spellings of one binding (`tag: ["meal"]` and `tag: "meal"`) are one widget.
   */
  holds(node: PageNode): boolean;
  /**
   * Note an `insert_widget` call that was refused. `call` is the call's own
   * identity (`nodeKey` of its name and params as the model wrote them).
   */
  refuse(refusal: RefusedInsert, call: string): void;
  /**
   * The call `call` landed, so a refusal of THAT call no longer stands — a
   * link naming a notebook this turn had not listed yet, retried after
   * `get_widget` listed it.
   *
   * **Only the same call clears, never the same widget name** (#252's review,
   * S2). `stop.rows {tag: ["meal", "sight"]}` refused and `stop.rows {tag:
   * "meal"}` landed is the model dropping "sight", not correcting it, and the
   * user still has to be told.
   */
  landed(call: string): void;
}

/**
 * A node's identity for de-duplication: its JSON with object keys sorted, so
 * `{ of, tag }` and `{ tag, of }` are the same widget.
 */
export function nodeKey(node: unknown): string {
  return JSON.stringify(node, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
}

/** A macro node's widget name, or null for prose. Also how `validateInsertsPerNode` names a dropped node. */
export function widgetNameOf(node: PageNode): string | null {
  if (node.type !== "macro") return null;
  const name = (node as { attrs?: { name?: unknown } }).attrs?.name;
  return typeof name === "string" ? name : null;
}

/**
 * The trip's verdict on a batch of intents, in order: each that would be
 * dropped, by position. `droppedWrites` (writeTools.ts) is the real one; the
 * buffer takes it as a function so this module stays free of the domain.
 */
export type ProposalDryRun = (intents: RawToolIntent[]) => readonly { index: number; noOp: boolean; message: string }[];

/**
 * One turn's proposal collector. Never shared between turns. Given `dryRun`,
 * `refusalOf` answers with the trip's refusal; without it, never refuses.
 */
export function newProposalBuffer(dryRun: ProposalDryRun | null = null, held: readonly string[] = []): ProposalBuffer {
  const intents: RawToolIntent[] = [];
  const inserts: CollectedInsert[] = [];
  const intentCalls: (string | null)[] = [];
  const insertCalls: (string | null)[] = [];
  return {
    collect: (intent) => {
      intents.push(structuredClone(intent));
      intentCalls.push(currentCallId());
    },
    refusalOf: (intent) => {
      if (dryRun === null) return null;
      const next = intents.length;
      const drop = dryRun([...structuredClone(intents), intent]).find((entry) => entry.index === next);
      return drop === undefined || drop.noOp ? null : drop.message;
    },
    collected: () => structuredClone(intents),
    addInsert: (insert) => {
      inserts.push({ ...insert });
      insertCalls.push(currentCallId());
    },
    // `CollectedInsert` is flat, so one spread per record is a whole copy.
    inserts: () => inserts.map((insert) => ({ ...insert })),
    heldInserts: () => [...held],
    collectedBy: () => [...intentCalls],
    insertsBy: () => [...insertCalls],
  };
}

/** One turn's page collector. Never shared between turns. */
export function newPageBuffer(): PageBuffer {
  const nodes: PageNode[] = [];
  const widgets = new Set<string>();
  let refused: { refusal: RefusedInsert; call: string }[] = [];
  return {
    insert: (inserted) => {
      for (const node of inserted) {
        nodes.push(node);
        if (widgetNameOf(node) !== null) widgets.add(nodeKey(node));
      }
    },
    inserted: () => ({ nodes: [...nodes], refused: refused.map((entry) => entry.refusal) }),
    holds: (node) => widgets.has(nodeKey(node)),
    refuse: (refusal, call) => void refused.push({ refusal, call }),
    landed: (call) => {
      refused = refused.filter((entry) => entry.call !== call);
    },
  };
}

/**
 * **How many days one turn may read in full, kept in the turn rather than in
 * the model's head** — `EscalationBuffer`'s argument, applied to `read_day`.
 *
 * `MAX_READ_DAYS` bounds one call, and calls in one step run in parallel, so
 * a model could read a 100-day trip in a single step (~44k tokens, ~160k at
 * 366 days) and then re-send all of it on every step after. A per-turn count
 * is the only bound that sees across calls, and it has to be state: no one
 * call knows what the others read.
 *
 * Counted in DISTINCT days: a day re-read in the same turn was already paid
 * for (and is already in the model's history), so admitting it again costs
 * nothing new and refusing it would only make the model guess.
 */
export interface DayReadBudget {
  /** The most distinct days this turn may read. */
  readonly cap: number;
  /** Whether `day` may be read: already read this turn, or room for one more. Admitting it records it. */
  admit(day: number): boolean;
  /** How many distinct days this turn has read. */
  read(): number;
}

/** One turn's read budget, capped at `cap` distinct days. Never shared between turns. */
export function newDayReadBudget(cap: number): DayReadBudget {
  const read = new Set<number>();
  return {
    cap,
    admit: (day) => {
      if (read.has(day)) return true;
      if (read.size >= cap) return false;
      read.add(day);
      return true;
    },
    read: () => read.size,
  };
}

/**
 * The Playbook corpus, as much of it as one reader may see.
 *
 * **A port because the kernel reaches no database, and this is the hop that
 * proved a denylist cannot say so.** `search_playbooks` imported `discoverDays`
 * from `@/server/library/playbooks`, which imports `./db/client` — so the kernel was
 * already inside Postgres while the wall's five forbidden names all passed,
 * silently (ADR-043's 2026-09-10 correction; the wall is now deny-by-default
 * over `@/server/**` with an allowlist, and this port is what pays for it).
 *
 * It is narrow on purpose: the kernel names WHAT it needs — the days this
 * reader may see, ranked the way the library ranks them — and the adapter
 * (`server/ai/assistantPorts.ts`) knows how the corpus is queried, including
 * the visibility clause that must stay the apply door's. Widening this to
 * `DiscoverQuery` would move that clause back into the kernel.
 */
export interface PlaybookLibrary {
  discover(query: { cities: string[]; readerId: string }): Promise<readonly DiscoverDay[]>;
}

/**
 * One saved day, resolved as somebody — the read `insert_playbook_day` makes
 * before it collects.
 *
 * A port for the same reason and by the same hop: `readableSavedDay` lives in
 * `@/server/library/savedDays`, which imports `./db/client` (savedDays.ts:12). The
 * shape is `readableSavedDay`'s own, unchanged, because the guarantee is its
 * WHERE clause — *your own days plus anybody's published one* — and a port
 * that re-stated it would be the third copy ADR-042 Decision 2 forbids.
 */
export interface SavedDayLibrary {
  /**
   * The row, plus `author` — its owner as the public library names them — so
   * the approval card can say whose day it is (KI-2026-09-08-c). Optional
   * because it is for the card alone: a double that leaves it out still
   * resolves the day.
   */
  readable(savedDayId: string, readerId: string): Promise<(SavedDay & { author?: string }) | null>;
}

/**
 * One place a vendor returned, normalised — never one a model wrote.
 *
 * `name` is the place's own name, else its whole address, and it is what
 * will be written onto a stop's `Location.name` if the model cites it, so the
 * field the tool prints as the name and the field that commits are the same
 * field. A shape that printed one label and stored another would make the
 * approval card a claim about something the user did not see.
 */
export interface ResolvedPlace {
  name: string;
  /**
   * The whole address, when `name` is not already it: what tells the model two
   * branches of one name apart. Read, never stored.
   */
  address?: string;
  lat: number;
  lng: number;
  countryCode?: string;
  city?: string;
  area?: string;
}

/**
 * What one query got, which is not always places.
 *
 * `skipped` is set when the lookup was never sent — the geocode ceiling was
 * reached mid-batch (KI-93), or the vendor was unreachable. It is a per-QUERY
 * fact rather than a per-CALL one because a five-query call can cross the
 * ceiling in the middle, and telling the model "nothing worked" when three
 * queries did would make it search again for places it already has.
 */
export interface PlaceLookup {
  query: string;
  places: readonly ResolvedPlace[];
  skipped?: "quota" | "unavailable";
}

/**
 * How the assistant looks a place up — the third library port, and the first
 * one that SPENDS.
 *
 * A port for the two reasons the other two are: the kernel's import wall
 * refuses `@/server/geocoding` (`getGeocoder()` reads `serverConfig` and
 * constructs the vendor adapter), and a tool may reach only what it declares.
 * It is also where the geocode quota is charged, which is the half KI-93 is
 * about — the charge belongs beside the lookup it is charging for, and a
 * kernel that could charge a quota would be a kernel that could read a
 * database.
 *
 * `userId` rides in the input rather than being closed over, because the
 * ceiling is per-user and the adapter is per-process.
 */
export interface PlaceSearchPort {
  search(input: {
    queries: readonly string[];
    /** Soft bias toward where the trip already is. Null on a trip with no coordinates yet. */
    region: BoundingBox | null;
    userId: string;
  }): Promise<readonly PlaceLookup[]>;
}

/**
 * One candidate, numbered — and the number is the whole of M9's grounding.
 *
 * `AddActivity.placeRef` is an index into this cache, so a place the model did
 * not search for has no number and therefore cannot be cited. That is the
 * guarantee `idFields.ts` already gives for UUIDs, extended to locations, and
 * it is structural rather than prompted: there is no spelling of "somewhere in
 * Shropshire" that resolves.
 *
 * 1-based, because the model reads the numbers in a printed list and a list
 * starting at 0 invites an off-by-one the schema cannot catch. (The contract
 * allows 0 — `nonnegative`, deliberately, so the numbering stays this file's
 * to choose.)
 */
export interface PlaceCandidate extends ResolvedPlace {
  ref: number;
}

/**
 * One turn's numbered candidates. Never shared between turns, for the same
 * reason a proposal buffer is not: a ref that outlived its turn would resolve
 * to a place from a different question.
 *
 * It is a collector, not a closure — see `ProposalBuffer` above for why that
 * distinction is worth a type.
 */
export interface PlaceCache {
  /** Number and keep these candidates, in order. Returns them as the model will see them. */
  add(places: readonly ResolvedPlace[]): readonly PlaceCandidate[];
  /** The candidate a `placeRef` cites, or null when nothing was searched under that number. */
  get(ref: number): PlaceCandidate | null;
  /** How many candidates this turn has numbered. */
  size(): number;
}

/** One turn's place cache. Never shared between turns. */
export function newPlaceCache(): PlaceCache {
  const candidates: PlaceCandidate[] = [];
  return {
    add: (places) => {
      const added = places.map((place, index) => ({ ...place, ref: candidates.length + index + 1 }));
      candidates.push(...added);
      return added;
    },
    // `?? null` rather than an index guard: `ref` arrives from a model and may
    // be any non-negative integer the schema admits, including one past the end
    // and including 0, which this numbering never issues.
    get: (ref) => candidates[ref - 1] ?? null,
    size: () => candidates.length,
  };
}

/**
 * What a turn asked for when it escalated, in the model's own words.
 *
 * `intendedChange` is the half that is worth keeping past the turn: an
 * escalation is a LABELLED CLASSIFIER MISS — the sentence, the wrong verdict,
 * and the model's own statement of what it should have been allowed to do.
 * That is the eval corpus KI-11 needs, written by real use rather than by hand,
 * and it is the reason this is a typed record rather than a boolean.
 */
export interface EscalationRequest {
  reason: string;
  intendedChange: string;
}

/**
 * Where an escalation lands — **once per turn, tracked here rather than in the
 * model's head**.
 *
 * A second call returns `false` and changes nothing. A latch in the prompt
 * ("only call this once") is a request; a latch in the collector is a fact, and
 * the difference matters because the thing being bounded is a charged step and
 * a tier upgrade.
 *
 * It is a collector for the same reason `ProposalBuffer` is: the tool runs
 * several SDK frames before anything downstream can read what it did, and a
 * closure would make "did this turn escalate?" a property of which builder
 * constructed the tool rather than a declared `needs`.
 */
export interface EscalationBuffer {
  /** Records the request. `false` if this turn has already escalated. */
  request(request: EscalationRequest): boolean;
  /** What the turn escalated with, or null if it did not. */
  escalated(): EscalationRequest | null;
}

/** One turn's escalation latch. Never shared between turns. */
export function newEscalationBuffer(): EscalationBuffer {
  let recorded: EscalationRequest | null = null;
  return {
    request: (request) => {
      if (recorded !== null) return false;
      recorded = { ...request };
      return true;
    },
    // A copy, so a reader cannot edit the turn's own record of why it escalated
    // — the same guarantee the other three collectors give.
    escalated: () => (recorded === null ? null : { ...recorded }),
  };
}

/**
 * **The palette commands this turn named** (ADR-072), for the stream's final
 * chunk to carry: a collector for `ProposalBuffer`'s reason, since the tool
 * runs several frames before `messageMetadata` reads it.
 *
 * **The allowlist is enforced here, where every id enters** (§3), so no tool
 * can queue an id the assistant may not name, however it built it. Ids are
 * matched whole: palette ids are not namespaced, and `settings` sits beside
 * `people` in one menu.
 */
export interface PaletteCommandBuffer {
  /** Queues `ref` once. False, queuing nothing, for an id the assistant may not name. */
  add(ref: PaletteCommandRef): boolean;
  /** What the turn queued, in the order it named it. */
  collected(): PaletteCommandRef[];
}

/** One turn's palette commands. Never shared between turns. */
export function newPaletteCommandBuffer(): PaletteCommandBuffer {
  const queued: PaletteCommandRef[] = [];
  return {
    add: (ref) => {
      if (!isAssistantCommandId(ref.id)) return false;
      if (!queued.some((entry) => entry.id === ref.id)) queued.push({ ...ref });
      return true;
    },
    collected: () => queued.map((ref) => ({ ...ref })),
  };
}

/** How a turn ends when it ends in a widget (ADR-084 §2): one of these, never two. */
export type UiOutcome = { ask: AssistantAsk } | { options: AssistantOptions } | { handOff: AssistantHandOff };

/** A published day a tool returned this turn: what a `show_options` card is filled from. */
export interface ShownDay {
  savedDayId: string;
  name: string;
  cities: string[];
  stopCount: number;
}

/**
 * **The `ui` tools' per-turn collector** (ADR-084 §2): the one widget the turn
 * ends in, for the final chunk, and what this surface may hand off to.
 *
 * `targets` and `planPage` are the surface's, minted with the buffer, so a
 * hand-off can only name where this surface's capability block sends it and a
 * plan page is only ever a trip the asker may open. `noteDays` is fed the
 * days `search_playbooks` returned, by the turn, so a card cannot name a day no
 * tool returned.
 */
export interface UiOutcomeBuffer {
  readonly targets: readonly HandOffTo[];
  /** The palette command for a trip's plan, by the name the person gave, or why not. */
  planPage(trip: string | undefined): Promise<{ command: string } | { refused: string }>;
  noteDays(days: readonly ShownDay[]): void;
  /** A day this turn's tools returned, or null. */
  day(savedDayId: string): ShownDay | null;
  /**
   * Whether the turn has already drafted a change. Its card is the turn's one
   * outcome, so a widget asked for after it would never be shown, and the
   * model is told so rather than told it is on screen.
   */
  drafting(): boolean;
  /** Ends the turn on `outcome`. False, keeping the first, when the turn already ends in one. */
  set(outcome: UiOutcome): boolean;
  outcome(): UiOutcome | null;
}

/** One turn's widget. Never shared between turns. */
export function newUiOutcomeBuffer(
  targets: readonly HandOffTo[],
  planPage: UiOutcomeBuffer["planPage"],
  drafting: () => boolean = () => false,
): UiOutcomeBuffer {
  const days = new Map<string, ShownDay>();
  let held: UiOutcome | null = null;
  return {
    targets,
    planPage,
    noteDays: (shown) => shown.forEach((day) => days.set(day.savedDayId, { ...day, cities: [...day.cities] })),
    day: (savedDayId) => days.get(savedDayId) ?? null,
    drafting,
    set: (outcome) => {
      if (held !== null) return false;
      held = structuredClone(outcome);
      return true;
    },
    outcome: () => (held === null ? null : structuredClone(held)),
  };
}

/**
 * One notebook of this trip as the page store lists it — the whole of what the
 * kernel learns about a notebook it is not writing into.
 */
export interface NotebookListing {
  id: string;
  title: string;
  /** The notebook's first line of prose, when it has one (`notebookPreviewOf`). */
  firstLine: string | null;
}

/**
 * How the kernel lists a trip's notebooks — a port, because the page store
 * (`@/server/planning/pages`) is behind the import wall like every other table.
 */
export interface NotebookDirectory {
  list(tripId: string): Promise<readonly NotebookListing[]>;
}

/** One notebook as the model reads it: a number, never an id. */
export interface NumberedNotebook {
  notebook: number;
  title: string;
  firstLine: string | null;
  /** The notebook this turn is writing into. */
  current: boolean;
}

/**
 * **This turn's numbered notebooks, and the reason `{ notebook: 2 }` means
 * anything** (ADR-057) — `PlaceCache`'s rule, applied to link targets.
 *
 * A `link.internal` stores a page id, and a model never writes an id. It names
 * a notebook by the number `get_widget` printed, and `insert_widget` turns the
 * number back into the id here. **Nothing listed, nothing resolves:** a number
 * the turn was never shown is `null`, so the model cannot guess its way to a
 * notebook, and the list is read once per turn so a number means one notebook
 * for the whole of it.
 */
export interface NotebookRefs {
  /** List this trip's notebooks, numbered from 1. Reads the store once per turn. */
  list(): Promise<readonly NumberedNotebook[]>;
  /** The page id a number names, or null when this turn has not listed one under it. */
  pageIdOf(notebook: number): string | null;
}

/** One turn's notebook numbering. Never shared between turns. */
export function newNotebookRefs(load: () => Promise<readonly NotebookListing[]>, currentPageId: string | null): NotebookRefs {
  let listed: readonly NotebookListing[] | null = null;
  let loading: Promise<readonly NotebookListing[]> | null = null;
  return {
    list: async () => {
      loading ??= load().then((rows) => (listed = [...rows]));
      const rows = await loading;
      return rows.map((row, index) => ({
        notebook: index + 1,
        title: row.title,
        firstLine: row.firstLine,
        current: row.id === currentPageId,
      }));
    },
    // `?? null` for the reason `newPlaceCache` gives: the number arrives from a
    // model and may be 0, negative or past the end.
    pageIdOf: (notebook) => (listed === null ? null : (listed[notebook - 1]?.id ?? null)),
  };
}

/**
 * **Every trip an account turn may read, and whose they are** (M45).
 *
 * The account surface has no `trip` for the guard to have checked, so the
 * trips arrive through this port instead: every active trip the asker can
 * open, each with its members overlaid with who is travelling. Which of them
 * COUNT (D2) is the domain's call (`travelledTrips`), never the port's.
 *
 * `userId` rides on the port rather than on a tool's input for ADR-022 §3's
 * reason: identity comes from the session, never from anything a model types.
 */
export interface AccountTrips {
  readonly userId: string;
  /** Read the store once per turn, however many tools ask. */
  load(): Promise<readonly TripDetail[]>;
}

/** One turn's account trips for `userId`. Never shared between turns. */
export function newAccountTrips(userId: string, read: (userId: string) => Promise<readonly TripDetail[]>): AccountTrips {
  let loading: Promise<readonly TripDetail[]> | null = null;
  return {
    userId,
    load: () => (loading ??= read(userId)),
  };
}

/**
 * **What a playbook page shows, read as the asker** (M45 D9): the playbook on
 * a shared day, or a list page's own list. A port for `PlaybookLibrary`'s
 * reason, the library is behind the import wall, and narrow for the same one:
 * the kernel never builds a query, so a page's tools cannot read past the
 * page. `page` is the one the turn's scope named, which admission verified.
 */
export interface PlaybookPageReads {
  readonly page: PlaybookPage;
  /** The playbook on a shared day, or null on a list page. Read once per turn. */
  day(): Promise<SavedDay | null>;
  /** The list page's first page of days, as the page lists them; empty on a shared day. Read once per turn. */
  list(): Promise<readonly DiscoverDay[]>;
}

/** One turn's playbook page, read lazily and at most once each way. */
export function newPlaybookPageReads(
  page: PlaybookPage,
  read: { day: (savedDayId: string) => Promise<SavedDay | null>; list: (page: PlaybookPage) => Promise<readonly DiscoverDay[]> },
): PlaybookPageReads {
  let day: Promise<SavedDay | null> | null = null;
  let list: Promise<readonly DiscoverDay[]> | null = null;
  return {
    page,
    day: () => (day ??= page.kind === "day" ? read.day(page.savedDayId) : Promise.resolve(null)),
    list: () => (list ??= page.kind === "day" ? Promise.resolve([]) : read.list(page)),
  };
}

/**
 * Where a playbook page's write lands (M45 D9): the one proposal the turn
 * drafts, taking the playbook into a trip. One, and the later call replaces
 * the earlier, because the page's buttons take the playbook into one trip at
 * a time and a card offering two would be a choice the page never offers.
 */
export interface PlaybookProposalBuffer {
  set(proposal: AssistantProposal): void;
  collected(): AssistantProposal | null;
}

/** One turn's playbook proposal. Never shared between turns. */
export function newPlaybookProposalBuffer(): PlaybookProposalBuffer {
  let held: AssistantProposal | null = null;
  return {
    set: (proposal) => {
      held = proposal;
    },
    collected: () => held,
  };
}

/** One chat message as the edge reads it for `read_chat`. */
export interface ChatLine {
  /** Who wrote it: a member, the assistant, or the app. */
  authorKind: ChatMessageKind;
  /** Their name: a member's display name, never an address, or "Assistant". */
  author: string;
  /** ISO time it was posted. */
  at: string;
  /** Null for a message removed by its author, the owner or an admin. */
  text: string | null;
  /** What it links, by id; `read_chat` names a day or stop from the trip. */
  link?: ChatLink;
}

/**
 * How `read_chat` reaches the trip's chat (M52 decision 18): the newest
 * `limit` messages, oldest first. The edge names each author, since a name is
 * a `users` read the kernel cannot make.
 */
export interface ChatLog {
  recent(limit: number): Promise<readonly ChatLine[]>;
}

/**
 * Everything any tool may reach. `defineTool`'s `needs` indexes into this and
 * nothing else, so "what can this tool touch?" is one line of its definition
 * and the set of answers is this interface.
 */
export interface AssistantDeps {
  /**
   * The trip the turn is about.
   *
   * It rides along rather than being re-fetched per tool call: `guard()` has
   * already read and PARSED it at the access seam, and a tool that fetched its
   * own copy could answer about a trip the guard never checked.
   */
  trip: TripDetail;
  /**
   * The trip's guests (`listGuests`), as the turn loaded them — the read tools
   * count travellers over members AND guests (guests spec P2), and the
   * overlaid `trip` carries the members alone.
   */
  guests: readonly Guest[];
  /** Who is asking. The only way a tool learns an identity. */
  actor: AssistantActor;
  /**
   * What the turn is narrowed to. Here for the same reason `trip` is:
   * narrowing is a property of the turn, not something the model should be
   * able to talk its way out of by omitting a parameter.
   */
  scope: AskScope;
  /** The planning write tools' per-turn collector. */
  proposalBuffer: ProposalBuffer;
  /** The page tools' per-turn collector. */
  pageBuffer: PageBuffer;
  /** How `search_playbooks` reaches the library. */
  playbooks: PlaybookLibrary;
  /** How `insert_playbook_day` resolves the row it was handed. */
  savedDays: SavedDayLibrary;
  /** How `search_places` reaches the gazetteer — and the quota that bounds it. */
  placeSearch: PlaceSearchPort;
  /** Where `search_places` numbers what it found, for a `placeRef` to cite. */
  placeCache: PlaceCache;
  /** Where the escalation tool records that this turn was misclassified. */
  escalation: EscalationBuffer;
  /** This turn's numbered notebooks — how a link names one without an id. */
  notebooks: NotebookRefs;
  /** The web addresses the asker typed this turn — the only ones a link may carry. */
  typedAddresses: TypedAddresses;
  /** The turn's intent, and the latch `switch_intent` moves it through (ADR-058). */
  intent: IntentLatch;
  /** How many days `read_day` has read in full this turn, against the per-turn cap. */
  readBudget: DayReadBudget;
  /** The account surface's trips (M45) — the cross-trip tools' only source. */
  trips: AccountTrips;
  /** The palette commands the turn named, for its final chunk (ADR-072). */
  paletteCommands: PaletteCommandBuffer;
  /** The widget the turn ends in, and where this surface hands off to (ADR-084). */
  uiOutcome: UiOutcomeBuffer;
  /** The playbook page the turn is asked on (M45 D9) — its tools' only source. */
  playbookPage: PlaybookPageReads;
  /** Where a shared day's write lands (M45 D9). */
  playbookProposal: PlaybookProposalBuffer;
  /** The trip's chat, as `read_chat` reads it (M52). Supplied only on a turn the chat started. */
  chatLog: ChatLog;
  /** Where the trip is as the turn starts (M52). Supplied only on a turn about a trip. */
  now: TurnNow;
}

export type DepKey = keyof AssistantDeps;

/**
 * The keys that arrive on the AI SDK's per-tool-call context channel, as
 * against the ones a turn supplies when it builds its tool set.
 *
 * The split is where the values COME FROM, not a second permission system:
 * `needs` is still the whole of what a tool may reach. Ambient keys are the
 * request's own facts (`contextSchema` re-validates them on every call); the
 * rest are supplied when the tool set is BUILT, because there is nothing for a
 * schema to validate about them — a collector is an object with identity only
 * the turn can mint, and a library port is a function only the app's edge can
 * supply. Their lifetimes differ (a buffer is per-turn, a port is per-process)
 * and that is not what this split is about.
 */
export const AMBIENT_DEP_KEYS = ["trip", "guests", "actor", "scope"] as const;
export type AmbientDepKey = (typeof AMBIENT_DEP_KEYS)[number];
export type TurnDepKey = Exclude<DepKey, AmbientDepKey>;
export type TurnDeps = Pick<AssistantDeps, TurnDepKey>;

// A dep that is not ambient has to be listed here, or the adapter stops
// checking that a turn supplied it — silently, on exactly the tool that needs
// it most. Neither list is derivable from `AssistantDeps` at runtime, so the
// exhaustiveness is bought with a `Record<TurnDepKey, true>`: a further
// non-ambient key fails to compile until it appears below. (It said "a fifth"
// while there were four; M9's grounding added the sixth, and a count in a
// comment beside a list is a count that goes stale.)
//
// (The obvious spelling — `const _: Exclude<TurnDepKey, …>[] = []` — asserts
// nothing, because an empty array satisfies any element type. Measured.)
const TURN_DEP_KEY_SET: Record<TurnDepKey, true> = {
  proposalBuffer: true,
  pageBuffer: true,
  playbooks: true,
  savedDays: true,
  placeSearch: true,
  placeCache: true,
  escalation: true,
  notebooks: true,
  typedAddresses: true,
  intent: true,
  readBudget: true,
  trips: true,
  paletteCommands: true,
  uiOutcome: true,
  playbookPage: true,
  playbookProposal: true,
  chatLog: true,
  now: true,
};
export const TURN_DEP_KEYS = Object.keys(TURN_DEP_KEY_SET) as readonly TurnDepKey[];

/**
 * Whether a dep key is one the turn supplies, as against one arriving on the
 * context channel — the runtime half of the split above. `registry.ts` uses it
 * to sort a definition's `needs` into its two sources.
 */
export function isTurnDepKey(key: DepKey): key is TurnDepKey {
  return (TURN_DEP_KEYS as readonly string[]).includes(key);
}

/**
 * The ambient half, as it crosses the AI SDK's context channel.
 *
 * `contextSchema` is validated on EVERY tool call (ai/dist:
 * validateToolContext), so re-running `TripDetail.parse` here would re-walk a
 * 68-activity document per call to re-check something `requireTripAccess`
 * already checked at the seam. The identity fields are checked because they
 * are what ADR-022 §3 is about; `detail` and `scope` are passed through.
 */
export interface AssistantContext {
  tripId: string;
  userId: string;
  detail: TripDetail;
  scope: AskScope;
  /**
   * The trip's guests, read when the turn loaded its detail — the same
   * committed read `commands.ts` makes beside its transaction (guests spec
   * P2). Pass-through like `detail`, for the same reason: the guard's answer
   * is what the turn trusts.
   */
  guests: readonly Guest[];
}

export const AssistantContextSchema = z.object({
  tripId: z.string().guid(),
  userId: z.string().min(1),
  detail: z.custom<TripDetail>((v) => typeof v === "object" && v !== null),
  scope: z.custom<AskScope>((v) => typeof v === "object" && v !== null),
  guests: z.custom<readonly Guest[]>((v) => Array.isArray(v)),
});

/** The context channel's flat shape, keyed the way `needs` names it. */
export function ambientDepsFrom(context: AssistantContext): Pick<AssistantDeps, AmbientDepKey> {
  return {
    trip: context.detail,
    guests: context.guests,
    actor: { tripId: context.tripId, userId: context.userId },
    scope: context.scope,
  };
}
