import type { ClientOutcomeKind } from "@/lib/turnOutcomeKinds";
import type { PersonaGraphResponse, TurnTrace } from "@/lib/askDebug";
import {
  ActivityTag,
  ActivityTagDescribed,
  ASK_RETRACT_CHUNK,
  AskRetractData,
  AskStreamMetadata,
  BatchableCommand,
  ChatMessage,
  ChatPage,
  CoverCandidate,
  CoverSearchResponse,
  Guest,
  InviteLanding,
  NearbyStopsResponse,
  PageDoc,
  Review,
  ReviewDayChanged,
  ReviewSummary,
  SavedDayReviewsResponse,
  SIMULATED_HEADER,
  migratePageDoc,
  SavedDay,
  SavedDayModeration,
  SharedTripView,
  SetUrlCoverBody,
  SuggestionChange,
  TripAccess,
  TripCover,
  TripCoverResponse,
  TripDetail,
  TripGlobals,
  TripWeatherResponse,
  type TripWeather,
  TripEventsPage,
  TripHistory,
  TripInvite,
  TripPreview,
  TripShare,
  TripSnapshot,
  TripSnapshotsResponse,
  TripSuggestionsResponse,
  ListedTripSummary,
  PreferencesResponse,
  UpdateGuestInput,
  UpdateUserPreferences,
  UserPreferences,
  type AssistantProposal,
  type AssistantSuggested,
  ASK_ANSWER_PART,
  type AskAnswer,
  type AssistantAsk,
  type AssistantHandOff,
  type AssistantOptions,
  type PaletteCommandRef,
  type AdminReportAction,
  type ChangeRoleInput,
  type CreateInviteInput,
  type EditChatMessage,
  type MarkChatRead,
  type PostChatMessage,
  type CreateReportInput,
  type CreateSavedDayInput,
  type CreateSnapshotInput,
  type CreateSuggestionInput,
  type PutReviewInput,
  type RenameSnapshotInput,
  type ResolveSuggestionChangeInput,
  type AcceptSuggestionChangesInput,
  type SetTravellingInput,
  type TripCommand,
} from "@tc/contracts";
import { z } from "zod";
// The poll schema directly, not the `@tc/pages` barrel: the barrel also
// re-exports the macro registry, which would pull zod and every macro
// definition into any bundle that imports this module — including the
// homepage's first load, which reaches this client through the preferences
// provider. `poll.ts` itself imports no registry module.
import { PollResults, type PollVoteBody } from "@tc/pages/macros/primitives/poll";
import {
  affect,
  type Affect,
  apiUrl,
  networkError,
  OPT_OUT_REASON,
  refusal,
  send,
  type ApiError,
  type ApiResult,
} from "@/lib/net";
// Puts the offline policy's rows in the table the shared read path asks (`offline/rules.ts`).
import "@/lib/offline/policy";
import { ALL_KEYS, clearQueryCache } from "@/lib/queryCache";
import { coverKeys, tripKeys } from "@/lib/queryKeys";
import { CitySearchResponse, PlaceSearchResponse, type CityMatch, type PlaceMatch } from "@/lib/cities";
import {
  DiscoverResponse,
  LeaderboardResponse,
  PublicProfileResponse,
  type BudgetBand,
  type LengthBand,
  type DiscoverScope,
  type DiscoverSort,
  type RatingFloor,
  type TagFilter,
  type YoursVisibility,
} from "@/lib/playbooks";
import {
  AdminReportActionResponse,
  AdminReportsResponse,
  CreateReportResponse,
  type AdminReportQueueItem,
} from "@/lib/reports";
import type { ContentReport, DroppedInsert, ReportStatus, TripCommandUnit } from "@tc/contracts";

export type { ApiError, ApiResult } from "@/lib/net";

// INVARIANT: every helper below RESOLVES an ApiResult and never rejects.
// `status: 0` is the shape for "the request never produced a response" — a
// rejected fetch (offline, DNS) or a schema `.parse` throw on a 200.
//
// This is not cosmetic consistency. Callers treat these as total functions:
// TripProvider's sequential sender awaits one without a try/catch of its own,
// so a rejection there used to skip `inFlight.current = false` and gate the
// send queue permanently — "Saving…" forever, no failure recorded, no retry
// offered, every queued edit lost on navigation
// (docs/reviews/2026-08-28-project-review.md §1.1). `apiClient.test.ts`'s
// "never rejects" suite enforces this for the whole module; add new helpers
// to that list.

export type BoardCommand = Exclude<TripCommand, { type: "CreateTrip" }>;

// Task 7.2 (M10 Phase 7): the new-trip wizard's real step, factored out of
// what was app/page.tsx's own inline form-submit handler so NewTripWizard can
// take it as an injectable prop (real implementation here, a mock in tests).
// Same shape as duplicateTrip below — POST, no dates/budget on this call
// (CreateTrip only ever carries a name; the wizard applies dates/budget as
// separate commands against the tripId this returns).
export async function createTrip(input: {
  name: string;
  /** Supplied by the caller so a lost response can be retried safely — see
   *  `CreateTripBody` in the route, and KI-2026-09-12-e. */
  tripId?: string;
  /** Where the trip was started, for the `trip-created` analytics event (M65). */
  source?: "blank" | "picker" | "playbook" | "assistant";
}): Promise<ApiResult<{ tripId: string }>> {
  // The first helper here to carry the guard (CodeRabbit, PR #32): its only
  // caller (the wizard's submit()) has no try/catch of its own, so a rejected
  // fetch left the wizard stuck "submitting" with no error shown. Every other
  // helper now carries it too, for the same reason — see the module invariant.
  try {
    const res = await send(
      {
        path: "/api/trips",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      // `code` is carried for the same reason `sendTripCommand` carries it: the
      // caller has to tell "this trip already exists" from "this failed".
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    const data = (await res.json()) as { tripId: string };
    return { ok: true, value: data };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Your trips, newest first — the list `/api/trips` has always returned.
 *
 * A helper rather than the raw `fetch` the home page still hand-rolls, because
 * M11b's "Add to a trip" needs the same list from a page that is not a trip and
 * has no TripProvider to ask. Parsed against the contract here so the second
 * caller cannot quietly disagree with the first about the shape.
 */
export async function fetchTrips(): Promise<ApiResult<ListedTripSummary[]>> {
  try {
    const res = await send({ path: "/api/trips" });
    return await readJson(res, (data) =>
      ((data as { trips: unknown[] }).trips ?? []).map((t) => ListedTripSummary.parse(t)),
    );
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function fetchTripDetail(tripId: string): Promise<ApiResult<TripDetail>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}` });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
    }
    const data = (await res.json()) as { trip: unknown };
    return { ok: true, value: TripDetail.parse(data.trip) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function fetchTripHistory(tripId: string): Promise<ApiResult<TripHistory>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/history` });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
    }
    const data = (await res.json()) as { history: unknown };
    return { ok: true, value: TripHistory.parse(data.history) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * One poll of a trip's log (M13 link 2, ADR-049): what happened after `after`,
 * and where the head is now.
 *
 * `after` is a per-stream `seq`, not `events.global_seq` — see ADR-049
 * Decision 1 for why the cursor cannot be the bigserial.
 */
export async function fetchTripEvents(
  tripId: string,
  after: number,
): Promise<ApiResult<TripEventsPage>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/events?after=${after}` });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
    }
    return { ok: true, value: TripEventsPage.parse(await res.json()) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function fetchTripDetailAt(tripId: string, seq: number): Promise<ApiResult<TripDetail>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/history/${seq}` });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
    }
    const data = (await res.json()) as { trip: unknown };
    return { ok: true, value: TripDetail.parse(data.trip) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export type CommandOutcome = { detail: TripDetail; history: TripHistory };

function parseOutcome(data: { detail: unknown; history: unknown }): CommandOutcome {
  return { detail: TripDetail.parse(data.detail), history: TripHistory.parse(data.history) };
}

export async function sendTripCommand(
  command: BoardCommand,
  options: { idempotencyKey?: string } = {},
): Promise<ApiResult<CommandOutcome>> {
  const scope = tripKeys.all(command.tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${command.tripId}/commands`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // ADR-066: the queued unit's key, so a resend is not applied twice.
          ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
        },
        body: JSON.stringify(command),
      },
      { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE, scope },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    const data = (await res.json()) as { detail: unknown; history: unknown };
    return { ok: true, value: parseOutcome(data) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * `keepalive` lets the request outlive the page that sent it — TripProvider's
 * unload flush (KI-5). The browser refuses a keepalive body over 64 KiB, which
 * this helper reports as a failed send like any other; staying under it is the
 * caller's job (`unloadFlush.ts`).
 */
export async function sendTripCommandBatch(
  tripId: string,
  commands: BatchableCommand[],
  options: { keepalive?: boolean } = {},
): Promise<ApiResult<CommandOutcome>> {
  return postBatch(tripId, { commands }, options);
}

/**
 * Queued units, each with the key its sender minted (ADR-066), as one batch:
 * a unit the server has already applied is left out instead of applied again.
 * The sender's own multi-command units and TripProvider's unload flush go
 * this way. `keepalive` as for `sendTripCommandBatch`.
 */
export async function sendTripUnits(
  tripId: string,
  units: TripCommandUnit[],
  options: { keepalive?: boolean } = {},
): Promise<ApiResult<CommandOutcome>> {
  return postBatch(tripId, { units }, options);
}

async function postBatch(
  tripId: string,
  body: { commands: BatchableCommand[] } | { units: TripCommandUnit[] },
  options: { keepalive?: boolean },
): Promise<ApiResult<CommandOutcome>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/commands/batch`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        },
      { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE, scope, keepalive: options.keepalive ? true : undefined },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    const data = (await res.json()) as { detail: unknown; history: unknown };
    return { ok: true, value: parseOutcome(data) };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// Task A11's clone endpoint: POST, no body, 201 with the new trip's id. Used
// by both the trip-list row menu and SettingsSheet's in-trip mirror (A15) —
// both just need the new id to navigate to.
export async function duplicateTrip(tripId: string): Promise<ApiResult<{ tripId: string }>> {
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/duplicate`, method: "POST" },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      // `code` is carried for the same reason `sendTripCommand` carries it: the
      // caller has to tell "this trip already exists" from "this failed".
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    const data = (await res.json()) as { tripId: string };
    return { ok: true, value: data };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * **Leave a trip somebody shared with you** — M26 link 6b, SPEC §27.
 *
 * `DELETE /api/trips/{id}/membership`, which takes the CALLER off the trip and
 * answers `{ ok: true }` rather than the trip's member list: whoever just left
 * is no longer entitled to read it.
 *
 * Deliberately not `sendTripCommand`. Leaving is not a planning command — no
 * event is appended, nothing enters the trip's history, and the optimistic
 * queue has nothing to predict (ADR-003: access is CRUD). Routing it through
 * the command pipeline would have been the shorter diff and the wrong one.
 */
export async function leaveTrip(tripId: string): Promise<ApiResult<{ ok: true }>> {
  try {
    const scope = tripKeys.all(tripId);
    const res = await send(
      { path: `/api/trips/${tripId}/membership`, method: "DELETE" },
      // The whole trip goes from the device: it is no longer this person's to read.
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NO_CACHED_READ, scope, removes: [scope] },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
    }
    return { ok: true, value: { ok: true } };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// AccountMenu's "Reset to demo data" item (preview only — see
// src/lib/demoDataReset.ts). Clears the signed-in user's own trips and
// reseeds the Japan demo trip; POST, no body, 200 with the new trip's id.
export async function resetDemoData(): Promise<ApiResult<{ tripId: string }>> {
  // The whole cache, not one trip's keys: this endpoint deletes every trip the
  // account has and reseeds the demo. A per-trip scope would be the wrong shape
  // — there is no one trip it moved.
  const scope = ALL_KEYS;
  try {
    const res = await send(
      { path: "/api/dev/reset-demo-data", method: "POST" },
      { family: "admin", optimistic: false, reason: OPT_OUT_REASON.ADMIN, scope, removes: [scope] },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      // `code` is carried for the same reason `sendTripCommand` carries it: the
      // caller has to tell "this trip already exists" from "this failed".
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    const data = (await res.json()) as { tripId: string };
    return { ok: true, value: data };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  } finally {
    clearQueryCache();
  }
}

// ── Trip chat (M46, ADR-073) ─────────────────────────────────────────────────
// Not trip writes: a message is conversation in its own store, never an event,
// so none of these touches the trip's cached reads. A refusal keeps its
// status and `code`: the panel tells a 403 (no longer a member) from a 402
// (the owner's plan lapsed, read-only) by them.

/** The newest messages, the caller's unread count, and whether they may post. */
export async function fetchChat(tripId: string): Promise<ApiResult<ChatPage>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/chat`, cache: "no-store" });
    if (!res.ok) return await refusal(res);
    return { ok: true, value: ChatPage.parse(await res.json()) };
  } catch (err) {
    return networkError(err);
  }
}

