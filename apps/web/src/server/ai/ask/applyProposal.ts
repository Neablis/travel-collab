// Stop and proposal-apply: the two handlers beside the turn. Apply is the
// ONLY commit path a proposal has — reached by a human clicking Approve —
// and stop ends a turn the person is still listening to. Split out of
// `handleAskRequest.ts` (2026-12-27 review).
import { z } from "zod";
import { isDemoTripId } from "@/lib/demoTrip";
import { guard } from "@/server/planning/pages-guard";
import { recordTurnOutcome } from "@/server/ai/turnOutcomes";
import { MAX_PROPOSAL_INSERTS } from "@/server/assistant/limits";
import {
  commitProposal,
  parseApprovedCommands,
} from "@/server/ai/writeTools";
import { announceChange } from "@/server/chat/changeLine";
import {
  APPLY_MINIMUM_ROLE,
  ASK_MINIMUM_ROLE,
  DEMO_TRIP_UNSUPPORTED_CODE,
  badRequest,
  capRawBody,
  parseRequest,
} from "@/server/assistant/admission";
import { stopTurn } from "@/server/ai/askStop";
import * as Sentry from "@sentry/nextjs";
import type { Geocoder } from "@/server/geocoding";
import { recordProposalApplyMetrics } from "@/server/ai/aiMetrics";
// Status codes for a batch the executor refused. The same table the command
// endpoint uses, for the same codes — an approval that loses a race with
// another editor is a 409 there and must be a 409 here.
const APPLY_STATUS: Record<string, number> = {
  "invalid-command": 400,
  forbidden: 403,
  "trip-not-found": 404,
  // An approved insert whose saved day this actor cannot read — hallucinated,
  // private, or withdrawn between the proposal and the click. All three are the
  // same 404 the manual dialog answers, which is `readableSavedDay`'s whole
  // point (ADR-042's deliberate failure mode).
  "not-found": 404,
  "concurrency-conflict": 409,
};

const StopTurnRequest = z.object({ turnId: z.string().guid() });

/**
 * POST /api/trips/:id/ask/stop { turnId } — Stop (M68 decision 2). Ends the
 * caller's own turn at its next await; the turn's response, still open, then
 * ends on an `abort` part carrying a proposal from the change calls so far.
 * `404` when the turn is not live HERE (finished, someone else's, or on
 * another instance): the client then hangs up instead.
 */
export async function handleStopTurnRequest(request: Request, tripId: string): Promise<Response> {
  const g = await guard(tripId, ASK_MINIMUM_ROLE);
  if ("error" in g) return g.error;
  const read = await capRawBody(request);
  if (!read.ok) return badRequest(read.error);
  const parsed = parseRequest(read.raw, StopTurnRequest);
  if (!parsed.ok) return badRequest(parsed.error);
  return stopTurn(parsed.value.turnId, tripId, g.userId)
    ? Response.json({ stopped: true })
    : Response.json({ stopped: false }, { status: 404 });
}

const ApplyProposalRequest = z.object({
  /**
   * Correlates the approval with the proposal it came from. Written to the log
   * below and trusted for nothing else — the commands are re-parsed and the
   * tripId is checked against the URL regardless of what this says.
   */
  proposalId: z.string().min(1).optional(),
  /**
   * The turn that proposed it (M57): the id the final chunk carried. The
   * proposal's own id is a random uuid and names nothing in the ledger, so the
   * client sends this beside it. Only joined to the ledger when that turn was
   * this approver's (`recordTurnOutcome`); a wrong one writes nothing.
   */
  turnId: z.string().guid().optional(),
  // No `.min(1)` any more: an inserts-only approval carries no commands at all.
  // "At least one change" is still enforced, below, over both lists together —
  // it stopped being a question this field can answer on its own.
  commands: z.array(z.unknown()),
  /**
   * Days to insert, by reference (ADR-042 Decision 1).
   *
   * Only the id is read. The proposal's `name` rides the wire for the card and
   * is stripped here by zod, because the server re-reads the row: trusting a
   * posted id to be the day it claims to be would make a ledger credit — and
   * therefore board position — client-mintable, and `/ask/apply` has no
   * proposal store it could check the claim against.
   */
  inserts: z
    .array(z.object({ savedDayId: z.string().min(1) }))
    .max(MAX_PROPOSAL_INSERTS, {
      message: `an approval may carry at most ${MAX_PROPOSAL_INSERTS} playbook days`,
    })
    .optional(),
});

/**
 * What one approval records. `console.info`, matching `ai.ask`'s shape
 * (askAnalytics.ts) and `trip-access.ts`'s — no table, no migration (plan
 * Constraint 6), and the app's container log captures it as one line.
 *
 * It exists because `proposalId` is otherwise a field the request carries and
 * nothing reads, and because "how many proposals were approved vs drafted" is
 * the first number anyone evaluating M9 will ask for. `outcome` is the whole
 * point: a refused batch is as interesting as an applied one.
 */
