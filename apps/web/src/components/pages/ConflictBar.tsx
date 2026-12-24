"use client";

import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import type { ConflictRecord } from "@/lib/offline/conflicts";

/** How long a choice can be taken back before it is acted on. */
export const CONFLICT_UNDO_MS = 10_000;

/**
 * **The one conflict bar** (ADR-098 decision 3, invariant 3). A write the
 * server refused as typed against an older page, or refused for another reason,
 * is a record (`conflicts.ts`), and this is how it is shown: the person's words
 * and the server's, side by side on request, and a choice of which to keep.
 *
 * It draws a record and calls back; what keeping either means is the screen's
 * (it holds the editor). A choice is not acted on at once: for
 * `CONFLICT_UNDO_MS` the bar says what it is about to do and offers Undo, and
 * the screen's callback runs when that passes. **Leaving before choosing, or
 * during the wait, keeps the draft**: the unmount cancels the pending choice
 * and the record stays for the next visit.
 *
 * **Nothing is chosen before the server's version is on screen**
 * (`conflict.adopted`): until then "Theirs" would be the person's own copy.
 * Without `onKeepMine` there is no version to put theirs beside (the page is
 * gone, or this person may not edit it), so the words are shown, to be copied or
 * discarded.
 */
export function ConflictBar({
  conflict,
  mineText,
  theirsText,
  onKeepMine,
  onKeepTheirs,
}: {
  conflict: ConflictRecord;
  /** The person's words as plain text, for See both. */
  mineText: string;
  /** What the server holds now, as plain text. */
  theirsText: string;
  /** `false`: the words could not be put back, and the record is still kept. */
  onKeepMine?: () => boolean | void | Promise<boolean>;
  onKeepTheirs: () => void;
}) {
  const [seeing, setSeeing] = useState(false);
  const [choice, setChoice] = useState<"mine" | "theirs" | null>(null);
  const [stuck, setStuck] = useState(false);
  // The wait is over and Keep mine is on its way: it can no longer be taken back or chosen over.
  const [sending, setSending] = useState(false);
  // Choosing unmounts the focused button, so focus goes to Undo, and Undo gives it back.
  const undoRef = useRef<HTMLButtonElement>(null);
  const mineRef = useRef<HTMLButtonElement>(null);
  const theirsRef = useRef<HTMLButtonElement>(null);
  const undone = useRef<"mine" | "theirs" | null>(null);
  useEffect(() => {
    if (choice !== null) undoRef.current?.focus();
    else if (undone.current !== null) (undone.current === "mine" ? mineRef : theirsRef).current?.focus();
    undone.current = null;
  }, [choice]);
  // The latest callbacks, so the timer does not close over the ones from the render that started it.
  const keep = useRef({ onKeepMine, onKeepTheirs });
  keep.current = { onKeepMine, onKeepTheirs };

  useEffect(() => {
    if (choice === null) return;
    const timer = setTimeout(() => {
      if (choice === "theirs") return keep.current.onKeepTheirs();
      const settle = (taken: boolean | void) => {
        if (taken !== false) return;
        setStuck(true);
        undone.current = "mine";
        setChoice(null);
      };
      const taken = keep.current.onKeepMine?.();
      if (!(taken instanceof Promise)) return settle(taken);
      setSending(true);
      void taken.then((put) => {
        setSending(false);
        settle(put);
      });
    }, CONFLICT_UNDO_MS);
    return () => clearTimeout(timer);
  }, [choice]);

  const canChoose = onKeepMine !== undefined;
  const ready = !canChoose || conflict.adopted;
  const copy = () => void navigator.clipboard?.writeText(mineText).catch(() => undefined);
  // A browser that cannot store the record holds it in memory, and must not be said to have saved it.
  const kept = conflict.unkept ? "only until this page is reloaded" : "on this device";
  const why = !canChoose
    ? `Your edits couldn't be saved here. They're kept ${conflict.unkept ? kept : "on this device until you discard them"}.`
    : conflict.kind === "changed"
      ? `This page changed while your edits were waiting. Both versions are kept${conflict.unkept ? ` ${kept}` : ""}.`
      : `Your edits couldn't be saved: ${conflict.message}${/[.!?]$/.test(conflict.message) ? "" : "."} They're kept ${kept}.`;

  return (
    <Banner
      variant="warning"
      className="mb-3"
      data-testid="conflict-bar"
      actions={
        choice !== null ? (
          // While sending it is the same button, pending: it takes no press, and focus stays on it.
          <Button
            ref={undoRef}
            variant="secondary"
            size="sm"
            pending={sending}
            pendingLabel="Keeping yours"
            onClick={() => {
              undone.current = choice;
              setChoice(null);
            }}
          >
            Undo
          </Button>
        ) : !canChoose ? (
          <>
            <Button variant="secondary" size="sm" onClick={copy}>
              Copy mine
            </Button>
            <Button ref={theirsRef} variant="ghost" size="sm" onClick={() => setChoice("theirs")}>
              Discard
            </Button>
          </>
        ) : !ready ? (
          <Button variant="secondary" size="sm" onClick={copy}>
            Copy mine
          </Button>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={() => setSeeing((open) => !open)} aria-expanded={seeing}>
              See both
            </Button>
            <Button ref={mineRef} variant="secondary" size="sm" onClick={() => setChoice("mine")}>
              Keep mine
            </Button>
            <Button ref={theirsRef} variant="secondary" size="sm" onClick={() => setChoice("theirs")}>
              Keep theirs
            </Button>
          </>
        )
      }
    >
      {choice === null ? (stuck ? `Yours can't be put back on this page. It is still kept ${kept}.` : why) : choice === "mine" ? "Keeping yours. Theirs is replaced." : canChoose ? "Keeping theirs. Yours is discarded." : "Discarding yours."}
      {!canChoose && choice === null ? <p className="mt-2 whitespace-pre-wrap break-words">{mineText}</p> : null}
      {seeing && choice === null ? (
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <section aria-label="Yours">
            <Heading level={4}>Yours</Heading>
            <p className="whitespace-pre-wrap break-words">{mineText}</p>
          </section>
          <section aria-label="Theirs">
            <Heading level={4}>Theirs</Heading>
            <p className="whitespace-pre-wrap break-words">{theirsText}</p>
          </section>
        </div>
      ) : null}
    </Banner>
  );
}