/**
 * How long a chat post may go unanswered before it counts as not sent
 * (KI-2026-10-14-a). The route's own work is a membership read and one
 * insert; an `@assistant` turn runs after the response, not before it. So a
 * healthy answer takes well under a second, and a cold function waking a
 * suspended database a few. Fifteen is a margin past both, and short enough
 * that a stalled line comes back to the composer while its writer is still
 * looking. Safe to give up on only because the send carries its `clientKey`:
 * one that landed after all is not stored again when it is resent.
 */
export const CHAT_POST_TIMEOUT_MS = 15_000;

/**
 * Post a message: the stored message, or the refusal with its status (403 no
 * longer a member, 402 read-only). One unanswered after
 * {@link CHAT_POST_TIMEOUT_MS} is a network error, status 0.
 */
export async function postChatMessage(tripId: string, input: PostChatMessage): Promise<ApiResult<ChatMessage>> {
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/chat`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(CHAT_POST_TIMEOUT_MS),
      },
      { family: "chat", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: ChatMessage.parse(((await res.json()) as { message: unknown }).message) };
  } catch (err) {
    return networkError(err);
  }
}

/** The author's new text for their message: the message as stored, or the refusal (409 once it was removed). */
export async function editChatMessage(tripId: string, messageId: string, input: EditChatMessage): Promise<ApiResult<ChatMessage>> {
  return writeChatMessage(tripId, messageId, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
}

/** Soft-delete a message, the author's own or, for the owner, anyone's: the message, now removed. */
export async function deleteChatMessage(tripId: string, messageId: string): Promise<ApiResult<ChatMessage>> {
  return writeChatMessage(tripId, messageId, { method: "DELETE" });
}

async function writeChatMessage(tripId: string, messageId: string, init: RequestInit): Promise<ApiResult<ChatMessage>> {
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/chat/${messageId}`, ...init },
      { family: "chat", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: ChatMessage.parse(((await res.json()) as { message: unknown }).message) };
  } catch (err) {
    return networkError(err);
  }
}

/** Move the caller's read cursor to `messageId`; the server only ever moves it forward. */
export async function markChatRead(tripId: string, messageId: string): Promise<ApiResult<null>> {
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/chat/read`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId } satisfies MarkChatRead),
      },
      { family: "chat", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: null };
  } catch (err) {
    return networkError(err);
  }
}

// ── Polls (M58 decision 8) ───────────────────────────────────────────────────
//
// A member's reads and writes of one poll's votes. Every answer is the poll as
// the group sees it (`PollResults`); a vote on a closed poll refuses 409 with
// the code `poll-closed`.

async function callPoll(tripId: string, pollId: string, init: RequestInit, suffix = ""): Promise<ApiResult<PollResults>> {
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/polls/${pollId}${suffix}`, cache: "no-store", ...init },
      // `fetchPoll` is the one read here; a vote, a close and a reopen are writes.
      init.method === undefined
        ? { family: "poll" }
        : { family: "poll", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: PollResults.parse(await res.json()) };
  } catch (err) {
    return networkError(err);
  }
}

/** The poll's counts, who voted for what, and the caller's own pick. */
export const fetchPoll = (tripId: string, pollId: string): Promise<ApiResult<PollResults>> => callPoll(tripId, pollId, {});

/** Vote, or change a vote. */
export const votePoll = (tripId: string, pollId: string, optionIds: string[]): Promise<ApiResult<PollResults>> =>
  callPoll(tripId, pollId, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optionIds } satisfies PollVoteBody) });

/** Close the poll (an editor). */
export const closePoll = (tripId: string, pollId: string): Promise<ApiResult<PollResults>> => callPoll(tripId, pollId, { method: "POST" }, "/close");

/** Reopen a closed poll (an editor); refused 409 `poll-date-passed` while its closing date is past. */
export const reopenPoll = (tripId: string, pollId: string): Promise<ApiResult<PollResults>> => callPoll(tripId, pollId, { method: "POST" }, "/reopen");

// ── Access & Membership (M11 link 3) ─────────────────────────────────────────

async function readJson<T>(res: Response, parse: (data: unknown) => T): Promise<ApiResult<T>> {
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    return {
      ok: false,
      error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
    };
  }
  return { ok: true, value: parse(await res.json()) };
}

export async function fetchTripAccess(tripId: string): Promise<ApiResult<TripAccess>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/access` });
    return await readJson(res, (data) => TripAccess.parse((data as { access: unknown }).access));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function createTripInvite(
  tripId: string,
  input: CreateInviteInput,
): Promise<ApiResult<TripInvite>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/invites`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID, scope },
    );
    return await readJson(res, (data) => TripInvite.parse((data as { invite: unknown }).invite));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function revokeTripInvite(
  tripId: string,
  inviteId: string,
): Promise<ApiResult<TripInvite>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/invites/${inviteId}`, method: "DELETE" },
      {
        family: "trip",
        affects: [
          accessAffect(tripId, `invite:${inviteId}:`, (access) => ({
            ...access,
            invites: access.invites.map((i) => (i.inviteId === inviteId ? { ...i, status: "revoked" } : i)),
          })),
        ],
        scope,
        removes: [tripKeys.accessInvite(tripId, inviteId)],
      },
    );
    return await readJson(res, (data) => TripInvite.parse((data as { invite: unknown }).invite));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * The three writes to one person on a trip, all answered with the trip's
 * `TripAccess` so the People panel re-renders from the response. Access CRUD,
 * not planning commands (ADR-003), but each moves the trip's costed detail —
 * who is on it and who travels is what totals divide by — so the trip's
 * cached reads are cleared like any other trip write.
 */
async function writeMember(
  tripId: string,
  userId: string,
  init: RequestInit,
  change: Affect,
): Promise<ApiResult<TripAccess>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/members/${encodeURIComponent(userId)}`, ...init },
      { family: "trip", affects: [change], scope },
    );
    return await readJson(res, (data) => TripAccess.parse((data as { access: unknown }).access));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** A write to the trip's cached `TripAccess`, on the part of it `part` names (`Affect.part`). */
const accessAffect = (tripId: string, part: string, apply: (access: TripAccess) => TripAccess): Affect => ({
  ...affect(tripKeys.access(tripId), apply),
  part,
});

const patchMember = (tripId: string, userId: string, body: SetTravellingInput | ChangeRoleInput) =>
  writeMember(
    tripId,
    userId,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    accessAffect(tripId, `member:${userId}:${Object.keys(body).join()}`, (access) => ({
      ...access,
      members: access.members.map((m) => (m.userId === userId ? { ...m, ...body } : m)),
    })),
  );

/** Travellers spec D4: the owner for anyone, a member for themselves. */
export function setTravelling(tripId: string, userId: string, travelling: boolean): Promise<ApiResult<TripAccess>> {
  return patchMember(tripId, userId, { travelling });
}

/** Travellers spec D8: the owner's, and never to or from `owner`. */
export function changeMemberRole(
  tripId: string,
  userId: string,
  role: ChangeRoleInput["role"],
): Promise<ApiResult<TripAccess>> {
  return patchMember(tripId, userId, { role });
}

/** KI-65's owner-only removal. Leaving a trip yourself is `leaveTrip`. */
export function removeMember(tripId: string, userId: string): Promise<ApiResult<TripAccess>> {
  return writeMember(
    tripId,
    userId,
    { method: "DELETE" },
    accessAffect(tripId, `member:${userId}:`, (access) => ({
      ...access,
      members: access.members.filter((m) => m.userId !== userId),
    })),
  );
}

// ── Trip guests (guests spec P1) ─────────────────────────────────────────────
// The public v1 endpoints, reached with the session — a session holds every
// scope (`server/public-api/route.ts`). Two envelope differences from the
// internal routes above: a refusal is `{ error: { code, message } }`, and the
// list is a collection page `{ items, nextCursor }`.

/**
 * The v1 failure envelope. `readJson` would print `[object Object]` for these,
 * so the guest helpers read their own.
 */
async function readV1Json<T>(res: Response, parse: (data: unknown) => T): Promise<ApiResult<T>> {
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    return {
      ok: false,
      error: { status: res.status, message: data?.error?.message ?? res.statusText, code: data?.error?.code },
    };
  }
  return { ok: true, value: parse(await res.json()) };
}

/**
 * The trip's named guests, oldest first. One page: a trip's guest list is a
 * handful of names, never more than a page carries.
 */
