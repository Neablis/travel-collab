// **Who may spend the operator's money on this turn, and on what** — the /ask
// admission pipeline (ADR-043 decision 3, spec §3).
//
// Thirteen steps used to run inline at the top of `handleAskRequest`, and the
// three properties that mattered about them were all properties of their
// ORDER, defended by three comments. They are now a declared array (`ADMISSION`
// below), each comment moved onto the stage it describes, and the order is
// asserted by a test that watches the stages actually run (admission.test.ts).
// Reordering them is a red test rather than a code review someone has to
// notice.
//
// **One verdict, one record.** `evaluateAiGrant` returns either the grant a
// turn holds or the refusal it got, and emits exactly one `ai.grant` line
// naming the actor, the granted (domain, effect) pairs, the tools actually
// offered, the model chosen and — on a refusal — WHICH STAGE refused and why.
// That record is the answer to "what is and isn't allowed": one function to
// read and one log line to query, instead of thirteen steps to trace.
//
// **It lives INSIDE the kernel, and that is the test of whether the ports are
// real** (spec §3b, decided for P4). P3 built it in `src/server/ai` and flagged
// the contradiction rather than resolving it silently: the import wall denies
// all five things it needs. The resolution is the one the requirement forces —
// the service should *"know how to pull in context, evaluate context"*, and
// `ai.grant` is the answer to "what is and isn't allowed", so a pipeline
// outside the wall would put the entire audit surface outside the wall with it
// and leave the one part of the assistant a service extraction cannot take.
// What moving it cost was three port signatures re-spelled in the kernel's own
// vocabulary (`ModelChoice`, `QuotaVerdict`, `isSimulated` below) — which is
// what a port layer is, rather than a workaround for the wall.
//
// **Everything with an effect arrives as a port** (`AdmissionPorts`, bound in
// `server/ai/admissionPorts.ts`). Two of them have to: `guard()` reaches
// next-auth and `getPage` reaches Postgres, and a module that imports either
// cannot be loaded by the unit lane at all — which is why the whole of this
// file's logic was previously reachable only through the integration suite (the old
// handler said so: *"a unit test cannot import this module: `guard()` pulls in
// next-auth"*). The other three are ports for the same reason the two are: a
// stage's job is to decide, and a test that can watch every decision in order
// is the point of the array.
import { z } from "zod";
import type { LanguageModel } from "ai";
import { ASK_FAILED_MESSAGE, ActivityTagDescribed, ProposedInsert, type Page, type TripDetail, type TripRole } from "@tc/contracts";
import { isDemoTripId } from "@/lib/demoTrip";
import {
  BudgetBand,
  DiscoverScope,
  DiscoverSort,
  RatingFloor,
  LengthBand,
  parseLengths,
  parseTags,
  YoursVisibility,
  normalizeCities,
} from "@/lib/playbooks";
import { hasAtLeast } from "@/server/platform/accessPolicy";
import type { AskScope, TurnNow } from "@/server/assistant/context";
import type { AskIntentRecord } from "@/server/assistant/askAnalytics";
import { MAX_ASK_BODY_BYTES, MAX_ASK_MESSAGES, MAX_PROMPT_CHARS } from "@/server/assistant/limits";
import type { AnyAssistantTool, EffectLevel, TurnOrigin } from "./defineTool";
import { PERMITS_EVERYTHING, type EntitlementCeilings, type ResolvedEntitlements } from "./entitlements";
import { capTier, tierFor, type ModelTier, type TaskClass, type TierModels } from "./taskClass";
import { reachableIntents } from "./intents";
import { ENTRY, entryFor, reachable as reachablePersonas, type PersonaId, type TurnCaps } from "./personas";
import { SWITCH_INTENT_TOOL_NAME } from "./tools/intent";
import { SWITCH_PERSONA_TOOL_NAME } from "./tools/switchPersona";
import {
  grantFor,
  grantForPersona,
  minimumRoleFor,
  permitsPropose,
  postureFor,
  surfaceOf,
  toolsFor,
  type AskToolPosture,
  type GrantedEffects,
  type SurfaceKind,
} from "./grants";

// The refusal code for the demo trip. Kebab-case and named after the reason,
// matching `ai-not-entitled` (modelSelection.ts) — a client can branch on it
// without matching prose.
export const DEMO_TRIP_UNSUPPORTED_CODE = "demo-trip-unsupported";

// The refusal code for a playbook day the asker cannot open (M45 D9): never
// existed, private to somebody else, or withdrawn — one answer for all three,
// as the day's page gives.
export const PLAYBOOK_NOT_FOUND_CODE = "playbook-not-found";

// The refusal code for a page scope the server could not resolve to a page on
// THIS trip. Same reasoning as above, and it exists because "that page is not
// on this trip" is a refusal a legitimate client can reach by racing a delete.
export const PAGE_NOT_ON_TRIP_CODE = "page-not-on-trip";

// The refusal code for a turn on a deleted trip. Every command the domain is
// handed for one is refused (`decide`'s `trip-deleted`), so a turn could read
// the trip, call write tools, and end with nothing — at full price. Reachable
// by a tab left open on a trip that was deleted elsewhere, or by a preview's
// "Reset to demo data", which deletes the trip a page is showing.
export const TRIP_DELETED_CODE = "trip-deleted";

// The minimum to get through the door: the role the NARROWEST turn there is
// still requires. A viewer's turn is read-only and always was; whether THIS turn
// also gets a write half is decided by `grantTools` below, from the role the
// guard resolved and the scope the server verified, not from the route.
//
// Every cap at `read` is what "narrowest" means — `grantFor` is a minimum, so
// the surface it is asked about cannot widen the answer.
export const ASK_MINIMUM_ROLE = minimumRoleFor(
  toolsFor(grantFor({ surface: "trip", role: "read", plan: "read", classifier: "read" })),
);

// The minimum an approval needs — the same computation, asked about the widest
// set a proposal can have come from.
export const APPLY_MINIMUM_ROLE = minimumRoleFor(
  toolsFor(grantFor({ surface: "trip", role: "propose", plan: "propose", classifier: "propose" })),
);

// Only the fields this pipeline enforces caps on. The authoritative validation
// is `validateUIMessages` inside `createAgentUIStreamResponse`, which knows the
// full UIMessage part union including tool parts; duplicating it here would be
// a hand-written copy of someone else's schema. What this does is turn the
// three ceilings into a 400 that NAMES the rule broken, before a model is
// selected and before the caller is charged.
const AskUiMessage = z.object({
  id: z.string().min(1),
  role: z.enum(["system", "user", "assistant"]),
  parts: z.array(z.object({ type: z.string() }).passthrough()),
});

/**
 * **Discover's search as the screen sends it to `GET /api/playbooks`**
 * (`searchPlaybooks`' query), so the list the assistant reads is the list on
 * screen: the tab, the sort, every filter and the page (`after`). A field the
 * screen leaves out is the route's own default. The route falls back on a
 * value it does not know, for a shared URL's sake; this refuses one, since a
 * scope is built by the screen and never typed. The lists have no count cap
 * of their own because the screen and its URL have none, and one lower than
 * theirs refused every question on a search the reader could see; the body
 * cap (`MAX_ASK_BODY_BYTES`) is what bounds them.
 */
const DiscoverSearchSchema = z.object({
  cities: z.array(z.string().min(1).max(200)).default([]).transform(normalizeCities),
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)).default([]),
  scope: DiscoverScope.default("everyone"),
  sort: DiscoverSort.default("top"),
  budget: BudgetBand.default("any"),
  lengths: z.array(LengthBand.exclude(["any"])).default([]).transform(parseLengths),
  rating: RatingFloor.default("any"),
  tags: z.array(ActivityTagDescribed).default([]).transform(parseTags),
  visibility: YoursVisibility.default("all"),
  after: z.string().min(1).max(200).nullable().default(null),
});
export type PlaybookDiscoverSearch = z.infer<typeof DiscoverSearchSchema>;

/** A city's or a tag's `?page=N`, from 1. */
const ListPageNumber = z.number().int().min(1).max(100_000);

const AskScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trip") }),
  z.object({ kind: z.literal("day"), dayIndex: z.number().int().min(0) }),
  // Shape only. `pageId` is a CLAIM `resolveSurface` VERIFIES below — this
  // schema says it could be a page id, not that it is one. `uuid()` rather than
  // a bare string because `pages.id` is a uuid column: a malformed id would
  // otherwise reach Postgres as a query it cannot run.
  z.object({ kind: z.literal("page"), pageId: z.string().guid() }),
  // M45. Accepted only at the account door — `resolveSurface` holds each scope
  // to the door it arrived at.
  z.object({ kind: z.literal("account") }),
  // M45 D9, at the same door. A day's id is a claim `resolveSurface`
  // verifies; a search, slug, tag or page number only says which of the
  // page's own lists it shows, so its shape is all that is checked here. A
  // tag is one of the tags with a page.
  z.object({
    kind: z.literal("playbook"),
    page: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("day"), savedDayId: z.string().guid() }),
      z.object({ kind: z.literal("discover"), search: DiscoverSearchSchema }),
      z.object({ kind: z.literal("city"), slug: z.string().min(1).max(200), page: ListPageNumber }),
      z.object({
        kind: z.literal("tag"),
        tag: ActivityTagDescribed,
        city: z.string().min(1).max(200).nullable(),
        page: ListPageNumber,
      }),
    ]),
  }),
]);

