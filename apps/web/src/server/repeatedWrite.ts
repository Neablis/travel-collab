import { auth } from "@/server/auth";
import {
  completeKey,
  readIdempotencyKey,
  releaseKey,
  REPLAYED_HEADER,
  requestHash,
  reserveKey,
} from "@/server/public-api/idempotency";

// The app's own writes that a browser may send twice (KI-2026-12-22-b): the
// answer was lost, so nobody knows whether the first one landed, and somebody
// else may have written since. `send()` puts an `Idempotency-Key` on every
// write and repeats it on the repeat. The keys are kept in the public API's
// store (ADR-051), so a key is good for 24 hours; `v1` has its own caller of
// it (`route()`), which answers in its own envelope and also keeps refusals.

/** The header the outbox names its account in (`net.ts`). */
const EXPECTED_ACCOUNT = "X-Expected-Account";

/**
 * Runs `write` unless `userId` has already made this same change under the
 * request's `Idempotency-Key`; then nothing is written and the first answer is
 * given again. No key, no check.
 *
 * Call it once the caller's access and `body` are checked, so a repeat is held
 * to the access its sender has now.
 *
 * Only a success is kept. A refusal wrote nothing, and the same request may be
 * allowed later. A repeat that arrives while the first is still running is a
 * 503, which every sender of these already tries again.
 *
 * `answerAgain` is for an answer that must not be stored, or must not be old:
 * it is asked for the repeat's answer, and nothing of the first is kept.
 */
export async function writeOnce(
  request: Request,
  userId: string,
  body: unknown,
  write: () => Promise<Response>,
  answerAgain?: () => Promise<Response>,
): Promise<Response> {
  const header = readIdempotencyKey(request.headers);
  if ("refused" in header) return Response.json({ error: header.refused }, { status: 400 });
  const { key } = header;
  if (key === null) return write();

  const reservedAt = new Date();
  const { method } = request;
  const path = new URL(request.url).pathname;
  const reservation = await reserveKey(userId, key, { method, path, requestHash: requestHash(body) }, reservedAt);
  if (reservation.kind === "mismatch") {
    return Response.json({ error: "Idempotency-Key reused with a different request." }, { status: 400 });
  }
  if (reservation.kind === "in-flight") {
    return Response.json({ error: "This change is still being saved." }, { status: 503, headers: { "Retry-After": "1" } });
  }
  if (reservation.kind === "replay") {
    if (answerAgain !== undefined) return answerAgain();
    return Response.json(reservation.body, { status: reservation.status, headers: { [REPLAYED_HEADER]: "true" } });
  }

  let response: Response;
  try {
    response = await write();
  } catch (error) {
    await releaseKey(userId, key, reservedAt).catch(() => undefined);
    throw error;
  }
  // The write stands whatever happens here: a key that could not be finished is held until its lease runs out.
  try {
    if (!response.ok) await releaseKey(userId, key, reservedAt);
    else {
      const kept: unknown = answerAgain === undefined ? await response.clone().json() : null;
      await completeKey(userId, key, reservedAt, response.status, kept, new Date());
    }
  } catch (error) {
    console.error("keeping an idempotency key's answer threw", { method, error });
  }
  return response;
}

/**
 * A 401 when the request names an account other than the one signed in, `null`
 * otherwise. What waits on a device is one person's words, and another tab can
 * sign in as somebody else between the outbox's own check and the write
 * (KI-2026-12-22-d). Ask it first: the wrong account's 403 or 404 would read as
 * the write being refused for good, and a 401 leaves it waiting.
 */
export async function wrongAccount(request: Request): Promise<Response | null> {
  const expected = request.headers.get(EXPECTED_ACCOUNT);
  if (expected === null) return null;
  const session = await auth();
  return session?.user?.id === expected ? null : Response.json({ error: "unauthenticated" }, { status: 401 });
}
