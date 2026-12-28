// The trip-chat door: an `@assistant` mention answered in the chat, through
// the trip turn's own admission. Split out of `handleAskRequest.ts`
// (2026-12-27 review).
import {
  parseJsonEventStream,
  uiMessageChunkSchema,
} from "ai";
import { postAssistantReply } from "@/server/chat/messages";
import {
  ASK_FAILED_MESSAGE,
  ASK_INTERNAL_ERROR_MESSAGE,
  ASK_RETRACT_CHUNK,
  type AskRetractData,
  type ChatMessage,
  STOPPED_EMPTY,
  type AskStreamMetadata,
} from "@tc/contracts";
import type { LanguageModel } from "ai";
import { handleAskRequest } from "@/server/ai/ask/tripTurn";
/**
 * What a chat turn's reply adds when its change could not go on the board (an
 * insert from the library, or storing refused): a card only the Ask tab can
 * show, so the asker is told where to ask instead.
 */
export const CHAT_CHANGE_NOT_STORED =
  "I couldn't put that change up for review from the chat. Ask me in the Ask tab to review it there.";

/**
 * **An `@assistant` in the trip chat, answered there** (M52 decision 18).
 *
 * The chat route posts the asker's message, then hands this the rest once the
 * response has gone. It is the Ask tab's turn, through the same admission, so
 * on the asker's own plan, quota, ledger and role, with `origin: "chat"`. Its
 * stream is read to the end here instead of being sent anywhere, and what it
 * said is posted whole as one `assistant` message naming the asker. A change
 * it proposed is on the board already, as a suggestion only they can accept.
 *
 * A turn refused, failed or thrown still answers in the thread, with the
 * sentence the Ask tab would have shown: the asker is waiting on a reply. The
 * reply names the message that asked and any suggestion the turn stored, which
 * is what the thread renders the asker's card from.
 *
 * `timeZone` is the poster's device zone, carried on their message, so a
 * zone-less trip reads today as the Ask tab and Home's badge do.
 *
 * `model` is `handleAskRequest`'s test seam.
 */
export async function runChatAskTurn(
  {
    tripId,
    askerId,
    question,
    messageId,
    timeZone = null,
  }: { tripId: string; askerId: string; question: string; messageId: string; timeZone?: string | null },
  model?: LanguageModel,
): Promise<ChatMessage | null> {
  const writes: (() => Promise<void>)[] = [];
  const to = { requestedBy: askerId, replyTo: messageId, suggestionId: null as string | null };
  try {
    const request = new Request(`http://chat.internal/api/trips/${tripId}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: question }] }],
        scope: { kind: "trip" },
        ...(timeZone === null ? {} : { timeZone }),
      }),
    });
    const response = await handleAskRequest(request, tripId, model, undefined, undefined, (task) => writes.push(task), "chat");
    const reply = await chatReplyOf(response);
    to.suggestionId = reply.suggestionId;
    return await postAssistantReply(tripId, to, reply.text);
  } catch (error) {
    console.error("chat: the @assistant turn failed", { tripId, error });
    try {
      return await postAssistantReply(tripId, to, ASK_FAILED_MESSAGE);
    } catch (postError) {
      console.error("chat: the @assistant turn's failure reply failed", { tripId, error: postError });
      return null;
    }
  } finally {
    // The ledger row and the step refund, which a response normally outlives:
    // awaited on every path, a throw included, or `after()` resolves first and
    // the platform can freeze the function before they are written.
    await Promise.allSettled(writes.map((task) => task()));
  }
}

/**
 * What a chat turn's reply says when it was refused for too many requests:
 * the quota's own wording is a lower-case fragment written for the Ask tab's
 * error line, not a sentence for a shared thread.
 */
export const CHAT_ASK_LIMITED = "The assistant has had too many questions just now. Try again later.";

// The fixed sentences the Ask tab itself shows for a failure.
const ASK_FAILURE_SENTENCES: readonly string[] = [ASK_FAILED_MESSAGE, ASK_INTERNAL_ERROR_MESSAGE];

/**
 * A refusal as the whole thread reads it. A coded refusal's `error` is written
 * for people (the demo, a deleted trip, a plan without the assistant); an
 * uncoded one can be a bare code like `forbidden`, so it is said by status.
 */
async function refusalSentence(response: Response): Promise<string> {
  const refused = (await response.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  const error = typeof refused?.error === "string" ? refused.error : null;
  if (error !== null && (typeof refused?.code === "string" || ASK_FAILURE_SENTENCES.includes(error))) return error;
  return response.status === 429 ? CHAT_ASK_LIMITED : ASK_FAILED_MESSAGE;
}

/**
 * What a chat turn says, read off its response as the rail would show it:
 * each text part the stream kept (a retracted note is gone), then any outcome
 * that would have been said beside them, and the id of the suggestion it
 * stored. A refusal is its own sentence. A stream that failed after some text
 * says so after it, as the Ask tab's error line would: posted alone, the part
 * would read as the whole answer. A turn stopped at its deadline with nothing
 * said says so, as the rail does.
 *
 * Never throws once the stream has started: a read that fails part-way is a
 * failed stream, and keeps the suggestion id already read, since that change
 * is on the board whatever happens to the reply.
 */
export async function chatReplyOf(response: Response): Promise<{ text: string; suggestionId: string | null }> {
  if (!response.ok || response.body === null) return { text: await refusalSentence(response), suggestionId: null };
  const parts = new Map<string, string>();
  const notes: string[] = [];
  let suggestionId: string | null = null;
  let stopped = false;
  const chunks = parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema }).getReader();
  try {
    for (let read = await chunks.read(); !read.done; read = await chunks.read()) {
      if (!read.value.success) continue;
      const chunk = read.value.value;
      if (chunk.type === "text-delta") parts.set(chunk.id, (parts.get(chunk.id) ?? "") + chunk.delta);
      else if (chunk.type === ASK_RETRACT_CHUNK) for (const id of (chunk.data as AskRetractData).ids) parts.delete(id);
      // A chat turn has no request of its own to cancel: an abort is its hard deadline.
      else if (chunk.type === "abort") stopped = true;
      else if (chunk.type === "error") {
        notes.push(ASK_FAILURE_SENTENCES.includes(chunk.errorText) ? chunk.errorText : ASK_FAILED_MESSAGE);
      } else if (chunk.type === "finish" && chunk.messageMetadata !== undefined) {
        const outcome = chunk.messageMetadata as AskStreamMetadata;
        if ("suggested" in outcome) {
          suggestionId = outcome.suggested.suggestionId;
          const { skipped, snapshotSkipped } = outcome.suggested;
          notes.push(...skipped, ...(snapshotSkipped === undefined ? [] : [snapshotSkipped]));
        }
        if ("proposal" in outcome) notes.push(CHAT_CHANGE_NOT_STORED);
        if ("proposalFailed" in outcome) notes.push(outcome.proposalFailed.message);
        if ("notApplied" in outcome) notes.push(...outcome.notApplied.skipped);
      }
    }
  } catch (error) {
    console.error("chat: reading the @assistant turn's stream failed", { error });
    notes.push(ASK_FAILED_MESSAGE);
  }
  const said = [...parts.values(), ...notes].map((part) => part.trim()).filter((part) => part !== "");
  // Nothing kept: the sentence the Ask tab's rail would show.
  if (said.length === 0) return { text: stopped ? STOPPED_EMPTY : ASK_FAILED_MESSAGE, suggestionId };
  return { text: said.join("\n\n"), suggestionId };
}