export const AskRequest = z.object({
  messages: z
    .array(AskUiMessage)
    .min(1, "messages must not be empty")
    .max(MAX_ASK_MESSAGES, `a thread may hold at most ${MAX_ASK_MESSAGES} messages`),
  scope: AskScopeSchema,
  // The asker's IANA zone, as their device reads it. A day with no zone of its
  // own is read on it (ADR-080 decision 1, `turnNowOf`); a zone this runtime
  // does not know is passed over there, so it is only bounded here.
  timeZone: z.string().min(1).max(64).optional(),
  // A card the asker has not decided, sent back as the turn's draft (M68
  // decision 3, ADR-095). `commands` stay untyped here: each is parsed and dry-run
  // by `applyDraft`, which drops a stale, malformed or over-cap draft with a note,
  // where a schema failure would be a 400 that costs the person their follow-up.
  draft: z
    .object({
      commands: z.array(z.unknown()),
      inserts: z.array(ProposedInsert).optional(),
    })
    .optional(),
});

export type AskUiMessage = z.infer<typeof AskUiMessage>;

/** The waiting card the client sent as the turn's draft: its shape checked, its commands not (`applyDraft` parses and dry-runs them). */
export type RawDraft = NonNullable<z.infer<typeof AskRequest>["draft"]>;

/** Every text part of a message, concatenated — what the cap is measured against. */
export function textOf(message: AskUiMessage): string {
  return message.parts
    .filter((part) => part.type === "text" && typeof (part as { text?: unknown }).text === "string")
    .map((part) => (part as unknown as { text: string }).text)
    .join("");
}

/**
 * The messages the classifier is shown besides the latest one, oldest first.
 *
 * Two, which in a normal thread is the previous question and the answer to
 * it — enough for "Yes go ahead" to resolve to what was offered. They are
 * truncated by `askIntentPrompt`, not here: how much of a message a model
 * needs is that module's decision, and this one's job is only to say which
 * messages.
 */
function recentContext(messages: readonly AskUiMessage[]): { role: "user" | "assistant"; text: string }[] {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  return messages
    .slice(0, Math.max(lastUserIndex, 0))
    .filter((message) => message.role !== "system")
    .slice(-2)
    .map((message) => ({ role: message.role as "user" | "assistant", text: textOf(message) }))
    .filter((message) => message.text.trim().length > 0);
}

export function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

// ---------------------------------------------------------------------------
// The body ritual, read once and shared (F-F03)
// ---------------------------------------------------------------------------

/** A body read that failed, as the sentence the 400 has to name. */
type BodyProblem = { ok: false; error: string };

/**
 * The raw body, capped on BYTES before it is parsed.
 *
 * A 10 MB thread must be refused without ever being deserialized, and
 * `request.json()` would deserialize it first. `Blob` counts bytes, not UTF-16
 * code units, which is what a limit named in KB has to mean.
 *
 * Shared by both halves of /ask, which is the whole of F-F03: the ask handler
 * and the apply handler each carried this verbatim, and a cap enforced in two
 * places is a cap that will eventually be enforced in one.
 */
export async function capRawBody(request: Request): Promise<{ ok: true; raw: string } | BodyProblem> {
  const raw = await request.text().catch(() => null);
  if (raw === null) return { ok: false, error: "could not read the request body" };
  if (new Blob([raw]).size > MAX_ASK_BODY_BYTES) {
    return { ok: false, error: `the request body must be ${MAX_ASK_BODY_BYTES} bytes or fewer` };
  }
  return { ok: true, raw };
}

/**
 * JSON, then the schema — and the 400 NAMES the rule broken.
 *
 * The caps are the rejections a legitimate caller can hit by accident (a
 * pasted document, a long thread), so the response says which rule broke
 * rather than returning a generic envelope.
 */
export function parseRequest<Schema extends z.ZodTypeAny>(
  raw: string,
  schema: Schema,
): { ok: true; value: z.infer<Schema> } | BodyProblem {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed request" };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "malformed request" };
  return { ok: true, value: parsed.data as z.infer<Schema> };
}

// ---------------------------------------------------------------------------
// The pipeline's vocabulary
// ---------------------------------------------------------------------------

/**
 * Every stage that can refuse, and the value `AiRefusal.stage` carries.
 *
 * **`grantTools` is the NINTH stage, not an epilogue** (spec §3b, landed in
 * P4). P3 left it outside `ADMISSION` while still requiring every refusal to
 * name a stage, which made it the one refusal whose name was not in the array
 * the order test reads. It refuses — the `minimumRoleFor` backstop 403 — and a
 * step that can refuse is a stage. It runs LAST because the caps it resolves
 * are `min(surface, role, plan, classifier)` and `classifier` comes from
 * `classifyTask`, the last of the other eight.
 */
export type AdmissionStageName =
  | "refuseDemoTrip"
  | "identifyActor"
  | "capRawBody"
  | "parseRequest"
  | "resolveSurface"
  | "selectModel"
  | "admitQuota"
  | "classifyTask"
  | "grantTools";

/**
 * A refusal, as both a machine fact and the Response that goes out.
 *
 * `code` is null for the plain 400s, which have never carried one; the three
 * that do (`demo-trip-unsupported`, `page-not-on-trip`, `ai-not-entitled`) keep
 * the exact strings a deployed client already branches on.
 */
export interface AiRefusal {
  stage: AdmissionStageName;
  code: string | null;
  /** Why, in the words the caller is given. */
  reason: string;
  response: Response;
}

/**
 * What one admitted turn holds.
 *
 * Spec §3 calls this `AiGrant` and so does this file, and it is now the only
 * `AiGrant` there is: P3 found `grants.ts` had taken the name for the
 * (domain → effect) map, which is this type's `grants` field, and P4 renamed
 * that map `GrantedEffects`. The verdict kept the name because it is what the
 * `ai.grant` audit record is a record *of*.
 */
/** What the turn holds from the step after it switches to a persona. */
export interface PersonaServing {
  tools: readonly AnyAssistantTool[];
  /** The (domain, effect) pairs the switched turn holds, as `AiGrant.grants` is for the entry's. */
  grants: GrantedEffects;
  /** Whether the class filter took a tool from this persona's set, as `AiGrant.classWithheld` is for the entry's. */
  classWithheld: boolean;
  tier: ModelTier;
  model: LanguageModel;
  /** The set once the model escalates inside this persona; null unless the turn is `withheld`. */
  escalation: { tools: readonly AnyAssistantTool[]; grants: GrantedEffects; tier: ModelTier; model: LanguageModel } | null;
}

export interface AiGrant {
  /** Null on an account turn (M45), which is about no one trip. */
  tripId: string | null;
  userId: string;
  /** The guard's trip, or null on an account turn. */
  detail: TripDetail | null;
  /** What the user is looking at — `scope.kind`, or which playbook page (`surfaceOf`), VERIFIED, never claimed. */
  surface: SurfaceKind;
  /** The persona the turn enters at: where `ENTRY` puts this surface (M57, ADR-085). */
  persona: PersonaId;
  /** The caps a persona edge's guard is read against: the three that are not the page's. */
  turnCaps: TurnCaps;
  scope: AskScope;
  /** The page row `resolveSurface` verified, or null on any other surface. */
  page: Page | null;
  /** Where the trip is as the turn starts, or null on a turn about no trip or with no clock handed in. */
  now: TurnNow | null;
  /** The (domain, maxEffect) pairs this turn holds. */
  grants: GrantedEffects;
  /** The definitions actually offered — a measurement, not a manifest. */
  tools: readonly AnyAssistantTool[];
  /** What the instruction may honestly claim about this turn (grants.ts). */
  posture: AskToolPosture;
  /**
   * **The intents this turn may pivot between, each with what it holds**
   * (ADR-058) — null on a turn that cannot `switch_intent` (every board turn,
   * which pivots through `escalation` below instead, and a page turn with only
   * one reachable intent).
   *
   * Resolved here for the reason `escalation` is: every set in it is
   * `toolsFor` over THIS turn's grant, narrowed by a class, and every one is
   * inside the `minimumRoleFor` check below — so a pivot can only ever choose
   * among sets this pipeline already admitted.
   */
  intents: {
    reachable: readonly TaskClass[];
    byIntent: Partial<Record<TaskClass, { tools: readonly AnyAssistantTool[]; tier: ModelTier; model: LanguageModel }>>;
  } | null;
  /**
   * **What a `switch_persona` buys, per persona the turn can reach** (M57),
   * empty on a turn with no such edge. Resolved here for the reason `intents`
   * and `escalation` are: each is `toolsFor` over this turn's caps, so a switch
   * can only choose among sets this pipeline admitted and the `minimumRoleFor`
   * check below saw.
   */
  switches: Partial<Record<PersonaId, PersonaServing>>;
  /**
   * **What a successful escalation unlocks** — null on every turn that cannot
   * escalate (M9 design §1b).
   *
   * Resolved HERE rather than in the handler, and that is the whole reason it
   * is a field. The escalated set is `toolsFor` asked the same question with
   * the classifier's cap lifted, and the escalated tier is `capTier` applied to
   * the escalated class — both of which are this pipeline's arithmetic, both of
   * which are checked against `minimumRoleFor` before the turn is admitted. A
   * handler that computed them mid-stream would be a second grant nobody
   * audited, reached after the `ai.grant` line was already written.
   *
   * Non-null exactly when `posture === "withheld"`, because that is the only
   * posture the escalation tool is offered in — which is a tag on the tool
   * (`postures`) rather than a condition restated here.
   */
  escalation: {
    /** The set the next step holds once the model escalates. */
    tools: readonly AnyAssistantTool[];
    /**
     * The (domain, effect) pairs the escalated turn holds.
     *
     * Carried rather than assumed, because the handler reads it to decide
     * whether a proposal is even possible — and `grant.grants` says `read` on a
     * withheld turn, which is the truth about the turn as ADMITTED and a lie
     * about the turn after it escalates.
     */
    grants: GrantedEffects;
    /** The slot that answers the escalated steps. */
    tier: ModelTier;
    model: LanguageModel;
  } | null;
  /**
   * **Whether the task-class filter removed a tool the grant would otherwise
   * have offered** — measured by comparing the two sets, never inferred from
   * the class.
   *
   * It exists because `posture` cannot express a PARTIAL write set. `propose`
   * tells the model to emit every change the request needs; `withheld` tells it
   * there is no change tool at all. A `plan` turn is neither: it can propose
   * most things and has no `SetTripName`. Handed `propose` alone, a model asked
   * to *"plan six days in Tokyo and call it Spring Trip"* has no tool for the
   * rename and no instruction to mention that — so it drops it silently, which
   * is the dead end `ACCESS_LINE`'s own comment says is not priced in.
   */
  classWithheld: boolean;
  /** The model the turn's TIER resolved to — see `tier`. */
  model: LanguageModel;
  classifierModel: LanguageModel;
  modelId: string;
  simulated: boolean;
  /**
   * The model slot this turn ran on: `tierFor(taskClass)`, capped by whatever
   * the account's plan permits (spec §7e — task class proposes, entitlement
   * caps). Recorded on the `ai.grant` line so "which model answered, and why
   * that one" is one record rather than a re-derivation.
   */
  tier: ModelTier;
  /**
   * What the account may do and what it was sold, resolved once at
   * `selectModel` and carried rather than re-queried. M20 requires this be
   * resolved per request from the database — *"a downgrade must bite before a
   * token refreshes"* — so asking twice in one turn would be two answers to one
   * question. `admitQuota` reads `ceilings` from here, and the handler reads
   * `planVersionRef` for the ledger.
   */
  entitlements: ResolvedEntitlements;
  /**
   * The classifier's whole record, which the per-ask analytics record carries
   * so a misclassification is diagnosable after the fact. Null when the turn
   * was not classified at all — a viewer's. A page turn IS classified since
   * ADR-058, between `compose` and `question`.
   */
  classification: AskIntentRecord | null;
  /**
   * **What this turn is FOR**, and therefore which tier answers it (spec §5).
   *
   * Never null, which is the change P5 made: `question | write | null` became a
   * total answer, because every turn has a purpose even when no model was asked
   * what it was. A page turn is `compose` or `question`, as its own
   * classifier read it (ADR-058), and never outside the intents its grant can
   * reach; an unclassified non-page turn is a viewer's, which has no write
   * half to withhold and is therefore a `question`.
   *
   * `classification` beside it still says whether a model was asked, and what
   * it answered.
   */
  taskClass: TaskClass;
  messages: AskUiMessage[];
  /** The waiting card the asker sent as this turn's draft (M68 decision 3), still unchecked: `applyDraft` is what validates it. Null when none. */
  draft: RawDraft | null;
  /** The latest user message, verbatim — what the caps were measured against. */
  question: string;
  turn: "opening" | "follow-up";
  /**
   * What `admitQuota` reserved against the step ceilings (KI-94), for
   * `settleAiSteps` to reconcile once the turn ends. `null` only when the
   * quota port itself never returned one — unreachable for an admitted turn,
   * since `admitQuota` runs before `grantTools` on every path, but a stage's
   * answer is still read through `required`-style optionality rather than
   * assumed, the same caution `AdmissionDraft`'s own fields take.
   */
  stepReservation: StepReservationHandle | null;
}

