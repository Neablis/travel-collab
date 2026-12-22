"use client";

import { useEffect, useRef, useState } from "react";
import { PAGE_CHANGED_CODE, type PageDoc } from "@tc/contracts";
import { useEditSession, type CommitSession } from "@/components/pages/useEditSession";
import { QUEUED_CODE, type ApiResult } from "@/lib/net";
import { conflicts, useConflicts } from "@/lib/offline/conflicts";
import { outbox, useOutboxWaiting } from "@/lib/offline/outbox";

/**
 * **What keeps a person's words while a document is edited**, whatever the
 * document is (ADR-098, invariant 3): the revision each save names, what the
 * outbox delivering one means for the screen, the browser draft, the conflict
 * record and the choice made on it. The screen reads the server, puts a version
 * on screen and draws the state this returns; it decides none of it.
 *
 * Two rules everything here follows:
 *
 * - **The base only moves onto words this screen has.** A save names the
 *   revision of the version the words on screen were typed on. An answer whose
 *   document is neither that one nor what this screen sent holds somebody else's
 *   words, so the base stays and the next save is refused rather than replacing
 *   them.
 * - **A lineage says what contains what.** Words typed on top of each other share
 *   one; putting a different version on screen starts a new one. Only one
 *   lineage's words replace each other, in the outbox, the draft or a record.
 */

/** The server's version of the document. */
export type KeptVersion = { updatedAt: string; content: unknown };

/** A copy of unconfirmed words in the browser: the revision they were typed on, and whose they are. */
export type KeptDraft<D> = { base: string; doc: D; writer?: string };

export type KeptPatch = { content: PageDoc; expectedUpdatedAt?: string };

export type KeptDocumentOptions<V extends KeptVersion> = {
  editing: boolean;
  /** The outbox's and the conflict records' key for this document. */
  docKey: string;
  /** A version of the document is on screen. */
  ready: boolean;
  /** Whether this person may write: a draft is applied or offered only once this is known. */
  access: "pending" | "reader" | "writer";
  same: (a: unknown, b: unknown) => boolean;
  /** `content` as words this build can put back, or `null`. */
  asDoc: (content: unknown) => PageDoc | null;
  /** A write's answer as a version, or `null`. */
  parse: (answer: unknown) => V | null;
  send: (patch: KeptPatch, options: { keepalive: boolean; lineage: string; was: unknown }) => Promise<ApiResult<V>>;
  /** The server's own answer, never a copy kept here. */
  read: () => Promise<ApiResult<V>>;
  /** Puts a server version on screen, over what is there. `false`: this build cannot edit it. */
  show: (version: V) => boolean;
  /** Puts the person's own words back on screen. */
  put: (doc: PageDoc) => void;
  /** Only the title (and so the revision) moved. */
  moved: (version: V) => void;
  keepTitle: (title: string) => Promise<boolean>;
  draft: {
    read: () => KeptDraft<PageDoc> | null;
    remember: (draft: KeptDraft<PageDoc>) => void;
    forget: () => void;
  };
};

const newLineage = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

type Base = { rev: string | null; content: unknown };

/**
 * Holds one edited document's unconfirmed words. Returns the edit session, the
 * calls a screen reports its server versions through (`load`, `adopt`, `note`),
 * and the state it draws: where the last save is, a draft to offer, and the
 * conflict record with its two choices.
 */