export async function fetchGuests(tripId: string): Promise<ApiResult<Guest[]>> {
  try {
    const res = await send({ path: `/api/v1/trips/${tripId}/guests` });
    return await readV1Json(res, (data) => Guest.array().parse((data as { items: unknown }).items));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * The writes to a guest already on the trip, each answered with the guest it
 * changed and shown on the trip's cached `TripAccess` at once. A guest moves
 * the trip's costed detail — part 2 counts them toward per-person totals —
 * so like the member writes they clear the trip's cached reads in a `finally`.
 */
async function writeGuest(
  tripId: string,
  path: string,
  init: RequestInit,
  change: Affect,
  removes?: readonly string[],
): Promise<ApiResult<Guest>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send({ path, ...init }, { family: "trip", affects: [change], scope, removes });
    return await readV1Json(res, (data) => Guest.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** A write to the guest list in the trip's cached `TripAccess`; `fields` names what of this guest it changes. */
const guestAffect = (tripId: string, guestId: string, fields: string, change: (guests: Guest[]) => Guest[]): Affect =>
  accessAffect(tripId, `guest:${guestId}:${fields}`, (access) => ({ ...access, guests: change(access.guests) }));

/** `guestAffect` for a write that sets fields of one guest. */
const guestSet = (tripId: string, guestId: string, set: Partial<Guest>): Affect =>
  guestAffect(tripId, guestId, Object.keys(set).join(), (guests) =>
    guests.map((g) => (g.guestId === guestId ? { ...g, ...set } : g)),
  );

function guestPath(tripId: string, guestId?: string): string {
  const base = `/api/v1/trips/${tripId}/guests`;
  return guestId === undefined ? base : `${base}/${encodeURIComponent(guestId)}`;
}

const jsonBody = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** Name a guest on the trip. The name is trimmed server-side; 1-120 chars. */
export async function createGuest(tripId: string, name: string): Promise<ApiResult<Guest>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      { path: guestPath(tripId), ...jsonBody({ name }) },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID, scope },
    );
    return await readV1Json(res, (data) => Guest.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Rename a guest, or change whether they are travelling. */
export function updateGuest(tripId: string, guestId: string, patch: UpdateGuestInput): Promise<ApiResult<Guest>> {
  // The server trims a name; show it as it will be stored.
  const set = patch.name === undefined ? patch : { ...patch, name: patch.name.trim() };
  return writeGuest(tripId, guestPath(tripId, guestId), { ...jsonBody(patch), method: "PATCH" }, guestSet(tripId, guestId, set));
}

/**
 * Remove a guest from the trip. Stops that picked them keep the pick, the
 * way a departed member's picks stay (ADR-065 D6).
 */
export function removeGuest(tripId: string, guestId: string): Promise<ApiResult<Guest>> {
  return writeGuest(
    tripId,
    guestPath(tripId, guestId),
    { method: "DELETE" },
    guestAffect(tripId, guestId, "", (guests) => guests.filter((g) => g.guestId !== guestId)),
    [tripKeys.accessGuest(tripId, guestId)],
  );
}

/**
 * Claim a guest record for a member. The owner may claim for anyone; any
 * other member may claim for themselves only (the self-claim flow).
 */
export function linkGuest(tripId: string, guestId: string, userId: string): Promise<ApiResult<Guest>> {
  return writeGuest(tripId, `${guestPath(tripId, guestId)}/link`, jsonBody({ userId }), guestSet(tripId, guestId, { linkedUserId: userId }));
}

/** Unclaim a guest record. Owner only. */
export function unlinkGuest(tripId: string, guestId: string): Promise<ApiResult<Guest>> {
  return writeGuest(tripId, `${guestPath(tripId, guestId)}/unlink`, { method: "POST" }, guestSet(tripId, guestId, { linkedUserId: null }));
}

/**
 * The invite landing's one read (M27 link 6) — public, so it works signed out.
 *
 * **A 404 or a 410 is an answer, not a failure.** The route puts the state the
 * screen should draw (`revoked`, `unavailable`) in the body of those, so this
 * resolves `ok` for them. Only a response with no landing in it — a 500, the
 * network — is an error, and that is the one the screen offers a retry for.
 */
export async function fetchInviteLanding(token: string): Promise<ApiResult<InviteLanding>> {
  try {
    const res = await send({ path: `/api/invites/${encodeURIComponent(token)}`, cache: "no-store" });
    if (res.ok || res.status === 404 || res.status === 410) {
      const data = (await res.json()) as { landing: unknown };
      return { ok: true, value: InviteLanding.parse(data.landing) };
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: { status: res.status, message: data.error ?? res.statusText } };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * What a pending invite lets its holder see of the trip before joining (M38
 * D4). A refusal is 404 or 410 with an empty body — the landing beside it says
 * which state the invite is in, so this only reports that there is nothing.
 */
export async function fetchInvitePreview(token: string): Promise<ApiResult<TripPreview>> {
  try {
    const res = await send({ path: `/api/invites/${encodeURIComponent(token)}/preview`, cache: "no-store" });
    return await readJson(res, (data) => TripPreview.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function acceptInvite(token: string): Promise<ApiResult<{ tripId: string }>> {
  try {
    const res = await send(
      {
        path: `/api/invites/${encodeURIComponent(token)}/accept`,
        method: "POST",
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    return await readJson(res, (data) => ({ tripId: (data as { tripId: string }).tripId }));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** The link an owner hands out. Absolute, because it is meant to be pasted. */
export function inviteLink(token: string): string {
  return apiUrl(`/invite/${encodeURIComponent(token)}`);
}

// ── Suggestions (spec 2026-10-03, ADR-064) ───────────────────────────────────

// The create route's 201 body, and the resolve route's 200 (W33). Contracts
// names the list read's shape (`TripSuggestionsResponse`) but not this one,
// which is only ever read here.
const CreatedSuggestion = z.object({ changes: z.array(SuggestionChange) });

/**
 * A refused draft. `index` comes with `does-not-apply` (spec W4): the unit,
 * in the order sent, that no longer predicts against the trip's head. Nothing
 * was stored, so the caller keeps the draft.
 */
export type SuggestionRefusal = ApiError & { index?: number };

/**
 * Send a suggester's draft. Not a trip write — a suggestion is not planning
 * state (ADR-064) — so it does not invalidate the trip's cached reads.
 */
export async function createTripSuggestion(
  tripId: string,
  input: CreateSuggestionInput,
): Promise<{ ok: true; value: SuggestionChange[] } | { ok: false; error: SuggestionRefusal }> {
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/suggestions`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (!res.ok) return await refusal(res, (body) => (typeof body.index === "number" ? { index: body.index } : {}));
    return { ok: true, value: CreatedSuggestion.parse(await res.json()).changes };
  } catch (err) {
    return networkError(err);
  }
}

/**
 * The trip's pending suggestion changes this reader may see, with the revision
 * the events poll compares against (`suggestionsRev`). A viewer is answered 404.
 */
export async function fetchTripSuggestions(tripId: string): Promise<ApiResult<TripSuggestionsResponse>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/suggestions`, cache: "no-store" });
    if (!res.ok) return await refusal(res);
    return { ok: true, value: TripSuggestionsResponse.parse(await res.json()) };
  } catch (err) {
    return networkError(err);
  }
}

// A trip write: an accept appends a batch to the log, so the trip's cached
// reads are cleared whatever the outcome, like every other writer here. A
// dismiss or withdraw writes no event, but a response that never arrived
// cannot say which it was, and the cost is one cache miss.
/**
 * Accept, dismiss or withdraw one change. Resolves the changes it resolved,
 * the named one first and then the pending dependents it took with it (W33);
 * a refusal carries the route's `code` (`already-resolved`,
 * `dependency-pending`, `no-longer-applies`, …).
 */
export async function resolveSuggestionChange(
  tripId: string,
  changeId: string,
  action: ResolveSuggestionChangeInput["action"],
): Promise<ApiResult<SuggestionChange[]>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/suggestions/changes/${changeId}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.SERVER_RESULT, scope },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: CreatedSuggestion.parse(await res.json()).changes };
  } catch (err) {
    return networkError(err);
  }
}

/**
 * Accept these changes as ONE batch, all or nothing (M40 D1): one History
 * entry, one undo. Resolves the changes accepted, parents first. A refusal
 * accepted nothing, and its `changeId` names the change it is about.
 */
export async function acceptSuggestionChanges(
  tripId: string,
  changeIds: AcceptSuggestionChangesInput["changeIds"],
): Promise<{ ok: true; value: SuggestionChange[] } | { ok: false; error: ApiError & { changeId?: string } }> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/suggestions/changes/accept`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changeIds }),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.SERVER_RESULT, scope },
    );
    if (!res.ok) return await refusal(res, (body) => (typeof body.changeId === "string" ? { changeId: body.changeId } : {}));
    return { ok: true, value: CreatedSuggestion.parse(await res.json()).changes };
  } catch (err) {
    return networkError(err);
  }
}

// ── Cover photos (M37) ───────────────────────────────────────────────────────
// Not commands: a cover is metadata in its own table (D1), and TripDetail
// does not carry it, so no trip read is invalidated by these writes. Home
// reads a trip's cover off `TripSummary` from `fetchTrips`, which is not
// cached; a playbook day's comes back on `fetchSavedDay`. A 503
// `covers-unavailable` is the deployment having no Unsplash key; a 429 is our
// quota (search or pick) or, as `covers-rate-limited`, Unsplash's own. The
// picker tells them apart by status and message. A trip's routes and a saved
// day's speak the same schemas, so each pair below is one call at two
// addresses.

/**
 * A cover route's refusal: `retryAfterSeconds` when it was a 429 that said, and
 * `reason` when the body named one (a refused link's 422, why it cannot be a
 * cover; a quota's 429 names who is over, `user` or `global`).
 */
export type CoverRefusal = ApiError & { retryAfterSeconds?: number; reason?: string };
/** A cover call's outcome: `ApiResult` with the 429's `retryAfterSeconds` on a refusal. */
export type CoverResult<T> = { ok: true; value: T } | { ok: false; error: CoverRefusal };

/** The refusal with the 429's `retryAfterSeconds`, which both quotas and Unsplash's limit send. */
function coverRefusal(res: Response) {
  return refusal(res, (body) => ({
    ...(typeof body.retryAfterSeconds === "number" ? { retryAfterSeconds: body.retryAfterSeconds } : {}),
    ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
  }));
}

/** What the picker sends for a link: the contract's `SetUrlCoverBody`, less the framing a new cover never carries. */
export type CoverLinkInput = Pick<z.input<typeof SetUrlCoverBody>, "url" | "alt" | "credit">;

const tripCoverPath = (tripId: string) => `/api/trips/${tripId}/cover`;
const savedDayCoverPath = (savedDayId: string) => `/api/saved-days/${savedDayId}/cover`;

/** GET a cover route: the stored cover, or `null` for none. */
async function readCover(path: string): Promise<ApiResult<TripCover | null>> {
  try {
    const res = await send({ path: path });
    return await readJson(res, (data) => TripCoverResponse.parse(data).cover);
  } catch (err) {
    return networkError(err);
  }
}

/** GET `<path>/search`: one page of candidates, or the refusal with its retry hint. */
async function searchCovers(path: string, q: string, page: number): Promise<CoverResult<CoverCandidate[]>> {
  try {
    const params = new URLSearchParams({ q, page: String(page) });
    const res = await send({ path: `${path}/search?${params.toString()}` });
    if (!res.ok) return await coverRefusal(res);
    return await readJson(res, (data) => CoverSearchResponse.parse(data).results);
  } catch (err) {
    return networkError(err);
  }
}

/**
 * The cover a pick will be stored as, so the screen can show it before the
 * server answers: the candidate's own fields, framed at the centre, which is
 * where the server puts a new photo (`coverValues`).
 */
function coverFromCandidate(candidate: CoverCandidate): TripCover {
  return {
    source: "unsplash",
    unsplashId: candidate.id,
    urls: candidate.urls,
    alt: candidate.alt,
    photographerName: candidate.photographerName,
    photographerUrl: candidate.photographerUrl,
    photoPageUrl: candidate.photoPageUrl,
    position: 50,
  };
}

/**
 * PUT `candidate` to a cover route, answering the cover as stored. `key` names
 * the cover being changed (`coverKeys`), which is shown from it.
 */
async function putCover(path: string, candidate: CoverCandidate, key: string): Promise<CoverResult<TripCover>> {
  try {
    const res = await send(
      {
        path: path,
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ candidate }),
      },
      { family: "cover", affects: [affect<TripCover | null>(key, () => coverFromCandidate(candidate))] },
    );
    if (!res.ok) return await coverRefusal(res);
    return await readJson(res, (data) => TripCover.parse(TripCoverResponse.parse(data).cover));
  } catch (err) {
    return networkError(err);
  }
}

/** PUT an image link to a cover route, answering the cover as stored, or the refusal with its reason. */
async function putCoverUrl(path: string, input: CoverLinkInput, key: string): Promise<CoverResult<TripCover>> {
  const supersedes = [{ key }];
  try {
    const res = await send(
      {
        path: path,
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "cover", optimistic: false, reason: OPT_OUT_REASON.COVER_LINK, supersedes },
    );
    if (!res.ok) return await coverRefusal(res);
    return await readJson(res, (data) => TripCover.parse(TripCoverResponse.parse(data).cover));
  } catch (err) {
    return networkError(err);
  }
}

/** DELETE a cover route's cover. `key` is as for `putCover`. */
async function deleteCover(path: string, key: string): Promise<ApiResult<null>> {
  try {
    const res = await send(
      { path: path, method: "DELETE" },
      { family: "cover", affects: [affect<TripCover | null>(key, () => null)] },
    );
    return await readJson(res, () => null);
  } catch (err) {
    return networkError(err);
  }
}

/** The trip's cover, or `null` for none. Asks Unsplash nothing. */
export function fetchTripCover(tripId: string): Promise<ApiResult<TripCover | null>> {
  return readCover(tripCoverPath(tripId));
}

/** One page (from 1) of photos for `q`, for an editor choosing a cover. Spends the search quota. */
export function searchTripCovers(tripId: string, q: string, page = 1): Promise<CoverResult<CoverCandidate[]>> {
  return searchCovers(tripCoverPath(tripId), q, page);
}

/** Makes `candidate` the trip's cover, and answers the stored cover. */
export function setTripCover(tripId: string, candidate: CoverCandidate): Promise<CoverResult<TripCover>> {
  return putCover(tripCoverPath(tripId), candidate, coverKeys.trip(tripId));
}

/** Makes the image at a link the trip's cover (an editor); the server checks it is one. Spends the link quota. */
export function setTripCoverFromUrl(tripId: string, input: CoverLinkInput): Promise<CoverResult<TripCover>> {
  return putCoverUrl(tripCoverPath(tripId), input, coverKeys.trip(tripId));
}

/** Moves the trip's cover to `position` (0–100), and answers the stored cover. */
export async function setTripCoverPosition(tripId: string, position: number): Promise<ApiResult<TripCover>> {
  try {
    const res = await send(
      {
        path: tripCoverPath(tripId),
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position }),
      },
      { family: "cover", affects: [{ key: coverKeys.trip(tripId) }] },
    );
    return await readJson(res, (data) => TripCover.parse(TripCoverResponse.parse(data).cover));
  } catch (err) {
    return networkError(err);
  }
}

/** Removes the trip's cover. */
export function clearTripCover(tripId: string): Promise<ApiResult<null>> {
  return deleteCover(tripCoverPath(tripId), coverKeys.trip(tripId));
}

/** A playbook day's cover, or `null` for none, for anyone who may open the day. */
export function fetchSavedDayCover(savedDayId: string): Promise<ApiResult<TripCover | null>> {
  return readCover(savedDayCoverPath(savedDayId));
}

/** One page (from 1) of photos for `q`, for the day's author. Spends the search quota. */
export function searchSavedDayCovers(
  savedDayId: string,
  q: string,
  page = 1,
): Promise<CoverResult<CoverCandidate[]>> {
  return searchCovers(savedDayCoverPath(savedDayId), q, page);
}

/** Makes `candidate` the day's cover (its author only), and answers the stored cover. */
export function setSavedDayCover(savedDayId: string, candidate: CoverCandidate): Promise<CoverResult<TripCover>> {
  return putCover(savedDayCoverPath(savedDayId), candidate, coverKeys.savedDay(savedDayId));
}

/** Makes the image at a link the day's cover (its author only); the server checks it is one. Spends the link quota. */
export function setSavedDayCoverFromUrl(savedDayId: string, input: CoverLinkInput): Promise<CoverResult<TripCover>> {
  return putCoverUrl(savedDayCoverPath(savedDayId), input, coverKeys.savedDay(savedDayId));
}

/** Moves the day's cover to `position` (0–100; its author only), and answers the stored cover. */
export async function setSavedDayCoverPosition(savedDayId: string, position: number): Promise<ApiResult<TripCover>> {
  try {
    const res = await send(
      {
        path: savedDayCoverPath(savedDayId),
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position }),
      },
      { family: "cover", affects: [{ key: coverKeys.savedDay(savedDayId) }] },
    );
    return await readJson(res, (data) => TripCover.parse(TripCoverResponse.parse(data).cover));
  } catch (err) {
    return networkError(err);
  }
}

/** Removes the day's cover (its author only). */
export function clearSavedDayCover(savedDayId: string): Promise<ApiResult<null>> {
  return deleteCover(savedDayCoverPath(savedDayId), coverKeys.savedDay(savedDayId));
}

// ── Named snapshots (M40 part 2) ─────────────────────────────────────────────
// A snapshot is a row in its own table, not planning state (D4), so saving,
// renaming and deleting one invalidate no trip read. A restore is a trip write:
// it appends a revert batch, and answers `{ detail, history }` like a command.

const snapshotsPath = (tripId: string) => `/api/trips/${tripId}/snapshots`;
const SnapshotBody = z.object({ snapshot: TripSnapshot });

/** The trip's snapshots, newest first. */
export async function fetchTripSnapshots(tripId: string): Promise<ApiResult<TripSnapshot[]>> {
  try {
    const res = await send({ path: snapshotsPath(tripId), cache: "no-store" });
    return await readJson(res, (data) => TripSnapshotsResponse.parse(data).snapshots);
  } catch (err) {
    return networkError(err);
  }
}

/** Save the trip as it stands on the server now. A refusal carries `too-many-snapshots` at the cap. */
export async function saveTripSnapshot(tripId: string, input: CreateSnapshotInput): Promise<ApiResult<TripSnapshot>> {
  try {
    const res = await send(
      {
        path: snapshotsPath(tripId),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "snapshot", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => SnapshotBody.parse(data).snapshot);
  } catch (err) {
    return networkError(err);
  }
}

/** Rename a snapshot; answers it as stored. */
export async function renameTripSnapshot(
  tripId: string,
  snapshotId: string,
  input: RenameSnapshotInput,
): Promise<ApiResult<TripSnapshot>> {
  try {
    const res = await send(
      {
        path: `${snapshotsPath(tripId)}/${snapshotId}`,
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "snapshot", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => SnapshotBody.parse(data).snapshot);
  } catch (err) {
    return networkError(err);
  }
}

/** Delete a snapshot for good. */
export async function deleteTripSnapshot(tripId: string, snapshotId: string): Promise<ApiResult<null>> {
  try {
    const res = await send(
      { path: `${snapshotsPath(tripId)}/${snapshotId}`, method: "DELETE" },
      { family: "snapshot", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, () => null);
  } catch (err) {
    return networkError(err);
  }
}

/**
 * Restore a snapshot: one revert batch on the server, answered as the trip and
 * its history. A refusal carries `no-op` when the trip already matches.
 */
export async function restoreTripSnapshot(tripId: string, snapshotId: string): Promise<ApiResult<CommandOutcome>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      { path: `${snapshotsPath(tripId)}/${snapshotId}/restore`, method: "POST" },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.SERVER_RESULT, scope },
    );
    return await readJson(res, (data) => parseOutcome(data as { detail: unknown; history: unknown }));
  } catch (err) {
    return networkError(err);
  }
}

// ── Pinned read-only shares (M11 link 4) ─────────────────────────────────────

export async function fetchTripShares(tripId: string): Promise<ApiResult<TripShare[]>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/shares` });
    return await readJson(res, (data) =>
      ((data as { shares: unknown[] }).shares ?? []).map((s) => TripShare.parse(s)),
    );
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function createTripShare(tripId: string): Promise<ApiResult<TripShare>> {
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/shares`, method: "POST" },
      { family: "share", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    return await readJson(res, (data) => TripShare.parse((data as { share: unknown }).share));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function revokeTripShare(tripId: string, shareId: string): Promise<ApiResult<TripShare>> {
  try {
    const res = await send(
      { path: `/api/trips/${tripId}/shares/${shareId}`, method: "DELETE" },
      { family: "share", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => TripShare.parse((data as { share: unknown }).share));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * The public read. `token` may be the reserved `"featured"`, which the API
 * routes to the deployment's configured demo share — same response shape, so
 * `/s/featured` is served by exactly the same page as any other share link.
 */
export async function fetchSharedTrip(token: string): Promise<ApiResult<SharedTripView>> {
  try {
    const res = await send({ path: `/api/shares/${encodeURIComponent(token)}` });
    return await readJson(res, (data) => SharedTripView.parse((data as { trip: unknown }).trip));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** The link a sharer hands out. Absolute, because it is meant to be pasted. */
export function shareLink(token: string): string {
  return apiUrl(`/s/${encodeURIComponent(token)}`);
}

/**
 * "Make this my trip" (M11 link 5). Copies the share's PINNED state into a new
 * trip owned by the caller — what the link showed, not what the source has
 * become since. 401 when signed out, which the share page turns into a trip to
 * /signin and back.
 */
export async function cloneSharedTrip(token: string): Promise<ApiResult<{ tripId: string }>> {
  try {
    const res = await send(
      {
        path: `/api/shares/${encodeURIComponent(token)}/clone`,
        method: "POST",
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    return await readJson(res, (data) => ({ tripId: (data as { tripId: string }).tripId }));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// ── Account preferences (M17) ────────────────────────────────────────────────

/**
 * This person's preferences. Never 404s — the endpoint answers with the storage
 * defaults for a session whose row has gone (ADR-025: JWT sessions outlive
 * rows), so a failure here is a real failure.
 *
 * Read through the API rather than handed down from a server component, which
 * is the shape ADR-019 prefers for a server-only value — because the lint wall
 * forbids a page file importing `@/server/*` at all (`eslint.config.mjs` block
 * 1; `scripts/check-lint-wall.mjs` fixtures exactly that import from `src/app`
 * and asserts it is rejected). "UI calls the API" is the wall's own instruction
 * for this case, and it is what `TripProvider` already does with trip state.
 */
/**
 * The trip's addressable collections (ADR-037 open question 4).
 *
 * Separate from `fetchTripDetail` on purpose — see the route's own comment. A
 * caller that only renders the board never asks for this.
 */
export async function fetchTripGlobals(tripId: string): Promise<ApiResult<TripGlobals>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/globals` });
    return await readJson(res, (data) => TripGlobals.parse((data as { globals: unknown }).globals));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * The trip's weather (ADR-052 decision 3). Only the trip id is sent: the server
 * derives the rounded points from the trip, so nothing the reader chose leaves.
 *
 * Asked for only by a page that holds a widget declaring `needs: ["weather"]` —
 * see `useExternalInputs`. `today` is a Today page's: only it is answered
 * today's point off the trip's dates, which costs a forecast call the other
 * pages would never show (KI-2026-10-24-k).
 */
export async function fetchTripWeather(tripId: string, { today = false }: { today?: boolean } = {}): Promise<ApiResult<TripWeather>> {
  try {
    const res = await send({ path: `/api/trips/${tripId}/weather${today ? "?today=1" : ""}` });
    return await readJson(res, (data) => TripWeatherResponse.parse(data).weather);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * What `GET /api/account/preferences` answers: the person's preferences, the
 * colour a trip derives for them (`PreferencesResponse`, M38), and whether the
 * account is an operator (M20 link 7).
 *
 * `isAdmin` rides ALONGSIDE `preferences` rather than inside it, because it is
 * not a preference — widening `UserPreferences` would put an authorisation fact
 * in a shape whose contract is "what this person chose about themselves". It
 * is **advisory, and it decides one link**: the console's layout, its page and
 * every admin endpoint answer 404 to a non-admin regardless.
 */
export type AccountPreferencesRead = PreferencesResponse & { isAdmin: boolean };

/**
 * The account's preferences and its operator flag, in ONE request.
 *
 * One helper for both fields, not two (KI-2026-09-14-f). A `fetchIsAdmin`
 * beside this used to issue the identical GET to take the other field, so every
 * page load read the row twice. `PreferencesProvider` is the one caller, and it
 * hands `isAdmin` on to the account menu — which keeps an authorisation read
 * out of the query cache altogether rather than de-duplicating two reads
 * through it.
 *
 * Anything but a literal `true` is `false`: a menu item that fails to appear
 * costs an operator one typed URL, and one that appears wrongly is a 404
 * nobody expected.
 */
export async function fetchPreferences(): Promise<ApiResult<AccountPreferencesRead>> {
  try {
    const res = await send({ path: "/api/account/preferences" });
    return await readJson(res, (data) => {
      const body = data as { isAdmin?: unknown };
      return { ...PreferencesResponse.parse(data), isAdmin: body.isAdmin === true };
    });
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Change some of them, and get the whole of what is now stored back.
 *
 * A PARTIAL patch: an absent field is left alone, an explicit `null` clears it.
 * The empty patch is refused with a 400 rather than treated as a no-op — see
 * `UpdateUserPreferences`. `homeAirport` is normalized SERVER-side (trim +
 * uppercase), so this helper deliberately sends what the person typed rather
 * than tidying it here, where a second client would be free not to.
 */
export async function updatePreferences(
  patch: UpdateUserPreferences,
): Promise<ApiResult<UserPreferences>> {
  try {
    const res = await send(
      {
        path: "/api/account/preferences",
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      },
      { family: "preferences", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => PreferencesResponse.parse(data).preferences);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// ── Saved parts (M11 link 6) ─────────────────────────────────────────────────

export async function fetchSavedDays(): Promise<ApiResult<SavedDay[]>> {
  try {
    const res = await send({ path: "/api/saved-days" });
    return await readJson(res, (data) =>
      ((data as { savedDays: unknown[] }).savedDays ?? []).map((d) => SavedDay.parse(d)),
    );
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

export async function createSavedDay(input: CreateSavedDayInput): Promise<ApiResult<SavedDay>> {
  try {
    const res = await send(
      {
        path: "/api/saved-days",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "saved-day", optimistic: false, reason: OPT_OUT_REASON.NEEDS_SERVER_ID },
    );
    return await readJson(res, (data) => SavedDay.parse((data as { savedDay: unknown }).savedDay));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Remove one of your own saved days. A SOFT delete server-side (2026-09-01) —
 * the row survives so it can be restored later — and it refuses a PUBLISHED
 * day with a 409 carrying `code: "published"`, which is what the shared-day
 * rail branches on. Anything else is the usual 404: not yours, gone, or never
 * there. No change was needed here for either: `readJson` already forwards
 * `code`, and the URL is the same one this always called.
 */
export async function deleteSavedDay(savedDayId: string): Promise<ApiResult<{ ok: true }>> {
  try {
    const res = await send(
      { path: `/api/saved-days/${savedDayId}`, method: "DELETE" },
      { family: "saved-day", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, () => ({ ok: true as const }));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Appends the saved day and its stops to `tripId` as ONE undoable batch. */
export async function insertSavedDay(
  tripId: string,
  savedDayId: string,
  /**
   * The trip's day the playbook's first day merges onto; absent appends. The
   * playbook pages' assistant passes the day a person named (M45 D9).
   */
  options: { startingAt?: string } = {},
): Promise<ApiResult<CommandOutcome>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/saved-days/${savedDayId}`,
        method: "POST",
        ...(options.startingAt === undefined
          ? {}
          : { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ startingAt: options.startingAt }) }),
      },
      { family: "trip", optimistic: false, reason: OPT_OUT_REASON.SERVER_RESULT, scope },
    );
    return await readJson(res, (data) => parseOutcome(data as { detail: unknown; history: unknown }));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// ── The public library (M11b) ────────────────────────────────────────────────