export type AiAdmission<Grant extends AiGrant = AiGrant> = { ok: true; grant: Grant } | { ok: false; refusal: AiRefusal };

/** What a trip's door is granted: a turn about the trip the guard read. */
export type TripAiGrant = AiGrant & { tripId: string; detail: TripDetail };

/**
 * Everything a stage does that is not a decision.
 *
 * Each is the whole of one stage's reach, for the same reason a tool's `needs`
 * is the whole of its reach (ADR-043 decision 1): a stage that could get at
 * anything else would make the audit record below a claim rather than a
 * measurement. `admissionPorts.ts` binds them to the real edges.
 */
export interface AdmissionPorts {
  /**
   * `guard()` — the session, the membership check and the trip detail. With
   * no trip (an account turn, M45) it is the session alone, and `detail` is
   * null: there is no one trip to check a membership against.
   */
  identifyActor(
    tripId: string | null,
    minimum: TripRole,
  ): Promise<{ error: Response } | { userId: string; detail: TripDetail | null }>;
  /** The page store, keyed by id ALONE — see `resolveSurface`. */
  loadPage(pageId: string): Promise<Page | null>;
  /**
   * A playbook day's day count as `readerId` may read it, or null for a day
   * they cannot open — `readableSavedDay`'s rule, the day page's own.
   */
  playbookDayCount(savedDayId: string, readerId: string): Promise<number | null>;
  /** `selectAiModel()` — the entitlement check and the `ai-live` kill switch. */
  selectModel(userId: string): Promise<ModelChoice>;
  /**
   * `consumeQuota(aiQuotas())` for requests, then `reserveAiSteps(aiStepQuotas())`
   * for the round-trip budget (KI-94) — SPLIT rather than one combined call,
   * because the two settle differently: the request charge is final the
   * moment it is made, the step charge is a reservation `settleAiSteps`
   * reconciles at the end of the turn. Refused if either layer refuses.
   *
   * **`ceilings` is what closes spec §3b's fourth gap.** `selectModel` runs
   * before this stage because an incident forced it, but until P5 `admitQuota`
   * read nothing `selectModel` produced — so the data dependency that makes
   * every other pair's order structural did not exist for this one, and the
   * ordering was held by two test assertions and nothing else. Passing the
   * resolved ceilings makes it structural: this stage cannot run before the one
   * that resolves its argument.
   *
   * Per M20 link 5, the bucket `name` must NOT vary with these numbers — a
   * tier-suffixed bucket would zero an account's usage on upgrade and let
   * anyone farm free calls by toggling. Only the numbers move; `quota.ts`
   * enforces it and a property test pins it.
   *
   * `budget` is `AdmissionInput.stepBudget`, passed straight through to
   * `reserveAiSteps` — see that field's own comment.
   */
  admitQuota(userId: string, ceilings: EntitlementCeilings, budget: number | undefined): Promise<QuotaVerdict>;
  /**
   * Is this model id the simulated one? `simulatedModel.ts` owns that identity
   * and is the far side of the wall, so the kernel asks rather than compares
   * against a copied constant — the copy is how the badge and the model drift
   * apart. Only the injected-model branch of `selectModel` needs it; the real
   * path is answered by `ModelChoice.outcome`.
   */
  isSimulated(modelId: string): boolean;
  /**
   * `classifyAskIntent()`, on the classifier model.
   *
   * `context` is structurally askIntent.ts's `AskIntentContextMessage`, spelled
   * inline for the same reason `taskClass` is: that module reaches a provider
   * and is not on the kernel's allowlist. The adapter's assignment is what
   * checks the two still agree.
   */
  classify(
    model: LanguageModel,
    question: string,
    context: readonly { role: "user" | "assistant"; text: string }[],
    signal?: AbortSignal,
    /** Which intents to choose between — the board's three, a page's two (ADR-058), or the account's one (M45). */
    surface?: "board" | "page" | "account" | "playbook",
  ): Promise<AskIntentRecord>;
  /** Where the one `ai.grant` record goes. */
  audit(record: AiGrantRecord): void;
}

/**
 * What `selectModel` answers — the kernel's spelling of `ModelSelection`
 * (modelSelection.ts), which lives behind the import wall because it reaches
 * the gateway and the kill-switch flag.
 *
 * The one difference is `denied`: it carries its own Response instead of a
 * reason this file renders. `deniedResponse` exists *"so /ask's two halves
 * render the same refusal rather than each inventing its own shape"*, and a
 * kernel that rebuilt that 403 from a copied code string would be the second
 * shape it was written to prevent.
 */
export type ModelChoice =
  | {
      outcome: "live";
      /**
       * Every tier's model, resolved. The kernel names a SLOT — `cheap`, `mid`,
       * `strong` — and never a model id; which id fills a slot is configuration
       * on the far side of this port (spec §5b).
       */
      models: TierModels;
      classifierModel: LanguageModel;
      entitlements: ResolvedEntitlements;
    }
  | {
      outcome: "simulated";
      models: TierModels;
      classifierModel: LanguageModel;
      entitlements: ResolvedEntitlements;
    }
  | { outcome: "denied"; reason: string; code: string; response: Response };

/**
 * A quota policy, restated as data rather than imported — used only inside
 * `StepReservationHandle` below. See that type's comment for why this file
 * re-spells `@/server/entitlements/quota`'s shapes instead of importing them.
 */
interface QuotaPolicyHandle {
  readonly name: string;
  readonly windowMs: number;
  readonly perUser: number;
  readonly global: number;
}

/**
 * What `admitQuota` reserved against the step ceilings (KI-94) — the kernel's
 * own spelling of `quota.ts`'s `StepReservation`, for the same reason
 * `QuotaVerdict` below re-spells `QuotaDecision`: the kernel imports no type
 * from `@/server/entitlements/quota` (ADR-043 import wall). `settleAiSteps`, outside the
 * wall, accepts this value as its own type — the compiler compares shape, not
 * name, and `handleAskRequest.ts`'s call site is what actually checks the two
 * stay in step.
 */
export interface StepReservationHandle {
  readonly policies: readonly QuotaPolicyHandle[];
  readonly userId: string;
  readonly reserved: number;
  readonly windowStarts: ReadonlyMap<string, Date>;
}

