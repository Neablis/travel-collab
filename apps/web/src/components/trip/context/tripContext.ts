import { createContext, useContext } from "react";
import type {
  BatchableCommand,
  TripAccess,
  TripDetail,
  TripHistory,
  TripRole,
} from "@tc/contracts";
import type { BoardCommand, CommandOutcome } from "@/lib/apiClient";
import type { boardMode } from "@/lib/tripRole";
import type { SuggestionGhosts } from "@/lib/suggestionOverlay";
import type { SendFailure } from "./optimistic";
import type { DraftStops } from "./draftQueue";
import type { TripSuggestions } from "./useTripSuggestions";

// The trip context and its read hooks, without the live provider: the
// provider (`TripProvider.tsx`) reads through the typed client, which imports
// zod and the contracts barrel, so any component importing a hook from it
// carried zod into its bundle — including the homepage's first load, through
// the river's booking chip, which only reads the reader's role. The hooks
// live here, zod-free, and the provider re-exports them so the call sites
// that already read the trip through that module keep working.

/** The trip's load state: still reading, ready, signed out, or failed. */
export type Status = "loading" | "ready" | "unauthenticated" | "error";

/**
 * What `dispatch` knows once a command has been tried locally: accepted, or
 * refused with the message the board also shows. Mitchell, PR #269 preview:
 * "i cant add a stop, it just closes with no message" — the stop sheet closed
 * whatever happened, and on a deleted trip the refusal only reached a line
 * under the header that a scrolled board had hidden.
 */
export type DispatchResult = { ok: true } | { ok: false; message: string };

// W66: why a suggester's edit is refused while their draft is being sent.
/**
 * A suggester's unsent edits (spec §2.3). They sit in the ordinary optimistic
 * queue, so the board shows them as it shows an editor's — they are just never
 * sent as commands. `send` posts every unit as one change of one suggestion;
 * `discard` drops them all (W13: no partial discard in v1).
 */
export type SuggestionDraft = {
  count: number;
  /** The stops the draft adds or changes, which the board marks "Not sent" (W76). */
  stops: DraftStops;
  sending: boolean;
  /** Why the last send was refused, naming the change when the server said which. */
  error: string | null;
  discard: () => void;
  /** Resolves true once the server has stored the draft. */
  send: (note?: string) => Promise<boolean>;
};

