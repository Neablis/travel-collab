import type { AssistantProposal, BatchableCommand, SuggestionChange } from "@tc/contracts";
import type { Ghost } from "@/lib/suggestionOverlay";

// M68 decision 4 (ADR-095 §3): a waiting proposal is previewed with the ghost
// overlay collaborators' suggestions use, not a second one. This maps the
// proposal into the overlay's input and nothing more; the overlay predicts and
// places. Pure: no clock, so every change carries the same `createdAt` and the
// overlay's stable sort keeps the proposal's own order.

const PREFIX = "proposal:";
const EPOCH = "1970-01-01T00:00:00.000Z";

/**
 * The change id of the proposal's `index`th command: the card's sentence `index`
 * and its ghost share it, which is how a tap on one finds the other.
 */
export function proposalChangeId(proposalId: string, index: number): string {
  return `${PREFIX}${proposalId}:${index}`;
}

/** Whether a ghost is the assistant's waiting proposal's, not a collaborator's suggestion. */
export function isProposalGhost(ghost: Pick<Ghost, "changeId">): boolean {
  return ghost.changeId.startsWith(PREFIX);
}

const STOP_COMMANDS = new Set<BatchableCommand["type"]>(["AddActivity", "UpdateActivity", "MoveActivity", "RemoveActivity"]);

/** The stop a command is about, for the ones that are about one. */
function stopOf(command: BatchableCommand): string | undefined {
  return STOP_COMMANDS.has(command.type) && "activityId" in command ? command.activityId : undefined;
}

/** The days and stops a command refers to, which an earlier command may have created. */
function referencesOf(command: BatchableCommand): string[] {
  const refs: string[] = [];
  if (command.type !== "AddActivity" && "activityId" in command) refs.push(command.activityId);
  if ("dayId" in command && typeof command.dayId === "string") refs.push(command.dayId);
  if ("toDayId" in command && typeof command.toDayId === "string") refs.push(command.toDayId);
  return refs;
}

/**
 * One pending `SuggestionChange` per command of `proposal`, in the card's order,
 * ready for `placeGhosts`. A change that needs a day or stop an earlier one adds
 * depends on it, as a stored suggestion's do (W9). A stop the proposal adds and
 * then removes is nothing to draw, so its add, the removal and whatever came
 * between are dropped.
 */
export function proposalToSuggestionChanges(proposal: AssistantProposal): SuggestionChange[] {
  const added = new Set<string>();
  const netted = new Set<string>();
  for (const command of proposal.commands) {
    if (command.type === "AddActivity") added.add(command.activityId);
    else if (command.type === "RemoveActivity" && added.has(command.activityId)) netted.add(command.activityId);
  }

  const createdBy = new Map<string, string>();
  const changes: SuggestionChange[] = [];
  proposal.commands.forEach((command, index) => {
    const stop = stopOf(command);
    if (stop !== undefined && netted.has(stop)) return;
    const id = proposalChangeId(proposal.proposalId, index);
    const dependsOn = [...new Set(referencesOf(command).flatMap((ref) => createdBy.get(ref) ?? []))];
    if (command.type === "AddActivity") createdBy.set(command.activityId, id);
    if (command.type === "AddDay") createdBy.set(command.dayId, id);
    changes.push({
      id,
      suggestionId: `${PREFIX}${proposal.proposalId}`,
      tripId: command.tripId,
      authorId: "assistant",
      note: null,
      createdAt: EPOCH,
      commands: [command],
      description: proposal.changes[index]?.text ?? command.type,
      status: "pending",
      dependsOn,
      resolvedBy: null,
      resolvedAt: null,
    });
  });
  return changes;
}