/**
 * What `admitQuota` answers — `QuotaDecision` (quota.ts, which reaches
 * Postgres) with its refusal already rendered, for `ModelChoice`'s reason:
 * `quotaRefusal` owns the 429/503 split and the `Retry-After` header, and
 * neither belongs in two places.
 *
 * **`reservation` is what `reserveAiSteps` charged the step ceilings, carried
 * through to `settleAiSteps` at the end of the turn (KI-94), and it is
 * REQUIRED.** It used to be optional, purely to avoid editing one line in a
 * test stub — but a port that forgets the field still type-checked, silently
 * returned `undefined` (read downstream as `null`), and every turn was then
 * permanently charged with no refund and no error (final review finding,
 * P1). Required forces every implementation, including a test's, to say
 * explicitly whether it has a reservation to hand back.
 */
export type QuotaVerdict =
  | { allowed: true; reservation: StepReservationHandle | null }
  | { allowed: false; reason: string; response: Response };

export interface AdmissionInput {
  request: Request;
  /**
   * The trip in the URL, or null at the account door (M45), where a turn is
   * about every trip the asker travelled on. Null is not a missing value: it
   * is the one fact that tells each stage which door this is.
   */
  tripId: string | null;
  /**
   * Test seam: an injected model is used as-is and the flag is never
   * consulted. `simulated` is still derived from its IDENTITY — see
   * `selectModel`.
   */
  model?: LanguageModel;
  /**
   * The caller's real per-request step budget, handed to `admitQuota` so
   * `reserveAiSteps` (quota.ts) can reserve that instead of the defensive
   * `AI_MAX_STEPS_PER_REQUEST` bound (final review finding, P4 ruling).
   * `undefined` when the caller does not know its own budget — `quota.ts`
   * supplies the defensive default in that case, so the kernel never needs to
   * know what that default even is, only that it exists.
   */
  stepBudget?: number;
  /**
   * Where the turn was asked, as the SERVER knows it, never a body field: the
   * chat route says `chat` for an `@assistant` (M52 decision 18). Omitted is
   * the Ask door.
   */
  origin?: TurnOrigin;
  /**
   * Where the trip is now (`turnNowOf`), read off the trip the guard loaded.
   * The clock and the trip's globals are the edge's, so this arrives as a
   * function rather than a value, handed the zone the asker's client sent.
   * Omitted, no phase is known, and a tool offered only in one
   * (`find_places_near_now`) is not offered.
   */
  now?: (detail: TripDetail, deviceZone: string | null) => TurnNow;
  ports: AdmissionPorts;
}

/**
 * What the stages fill in, in ADMISSION order.
 *
 * Every field a later stage reads is written by an earlier one, and `required`
 * below turns "a stage was removed and its consumer was not" into a loud throw
 * at the point of use rather than an `undefined` that travels. It is the same
 * choice `registry.ts` makes for a missing collector, for the same reason: a
 * wiring mistake must be a test failure, not a turn that fails several steps
 * in on the operator's key.
 */
interface AdmissionDraft {
  readonly input: AdmissionInput;
  actor?: { userId: string; detail: TripDetail | null; canWrite: boolean };
  raw?: string;
  parsed?: {
    messages: AskUiMessage[];
    scope: AskScope;
    question: string;
    turn: "opening" | "follow-up";
    /** The zone the asker's client sent, or null. */
    timeZone: string | null;
    /** The waiting card the client sent as this turn's draft, or null. Unvalidated beyond its shape: see `applyDraft`. */
    draft: RawDraft | null;
  };
  /**
   * Present once `resolveSurface` has run: the page row (null on every
   * non-page surface), and which surface the verified scope is.
   */
  surface?: { page: Page | null; kind: SurfaceKind };
  selected?: {
    /** Every tier's model. Which one answers is not known until `grantTools`. */
    models: TierModels;
    classifierModel: LanguageModel;
    simulated: boolean;
    entitlements: ResolvedEntitlements;
  };
  /** Present once `classifyTask` has run: null when there was nothing to classify. */
  classified?: { classification: AskIntentRecord | null };
  /** Present once `admitQuota` has run: what it reserved against the step ceilings (KI-94). */
  stepReservation?: StepReservationHandle | null;
  /** What `grantTools`, the last stage, resolved — the value the pipeline returns. */
  granted?: AiGrant;
}

/**
 * Whether the class filter took away a tool the turn still needs.
 *
 * A tool tagged for `plan` alone (`schedule_day`) is not one: it exists to
 * replace timing by hand, and the narrower turn still holds the tool that
 * does that (`AddActivity`). Counting it told every edit turn "some change
 * tools are not available" (M68 part 9). Compared by membership, not length,
 * so the exception stays the named list below.
 */
export function withheldByClass(offerable: readonly AnyAssistantTool[], held: readonly AnyAssistantTool[]): boolean {
  return offerable.some((tool) => !held.includes(tool) && !PLAN_ONLY_TOOLS.has(tool.name));
}

/**
 * The tools tagged for `plan` alone that a narrower turn does without. A name
 * is added on purpose, for a tool whose counterpart the narrower turn keeps; a
 * test fails when a tool is tagged plan-only and not listed.
 */
export const PLAN_ONLY_TOOLS: ReadonlySet<string> = new Set(["schedule_day"]);

/**
 * A stage's answer, or a throw naming the stage that should have filled it in.
 *
 * The tripwire for reading the draft out of order: an `undefined` allowed
 * through here would fail somewhere downstream, with the one useful fact —
 * which stage never ran — no longer available.
 */
function required<T>(value: T | undefined, stage: AdmissionStageName): T {
  if (value === undefined) {
    throw new Error(`the admission pipeline read a stage's answer without running ${stage}`);
  }
  return value;
}

/** A stage: a name, and a step that either refuses or lets the turn through. */
interface AdmissionStage {
  readonly name: AdmissionStageName;
  run(draft: AdmissionDraft): Promise<AiRefusal | null>;
}

/** A refusal, carrying the stage that issued it — which is what the audit record names. */
function refuse(
  stage: AdmissionStageName,
  reason: string,
  response: Response,
  code: string | null = null,
): AiRefusal {
  return { stage, code, reason, response };
}

// ---------------------------------------------------------------------------
// The stages, in the order they run
// ---------------------------------------------------------------------------

// The demo trip is refused, and it is refused FIRST — before the guard,
// before model selection, before the quota.
//
// `requireTripAccess` answers `isDemoTripId` as a **viewer with no session**
// (ADR-031), which is what makes /demo public. Combined with this endpoint's
// (correct) `viewer` minimum, that would have made /ask an internet-facing,
// unauthenticated LLM proxy on the operator's key the moment `ai-live` is
// switched on — up to 30 attacker-authored turns an hour, all of them
// sharing the single `demo-visitor` quota bucket, so one visitor exhausting
// it denies every other visitor. It would also have put a Postgres write
// (the quota counter) on a path `demoTrip.ts` deliberately keeps free of the
// database, which is an architecture regression rather than a missing
// feature.
//
// Refusing here rather than inside `guard()` keeps the rule where its
// reasoning is, and keeps `requireTripAccess` answering the demo the same
// way for every other route. `docs/known-issues/` (KI-79) records what
// would have to be decided to open it up.
const refuseDemoTrip: AdmissionStage = {
  name: "refuseDemoTrip",
  run: async (draft) => {
    if (draft.input.tripId === null || !isDemoTripId(draft.input.tripId)) return null;
    const reason = "The assistant isn't available on the demo trip.";
    return refuse(
      "refuseDemoTrip",
      reason,
      Response.json({ error: reason, code: DEMO_TRIP_UNSUPPORTED_CODE }, { status: 403 }),
      DEMO_TRIP_UNSUPPORTED_CODE,
    );
  },
};

// The guard's answer: who is asking, what they may already see, and the trip
// detail it fetched to decide (which every later stage reuses rather than
// re-reading).
//
// **Write tools are offered only when the turn's guard resolved editor.**
//
// Asked through the AccessPolicy seam (`hasAtLeast`), which is the one place
// that knows a viewer ranks below an editor (AGENTS.md invariant 6c) — not a
// second rank table here. `guard()` has already resolved the effective members,
// so `canWrite` is a read of what it decided, not a second access check.
//
// `accessPolicy` is imported rather than injected because it is pure — it is on
// the assistant kernel's own import allowlist for exactly that reason. The
// guard is a port; the rank comparison it hands back is not.
const identifyActor: AdmissionStage = {
  name: "identifyActor",
  run: async (draft) => {
    const g = await draft.input.ports.identifyActor(draft.input.tripId, ASK_MINIMUM_ROLE);
    if ("error" in g) {
      return refuse("identifyActor", "the guard refused this actor", g.error);
    }
    // **Before model selection, the quota and the classifier**: the guard
    // serves a deleted trip (it is 200 everywhere, so the page can offer a
    // restore), and a turn admitted on one paid for a classifier call and
    // every agent step only for the domain to refuse each write at the end
    // (2026-10-10: three turns, ~$0.15, nothing changed). Here it costs nothing.
    if (g.detail?.status === "deleted") {
      const reason = "This trip has been deleted, so the assistant can't work on it. Restore it to keep planning.";
      return refuse(
        "identifyActor",
        reason,
        Response.json({ error: reason, code: TRIP_DELETED_CODE }, { status: 409 }),
        TRIP_DELETED_CODE,
      );
    }
    draft.actor = {
      userId: g.userId,
      detail: g.detail,
      // An account turn writes nothing anywhere: it is about no trip a role
      // could be held on.
      canWrite: g.detail !== null && hasAtLeast(g.userId, g.detail.members, "editor"),
    };
    return null;
  },
};