export function useKeptDocument<V extends KeptVersion>(options: KeptDocumentOptions<V>) {
  const { docKey, ready, access, editing } = options;
  // Read through a ref by what outlives a render: listeners and awaited answers.
  const latestOptions = useRef(options);
  latestOptions.current = options;
  const accessRef = useRef(access);
  accessRef.current = access;

  const base = useRef<Base>({ rev: null, content: null });
  const lineage = useRef(newLineage());
  // The newest document handed to the session, so a refused save keeps what was typed while it was in flight.
  const latestDoc = useRef<PageDoc | null>(null);
  const commitSeq = useRef(0);
  const [offer, setOffer] = useState<(KeptDraft<PageDoc> & { demoted?: boolean }) | null>(null);
  // A draft the load found, held until the access is known.
  const heldDraft = useRef<KeptDraft<PageDoc> | null>(null);
  // The outbox delivered a write of this document since the last save began.
  const [landed, setLanded] = useState(false);

  const records = useConflicts(docKey);
  const conflict = records[0] ?? null;
  const waiting = useOutboxWaiting(docKey);

  const moveTo = (version: KeptVersion) => {
    base.current = { rev: version.updatedAt, content: version.content };
  };
  /** A version that did not come from typing here is going on screen. */
  const startFrom = (version: KeptVersion) => {
    moveTo(version);
    lineage.current = newLineage();
    latestDoc.current = null;
  };
  /** An answer this screen did not ask for by saving a document: the base follows it only onto the same words. */
  const note = (version: KeptVersion) => {
    if (latestOptions.current.same(version.content, base.current.content)) moveTo(version);
  };
  const commit: CommitSession = (content, { keepalive, overtaking }) => {
    const o = options;
    const seq = ++commitSeq.current;
    const writer = lineage.current;
    const draft = { base: base.current.rev ?? "", doc: content, writer };
    setLanded(false);
    if (keepalive) o.draft.remember(draft);
    const attempt = (n: number): Promise<boolean | "superseded" | "queued"> => {
      const expected = overtaking ? null : base.current.rev;
      // Captured with the revision the save names: the base can move while it is in flight.
      const was = base.current.content;
      const patch = expected === null ? { content } : { content, expectedUpdatedAt: expected };
      return o.send(patch, { keepalive, lineage: writer, was }).then(async (result) => {
        if (seq !== commitSeq.current) return result.ok;
        // No signal, and the shared write path kept it on the device (the outbox): not a failure, and
        // not to be retried here. The draft stays as the second copy until the server takes it.
        if (!result.ok && result.error.code === QUEUED_CODE) {
          o.draft.remember(draft);
          return "queued";
        }
        if (!result.ok && result.error.code === PAGE_CHANGED_CODE) {
          const next = await changed(o, seq, draft, was);
          return next === "rebased" ? (n < 3 ? attempt(n + 1) : false) : next;
        }
        if (!result.ok) {
          if (accessRef.current !== "reader") {
            o.draft.remember(draft);
            return false;
          }
          // Refused to someone who is now a viewer: no retry can land, so the session stops here
          // and the draft waits, offered if the role comes back. Read now: anything typed while
          // this was in flight is pending behind it, and `superseded` drops it from the session.
          const mine = { ...draft, doc: latestDoc.current ?? draft.doc };
          o.draft.remember(mine);
          setOffer({ ...mine, demoted: true });
          return "superseded";
        }
        moveTo(result.value);
        o.draft.forget();
        return true;
      });
    };
    return attempt(1);
  };

  const session = useEditSession(editing, commit, (content) =>
    options.draft.remember({ base: base.current.rev ?? "", doc: content, writer: lineage.current }),
  );
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // A save refused as typed against an older page. What the page says NOW decides what that means:
  //
  // - **the document the save was typed on**: only the title moved, so the save is `rebased` and
  //   sent again against the new revision;
  // - **a different one**: somebody else's words. The screen shows them, the person's are kept in a
  //   conflict record, and `superseded` tells the session not to retry them as they stand.
  //
  // A page that cannot be re-read says nothing either way: an ordinary failure, tried again on idle.
  const changed = async (
    o: KeptDocumentOptions<V>,
    seq: number,
    draft: KeptDraft<PageDoc> & { writer: string },
    was: unknown,
  ): Promise<"rebased" | "superseded" | false> => {
    const fresh = await o.read();
    if (seq !== commitSeq.current) return false;
    // Read after the refetch, not before: anything typed meanwhile is pending behind this commit,
    // and `superseded` is about to drop it from the session.
    const mine = { ...draft, doc: latestDoc.current ?? draft.doc };
    if (!fresh.ok) {
      o.draft.remember(mine);
      return false;
    }
    if (o.same(fresh.value.content, was)) {
      moveTo(fresh.value);
      o.moved(fresh.value);
      return "rebased";
    }
    o.draft.remember(mine);
    startFrom(fresh.value);
    // A draft only ever meets an editable page, and so does a record made here.
    if (o.show(fresh.value)) {
      void conflicts.record({
        key: o.docKey,
        kind: "changed",
        mine: { content: mine.doc, expectedUpdatedAt: mine.base },
        base: mine.base,
        message: "This page changed since you opened it.",
        at: new Date().toISOString(),
        adopted: true,
        lineage: mine.writer,
      });
    }
    return "superseded";
  };

  const change = (doc: PageDoc) => {
    latestDoc.current = doc;
    session.change(doc);
  };

  /** Puts `doc` on screen as this person's newest words, and saves it. */
  const apply = (doc: PageDoc, writer?: string) => {
    // Restoring a draft carries on its lineage, so it replaces the queued write it was typed on top of.
    if (writer !== undefined) lineage.current = writer;
    latestOptions.current.put(doc);
    latestDoc.current = doc;
    sessionRef.current.change(doc);
    void sessionRef.current.flush();
  };
  const restore = (draft: KeptDraft<PageDoc>) => {
    setOffer(null);
    apply(draft.doc, draft.writer);
  };

  /** The page as loaded: the draft it left behind is looked for. */
  const load = (version: KeptVersion, editable: boolean) => {
    startFrom(version);
    const { draft, same, asDoc } = latestOptions.current;
    let held = editable ? draft.read() : null;
    if (held !== null && same(held.doc, asDoc(version.content))) {
      // The write it was kept against landed after all.
      draft.forget();
      held = null;
    }
    heldDraft.current = held;
  };

  // **A draft is replayed only for someone who may still edit.** Nothing until the access is known,
  // so a read that never answers writes nothing; a `reader`'s is neither applied nor offered, and
  // LEFT in storage, since the role can be given back. Nobody has written since it was typed: it IS
  // the newest version, so open on it and send it; otherwise offer it, never apply it.
  useEffect(() => {
    if (!ready || access === "pending" || heldDraft.current === null) return;
    const draft = heldDraft.current;
    heldDraft.current = null;
    if (access === "reader") return;
    if (draft.base === base.current.rev) restore(draft);
    else setOffer(draft);
    // `restore` is recreated every render and reads only refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, access]);

  // **A write kept on the device lands** (the outbox replayed it, in this tab or another).
  useEffect(
    () =>
      outbox.onDelivered(docKey, (answer, sent) => {
        const { parse, same, draft } = latestOptions.current;
        const version = parse(answer);
        if (version === null) return;
        let content: unknown;
        try {
          content = (JSON.parse(sent.body) as { content?: unknown }).content;
        } catch {
          content = undefined;
        }
        if (sent.lineage === lineage.current && content !== undefined && same(version.content, content)) moveTo(version);
        else note(version);
        // Forgotten only if it holds what landed: it can be newer than the queued write.
        const held = draft.read();
        if (content !== undefined && held !== null && same(held.doc, content)) draft.forget();
        setLanded(true);
      }),
    // `note` reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docKey],
  );

  // **One conflict record, one bar** (ADR-098 decision 3). The record is raised by a refusal made
  // here (`changed`) or by the outbox replaying one made with no signal; the screen shows the
  // server's version beside the words it kept, once, and then the bar offers the choice.
  useEffect(() => void conflicts.hydrate(), []);
  useEffect(() => {
    if (conflict === null || !ready) return;
    let live = true;
    void latestOptions.current.read().then((read) => {
      if (!live || !read.ok) return;
      const { same, draft } = latestOptions.current;
      // `adopted` is the record's, not this screen's: another tab may have seen theirs while this one has not.
      if (conflict.adopted && same(read.value.content, base.current.content)) return;
      const mine = (conflict.mine ?? {}) as { content?: unknown };
      // Words here that the record may not hold: typed and not yet sent (the session lets them go,
      // so they are not saved over theirs unasked), and a draft newer than what was queued.
      const typed = sessionRef.current.discard();
      const kept = draft.read();
      const words: { doc: PageDoc; writer?: string }[] = [];
      if (kept !== null && !(typed !== null && kept.writer === lineage.current) && !same(kept.doc, read.value.content) && !(mine.content !== undefined && same(kept.doc, mine.content))) {
        words.push(kept);
      }
      if (typed !== null) words.push({ doc: typed, writer: lineage.current });
      // They join the record when typed on top of its words, or when it holds none; otherwise each is kept beside it.
      let joined = false;
      for (const { doc, writer } of words) {
        draft.remember({ base: conflict.base ?? "", doc, writer });
        if (!joined && (mine.content === undefined || (writer !== undefined && writer === conflict.lineage))) {
          joined = true;
          void conflicts.record({ ...conflict, mine: { ...mine, content: doc }, adopted: true });
        } else {
          void conflicts.record({
            ...conflict,
            id: undefined,
            mine: { content: doc, expectedUpdatedAt: conflict.base },
            lineage: writer,
            at: new Date().toISOString(),
            adopted: true,
          });
        }
      }
      if (!joined) void conflicts.markAdopted(conflict.id!);
      startFrom(read.value);
      latestOptions.current.show(read.value);
    });
    return () => {
      live = false;
    };
    // `startFrom` reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflict, ready, docKey]);

  const conflictMine = (conflict?.mine ?? {}) as { content?: unknown; title?: unknown };
  const title = typeof conflictMine.title === "string" ? conflictMine.title : null;
  const holds = (doc: PageDoc) => conflictMine.content !== undefined && options.same(doc, conflictMine.content);
  const keepMine = (): boolean | Promise<boolean> => {
    const mine = conflictMine.content === undefined ? null : options.asDoc(conflictMine.content);
    // Words this build cannot store stay kept rather than going with the record.
    if (conflictMine.content !== undefined && mine === null) return false;
    const take = () => {
      void conflicts.resolve(conflict!.id!);
      if (offer !== null && holds(offer.doc)) setOffer(null);
      if (mine !== null) apply(mine);
      return true;
    };
    // A title goes first: the record is its only copy on the device until the server or the outbox has it.
    return title === null ? take() : options.keepTitle(title).then((taken) => taken && take());
  };
  const keepTheirs = () => {
    void conflicts.resolve(conflict!.id!);
    if (offer !== null && holds(offer.doc)) setOffer(null);
    const held = options.draft.read();
    if (held !== null && holds(held.doc)) options.draft.forget();
  };

  return {
    session,
    change,
    /** The revision the words on screen were typed on. */
    revision: () => base.current.rev,
    load,
    /** The screen took a whole page from the server (a reset, its undo). */
    adopt: startFrom,
    /** The answer to a write that carried no document (a rename). */
    note,
    /** Where the last save is: on this device, or gone from it. */
    saveState:
      waiting && (session.queued || !editing) ? ("device" as const) : session.queued && !waiting && landed && conflict === null ? ("saved" as const) : null,
    conflict,
    conflictTitle: title,
    conflictContent: conflictMine.content,
    keepMine,
    keepTheirs,
    // A draft the conflict records already hold is not offered twice.
    offer: offer !== null && (offer.demoted || !records.some((r) => options.same((r.mine as { content?: unknown } | null)?.content, offer.doc))) ? offer : null,
    restore,
    discardOffer: () => {
      setOffer(null);
      const held = options.draft.read();
      // Another tab's words may have taken the slot since the offer was made.
      if (held !== null && offer !== null && options.same(held.doc, offer.doc)) options.draft.forget();
    },
  };
}
