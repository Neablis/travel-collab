// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { PageDoc } from "@tc/contracts";
import { toStoredPageDoc } from "@/components/pages/editor/storedPageDoc";
import { forgetPageDraft, pageDocText, readPageDraft, rememberPageDraft } from "./pageDraft";

// The stored form is the guard's own (the document is normalised on the way back).
// The draft is the second copy of what the outbox holds (M69 part 10): the
// conflict bar keeps the words in the outbox's record, and this is what a
// reload finds if the device copy is gone or the screen left before it was read.
const doc = (text: string) => ({ v: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }) as PageDoc;
const PAGE = "33333333-3333-4333-8333-333333333333";

afterEach(() => localStorage.clear());

describe("pageDraft", () => {
  it("gives back what was kept, with the revision it was typed against", () => {
    rememberPageDraft(PAGE, { base: "rev-1", doc: doc("typed offline") });
    expect(readPageDraft(PAGE)).toEqual({ base: "rev-1", doc: toStoredPageDoc(doc("typed offline")) });
  });

  it("keeps the newest document for a page, and one page's draft apart from another's", () => {
    rememberPageDraft(PAGE, { base: "rev-1", doc: doc("first") });
    rememberPageDraft(PAGE, { base: "rev-1", doc: doc("second") });
    rememberPageDraft("other", { base: "rev-9", doc: doc("elsewhere") });
    expect(readPageDraft(PAGE)?.doc).toEqual(toStoredPageDoc(doc("second")));
  });

  it("forgets a draft once the server has taken it", () => {
    rememberPageDraft(PAGE, { base: "rev-1", doc: doc("x") });
    forgetPageDraft(PAGE);
    expect(readPageDraft(PAGE)).toBeNull();
  });

  it("drops a draft this build could not store, rather than offering it", () => {
    localStorage.setItem(`page_draft:${PAGE}`, JSON.stringify({ base: "rev-1", doc: { not: "a doc" } }));
    expect(readPageDraft(PAGE)).toBeNull();
    expect(localStorage.getItem(`page_draft:${PAGE}`)).toBeNull();
  });

  it("reads a document's words as lines, for the conflict bar's See both", () => {
    const two = { v: 1, type: "doc", content: [doc("first line").content?.[0], doc("second line").content?.[0]] };
    expect(pageDocText(two)).toBe("first line\nsecond line");
    expect(pageDocText(null)).toBe("");
  });
});