// Measured on the RAW body, before parsing — see `capRawBody`. A malformed or
// oversized request must not cost the caller their allowance, which is why this
// runs four stages before `admitQuota`.
const capRawBodyStage: AdmissionStage = {
  name: "capRawBody",
  run: async (draft) => {
    const read = await capRawBody(draft.input.request);
    if (!read.ok) return refuse("capRawBody", read.error, badRequest(read.error));
    draft.raw = read.raw;
    return null;
  },
};

// JSON, the request shape, the prompt cap and the turn kind — every rejection
// here is a 400 that names the rule broken, and every one of them costs the
// caller nothing. That is the second of the three recorded orderings: a
// malformed request must not cost the caller their allowance.
const parseRequestStage: AdmissionStage = {
  name: "parseRequest",
  run: async (draft) => {
    const parsed = parseRequest(required(draft.raw, "capRawBody"), AskRequest);
    if (!parsed.ok) return refuse("parseRequest", parsed.error, badRequest(parsed.error));
    const { messages, scope, timeZone = null, draft: sentDraft = null } = parsed.value;

    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUser) {
      const reason = "the thread must end with a question from the user";
      return refuse("parseRequest", reason, badRequest(reason));
    }
    const question = textOf(lastUser);
    if (question.length > MAX_PROMPT_CHARS) {
      const reason = `your message must be ${MAX_PROMPT_CHARS} characters or fewer`;
      return refuse("parseRequest", reason, badRequest(reason));
    }
    // A thread of length 1 is just this question — nothing has been answered
    // yet. Any longer thread already holds at least one prior turn, so this
    // question is a follow-up: it reads back over answers already given, and
    // (Design note in askAnalytics.ts) its tool-call shape is genuinely
    // different from an opening question's.
    const turn: "opening" | "follow-up" = messages.length > 1 ? "follow-up" : "opening";
    draft.parsed = { messages, scope, question, turn, timeZone, draft: sentDraft };
    return null;
  },
};

// **The page scope is VERIFIED here, and this is the load-bearing rule of the
// one-door design (ADR-033 Decision 2).**
//
// `scope` comes off the request body, so `pageId` is something the client
// says. Three facts have to hold before a page tool is offered, and all three
// are established server-side: the page EXISTS, it belongs to THIS trip — the
// tripId in the URL, which `guard()` has already checked this actor against —
// and the actor may EDIT it, which for a Notebook page is `editor` (the pages
// CRUD routes pass the same minimum). Trusting the field instead would be the
// same class of mistake as trusting a `tripId` parameter on a read tool, which
// ADR-022 §3 already forbids.
//
// A claim that does not resolve is REFUSED, and never widened: falling back
// to the trip-wide set would answer a page request with a planning turn,
// which is the widest tool set in the app. "If the surface cannot be resolved
// server-side, the narrowest tool set applies, not the widest."
//
// Missing and not-on-this-trip share one 404 deliberately. `getPage` is keyed
// by id alone, so answering them differently would confirm the existence of a
// page on a trip this actor cannot see.
//
// It runs BEFORE model selection and before the quota, so a bad page id costs
// the caller nothing — the same ordering the demo refusal and the caps above
// have, for the same reason. That is the third recorded ordering, and the one
// this stage's position in ADMISSION exists to hold.
const resolveSurface: AdmissionStage = {
  name: "resolveSurface",
  run: async (draft) => {
    const { scope } = required(draft.parsed, "parseRequest");
    const { detail, canWrite } = required(draft.actor, "identifyActor");

    // **Each scope at its own door** (M45). An account scope at a trip's door
    // would answer across trips from a URL that names one; a trip scope at the
    // account door names no trip the guard read. Both are a client bug, and
    // both cost nothing: this runs before model selection.
    const beyondTrip = scope.kind === "account" || scope.kind === "playbook";
    if (beyondTrip !== (draft.input.tripId === null)) {
      const reason = beyondTrip
        ? `${scope.kind === "account" ? "an account" : "a playbook page's"} question is asked at /api/ask, not at a trip's`
        : "a question about one trip is asked at that trip's /ask";
      return refuse("resolveSurface", reason, badRequest(reason));
    }
    // A playbook day's id is resolved as the asker reads it, before anything
    // is spent: a day they cannot open is the day page's own 404, and it says
    // whether the page shows one day or a playbook of several.
    if (scope.kind === "playbook" && scope.page.kind === "day") {
      const { userId } = required(draft.actor, "identifyActor");
      const dayCount = await draft.input.ports.playbookDayCount(scope.page.savedDayId, userId);
      if (dayCount === null) {
        const reason = "That playbook isn't one you can open.";
        return refuse(
          "resolveSurface",
          reason,
          Response.json({ error: reason, code: PLAYBOOK_NOT_FOUND_CODE }, { status: 404 }),
          PLAYBOOK_NOT_FOUND_CODE,
        );
      }
      draft.surface = { page: null, kind: surfaceOf(scope, dayCount) };
      return null;
    }
    if (detail === null) {
      draft.surface = { page: null, kind: surfaceOf(scope) };
      return null;
    }

    // A scope pointing past the end of the trip is a client bug, not a
    // question: answering it "about the whole trip" would silently widen a
    // narrowing the caller asked for.
    if (scope.kind === "day" && !detail.days[scope.dayIndex]) {
      const reason = `this trip has ${detail.days.length} days, so day ${scope.dayIndex + 1} is out of range`;
      return refuse("resolveSurface", reason, badRequest(reason));
    }

    if (scope.kind !== "page") {
      draft.surface = { page: null, kind: surfaceOf(scope) };
      return null;
    }

    const found = await draft.input.ports.loadPage(scope.pageId);
    if (found === null || found.tripId !== draft.input.tripId) {
      const reason = "That page is not on this trip.";
      return refuse(
        "resolveSurface",
        reason,
        Response.json({ error: reason, code: PAGE_NOT_ON_TRIP_CODE }, { status: 404 }),
        PAGE_NOT_ON_TRIP_CODE,
      );
    }
    if (!canWrite) {
      return refuse(
        "resolveSurface",
        "a viewer may read this page but not edit it",
        Response.json({ error: "forbidden" }, { status: 403 }),
      );
    }
    draft.surface = { page: found, kind: "page" };
    return null;
  },
};

// Injected model => that exact model, flag never consulted; `simulated` is
// derived from its IDENTITY, not from whether one was injected — so a test
// that injects `simulatedModel()` to exercise the switched-off path is still
// reported, and badged, as simulated.
//
// An injected model classifies as well as answers: one seam, so a test can
// never end up exercising a classifier the turn itself did not use.
//
// **This runs BEFORE `admitQuota`, and it has to.** Charging before selection
// meant a missing ANTHROPIC_API_KEY (the 503 below) burned the caller's whole
// hourly and daily allowance on retries against an outage that produced zero
// provider calls — the incident outlived its own fix by a day. Spec §7d records
// that M20's per-tier ceilings need the same order for their own reason:
// resolving entitlements has to happen before the ceilings are known, and the
// ceilings are what admission needs. The order the incident forced is the order
// the tier requirement needs, so nothing in this sequence moves.
const selectModel: AdmissionStage = {
  name: "selectModel",
  run: async (draft) => {
    const injected = draft.input.model;
    if (injected) {
      draft.selected = {
        // One model in every slot. The seam exists so a test can pin what the
        // agent is handed; a test that had to know the tier map to do that
        // would be testing the configuration rather than the handler.
        models: { cheap: injected, mid: injected, strong: injected },
        classifierModel: injected,
        simulated: draft.input.ports.isSimulated(modelIdOf(injected)),
        entitlements: PERMITS_EVERYTHING,
      };
      return null;
    }
    const { userId } = required(draft.actor, "identifyActor");
    let outcome: ModelChoice;
    try {
      outcome = await draft.input.ports.selectModel(userId);
    } catch (err) {
      // **The detail is logged, not sent** (2026-09-24, the rule
      // `ASK_FAILED_MESSAGE` states). `reason` carries the thrown message —
      // a missing gateway key, a provider's own words — onto this refusal's
      // `ai.grant` line (`refusedRecord`), which is where it is diagnosed. The
      // 503 body gets the same fixed sentence `handleAskRequest` sends when
      // the model itself fails, so "no model answered" reads one way to a user.
      const reason = `model selection failed: ${errorMessage(err)}`;
      return refuse(
        "selectModel",
        reason,
        Response.json({ error: ASK_FAILED_MESSAGE, simulated: false }, { status: 503 }),
      );
    }
    if (outcome.outcome === "denied") {
      return refuse("selectModel", outcome.reason, outcome.response, outcome.code);
    }
    draft.selected = {
      models: outcome.models,
      classifierModel: outcome.classifierModel,
      simulated: outcome.outcome === "simulated",
      entitlements: outcome.entitlements,
    };
    return null;
  },
};