/**
 * One saved day: your own, or anybody's published one.
 *
 * `isAuthor` comes back beside the day because the client cannot work it out —
 * the signed-in id is not something the browser holds — and it is what decides
 * whether the shared-day route offers Unpublish.
 */
export async function fetchSavedDay(
  savedDayId: string,
): Promise<
  ApiResult<{
    savedDay: SavedDay;
    isAuthor: boolean;
    pinning: boolean;
    publishedAt?: string | null;
    moderation: SavedDayModeration | null;
    cover: TripCover | null;
    description: string | null;
    tags: ActivityTag[];
    namedTags: ActivityTagDescribed[];
    linkedTags: ActivityTagDescribed[];
  }>
> {
  try {
    const res = await send({ path: `/api/saved-days/${savedDayId}` });
    return await readJson(res, (data) => {
      const body = data as {
        savedDay: unknown;
        isAuthor: unknown;
        pinning: unknown;
        publishedAt?: unknown;
        moderation?: unknown;
        cover?: unknown;
        description?: unknown;
        tags?: unknown;
        namedTags?: unknown;
        linkedTags?: unknown;
      };
      return {
        // What kind of day it is (M42 D9). Absent (an older server) is none.
        description: typeof body.description === "string" ? body.description : null,
        tags: body.tags == null ? [] : z.array(ActivityTag).parse(body.tags),
        namedTags: body.namedTags == null ? [] : z.array(ActivityTagDescribed).parse(body.namedTags),
        // Which chips link (the lattice's global pages). Absent (an older
        // server) is none, as `namedTags` above.
        linkedTags: body.linkedTags == null ? [] : z.array(ActivityTagDescribed).parse(body.linkedTags),
        // An operator hid it, and why — sent to the author only
        // (KI-2026-09-23-i). Absent (an older server) reads as "not hidden".
        moderation: body.moderation == null ? null : SavedDayModeration.parse(body.moderation),
        // The author's cover (M37 part 5). Absent (an older server) is none.
        cover: body.cover == null ? null : TripCover.parse(body.cover),
        savedDay: SavedDay.parse(body.savedDay),
        isAuthor: body.isAuthor === true,
        // True while the server is putting this day's stops on the map after
        // the response (M27 link 10) — the page reads again until it is not.
        pinning: body.pinning === true,
        // When the day was last published — a held review's `seenPublishedAt`
        // (M12). Absent when the server did not say, which is "do not check",
        // never `null` ("I saw it unpublished"), so it stays `undefined`.
        publishedAt:
          typeof body.publishedAt === "string" ? body.publishedAt : body.publishedAt === null ? null : undefined,
      };
    });
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Puts one of YOUR days into the public library. 404 if it is not yours. */
export async function publishSavedDay(savedDayId: string): Promise<ApiResult<SavedDay>> {
  try {
    const res = await send(
      { path: `/api/saved-days/${savedDayId}/publish`, method: "POST" },
      { family: "publish", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => SavedDay.parse((data as { savedDay: unknown }).savedDay));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Takes it back out. The author's control over their own content, not M12's. */
export async function unpublishSavedDay(savedDayId: string): Promise<ApiResult<SavedDay>> {
  try {
    const res = await send(
      { path: `/api/saved-days/${savedDayId}/publish`, method: "DELETE" },
      { family: "publish", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => SavedDay.parse((data as { savedDay: unknown }).savedDay));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Cities whose name starts with `q`, with how many published days touch each.
 *
 * An empty or blank `q` is answered by the server with `[]` rather than
 * short-circuited here: the endpoint is the boundary, and a client that has to
 * remember not to ask is a client that will one day forget. The caller
 * debounces; this does not (a helper that owned a timer would be untestable and
 * would fight the caller's own).
 */
export async function searchCities(q: string): Promise<ApiResult<CityMatch[]>> {
  try {
    const res = await send({ path: `/api/cities?q=${encodeURIComponent(q)}` });
    return await readJson(res, (data) => CitySearchResponse.parse(data).cities);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Cities AND countries whose name starts with `q`, labelled by kind (M12 link
 * 7) — `searchCities`' successor, on its terms: the server answers a blank `q`,
 * and the caller debounces. The library only: Discover's box.
 */
export async function searchPlaces(q: string): Promise<ApiResult<PlaceMatch[]>> {
  try {
    const res = await send({ path: `/api/places?q=${encodeURIComponent(q)}` });
    return await readJson(res, (data) => PlaceSearchResponse.parse(data).places);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * `searchPlaces`, also asking for places outside the library (`world=1`, M56
 * D3), which only a signed-in caller gets, each search charged to their
 * account on a cache miss. New trip's Where page asks; Discover does not.
 *
 * The whole body, not just the places: `worldLimited` says the world was
 * asked and not answered (a refused quota, a failed vendor), which the Where
 * page words differently from "no such place" (KI-2026-10-30-b).
 */
export async function searchPlacesWithWorld(q: string): Promise<ApiResult<PlaceSearchResponse>> {
  try {
    const res = await send({ path: `/api/places?q=${encodeURIComponent(q)}&world=1` });
    return await readJson(res, (data) => PlaceSearchResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Stops from other people's published days near a day of this trip (M34),
 * ranked by the server, closest first.
 *
 * Asked once per add-stop sheet and filtered on the client as the title is
 * typed (D5), so there is no debounce to own. `lat`/`lng` are sent only as a
 * pair: the route refuses half a point.
 */
export async function fetchNearbyStops(
  tripId: string,
  query: { dayId?: string; lat?: number; lng?: number },
): Promise<ApiResult<NearbyStopsResponse>> {
  const params = new URLSearchParams();
  if (query.dayId) params.set("dayId", query.dayId);
  if (query.lat !== undefined && query.lng !== undefined) {
    params.set("lat", String(query.lat));
    params.set("lng", String(query.lng));
  }
  try {
    const res = await send({ path: `/api/trips/${tripId}/nearby-stops?${params.toString()}` });
    return await readJson(res, (data) => NearbyStopsResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Discover's search: what `searchPlaybooks` sends, and what a Discover page's assistant reads (M45 D9). */
export type DiscoverSearch = {
  cities?: readonly string[];
  /** ISO alpha-2 codes, repeated as `?country=` like `city` (M12 link 7). */
  countries?: readonly string[];
  scope?: DiscoverScope;
  sort?: DiscoverSort;
  budget?: BudgetBand;
  length?: LengthBand;
  /** The rating floor (M12 link 5). `"any"` is sent as nothing, like every other filter's default. */
  rating?: RatingFloor;
  /** One tag the days' descriptions name (M42 D10); `"any"` is sent as nothing. */
  tag?: TagFilter;
  /** *Yours* narrowed to public or private days; `"all"` is sent as nothing. */
  visibility?: YoursVisibility;
  /** The last card of the page before, for the page after it; null or absent for page one. */
  after?: string | null;
};

/**
 * Discover's day search (M11b link 5).
 *
 * `city` is repeated rather than comma-joined — a city name may contain a
 * comma, and splitting on one would invent a city called " Japan". The caller
 * debounces the text box that feeds it; this does not.
 */
export async function searchPlaybooks(query: DiscoverSearch): Promise<ApiResult<DiscoverResponse>> {
  const params = new URLSearchParams();
  for (const city of query.cities ?? []) params.append("city", city);
  for (const country of query.countries ?? []) params.append("country", country);
  if (query.scope) params.set("scope", query.scope);
  if (query.sort) params.set("sort", query.sort);
  if (query.budget) params.set("budget", query.budget);
  if (query.length) params.set("length", query.length);
  if (query.rating && query.rating !== "any") params.set("rating", query.rating);
  if (query.tag && query.tag !== "any") params.set("tag", query.tag);
  if (query.visibility && query.visibility !== "all") params.set("visibility", query.visibility);
  if (query.after) params.set("after", query.after);
  try {
    const res = await send({ path: `/api/playbooks?${params.toString()}` });
    return await readJson(res, (data) => DiscoverResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** The leaderboard (M11b link 7): everyone, ranked on the adds ledger. */
export async function fetchLeaderboard(): Promise<ApiResult<LeaderboardResponse>> {
  try {
    const res = await send({ path: "/api/playbooks/board" });
    return await readJson(res, (data) => LeaderboardResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** One person's public profile (M11b link 8) — every number derived. */
export async function fetchPublicProfile(userId: string): Promise<ApiResult<PublicProfileResponse>> {
  try {
    const res = await send({ path: `/api/playbooks/profile/${encodeURIComponent(userId)}` });
    return await readJson(res, (data) => PublicProfileResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// ── Reviews and reports (M12 links 3-6) ─────────────────────────────────────

/** A shared day's rating rail: the summary, the visible reviews, and the reader's own. */
export async function fetchReviews(savedDayId: string): Promise<ApiResult<SavedDayReviewsResponse>> {
  try {
    const res = await send({ path: `/api/saved-days/${savedDayId}/reviews` });
    return await readJson(res, (data) => SavedDayReviewsResponse.parse(data));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * What posting a review can come back as. **The 409 is a state, not an error**
 * (§15's conflict banner, M12 D4): it carries who changed the day and when,
 * which `ApiError`'s message string cannot, so it is its own arm rather than a
 * `code` the caller would then have to re-fetch the details for.
 */
export type PutReviewOutcome =
  | { kind: "saved"; review: Review; summary: ReviewSummary }
  | { kind: "day-changed"; changed: ReviewDayChanged };

/**
 * Create or replace the caller's review — one per person per day, so a second
 * post is an update. A note over 140 characters is refused by the server (400
 * `invalid-review`), never truncated here.
 */
export async function putReview(
  savedDayId: string,
  input: PutReviewInput,
): Promise<ApiResult<PutReviewOutcome>> {
  try {
    const res = await send(
      {
        path: `/api/saved-days/${savedDayId}/reviews`,
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "review", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    if (res.status === 409) {
      const body = ReviewDayChanged.safeParse(await res.json().catch(() => null));
      if (body.success) return { ok: true, value: { kind: "day-changed", changed: body.data } };
      return { ok: false, error: { status: 409, message: "Conflict" } };
    }
    return await readJson(res, (data) => {
      const body = data as { review: unknown; summary: unknown };
      return { kind: "saved" as const, review: Review.parse(body.review), summary: ReviewSummary.parse(body.summary) };
    });
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Withdraw the caller's own review; answers with the fresh summary. */
export async function deleteReview(savedDayId: string): Promise<ApiResult<ReviewSummary>> {
  try {
    const res = await send(
      { path: `/api/saved-days/${savedDayId}/reviews`, method: "DELETE" },
      { family: "review", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => ReviewSummary.parse((data as { summary: unknown }).summary));
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Report a shared day or a review. Reporting the same thing twice returns the
 * report already on file (200), so a double-click is harmless; your own
 * content is 403 `own-content`.
 */
export async function createReport(input: CreateReportInput): Promise<ApiResult<ContentReport>> {
  try {
    const res = await send(
      {
        path: "/api/reports",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      { family: "report", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED },
    );
    return await readJson(res, (data) => CreateReportResponse.parse(data).report);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** The operator's report queue, one status at a time. 404 for anyone who is not an operator. */
export async function fetchAdminReports(
  status: ReportStatus = "open",
): Promise<ApiResult<AdminReportQueueItem[]>> {
  try {
    const res = await send({ path: `/api/admin/reports?status=${encodeURIComponent(status)}` });
    return await readJson(res, (data) => AdminReportsResponse.parse(data).reports);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/** Act on one report; the decision settles every open report on the same target. */
export async function actOnReport(
  reportId: string,
  action: AdminReportAction,
): Promise<ApiResult<ContentReport>> {
  try {
    const res = await send(
      {
        path: `/api/admin/reports/${reportId}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action),
      },
      { family: "admin", optimistic: false, reason: OPT_OUT_REASON.ADMIN },
    );
    return await readJson(res, (data) => AdminReportActionResponse.parse(data).report);
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

// ---------------------------------------------------------------------------
// The assistant conversation — POST /api/trips/:id/ask (M16, ADR-022), and
// POST /api/ask for a turn about no one trip (M45).
//
// Deliberately NOT `applyAssistantProposal`'s shape. Applying a batch answers
// with a derived receipt; this one answers with the model's own prose,
// streamed, and writes nothing. Two channels have to be handled and they are
// easy to conflate:
//
//   * A **non-200 only ever happens before the stream opens**, and its body is
//     JSON. That is every row of the endpoint's error table — 400s with
//     actionable text, 403 `demo-trip-unsupported`, **402** `ai-not-entitled`,
//     429, 503.
//   * Once the stream is open the status is 200 forever, and a failure arrives
//     as an `{"type":"error","errorText":…}` frame inside it.
//
// A client that only checks `res.ok` reports a mid-answer provider outage as a
// success with a truncated answer. Both are mapped onto the same ApiResult, so
// callers do not have to know which door the failure came through.
//
// No `useChat`: `@ai-sdk/react` is not a dependency of this app, and the two
// things it would buy (thread state, a transport) are the two things the rail
// has to own itself — the thread lives in TripBoardScreen so the queued-edit
// and viewer refusals can happen BEFORE a turn is ever appended.
// ---------------------------------------------------------------------------

/**
 * What a turn is about.
 *
 * `dayIndex` is 0-based — it indexes `TripDetail.days`, matching the server.
 *
 * `page` is the Notebook's turn (ADR-033 Decision 4): the assistant drafts that
 * page's body instead of answering. The id is sent, never trusted — the server
 * resolves it to a page on THIS trip that this actor may edit before it offers
 * a page tool, and refuses rather than widening if it cannot.
 */
export type AskScope = TripAskScope | BeyondTripAskScope;

/** A turn about one trip, posted to that trip's door. */
export type TripAskScope =
  | { kind: "trip" }
  | { kind: "day"; dayIndex: number }
  | { kind: "page"; pageId: string };

/**
 * A turn about no one trip (M45). The account's answers across every trip you
 * travelled on; a playbook page's (D9) about what that page shows. A kind
 * added here makes the compiler name every place that has to answer for it
 * (`askPath`, the rail's copy, the thread's name).
 */
export type BeyondTripAskScope = { kind: "account" } | { kind: "playbook"; page: PlaybookAskPage };

/**
 * Which playbook page a turn is asked on, as the server's `AskScope` names it
 * (`server/assistant/context.ts`): a shared day (one day or a playbook of
 * several), Discover with its filters as set, a city's page by slug, or a
 * tag's, in a city or across the library. A day's id is a claim the server
 * resolves as the asker reads it. A list is named as far as the reader has
 * paged it, so its assistant reads the list on screen: Discover by the search
 * it sends, a city's or tag's page by its `?page=N`.
 */
export type PlaybookAskPage =
  | { kind: "day"; savedDayId: string }
  | { kind: "discover"; search: DiscoverSearch }
  | { kind: "city"; slug: string; page: number }
  | { kind: "tag"; tag: string; city: string | null; page: number };

/**
 * Which door a turn goes to: a trip's, with that trip's id, or one of its own
 * for a scope about no one trip. A pair so a trip scope cannot travel without
 * its trip, nor an account scope with one.
 */
export type AskWhere = { tripId: string; scope: TripAskScope } | { tripId?: undefined; scope: BeyondTripAskScope };

function askPath(where: AskWhere): string {
  if (where.tripId !== undefined) return `/api/trips/${where.tripId}/ask`;
  switch (where.scope.kind) {
    // One door for both: each is about no one trip, and the scope says which.
    case "account":
    case "playbook":
      return "/api/ask";
    default: {
      const unhandled: never = where.scope;
      return unhandled;
    }
  }
}

/**
 * An AI SDK v7 UIMessage, narrowed to the parts this client sends: its text
 * first, and on a user message the answer to an `ask` as data after it
 * (ADR-084 §2).
 */
export type AskWireMessage = {
  id: string;
  role: "user" | "assistant";
  parts: [{ type: "text"; text: string }, ...{ type: `data-${typeof ASK_ANSWER_PART}`; data: AskAnswer }[]];
};

// `ProposedChange` and `AssistantProposal` are `@tc/contracts` types since P6
// (KI-22). They were declared here AND in `writeTools.ts` — the same shape
// spelled twice on two sides of one wire, which is the duplication invariant 5
// forbids and which this file's two copies had already begun to diverge over
// (`type` was `string` here and `BatchableCommand["type"]` there). Why the
// `inserts` travel by reference and what `skipped` excludes moved with them to
// `packages/contracts/src/assistant.ts`.

export type AskEvent =
  /** A tool call, seen the moment it is issued — before any answer text. */
  | { type: "tool"; toolCallId: string; toolName: string; input: unknown }
  /** `id` is the text part's: a later `retract` names parts by it. */
  | { type: "text"; delta: string; id?: string }
  /**
   * Text the server took back because the step that wrote it went on to a
   * tool call (KI-2026-10-12-e): the model's note to itself, not its answer.
   * `text` is what those parts said, resolved by `askAssistant` from their
   * ids; remove it with `withoutRetracted`.
   */
  | { type: "retract"; text: string }
  /**
   * Emitted once, from the response HEADER, before a byte of the body — so a
   * turn that dies mid-answer is still badged correctly. Replaces Task 5's
   * `answerIsSimulated`, which decided this by matching a sentence in the
   * model's own prose.
   */
  | { type: "meta"; simulated: boolean }
  /** The server's id for this turn (M57), on the final chunk beside whatever outcome it has. */
  | { type: "turn"; turnId: string }
  /** The waiting card sent as this turn's draft was dropped, so it stays waiting (M68 part 5); precedes the outcome. */
  | { type: "draft-dropped" }
  /** The days a plan turn left without a timed activity (M68 part 7); precedes the outcome. */
  | { type: "missing-days"; days: number[] }
  /** The turn's proposal, carried on the stream's final chunk. At most one. */
  | { type: "proposal"; proposal: AssistantProposal }
  /**
   * A turn of several changes, already stored as one suggestion on the board
   * (ADR-067) — on the same final chunk, in place of a proposal.
   */
  | { type: "suggested"; suggested: AssistantSuggested }
  /**
   * A planning turn whose every write the server refused, so there is nothing
   * to review — with why, in the server's words. On the same final chunk, in
   * place of a proposal.
   */
  | { type: "not-applied"; skipped: string[] }
  /**
   * What a `page`-scoped turn wants INSERTED, on that same final chunk. Already
   * validated against the macro registry server-side, so nodes that failed
   * validation arrive as `page-error` instead and never as content.
   *
   * Inserted, not composed (ADR-035 decision 5). It carries no title because it
   * is not a whole page any more — a turn adds to the document the reader is
   * looking at, which is what lets a second turn mean something.
   */
  | {
      type: "page-inserts";
      content: PageDoc;
      /**
       * What the turn asked for and did NOT land (KI-2026-09-26-r) — said to
       * the reader beside the answer, because the model's own sentence may
       * claim it added them.
       */
      dropped: DroppedInsert[];
    }
  /** A page turn whose nodes failed validation, with the server's own reason. */
  | { type: "page-error"; message: string }
  /**
   * A planning turn whose answer streamed but whose proposal could not be
   * built (KI-2026-09-24-w): the answer stands, with the server's note where
   * the proposal would have been.
   */
  | { type: "proposal-failed"; message: string }
  /** A closed question the turn ended on (ADR-084 §2), drawn as a picker. */
  | { type: "ask"; ask: AssistantAsk }
  /** Cards to choose from, every field the server's. */
  | { type: "options"; options: AssistantOptions }
  /** A task this surface cannot do, and where it is done. */
  | { type: "hand-off"; handOff: AssistantHandOff }
  /**
   * The palette commands the turn named (ADR-072), on the same final chunk and
   * after its outcome. Only ids the assistant may name reach here: the rest,
   * URLs included, were dropped by the parse. Never empty.
   */
  | { type: "palette"; commands: PaletteCommandRef[] }
  | { type: "error"; message: string }
  /**
   * The SERVER stopped the turn before it finished — its deadline
   * (KI-2026-09-26-s). Not an error: what the turn produced before it still
   * arrives, on a `message-metadata` chunk after this one.
   */
  | { type: "stopped" };

/** Set on the ApiError when the failure arrived inside an already-open stream. */
export const ASK_STREAM_ERROR_CODE = "ask-stream-error";
/** Set when the caller aborted the turn (New conversation, navigation). */
export const ASK_ABORTED_CODE = "ask-aborted";
/**
 * The server's refusal code for the demo trip (`handleAskRequest`, KI-79).
 * Duplicated as a literal rather than imported because the UI may not import
 * `@/server/*` (AGENTS.md's dependency rules); branching on the code instead
 * of the prose is the whole point of the server emitting one.
 */
export const DEMO_TRIP_UNSUPPORTED_CODE = "demo-trip-unsupported";
/** The server's refusal code when the actor has no AI entitlement. */
export const AI_NOT_ENTITLED_CODE = "ai-not-entitled";
/**
 * And its status, since M20 link 4: **402 Payment Required**, not 403.
 *
 * Duplicated as a literal for the same reason the code above is — the UI may
 * not import `@/server/*` (AGENTS.md's dependency rules) — and pinned by a test
 * that imports both sides, so the two copies cannot drift.
 */
export const AI_NOT_ENTITLED_STATUS = 402;

// `SIMULATED_HEADER` is a `@tc/contracts` name since P6 (KI-22). It was
// re-declared here as a literal because the UI may not import `@/server/*`
// (AGENTS.md's dependency rules) and `handleAskRequest.ts` owned the only other
// copy — contracts is the third place both may import from, which is what that
// rule always pointed at. Why the verdict is a header rather than a field of
// the stream envelope moved with it.
//
// The two refusal codes above stay duplicated literals: they are `@/server/*`
// exports with no contract of their own, and widening P6 to cover them is a
// change to the error surface rather than to this envelope.

/**
 * The server's `ASK_RETRACT_CHUNK`, as one frame sees it: part ids only.
 * `askAssistant` turns it into a `retract` event, since only it has seen the
 * text those ids carried.
 */
export type AskRetractFrame = { type: "retract-ids"; ids: string[] };

/**
 * `text` with `retracted` taken out. Retracted text is the newest text on the
 * turn when the retraction arrives (it goes out just before the tool call),
 * so the last occurrence is the one to remove.
 */
export function withoutRetracted(text: string, retracted: string): string {
  const at = retracted === "" ? -1 : text.lastIndexOf(retracted);
  return at === -1 ? text : text.slice(0, at) + text.slice(at + retracted.length);
}

// One SSE frame -> its events: none, one, or a final chunk's outcome and
// then its palette commands. Exported for its own unit test: the
// chunk vocabulary is a wire contract, and the frames this deliberately
// IGNORES (start, start-step, tool-output-available, finish, [DONE]) matter as
// much as the ones it reads — the stream is a superset the server may grow,
// and an unknown part type must never break a conversation.
/** The events one SSE frame of an `/ask` stream carries, in the order a reader acts on them; none for a frame it ignores. */
export function askEventsFromFrame(frame: string): (AskEvent | AskRetractFrame)[] {
  const payload = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n");
  if (payload === "" || payload === "[DONE]") return [];
  let chunk: unknown;
  try {
    chunk = JSON.parse(payload);
  } catch {
    return [];
  }
  if (typeof chunk !== "object" || chunk === null) return [];
  const part = chunk as Record<string, unknown>;
  if (part.type === "text-delta" && typeof part.delta === "string") {
    return [typeof part.id === "string" ? { type: "text", delta: part.delta, id: part.id } : { type: "text", delta: part.delta }];
  }
  if (part.type === ASK_RETRACT_CHUNK) {
    const data = AskRetractData.safeParse(part.data);
    return data.success ? [{ type: "retract-ids", ids: data.data.ids }] : [];
  }
  if (part.type === "tool-input-available" && typeof part.toolName === "string") {
    return [
      {
        type: "tool",
        toolCallId: typeof part.toolCallId === "string" ? part.toolCallId : part.toolName,
        toolName: part.toolName,
        input: part.input,
      },
    ];
  }
  if (part.type === "abort") return [{ type: "stopped" }];
  if (part.type === "error") {
    return [
      {
        type: "error",
        message: typeof part.errorText === "string" ? part.errorText : "The assistant stopped mid-answer.",
      },
    ];
  }
  // The turn's outcome rides on the run's final chunk as message metadata — the
  // first moment the server knows every tool call the model made. A proposal OR
  // a page, never both: the two tool sets are disjoint server-side — the page
  // surface caps the `itinerary` domain at `read` and no other surface grants
  // `pages` at all (assistant/grants.ts) — so the scope that asked decides
  // which arrives.
  //
  // **Parsed through `AskStreamMetadata` (`@tc/contracts`), not cast** —
  // `commands` go straight back to `/ask/apply` and `content` goes straight
  // into the editor, so a payload the contract does not accept is dropped here
  // rather than acted on. Until P6 this was one `typeof` guard per key over two
  // hand-written narrowing functions, and the gap that shape leaves is not
  // hypothetical: a malformed entry in `changes` was silently skipped, so a
  // card could describe fewer changes than Approve would commit.
  //
  // A turn with no outcome sends no `messageMetadata` at all, and that fails
  // the parse exactly as a malformed one does. Both mean the same thing to a
  // reader — this frame carries no outcome — and the stream is a superset the
  // server may grow, so an envelope a newer deployment sends must be ignored
  // rather than allowed to break the conversation.
  //
  // **`start` too, since M68 decision 2:** it carries only the turn's id, early
  // enough for Stop to name the turn. A stopped turn's proposal arrives on a
  // `message-metadata` chunk, the way a page turn's inserts do.
  //
  // **`message-metadata` too, since KI-2026-09-26-s.** A turn the server stops
  // at its deadline (or that fails mid-run) has no `finish` part; what a page
  // turn had inserted by then arrives on a `message-metadata` chunk instead,
  // and is exactly as much the turn's outcome.
  //
  // **The palette commands come after the outcome, filtered by the same parse**
  // (ADR-072 §3): an id the assistant may not name, a URL included, never
  // leaves this function, so it cannot reach the page's runner.
  if (part.type === "start" || part.type === "finish" || part.type === "message-metadata") {
    const metadata = AskStreamMetadata.safeParse(part.messageMetadata);
    if (!metadata.success) return [];
    const commands = metadata.data.paletteCommands ?? [];
    const outcome = outcomeEvent(metadata.data);
    return [
      ...(metadata.data.turnId === undefined ? [] : [{ type: "turn" as const, turnId: metadata.data.turnId }]),
      ...(metadata.data.draftDropped === true ? [{ type: "draft-dropped" as const }] : []),
      ...(metadata.data.missingDays === undefined ? [] : [{ type: "missing-days" as const, days: metadata.data.missingDays }]),
      ...(outcome === null ? [] : [outcome]),
      ...(commands.length === 0 ? [] : [{ type: "palette" as const, commands }]),
    ];
  }
  return [];
}

/** The final chunk's one outcome as an event, or null for silence. */
function outcomeEvent(metadata: AskStreamMetadata): AskEvent | null {
  if ("proposal" in metadata) return { type: "proposal", proposal: metadata.proposal };
  if ("suggested" in metadata) return { type: "suggested", suggested: metadata.suggested };
  if ("notApplied" in metadata) return { type: "not-applied", skipped: metadata.notApplied.skipped };
  if ("pageInserts" in metadata) return pageInsertsEvent(metadata.pageInserts.content, metadata.pageInserts.dropped ?? []);
  if ("composeError" in metadata) return { type: "page-error", message: metadata.composeError };
  if ("proposalFailed" in metadata) return { type: "proposal-failed", message: metadata.proposalFailed.message };
  if ("ask" in metadata) return { type: "ask", ask: metadata.ask };
  if ("options" in metadata) return { type: "options", options: metadata.options };
  if ("handOff" in metadata) return { type: "hand-off", handOff: metadata.handOff };
  return null;
}

/**
 * A parsed `pageInserts.content` → the nodes we are willing to put in the
 * editor, or `null`.
 *
 * **Migrated, not merely parsed.** What comes back here goes straight into the
 * editor and then into `updatePage`, so it is a document entering this build
 * and gets the same migrate-on-read every other entry point gives one (ADR-038
 * decision 2). Without it, a payload carrying an older `v` — from a server
 * mid-deploy, or a `finish` frame replayed from before one — would reach the
 * editor still spelling widgets the registry has retired, and the reader would
 * see "unknown macro" chips in content the assistant had just written for them.
 *
 * This is the one step the schema cannot do for us: `PageDoc` says the document
 * is well-formed, and migration says it is well-formed *for this build*.
 */
function pageInsertsEvent(content: PageDoc, dropped: DroppedInsert[]): AskEvent | null {
  try {
    return { type: "page-inserts", content: migratePageDoc(content), dropped };
  } catch {
    // A document from a FUTURE version. Refusing is what `migratePageDoc` is
    // saying, and dropping the payload is the same answer this reader gives
    // everything else it cannot use.
    return null;
  }
}

/**
 * A waiting card's changes, sent beside the thread as the next turn's draft
 * (M68 decision 3). Derived from the proposal, never a second shape of it.
 */
export type ProposalDraft = Pick<AssistantProposal, "commands" | "inserts">;

/**
 * Asks one turn. `messages` is the WHOLE thread — conversation state is
 * client-held (Ruling R1, no migration), so turn N+1 is the same POST with a
 * longer array and the server keeps nothing.
 *
 * `onEvent` fires as the stream arrives; the resolved value repeats the full
 * answer text for callers that only want the end.
 */
export async function askAssistant(
  where: AskWhere,
  messages: AskWireMessage[],
  onEvent: (event: AskEvent) => void = () => {},
  signal?: AbortSignal,
  draft?: ProposalDraft,
): Promise<ApiResult<{ text: string }>> {
  try {
    const res = await send(
      {
        path: askPath(where),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The device's zone: a trip day with none of its own is read on it, as
        // Home's badge reads it (ADR-080 decision 1).
        body: JSON.stringify({ messages, scope: where.scope, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(draft !== undefined && { draft }) }),
        signal,
      },
      { family: "assistant", optimistic: false, reason: OPT_OUT_REASON.ASSISTANT },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      return {
        ok: false,
        error: { status: res.status, message: data.error ?? res.statusText, code: data.code },
      };
    }
    // Before a byte of the body, so a turn that fails mid-answer is still
    // badged. `false` when the header is absent rather than "unknown": an
    // unbadged answer claims a model wrote it, and that is the wrong way to be
    // wrong.
    onEvent({ type: "meta", simulated: res.headers.get(SIMULATED_HEADER) === "true" });

    if (res.body === null) {
      return { ok: false, error: { status: res.status, message: "The assistant sent no answer." } };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let streamError: string | null = null;
    // Each text part's text, so a retraction naming ids can say what it took.
    // AI SDK 7 makes text ids unique per run; forgetting a retracted part is
    // defensive, so a provider or a later SDK that reuses an id starts afresh.
    const parts = new Map<string, string>();
    const handle = (frameEvent: AskEvent | AskRetractFrame) => {
      let event: AskEvent;
      if (frameEvent.type === "retract-ids") {
        event = { type: "retract", text: frameEvent.ids.map((id) => parts.get(id) ?? "").join("") };
        for (const id of frameEvent.ids) parts.delete(id);
        text = withoutRetracted(text, event.text);
      } else {
        event = frameEvent;
        if (event.type === "text") {
          text += event.delta;
          if (event.id !== undefined) parts.set(event.id, (parts.get(event.id) ?? "") + event.delta);
        }
        if (event.type === "error") streamError = event.message;
      }
      onEvent(event);
    };

    // Frames are separated by a blank line and a network read lands wherever
    // it lands — mid-JSON as often as not — so an incomplete frame stays in
    // the buffer until its terminator arrives. Parsing per read() instead
    // drops deltas on exactly the connections slow enough to need streaming.
    const drain = (final: boolean) => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end === -1) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        for (const event of askEventsFromFrame(frame)) handle(event);
      }
      // A stream that ends without a trailing blank line still owes us its
      // last frame.
      if (final && buffer.trim() !== "") {
        const events = askEventsFromFrame(buffer);
        buffer = "";
        for (const event of events) handle(event);
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain(false);
    }
    buffer += decoder.decode();
    drain(true);

    if (streamError !== null) {
      // 200, because that is what the server really sent. The code is how a
      // caller tells "the answer broke half way" from "the request bounced".
      return { ok: false, error: { status: res.status, message: streamError, code: ASK_STREAM_ERROR_CODE } };
    }
    return { ok: true, value: { text } };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, error: { status: 0, message: "The answer was cancelled.", code: ASK_ABORTED_CODE } };
    }
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}

/**
 * Asks the server to end this trip's turn `turnId` (M68 decision 2), which then
 * finishes its own response with a proposal from what it had built. Its
 * connection stays open: hanging up has nowhere to carry a proposal. A refusal
 * means the server did not stop it (not live there, or the call failed), and
 * the caller hangs up instead.
 */
export async function stopAsk(tripId: string, turnId: string): Promise<ApiResult<null>> {
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/ask/stop`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId }),
      },
      { family: "assistant", optimistic: false, reason: OPT_OUT_REASON.ASSISTANT },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: null };
  } catch (err) {
    return networkError(err);
  }
}

// What applying a batch answers with: the same detail/history a command batch
// returns, plus the server's derived `message` receipt. Named for the command
// endpoint's plan surface, which is where it started and which retired with
// ADR-033 Decision 4 — `/ask/apply` is its only caller now, and `simulated` is
// always false there (see below).
export type PlanOutcome = CommandOutcome & { message: string; simulated: boolean };

/**
 * The operator-only persona graph for a page kind (M57 part 5), under the
 * caller's caps on `tripId` when one is named. A non-operator gets a 404, which
 * is a refusal here like any other.
 */
export async function fetchPersonaGraph(surface: string, tripId?: string): Promise<ApiResult<PersonaGraphResponse>> {
  const query = new URLSearchParams({ surface });
  if (tripId !== undefined) query.set("tripId", tripId);
  try {
    const res = await send({ path: `/api/admin/assistant/personas?${query.toString()}` });
    return await readJson(res, (data) => data as PersonaGraphResponse);
  } catch (err) {
    return networkError(err);
  }
}

/** One turn's ledger trace, for the Debug breakdown (M57 part 5); operators only. */
export async function fetchTurnTrace(turnId: string): Promise<ApiResult<TurnTrace>> {
  try {
    const res = await send({ path: `/api/admin/assistant/turns/${encodeURIComponent(turnId)}` });
    return await readJson(res, (data) => (data as { trace: TurnTrace }).trace);
  } catch (err) {
    return networkError(err);
  }
}

/**
 * Tell the server what was done with a turn's answer (M57): a hand-off or a
 * chip pressed, a trip made from a hand-off. Callers ignore the result: a
 * refusal is nothing the person should hear about. `keepalive` lets the
 * request leave with a page the press is navigating away from.
 */
export async function postTurnOutcome(turnId: string | undefined, kind: ClientOutcomeKind): Promise<ApiResult<null>> {
  if (turnId === undefined) return { ok: true, value: null };
  try {
    const res = await send(
      {
        path: "/api/ask/outcome",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId, kind }),
        keepalive: true,
      },
      { family: "assistant", optimistic: false, reason: OPT_OUT_REASON.ASSISTANT },
    );
    if (!res.ok) return await refusal(res);
    return { ok: true, value: null };
  } catch (err) {
    return networkError(err);
  }
}

/**
 * Approve a proposal — the ONE atomic batch (ADR-013), one history entry, one
 * undo.
 *
 * Rejecting has no counterpart here on purpose: a rejected proposal is this
 * function not being called. Nothing is queued server-side, so there is no
 * "discard" to get wrong, which is what makes "reject leaves the trip
 * byte-identical" a property of the shape rather than of a code path.
 *
 * Answers with the same `{ detail, history }` a command batch does, plus the
 * server's derived receipt — so the board reconciles an approved plan through
 * `applyOutcome`, exactly as it does an undo.
 */
export async function applyAssistantProposal(
  tripId: string,
  proposal: AssistantProposal,
  // The turn that proposed it (M57); the proposal's own id names no ledger row.
  turnId?: string,
): Promise<ApiResult<PlanOutcome>> {
  const scope = tripKeys.all(tripId);
  try {
    const res = await send(
      {
        path: `/api/trips/${tripId}/ask/apply`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposalId: proposal.proposalId,
          ...(turnId === undefined ? {} : { turnId }),
          commands: proposal.commands,
          inserts: proposal.inserts,
        }),
      },
      { family: "assistant", optimistic: false, reason: OPT_OUT_REASON.ASSISTANT, scope },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      return { ok: false, error: { status: res.status, message: data.error ?? res.statusText, code: data.code } };
    }
    const data = (await res.json()) as { detail: unknown; history: unknown; message?: unknown };
    return {
      ok: true,
      value: {
        ...parseOutcome(data),
        message: typeof data.message === "string" ? data.message : "",
        // Approving calls no model — the proposal it applies already carried
        // whatever authorship the turn had, and this endpoint has none of its
        // own to claim.
        simulated: false,
      },
    };
  } catch (err) {
    return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
  }
}