export interface ProposalApplyRecord {
  event: "ai.proposal.apply";
  tripId: string;
  userId: string;
  proposalId: string | null;
  commandCount: number;
  /** How many playbook days the approval asked the server to expand (ADR-042). */
  insertCount: number;
  outcome: "applied" | "refused";
  /** The domain rejection code when refused, else null. */
  code: string | null;
  latencyMs: number;
}

export type ProposalApplySink = (record: ProposalApplyRecord) => void;

// The log line and the counters, from the one record. Same shape, and the same
// reasoning, as the `/ask` sink in `ask/shared.ts`: one writer, two consumers, and an
// injected sink in a test still reads the record instead of the console. The
// log line is written inside a forked isolation scope, as `ai.grant` and
// `ai.ask` are, so Sentry's console breadcrumb never carries the record's
// ids; the counters stay outside, being Sentry's own with id-free attributes.
const defaultApplySink: ProposalApplySink = (record) => {
  Sentry.withIsolationScope(() => {
    console.info(record.event, record);
  });
  recordProposalApplyMetrics(record);
};

/**
 * `POST /api/trips/:id/ask/apply` — the approval half of propose → review →
 * approve.
 *
 * **This is the only place an assistant turn can change a trip**, and it is
 * reached only by a human clicking Approve. The turn that proposed committed
 * nothing: its write tools collect (writeTools.ts), the loop ends, and the
 * proposal goes out on the stream's final chunk as data. Rejection is
 * therefore not an operation at all — it is this endpoint not being called —
 * which is why "reject leaves the trip byte-identical" is a property of the
 * shape rather than of a code path that has to get it right.
 *
 * No model is called and no AI quota is consumed. Approving is a write, not a
 * generation; charging the caller's hourly model allowance for pressing a
 * button would refuse them the next question for something no provider saw.
 *
 * `geocoder` is a test seam, and it is resolved LAZILY for a recorded reason:
 * `getGeocoder()` throws without LOCATIONIQ_API_KEY, so a default-parameter
 * form would break every approval on a deployment that has no key, including
 * batches carrying no location at all. `commitProposal` documents the incident.
 */
export async function handleApplyProposalRequest(
  request: Request,
  tripId: string,
  geocoder?: Geocoder,
  sink: ProposalApplySink = defaultApplySink,
): Promise<Response> {
  const startedAt = Date.now();
  // Refused first, exactly as the ask half is, and for a stronger reason: the
  // demo trip has no event log to write to (ADR-031).
  if (isDemoTripId(tripId)) {
    return Response.json(
      { error: "The assistant isn't available on the demo trip.", code: DEMO_TRIP_UNSUPPORTED_CODE },
      { status: 403 },
    );
  }

  // `editor`, computed rather than typed: `minimumRoleFor` answering "editor"
  // for the write tool set is the SAME rule that decided whether this actor's
  // turn was offered those tools at all. A viewer whose client somehow held a
  // proposal is refused here by the same computation that refused them the
  // tools.
  const g = await guard(tripId, APPLY_MINIMUM_ROLE);
  if ("error" in g) return g.error;
  const { userId, detail } = g;

  // The SAME byte cap and the SAME parse the ask half runs, called rather than
  // repeated (F-F03). Both were written out verbatim here, and a cap enforced
  // in two places is a cap that will eventually be enforced in one.
  const read = await capRawBody(request);
  if (!read.ok) return badRequest(read.error);
  const parsed = parseRequest(read.raw, ApplyProposalRequest);
  if (!parsed.ok) return badRequest(parsed.error);

  const commands = parseApprovedCommands(parsed.value.commands, tripId);
  if (!commands.ok) return badRequest(commands.error);
  const inserts = parsed.value.inserts ?? [];
  // The rule `commands.min(1)` used to carry, asked of the whole approval:
  // an approval with neither commands nor inserts is nothing to approve.
  if (commands.commands.length === 0 && inserts.length === 0) {
    return badRequest("an approval must carry at least one change");
  }

  const committed = await commitProposal(tripId, commands.commands, userId, detail, geocoder, inserts);
  const record = {
    event: "ai.proposal.apply" as const,
    tripId,
    userId,
    proposalId: parsed.value.proposalId ?? null,
    commandCount: commands.commands.length,
    insertCount: inserts.length,
    latencyMs: Date.now() - startedAt,
  };
  if (!committed.ok) {
    sink({ ...record, outcome: "refused", code: committed.error.code });
    return Response.json(
      { error: committed.error.message, code: committed.error.code },
      { status: APPLY_STATUS[committed.error.code] ?? 400 },
    );
  }
  sink({ ...record, outcome: "applied", code: null });
  if (parsed.value.turnId !== undefined) await recordTurnOutcome(parsed.value.turnId, "proposal_applied", userId);
  // `detail` is the trip the guard read, before the batch (M52 decision 17).
  // The commands the batch RAN, not the ones posted: a library insert's stops
  // are named only by the commands it expanded into (KI-2026-10-23-a).
  await announceChange(tripId, userId, committed.ran, detail, committed.value.detail);
  // The same `{ detail, history }` every command endpoint answers with, so the
  // board reconciles an approved plan through `applyOutcome` rather than
  // through a second, assistant-shaped path.
  return Response.json(committed.value);
}