// **Charged after validation and after model selection**, and that ordering is
// a recorded incident, not a preference — see `selectModel` above for the
// incident and spec §7d for why M20 needs the same order. A malformed request
// must not cost the caller their allowance either. Nothing between selection
// and here reads the counters, so the placement is order-safe. It applies in
// simulated mode too: the limiter's job is to bound requests, not to guess
// which ones reached a provider.
//
// **Two layers, both charged here (KI-67).** `aiQuotas` bounds how many times
// an actor may ask; `aiStepQuotas` bounds what asking COSTS, in model
// round-trips. KI-67 measured that metering requests alone turned a nominal
// ceiling of 30 into a real one of 960, and its fix was wired into the command
// endpoint only — so this endpoint, built afterwards and the door users
// actually reach, was metered the way KI-67 had already proved wrong, for its
// whole life. One door means one quota path; that is the point of the merge
// rather than a bonus from it.
//
// The real step count does not exist until the run ends, so the step layer
// RESERVES the full budget here rather than pre-authorising one round-trip —
// `settleAiSteps` refunds what the recorder's sink in the handler says the
// turn did not use (KI-94). An actor already over either ceiling is refused
// here, before a provider is touched, and now stays refused rather than being
// admitted on the strength of a charge that will settle later: in-flight
// exposure is exactly what this stage reserves, not N × 1 across whatever is
// concurrently in flight.
//
// **The ceilings are a PARAMETER of this stage, and that is what makes its
// position structural** (spec §3b, §7d). It is handed
// `ResolvedEntitlements.ceilings` from `selectModel`, so it cannot be moved
// above the stage that resolves them — where before, the ordering the incident
// forced was held by two test assertions and nothing else. M20 link 5 is then
// a change to two numbers rather than to this pipeline: *"`aiQuotas()` and
// `aiStepQuotas()` take entitlements and return different ceilings. The bucket
// `name` must not vary by tier."*
const admitQuota: AdmissionStage = {
  name: "admitQuota",
  run: async (draft) => {
    const { userId } = required(draft.actor, "identifyActor");
    const { entitlements } = required(draft.selected, "selectModel");
    const quota = await draft.input.ports.admitQuota(userId, entitlements.ceilings, draft.input.stepBudget);
    if (!quota.allowed) return refuse("admitQuota", `over the ${quota.reason} limit`, quota.response);
    draft.stepReservation = quota.reservation;
    return null;
  },
};

// **What this turn is for, decided before the agent is built.**
//
// ~85% of a step's fixed input cost is tool schemas, and 12 of the 15 tools
// are write tools that a question never calls — see the measurement in
// askIntent.ts. One extra, tool-less round-trip buys back most of it.
//
// It is handed the two messages before this one, because the turn that
// writes is often the one that says least: the 2026-08-29 thread ended a
// long request with "Yes go ahead", and those three words did all ten
// writes. In isolation they classify as a question — reasonably — and the
// user would have got an assistant that could not act on the one turn that
// mattered. Fail-open does not cover that: nothing fails.
//
// Two properties this stage is responsible for, not the classifier:
//
//   * **It can only narrow.** `canWrite` gates it, so a viewer is never
//     classified at all — there is no write half to withhold, and paying for
//     the call would be waste. `minimumRoleFor` in `grantTools` still has the
//     final word on whatever comes out.
//   * **It runs after the quota.** A turn refused before it reached a model
//     must not have paid for a classification either. That is why this stage
//     is LAST, and it is the third thing the array's order defends.
//
// It goes to `classifierModel`, which is the answer model unless
// AI_CLASSIFIER_MODEL says otherwise — a separate id, still built at
// `selectAiModel`'s one chokepoint, so the kill switch covers both.
//
// `classifyAskIntent` is total — it fails open to `write` rather than
// throwing — so there is deliberately no try/catch here to suggest otherwise.
//
// Sentry sees this call as its own `gen_ai.invoke_agent` run, separate from
// the turn's — `askIntent.ts` names it through `telemetry.functionId`. That
// separation is the point rather than an accident of where the call sits:
// `AI_CLASSIFIER_MODEL` can put the classifier on a cheaper model than the
// one answering, and "did the classifier save more than it cost" is
// unanswerable if its spend is folded into the turn's — the same argument
// `AskIntentRecord.model` makes for the log record.
//   * **A page turn is classified too, by the PAGE classifier** (ADR-058):
//     `compose` or `question`. It never narrows the page's effect — both
//     intents live inside the page grant — only which intent's tools and
//     instruction the turn starts with.
const classifyTask: AdmissionStage = {
  name: "classifyTask",
  run: async (draft) => {
    const { canWrite } = required(draft.actor, "identifyActor");
    const { page } = required(draft.surface, "resolveSurface");
    const { messages, question, scope } = required(draft.parsed, "parseRequest");
    // **An account turn is classified though it cannot write** (M45): its
    // classifier is the off-topic gate, and an assistant across every trip
    // with no gate is a free chatbot on the operator's key. A viewer's trip
    // turn stays unclassified, as it always was.
    const account = scope.kind === "account";
    // A playbook page's likewise (M45 D9): no trip, and the gate is the point.
    const playbook = scope.kind === "playbook";
    const { classifierModel } = required(draft.selected, "selectModel");
    // **A page turn is classified too, since ADR-058** — between the two
    // intents its surface allows. It used to be `compose` by construction, and
    // on 2026-09-26 that is how a question asked beside a notebook and a
    // notebook asked for got the same turn: insert tools, day reads, and a
    // prompt telling it to read before writing.
    draft.classified = {
      classification:
        canWrite || account || playbook
          ? await draft.input.ports.classify(
              classifierModel,
              question,
              recentContext(messages),
              draft.input.request.signal,
              account ? "account" : playbook ? "playbook" : page === null ? "board" : "page",
            )
          : null,
    };
    return null;
  },
};

/**
 * **The turn's grant: a minimum over four independent caps, one per domain**
 * (ADR-043 decision 2). Each answers a different question, and the four are
 * not interchangeable — that is why this is not a boolean and not one effect
 * across all domains.
 *
 *   * the SURFACE is `scope.kind`, already verified server-side by
 *     `resolveSurface`;
 *   * the ROLE comes from the guard's members, through the AccessPolicy seam;
 *   * the PLAN is `read` on a plan without `ai.command` (Studio, M52
 *     decision 18), and `permitsPropose` on every other;
 *   * the CLASSIFIER is `askIntent`'s answer. On a page it caps nothing: the
 *     page verdict chooses a profile, never an effect (ADR-058).
 *
 * **`offeredToolNamesFor` and the three name manifests are gone** (F-F02,
 * ADR-043 decision 2). A page-authoring turn still gets the page insert tools
 * and NO planning write tools, and a planning turn still gets the write tools
 * and NO page insert tools — one door is not the widest door, and a turn
 * writing into a Notebook page has no business holding `RemoveActivity`
 * (ADR-033 Decision 4). What changed is that this is no longer a sentence three
 * constants have to keep true: it is the `itinerary` domain capped at `read` on
 * the page surface, and the `pages` domain absent from the planning one, in the
 * surface table in `assistant/grants.ts`.
 *
 * Both write halves are still DERIVED — the planning tools from `@tc/contracts`
 * command schemas, the page tools from the `@tc/pages` macro registry — so each
 * grows with its own registry and never with a hand-written manifest (ADR-015
 * invariant 5). They now arrive through the registry rather than through a
 * builder each.
 */