/** What the trip provider hands down: the trip, its history, and what the reader may do with it. */
export type TripCtx = {
  // The trip this provider is for. Exposed because several controls need it
  // to talk to an endpoint rather than to read state — `trip` is null while
  // loading and during an error, and those controls still know which trip
  // they belong to (M11 link 6's AddSavedDayButton is the first).
  tripId: string;
  trip: TripDetail | null;
  history: TripHistory | null;
  activeTrip: TripDetail | null;
  status: Status;
  error: string | null;
  pending: boolean;
  /**
   * Sends one command. Resolves with whether it was ACCEPTED here — queued for
   * the server, or answered by it for a history command — so a caller that
   * closes a form on success can keep it open on a refusal and say why. It
   * does not wait for the server to confirm a queued command; that failure is
   * the header's to report (KI-36's retained queue), as before.
   */
  dispatch: (command: BoardCommand) => Promise<DispatchResult>;
  dispatchBatch: (commands: BatchableCommand[]) => Promise<DispatchResult>;
  // Replace confirmed state with an authoritative outcome the client didn't
  // predict — the AI planning batch is decided server-side, so the client
  // never held those commands to optimistically predict from. The AI response
  // already carries the resulting detail + history, so we reconcile directly
  // from it (no refetch round-trip) — same shape as how undo/redo/revert
  // reconcile from their command response below.
  applyOutcome: (outcome: CommandOutcome) => void;
  // The signed-in user's role on this trip (M11 link 3), or null while it is
  // still loading or the read failed. ADVISORY ONLY: the server refuses every
  // write from a viewer regardless (accessPolicy.ts + pages-guard.ts), and
  // this exists so the board can say "Viewer" instead of letting someone
  // drag a card and watch it snap back with a 403.
  myRole: TripRole | null;
  // "May not write directly": true for a viewer AND a suggester (W8). Every
  // control that cannot be suggested stays behind this.
  readOnly: boolean;
  // What this reader may do on the board (`lib/tripRole.ts`), with an unknown
  // role answering "write" for the reason `readOnly` does.
  boardMode: ReturnType<typeof boardMode>;
  // `boardMode !== "read"`: the gate a surface opts in to once it can hold a
  // suggester's edit as a suggestion (W8) — the board, the activity editor and
  // the trip fields in Settings.
  canEditBoard: boolean;
  /**
   * Why the board reads only, when it is for want of signal and not of a role (M69 D4): the words a
   * screen shows in place of the role's. `null` otherwise, so no screen asks about the signal itself.
   */
  offlineReason?: string | null;
  // Present in suggest mode only.
  draft: SuggestionDraft | null;
  /**
   * Whether an invite is out, as Trip settings → People last read or made it.
   * Someone can join at any moment while one is, so the poll's timer runs
   * (W73); once the last is revoked it stops, unless the trip already has a
   * second member. The invites this provider last read go stale the moment
   * that section creates or revokes one.
   */
  noteInvites: (pending: boolean) => void;
  /**
   * Who is on the trip, as this provider last read it: at load, and again
   * whenever the poll's `accessRev` moves or `refreshAccess` is called. Null
   * while loading or when the read failed. Trip settings → People adopts each
   * new one while it is open (KI-2026-10-04-b), and the header's avatar stack
   * draws from it.
   */
  access: TripAccess | null;
  /**
   * Who has this trip open (M46 D7), as the latest poll that said so: user ids
   * of current members, this reader included. Empty until a poll answers, and
   * always on the demo, which is never polled.
   */
  online: ReadonlySet<string>;
  /**
   * Re-read who is on the trip, and the trip itself, whose per-person totals
   * count travellers (travellers spec W15). For a member write made on this
   * page: the poll would see it as an `accessRev` change too, but only within
   * an interval, and a solo trip runs no interval at all.
   */
  refreshAccess: () => void;
  // The trip's suggestion changes: a suggester's own, or everyone's for an
  // editor or the owner. Null for a reader who sees none — a viewer, or a role
  // not yet known (the list is 404 to a viewer, so it is not asked for).
  suggestions: TripSuggestions | null;
  // Those changes placed on the confirmed trip (`placeGhosts`): computed here
  // once, so the board and the header chip read one overlay. Null when
  // `suggestions` is, or while the trip loads.
  suggestionGhosts: SuggestionGhosts | null;
  // True once the access read has completed and FAILED — not while it is still
  // in flight. See `load()` for why the failure stays non-fatal, and TripHeader
  // for where it is said out loud.
  accessUnknown: boolean;
  // KI-36: the send queue's honest failure surface. `unsent` is the live count
  // of queued units the server has NOT accepted (retained, not discarded);
  // `failure` carries when the send failed and what the server said; `retry`
  // is the only thing that resumes sending. Retry is manual by design — there
  // is no timer, no backoff, and nothing re-sends on its own.
  sync: { unsent: number; failure: SendFailure | null; retry: () => void };
  preview: { seq: number | null; enter: (seq: number) => Promise<void>; exit: () => void };
  /**
   * Bumped every time the poll reports the trip's log moved.
   *
   * **For the parts of a trip this provider does NOT hold.** `trip` and
   * `history` are refetched by `onRemoteChange` itself, so anything reading
   * those re-renders without help. Notebook pages are the exception: they live
   * in their own table and their own reads (`OverviewLens`, `PageScreen`), and
   * since notebook edits became events they move `headSeq` like anything else.
   * A counter is the smallest thing that lets those readers notice.
   *
   * A NUMBER rather than a boolean or a timestamp: an effect keyed on it fires
   * once per change and never on a re-render, which neither of the others
   * gives you. Callers use it as a dependency, not a value — its magnitude
   * means nothing.
   */
  remoteRevision: number;
  /**
   * The head seq of the CONFIRMED log — 0 until the trip loads.
   *
   * `remoteRevision`'s counterpart for your own work: it moves when a local
   * command (or undo, or an applied proposal) is confirmed, and never on an
   * optimistic prediction, which would race the write it predicts. Readers of
   * server projections this provider does not hold key a re-read on it — the
   * Overview's globals, whose places and zones a command can move (#223).
   */
  confirmedSeq: number;
  /**
   * The trip chat's revision as the last poll served it (M46 D4), or null
   * until one has. The chat keys its re-read on it; its value means nothing.
   */
  chatRev: string | null;
  /**
   * The trip's own read or its events poll was refused with a 403 (M46 D2):
   * this reader is not on the trip, or was removed while the page was open
   * (`status` is then still `ready`). Never cleared: being let back in is a new visit.
   */
  accessLost: boolean;
};

/** The trip context the provider fills; `null` outside a trip. */
export const TripCtxContext = createContext<TripCtx | null>(null);

/** The trip, or throws outside a provider. */
export const useTrip = () => {
  const v = useContext(TripCtxContext);
  if (!v) throw new Error("useTrip outside TripProvider");
  return v;
};

/** `useTrip` for a component that also renders outside a trip (a notebook's `PeopleProvider`): `null` there. */
export const useOptionalTrip = (): TripCtx | null => useContext(TripCtxContext);