const grantTools: AdmissionStage = {
  name: "grantTools",
  run: async (draft) => {
    const { userId, detail, canWrite } = required(draft.actor, "identifyActor");
    const { messages, scope, question, turn, timeZone, draft: sentDraft } = required(draft.parsed, "parseRequest");
    const { page, kind: surface } = required(draft.surface, "resolveSurface");
    const selected = required(draft.selected, "selectModel");
    const { classification } = required(draft.classified, "classifyTask");
    // **A playbook page holds no trip a role or a verdict could narrow** (M45
    // D9). Its one write takes the playbook into a trip the person names, and
    // the role that decides it is theirs on THAT trip: the tool asks for
    // editor there (invariant 7), and so does the route Approve calls. Its
    // classifier is the off-topic gate alone, as the account's is.
    const playbook = scope.kind === "playbook";

    const { origin = "ask" } = draft.input;
    const caps = {
      surface,
      role: canWrite || playbook ? ("propose" as const) : ("read" as const),
      // **A turn proposes only on a plan that sells `ai.command`** (M52
      // decision 18), the asker's own: Studio holds `ai.ask` alone, so its
      // asker gets answers, on the Ask tab as in the chat (Mitchell,
      // 2026-10-23).
      plan: selected.entitlements.has("ai.command") ? permitsPropose({ userId }) : ("read" as const),
      // **A page classifier picks a PROFILE, never an effect** (ADR-058). The
      // page surface's intents both live inside what the page grant already
      // holds, and a page `question` narrowing the effect to `read` would make
      // a pivot back to `compose` an escalation. So the page's verdict narrows
      // by class below, and the effect cap stays what it always was here.
      classifier:
        page === null && !playbook && classification?.intent === "question" ? ("read" as const) : ("propose" as const),
    };
    const grants = grantFor(caps);

    // **What this turn is for, then which slot answers it** (spec §5, §7e).
    // The class is a proposal and the plan is a ceiling, which is the same
    // cap-an-upper-bound shape as `caps` above and as the surface grant — three
    // places, one idea. Nothing here knows a model id: `tier` names a slot and
    // `selected.models` is where the far side of the port already put one.
    // A page's reachable intents first, so the starting intent can never be one
    // the grant cannot hold (#252's review, N3).
    const pageReachable = page === null ? undefined : reachableIntents(surface, grants);
    const taskClass = taskClassFor(page !== null, classification, pageReachable);
    // **`certainty` is the second input to the tier, and it only ever raises
    // it** (M9 design §1a). A page turn has no classification and is `sure` by
    // construction: `compose` is decided from a scope the server verified,
    // which is the strongest determination on offer.
    const tier = capTier(
      tierFor(taskClass, classification?.certainty ?? "sure"),
      selected.entitlements.ceilings.maxTier,
    );
    const model = selected.models[tier];

    // **The class is computed BEFORE the tool set, because it narrows it.**
    // It used to be the other way round and the order was invisible: the class
    // only chose a model, so nothing broke when it came second. It now also
    // chooses which tools a turn is offered (`defineTool`'s `taskClasses`), and
    // a `toolsFor` called above this line would silently get the unnarrowed
    // set — the same shape of bug as a grant computed after the tools it
    // governs. **The compiler enforces this, not a test** — moving the call
    // back above is `TS2448: Block-scoped variable 'taskClass' used before its
    // declaration` plus `TS2454`, measured rather than assumed. That is why
    // `taskClass` is passed as an argument instead of read off `draft`: an
    // argument cannot be read early.
    //
    // **A class that was RESOLVED UPWARD does not narrow anything.** Only a
    // class somebody actually determined is allowed to take a tool away.
    //
    // There are two ways a turn arrives at `plan` without anyone having decided
    // it is one, and they are easy to mistake for one condition because only
    // the first sets a flag:
    //
    //   * `failedOpen` — the classifier threw, timed out, or returned a verdict
    //     nothing recognised. This endpoint's answer has been the widest safe
    //     tool set since KI-88.
    //   * `source: "affirmation"` — `isBareAgreement` short-circuits the
    //     classifier for "Yes go ahead" and answers a class nobody determined
    //     (`edit` since 2026-10-10, `plan` before), with `failedOpen: false`.
    //     Its own comment says why:
    //     an agreement "can be agreeing to a single stop or to a six-day
    //     itinerary, and this rule is deliberately not a parser."
    //
    // The second is an admission of uncertainty wearing a determined
    // classification's flag, and the first cut of this filter narrowed on it —
    // so the turn that approves *"rename it to Spring Trip and add three days"*
    // was handed a set with no `SetTripName`, and the rename the user had just
    // said yes to silently did not happen. That is the fail-OPEN-to-fail-closed
    // conversion the `failedOpen` guard exists to prevent, arriving by the one
    // door the guard did not cover. Found by review, not by us.
    //
    // A page turn has no classification at all and is NOT this case: `compose`
    // is decided structurally from a scope `resolveSurface` verified, which is
    // the strongest determination on offer, so it narrows.
    // **THREE ways to arrive at a class nobody determined, and `certainty` is
    // the third** (CodeRabbit, PR #184).
    //
    // M9 added `certainty: "unsure"` and `intentOf` resolves such a turn to
    // `write` — but the CLASS stays what the classifier said, which is the
    // whole point of the band. That left `question | unsure` passing
    // `"question"` to `toolsFor`: the effect axis granted the write tools and
    // the class axis could take them away again. Today's `TASK_CLASSES_FOR`
    // makes that a no-op (every entry includes `question`), so this was latent
    // rather than live — and the rule above says what to do about it anyway:
    // only a class somebody DETERMINED may narrow, and "unsure" is the
    // classifier saying it determined nothing.
    //
    // The escalation tool cannot rescue this case either, which is what makes
    // it worth closing rather than noting: an unsure turn's posture is already
    // `propose`, so `request_change_tools` is not offered.
    const resolvedUpward =
      classification !== null &&
      (classification.failedOpen ||
        classification.source === "affirmation" ||
        classification.certainty === "unsure");
    // **A page turn always narrows, even on an unsure or failed-open verdict**
    // (ADR-058). The rule above — only a determined class narrows — exists
    // because the board's recovery used to be the user rephrasing. A page turn
    // can `switch_intent` to any intent it did not start in, so starting in
    // the surface's default and paying one step to leave it is the recovery,
    // and handing it every intent's tools at once is the 2026-09-26 turn again.
    const narrowBy = page !== null || !resolvedUpward ? taskClass : undefined;

    // Both sets, because "did the class filter take anything away" is the
    // question the instruction needs answered, and it is a MEASUREMENT — the
    // same rule `tools` itself follows. Inferring it from `taskClass === "plan"`
    // would be a second copy of `TASK_CLASSES_FOR` that drifts the first time
    // a tool's `taskClasses` changes.
    const posture = postureFor(caps);
    // The phase is the tool set's sixth axis (M52 decision 6): read once, here,
    // so every set below and the instruction agree on one instant.
    const now = detail !== null && draft.input.now ? draft.input.now(detail, timeZone) : null;
    const phase = now?.phase;
    // **Where the turn enters** (M68 part 10): a plan turn on a trip page starts
    // in Discover, so the places it must look up are in its first step and it
    // never spends one on `switch_persona`. The set it holds is that persona's
    // grant under this turn's caps, narrowed by the class as every set is.
    const personaCaps = { role: caps.role, plan: caps.plan, classifier: caps.classifier };
    // By the class the set is narrowed by, so a `plan` nobody determined (an
    // affirmation, an unsure or failed-open verdict) enters where it always did.
    const entry = narrowBy === undefined ? ENTRY[surface] : entryFor(surface, narrowBy, personaCaps);
    const entryGrants = entry === ENTRY[surface] ? grants : grantForPersona(entry, personaCaps);
    const offerable = toolsFor(entryGrants, undefined, posture, origin, phase);
    // The page's intents, each resolved to the set it would hold. The pivot
    // tool is in a set only when there is somewhere to pivot TO.
    const reachable = pageReachable ?? [taskClass];
    const canPivot = page !== null && reachable.length > 1;
    const setFor = (intent: TaskClass) =>
      toolsFor(entryGrants, intent, posture, origin, phase).filter((tool) => canPivot || tool.name !== SWITCH_INTENT_TOOL_NAME);
    // `switch_persona` is in a set only where an edge leaves the persona under
    // this turn's caps, as the page's pivot is only where there is an intent.
    // None on a turn that entered Discover for its plan: the way back to
    // Schedule buys it nothing, and the step it costs resets the cached prefix.
    const switchable = entry !== ENTRY[surface] ? [] : reachablePersonas(entry, personaCaps, false).filter((id) => id !== entry);
    const canSwitch = switchable.length > 0;
    const personaTools = (set: readonly AnyAssistantTool[]) => set.filter((tool) => canSwitch || tool.name !== SWITCH_PERSONA_TOOL_NAME);
    const tools = personaTools(narrowBy === undefined ? offerable : setFor(narrowBy));
    const classWithheld = page === null && withheldByClass(personaTools(offerable), tools);
    const intents = canPivot
      ? {
          reachable,
          byIntent: Object.fromEntries(
            reachable.map((intent) => {
              const intentTier = capTier(tierFor(intent), selected.entitlements.ceilings.maxTier);
              return [intent, { tools: setFor(intent), tier: intentTier, model: selected.models[intentTier] }];
            }),
          ),
        }
      : null;

    // **What escalating buys, resolved before the turn starts** (design §1b).
    //
    // It is the same question with ONE cap lifted: the classifier's. Nothing
    // else moves — `surface`, `role` and `plan` are the caps this turn already
    // holds, so the escalated set is bounded by exactly what the actor may do,
    // and the `minimumRoleFor` check below is asked about the wider set rather
    // than the narrow one.
    //
    // **`edit` is the escalated class**, not `plan`. The classifier said this
    // was a question and the model is saying it was a change; a bounded change
    // is the reading that follows from the correction, and `edit` is also the
    // class `TASK_CLASSES_FOR` narrows by nothing — so an escalated turn holds
    // every change tool rather than a set narrowed by a verdict that was just
    // shown to be wrong.
    const escalation =
      posture === "withheld"
        ? (() => {
            const lifted = { ...caps, classifier: "propose" as const };
            const escalatedGrants = grantFor(lifted);
            const escalatedTier = capTier(tierFor("edit"), selected.entitlements.ceilings.maxTier);
            return {
              tools: personaTools(toolsFor(escalatedGrants, "edit", postureFor(lifted), origin, phase)),
              grants: escalatedGrants,
              tier: escalatedTier,
              model: selected.models[escalatedTier],
            };
          })()
        : null;

    // **Each persona a switch can reach, served under this turn's own caps.**
    // The class that narrowed the entry's set narrows theirs, and the tier is
    // the turn's: a switch changes which tools the next step holds, not how
    // much the turn is allowed to spend on a model.
    const switches = Object.fromEntries(
      switchable.map((id) => {
        const theirGrants = grantForPersona(id, personaCaps);
        // Without `switch_persona`: the turn's one switch is spent by getting here.
        const spent = (set: readonly AnyAssistantTool[]) => set.filter((tool) => tool.name !== SWITCH_PERSONA_TOOL_NAME);
        const theirOfferable = spent(toolsFor(theirGrants, undefined, posture, origin, phase));
        const theirTools = narrowBy === undefined ? theirOfferable : spent(toolsFor(theirGrants, narrowBy, posture, origin, phase));
        const lifted = { ...personaCaps, classifier: "propose" as const };
        const liftedGrants = grantForPersona(id, lifted);
        const liftedTier = capTier(tierFor("edit"), selected.entitlements.ceilings.maxTier);
        return [
          id,
          {
            tools: theirTools,
            grants: theirGrants,
            classWithheld: page === null && withheldByClass(theirOfferable, theirTools),
            tier,
            model,
            escalation:
              escalation === null
                ? null
                : { tools: spent(toolsFor(liftedGrants, "edit", postureFor(lifted), origin, phase)), grants: liftedGrants, tier: liftedTier, model: selected.models[liftedTier] },
          } satisfies PersonaServing,
        ];
      }),
    ) as Partial<Record<PersonaId, PersonaServing>>;

    // The rule is enforced rather than commented: `minimumRoleFor` is asked what
    // the set about to be handed to the agent requires — the maximum
    // `minimumRole` over the tools actually selected — and the actor must already
    // satisfy it. Unreachable while the caps above decide the set, which is why
    // it is here: the next person to add a branch to them is who this catches.
    //
    // Every branch is asserted in the /ask route's integration suite.
    // **Over BOTH sets**, because the escalated one is reachable from this turn
    // without another admission. Unreachable as a refusal — `withheld` implies
    // an editor, and an editor covers every tool in either set — which is
    // exactly why it is computed rather than argued: the next person to add a
    // branch to `caps`, or a tool with `minimumRole: "owner"`, is who this
    // catches.
    const needed = minimumRoleFor([
      ...tools,
      ...(escalation?.tools ?? []),
      ...Object.values(intents?.byIntent ?? {}).flatMap((entry) => entry.tools),
      ...Object.values(switches).flatMap((entry) => [...entry.tools, ...(entry.escalation?.tools ?? [])]),
    ]);
    // An account turn has no members to hold the set against. It holds pure
    // reads of the trips the asker can already open (`AccountTrips`), which is
    // what a `viewer` set is, and the surface table grants it nothing more.
    if (detail !== null && !hasAtLeast(userId, detail.members, needed)) {
      return refuse(
        "grantTools",
        `this tool set requires ${needed}`,
        Response.json({ error: "forbidden" }, { status: 403 }),
      );
    }

    draft.granted = {
      tripId: draft.input.tripId,
      userId,
      detail,
      surface,
      persona: entry,
      turnCaps: personaCaps,
      scope,
      page,
      now,
      grants: entryGrants,
      tools,
      posture,
      escalation,
      switches,
      intents,
      classWithheld,
      model,
      classifierModel: selected.classifierModel,
      modelId: modelIdOf(model),
      simulated: selected.simulated,
      tier,
      entitlements: selected.entitlements,
      classification,
      taskClass,
      messages,
      draft: sentDraft,
      question,
      turn,
      stepReservation: draft.stepReservation ?? null,
    };
    return null;
  },
};

/**
 * **What a turn is for — the surface first, then the classifier.**
 *
 * Total by construction, and the two fallbacks are decisions rather than
 * defaults:
 *
 *   * a **page turn is `compose` or `question`**, as the page classifier read
 *     it (ADR-058), with `compose` — the page's default — for anything else.
 *     **And never outside `reachable`** (#252's review, N3): a verdict the
 *     turn's grant cannot hold starts it in the first intent it CAN, rather
 *     than in an intent whose tools it was never handed;
 *   * an **unclassified non-page turn is a `question`**. That is a viewer's
 *     turn: `canWrite` gated the call because there was no write half to
 *     withhold, and a turn that holds only read tools is a question whatever it
 *     sounds like.
 *
 * Exported for the test that pins them.
 */
export function taskClassFor(
  isPageTurn: boolean,
  classification: AskIntentRecord | null,
  reachable?: readonly TaskClass[],
): TaskClass {
  if (!isPageTurn) return classification?.taskClass ?? "question";
  const wanted: TaskClass = classification?.taskClass === "question" ? "question" : "compose";
  if (reachable === undefined || reachable.length === 0 || reachable.includes(wanted)) return wanted;
  return reachable[0]!;
}

/**
 * **The order is a value, not statement order.**
 *
 * Three of the transitions are recorded incidents, and each one's comment sits
 * on its stage above:
 *
 *   * charging before model selection burned a caller's whole allowance
 *     against an outage that produced zero provider calls (`selectModel`);
 *   * a malformed request must not cost an allowance (`capRawBody`,
 *     `parseRequest`);
 *   * a bad page id must cost nothing (`resolveSurface`).
 *
 * Written as an array so those three are defended by a test that watches the
 * stages run rather than by three comments somebody has to read before moving
 * a line. Spec §7d: `selectModel` before `admitQuota` is also the order M20's
 * per-tier ceilings need, so this sequence is load-bearing twice.
 *
 * `grantTools` is the ninth and last (spec §3b): it can refuse, which is what
 * makes it a stage rather than an epilogue, and the order test now covers the
 * name every refusal is allowed to carry rather than eight of the nine.
 */
export const ADMISSION: readonly AdmissionStage[] = [
  refuseDemoTrip,
  identifyActor,
  capRawBodyStage,
  parseRequestStage,
  resolveSurface,
  selectModel,
  admitQuota,
  classifyTask,
  grantTools,
];

// ---------------------------------------------------------------------------
// The verdict, and the record
// ---------------------------------------------------------------------------

/**
 * One line per admission decision — **the answer to "what is and isn't
 * allowed"**.
 *
 * `console.info`, matching `ai.ask` (askAnalytics.ts) and `ai.proposal.apply`:
 * no table and no migration (ADR-043 builds ports, not policy), and the app's
 * container log captures it as one line. Every field is server-resolved — a stage
 * name, a role's answer, a tool name from the registry, a model id — so unlike
 * `ai.ask` this record carries nothing a model wrote and needs no sanitising.
 */
export interface AiGrantRecord {
  event: "ai.grant";
  /** Null on an account turn. */
  tripId: string | null;
  /** Null when the refusal came before the guard answered. */
  userId: string | null;
  outcome: "granted" | "refused";
  surface: SurfaceKind | null;
  /** The granted (domain, effect) pairs — the whole of what this turn may do, including what a persona switch adds. */
  grants: Partial<Record<string, EffectLevel>> | null;
  /** The tools actually offered, in registry order. */
  tools: string[] | null;
  model: string | null;
  simulated: boolean | null;
  /** Which slot the model came from — `null` on a refusal before `grantTools`. */
  tier: ModelTier | null;
  /** What the turn was for. Null on a refusal that never resolved one. */
  taskClass: TaskClass | null;
  /** Which stage refused, and why. Both null on a grant. */
  refusedBy: AdmissionStageName | null;
  reason: string | null;
  /** The machine code the client branches on, when the refusal carries one. */
  code: string | null;
  status: number | null;
}

/**
 * Where the record goes. The console sink lives at the app's edge
 * (`admissionPorts.ts`) rather than here, because writing it turns out to need
 * one fact about Sentry — see the comment there.
 */
export type AiGrantSink = (record: AiGrantRecord) => void;

/**
 * Run the pipeline, resolve the grant, and emit exactly one record either way.
 *
 * The loop is the whole of the control flow: a stage either refuses — and the
 * refusal names it — or fills in its part of the draft and the next one runs.
 * The last stage fills in the grant, so there is one audit call per outcome
 * and no branch outside the loop that could grow a second one.
 */
// A trip's door is always granted with its trip: `identifyActor` answers a
// trip id with the guard's detail, and only a null id answers none. The first
// signature says so, so the trip handler reads `detail` without a check the
// pipeline has already made.
export async function evaluateAiGrant(input: AdmissionInput & { tripId: string }): Promise<AiAdmission<TripAiGrant>>;
export async function evaluateAiGrant(input: AdmissionInput): Promise<AiAdmission>;
export async function evaluateAiGrant(input: AdmissionInput): Promise<AiAdmission> {
  const draft: AdmissionDraft = { input };
  for (const stage of ADMISSION) {
    const refusal = await stage.run(draft);
    if (refusal !== null) {
      input.ports.audit(refusedRecord(draft, refusal));
      return { ok: false, refusal };
    }
  }
  const grant = required(draft.granted, "grantTools");
  input.ports.audit(grantedRecord(grant));
  return { ok: true, grant };
}


/**
 * What the turn may do at any step: the entry persona's pairs, each raised to
 * the level a persona it can switch to holds. A switch to Discover adds the
 * library and the vendor-spending lookup, and a record that left them out would
 * understate what the turn could spend.
 */
function grantsOverTheTurn(grant: AiGrant): Partial<Record<string, EffectLevel>> {
  const over: Partial<Record<string, EffectLevel>> = { ...grant.grants };
  for (const serving of Object.values(grant.switches)) {
    for (const [domain, level] of Object.entries(serving.grants)) {
      if (over[domain] !== "propose") over[domain] = level;
    }
  }
  return over;
}

/**
 * The `ai.grant` record for a turn that was let through.
 *
 * Paired with `refusedRecord`: the two fill the same field set, each nulling
 * what its own outcome cannot know, so a reader of the log never has to ask
 * which shape an entry has before reading a field.
 */
function grantedRecord(grant: AiGrant): AiGrantRecord {
  return {
    event: "ai.grant",
    tripId: grant.tripId,
    userId: grant.userId,
    outcome: "granted",
    surface: grant.surface,
    grants: grantsOverTheTurn(grant),
    tools: grant.tools.map((tool) => tool.name),
    model: grant.modelId,
    simulated: grant.simulated,
    tier: grant.tier,
    taskClass: grant.taskClass,
    refusedBy: null,
    reason: null,
    code: null,
    status: null,
  };
}

/**
 * The `ai.grant` record for a turn a stage refused, assembled from however much
 * of the draft the stages before it had filled in — which is why almost every
 * field here is read through an optional and falls back to null.
 */
function refusedRecord(draft: AdmissionDraft, refusal: AiRefusal): AiGrantRecord {
  return {
    event: "ai.grant",
    tripId: draft.input.tripId,
    userId: draft.actor?.userId ?? null,
    outcome: "refused",
    surface: draft.surface?.kind ?? (draft.parsed === undefined ? null : surfaceOf(draft.parsed.scope)),
    grants: null,
    tools: null,
    // The tier a refused turn would have run on is not knowable — the class is
    // resolved by the stage that refused or by one after it — so the model this
    // names is the MID slot, the one a turn falls back to when nothing narrowed
    // it. Stated here rather than left to a reader of the log, because "which
    // model did the refused turn name" is otherwise a question with three
    // possible answers.
    model: draft.selected === undefined ? null : modelIdOf(draft.selected.models.mid),
    simulated: draft.selected?.simulated ?? null,
    tier: null,
    taskClass: draft.classified?.classification?.taskClass ?? null,
    refusedBy: refusal.stage,
    reason: refusal.reason,
    code: refusal.code,
    status: refusal.response.status,
  };
}

// A LanguageModel is either a bare model-id string or a provider model object
// carrying `.modelId` — normalize to the requested id either way.
export function modelIdOf(model: LanguageModel): string {
  return typeof model === "string" ? model : model.modelId;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
