import { OVERVIEW_KIND, newPageDoc, type PageNode } from "@tc/contracts";
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { executeTripCommand } from "./commands";
import { db } from "../db/client";
import { DEFAULT_TEMPLATES } from "@tc/pages";
import { listPageEntries, listPages, getPage } from "./pages";
import { executePageCommand } from "./pageCommands";
import { castVote, pollOnTrip, tallyFor } from "../polls/votes";
import { grantMembership } from "../access/members";
import { entitleAccounts } from "../test-support/entitledAccount";
import { mintToken } from "../api-tokens";
import { issueGrant } from "../entitlements/grants";
import { livePlanVersion } from "../entitlements/planVersions";
import { upsertUser } from "../identity/users";

let currentUserId = "user-1";
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => ({ user: { id: currentUserId } })) }));
// After the mock, so the route picks up the mocked `auth`.
const { POST } = await import("@/app/api/trips/[tripId]/pages/route");
const { PATCH: PATCH_V1 } = await import("@/app/api/v1/trips/[tripId]/pages/[pageId]/route");

// The seeded titles, read from the templates rather than typed here.
//
// They were hardcoded as `["Day Sheet", "Trip Overview"]`, and renaming one seed
// ("Day Sheet" → "Day overview", 2026-09-06) failed three tests for a reason
// that was not a defect. What these tests are about is the SEEDING — that it
// happens once, survives a race, and comes back in a fixed order — and none of
// that is a claim about the words. The count still is, and stays asserted
// below: a template added to the seeded set changes what every new trip gets,
// which is a decision, not a rename.
// The Overview's is shown as the trip's (M43 decision 3).
const TRIP_NAME = "Rome 2027";
const SEEDED_TITLES = DEFAULT_TEMPLATES.map((t) => (t.key === "overview" ? `Overview — ${TRIP_NAME}` : t.title));
const SEEDED_TITLES_SORTED = [...SEEDED_TITLES].sort();

async function seedTrip() {
  const tripId = randomUUID();
  await executeTripCommand({ type: "CreateTrip", tripId, name: TRIP_NAME }, "user-1");
  return { tripId };
}

// No beforeEach truncation: every test mints its own randomUUID() tripId via
// seedTrip() and every assertion reads back through that tripId or a page id
// scoped to it — see eventStore.int.test.ts's comment and
// docs/testing-baseline.md for the isolation-strategy writeup (Phase 2 Task
// 2.6).
describe("pages repository", () => {
  // **One page, not two, since SPEC §25** — Mitchell, 2026-09-12: *"Only 1
  // notebook per trip is always generated, this is undeletable notebook that
  // needs to be created on every new trip."* Counted off `DEFAULT_TEMPLATES`
  // rather than hard-coded, so the next change to what a trip is seeded with is
  // one edit rather than a number in three places.
  it("lazily instantiates the default pages on first list", async () => {
    const { tripId } = await seedTrip();
    const first = await listPages(tripId);
    expect(first.map((p) => p.title).sort()).toEqual(SEEDED_TITLES_SORTED);
    expect(first).toHaveLength(DEFAULT_TEMPLATES.length);
    const second = await listPages(tripId); // idempotent — no duplicate instantiation
    expect(second).toHaveLength(DEFAULT_TEMPLATES.length);
  });

  // M30 (ADR-056, amended 2026-10-03): the notebooks, in order, and the
  // Overview's cards name the other three by the seed key each row was written
  // with — read back from the database, so a seeder whose links name a key no
  // row carries fails here. The Overview and Today (M52) refuse to go.
  it("seeds the notebooks, links the Overview to the other three by seed key, and lets those three be deleted", async () => {
    const { tripId } = await seedTrip();
    const entries = await listPageEntries(tripId);
    expect(entries.map((p) => p.title)).toEqual(SEEDED_TITLES);
    const [overview, , ...siblings] = entries;
    const doc = (await getPage(overview!.id))!.content;
    const linked = [...JSON.stringify(doc).matchAll(/"kind":"seed","seedKey":"([^"]+)"/g)].map((m) => m[1]);
    expect(linked).toEqual(siblings.map((s) => s.seedKey));
    // What a link card and the index print, from the stored document.
    expect(entries.find((p) => p.title === "Money")!.preview).toEqual({
      firstLine: "What the trip costs, day by day, against the budget.",
      // The chart, the two pies, the breakdown and "Who owes what" (M19 part 2).
      widgetCount: 5,
    });
    // The public list stays `PageSummary`, with no preview on it.
    expect(Object.keys((await listPages(tripId))[0]!)).not.toContain("preview");
    const money = siblings.find((p) => p.title === "Money")!;
    const outcome = await executePageCommand({ type: "DeletePage", tripId, pageId: money.id }, "user-1");
    expect(outcome.ok).toBe(true);
    expect((await listPages(tripId)).map((p) => p.title)).toEqual([`Overview — ${TRIP_NAME}`, "Today", "Before you go", "Bookings"]);
  });

  // §25: the Overview *"appears in the Notebook index like any other page"* and
  // its delete control *"refuses with a reason"* rather than being hidden — so
  // the refusal has to be real at the server, where a keyboard shortcut or a
  // direct call lands.
  //
  // **Through the command now.** `deletePage` was this refusal's home when the
  // table was the source of truth; it is `decidePageCommand`'s since page
  // writes became events, and the message is unchanged so a reader cannot tell
  // which one refused them.
  it("refuses to delete the seeded Overview, and says why", async () => {
    const { tripId } = await seedTrip();
    const [overview] = await listPages(tripId);
    const outcome = await executePageCommand(
      { type: "DeletePage", tripId, pageId: overview!.id },
      "user-1",
    );
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.error.code).toBe("page-undeletable");
    expect(!outcome.ok && outcome.error.message).toContain("comes with the trip");
    // Still there, which is the half that would matter to a person.
    expect(await getPage(overview!.id)).not.toBeNull();
  });

  // **The refusal used to be removable through the front door, and now it
  // cannot be reached at all.**
  //
  // `updatePage` stored `input.context` whole, and `PageContext.kind` was what
  // marked the Overview — so a PATCH carrying `{ tripId }` and nothing else
  // stripped the marker, and the next DELETE removed the page every trip is
  // supposed to keep (CodeRabbit, PR 170). That was fixed by carrying the
  // stored `kind` across.
  //
  // `EditPage` has no `context` field AT ALL, so the abuse is now structural
  // rather than guarded: there is no request that can carry a marker, in
  // either direction; since M43 the marker is `pages.kind`, which no input
  // carries at all. This asserts the property survives the move — both
  // halves, the same two abuses the old pair of tests covered.
  it("an edit cannot strip the Overview's marker, nor grant it", async () => {
    const { tripId } = await seedTrip();
    const [overview] = await listPages(tripId);

    const edited = await executePageCommand(
      { type: "EditPage", tripId, pageId: overview!.id, title: "Renamed" },
      "user-1",
    );
    expect(edited.ok).toBe(true);
    expect(edited.ok && edited.page?.kind, "the marker is identity").toBe("overview");
    const stillRefused = await executePageCommand(
      { type: "DeletePage", tripId, pageId: overview!.id },
      "user-1",
    );
    expect(!stillRefused.ok && stillRefused.error.code).toBe("page-undeletable");

    // The other direction: an ordinary page cannot promote itself, so it stays
    // deletable however it is edited.
    const mineId = randomUUID();
    await executePageCommand(
      { type: "CreatePage", tripId, pageId: mineId, title: "Mine", context: { tripId }, content: newPageDoc([]) },
      "user-1",
    );
    const promoted = await executePageCommand(
      { type: "EditPage", tripId, pageId: mineId, title: "Mine, renamed" },
      "user-1",
    );
    expect(promoted.ok && promoted.page?.kind, "a page cannot promote itself").toBeUndefined();
    expect((await executePageCommand({ type: "DeletePage", tripId, pageId: mineId }, "user-1")).ok).toBe(true);
  });

  // M43 decision 3: the Overview reads as its trip's until somebody names it.
  // Every read is checked — the list, the app's list, one page, and the page an
  // edit hands back — because each is a separate place the row becomes a title.
  it("shows the Overview under the trip's current name, and a name somebody gave it as given", async () => {
    const { tripId } = await seedTrip();
    await executeTripCommand({ type: "SetTripName", tripId, name: "Rome, at last" }, "user-1");
    const [overview] = await listPages(tripId);
    expect(overview!.title).toBe("Overview — Rome, at last");
    expect((await listPageEntries(tripId))[0]!.title).toBe("Overview — Rome, at last");
    expect((await getPage(overview!.id))!.title).toBe("Overview — Rome, at last");
    const touched = await executePageCommand(
      { type: "EditPage", tripId, pageId: overview!.id, content: newPageDoc([]) },
      "user-1",
    );
    expect(touched.ok && touched.page?.title).toBe("Overview — Rome, at last");

    const named = await executePageCommand({ type: "EditPage", tripId, pageId: overview!.id, title: "Our plan" }, "user-1");
    expect(named.ok && named.page?.title).toBe("Our plan");
    await executeTripCommand({ type: "SetTripName", tripId, name: "Rome, again" }, "user-1");
    expect((await listPages(tripId))[0]!.title).toBe("Our plan");
    expect((await getPage(overview!.id))!.title).toBe("Our plan");
  });

  // The plan's "saving the derived text unchanged must not freeze it". A v1 or
  // MCP client edits by sending back the page it read, title and all, and that
  // title is the derived one; stored, the Overview would stop following the trip.
  it("an Overview edited through v1 with the title it was shown keeps following the trip's name", async () => {
    const owner = `pages-v1-${randomUUID().slice(0, 8)}`;
    await upsertUser({ id: owner, email: null, name: null, image: null });
    const premium = livePlanVersion("premium");
    await issueGrant({ userId: owner, planId: premium.planId, planVersion: premium.version, source: "admin", grantedBy: "test-fixture", expiresAt: null });
    const minted = await mintToken(owner, { name: "pages", scopes: ["notebook:read", "notebook:write"], tripIds: null, expiresInDays: 30 });
    if (!minted.ok) throw new Error(minted.reason);
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: TRIP_NAME }, owner);
    const [overview] = await listPages(tripId);
    const res = await PATCH_V1(
      new Request("http://localhost/x", {
        method: "PATCH",
        headers: { authorization: `Bearer ${minted.created.secret}`, "content-type": "application/json" },
        body: JSON.stringify({ title: overview!.title, content: newPageDoc([{ type: "paragraph", content: [{ type: "text", text: "Ours" }] }]) }),
      }),
      { params: Promise.resolve({ tripId, pageId: overview!.id }) },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(JSON.stringify((await getPage(overview!.id))!.content), "the edit's content is saved").toContain("Ours");
    await executeTripCommand({ type: "SetTripName", tripId, name: "Rome, at last" }, owner);
    expect((await getPage(overview!.id))!.title).toBe("Overview — Rome, at last");
  });

  // A client that read the Overview before a co-traveller renamed the trip
  // sends back the title under the OLD name; that is still the shown title.
  it("an Overview title read before a trip rename, sent back after it, keeps following the trip's name", async () => {
    const { tripId } = await seedTrip();
    const [overview] = await listPages(tripId);
    const shown = overview!.title;
    await executeTripCommand({ type: "SetTripName", tripId, name: "Rome, at last" }, "user-1");
    const sent = await executePageCommand({ type: "EditPage", tripId, pageId: overview!.id, title: shown }, "user-1");
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect((await getPage(overview!.id))!.title).toBe("Overview — Rome, at last");

    // The same, under a name a rename gave rather than the one it was created with.
    const resent = await executePageCommand({ type: "EditPage", tripId, pageId: overview!.id, title: "Overview — Rome, at last" }, "user-1");
    expect(resent.ok, JSON.stringify(resent)).toBe(true);
    await executeTripCommand({ type: "SetTripName", tripId, name: "Rome, again" }, "user-1");
    expect((await getPage(overview!.id))!.title).toBe("Overview — Rome, again");
  });

  // KI-6 regression. Two concurrent first visits (two tabs, or a double-fetch)
  // both observe zero rows before either has inserted, so both seed; only the
  // `pages_seed_key_unique` partial index (on the title until 2026-09-27) stops
  // the second one landing.
  //
  // The pool warm-up is load-bearing, not incidental: with a cold pool the
  // second listPages() has to open a fresh Postgres connection (TCP + auth)
  // while the first reuses a live one, so the first reliably finishes both
  // inserts before the second even issues its SELECT and the race never
  // happens. Pre-opening the connections removes that handicap. Verified: on
  // the pre-fix code this test reports 4 pages ("Trip Overview", "Trip
  // Overview", "Day Sheet", "Day Sheet"); without the warm-up it passed even
  // unfixed. ("Day Sheet" is what that seed was called then; it is "Day
  // overview" now — the observation is quoted as it was recorded.)
  it("does not duplicate default pages when two first visits race", async () => {
    const { tripId } = await seedTrip();
    await Promise.all([0, 1, 2, 3].map(() => db.execute(sql`select 1`)));

    const [a, b] = await Promise.all([listPages(tripId), listPages(tripId)]);

    expect(a.map((p) => p.title).sort()).toEqual(SEEDED_TITLES_SORTED);
    expect(b.map((p) => p.title).sort()).toEqual(SEEDED_TITLES_SORTED);
    const after = await listPages(tripId);
    expect(after.map((p) => p.title).sort()).toEqual(SEEDED_TITLES_SORTED);
  });

  // Found by walking the Notebook index in a browser on 2026-09-03, not by a
  // test: a notebook created through the index appeared FIRST on the next
  // read, while `NotebookScreen.handleCreate` had just appended it to the end
  // of its own list. `listPages` was a bare `SELECT … WHERE` with no ORDER BY,
  // so Postgres returned rows in physical order — which an UPDATE changes,
  // because it writes a new row version.
  //
  // **The clock is frozen, and that is what makes this test worth having.**
  // The first version ran on the real clock and passed locally while failing in
  // CI, because the bug only appears when seeding and creating land in the SAME
  // millisecond — which a fast runner does and a slow container does not. With
  // Date frozen, the collision happens every run. Only `Date` is faked, not
  // timers: this suite does real I/O against Postgres, and faking `setTimeout`
  // would hang the driver.
  it("returns notebooks in a stable order that an edit does not disturb", async () => {
    const { tripId } = await seedTrip();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-03T02:00:00.000Z"));
      const seeded = await listPages(tripId);
      // The prebuilt pair comes back in `instantiateDefaults` order, which is
      // the order SPEC §7 names them in — not whichever the database felt like.
      expect(seeded.map((p) => p.title)).toEqual(SEEDED_TITLES);

      // Created on the very millisecond the seeding ran. This is the case that
      // broke CI: seeds stamped forward from `startedAt` tied with it, and the
      // random-UUID tiebreaker put "Packing" in the middle of the list.
      const mineId = randomUUID();
      await executePageCommand(
        { type: "CreatePage", tripId, pageId: mineId, title: "Packing", context: { tripId }, content: newPageDoc() },
        "user-1",
      );
      expect((await listPages(tripId)).map((p) => p.title)).toEqual([...SEEDED_TITLES, "Packing"]);

      // Edit the first row, then the last. Neither may move — this is the half
      // that catches the physical-order reshuffle, since an UPDATE writes a new
      // row version.
      // Titles that DIFFER, because a no-op edit now writes no event and
      // therefore no row version — and a row that was never rewritten cannot
      // demonstrate that a rewrite does not reorder the list.
      await executePageCommand({ type: "EditPage", tripId, pageId: seeded[0]!.id, title: "Touched" }, "user-1");
      await executePageCommand({ type: "EditPage", tripId, pageId: mineId, title: "Packing, touched" }, "user-1");
      expect((await listPages(tripId)).map((p) => p.title)).toEqual([
        "Touched",
        ...SEEDED_TITLES.slice(1),
        "Packing, touched",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // `listPages` has always been typed `Promise<PageSummary[]>` while returning
  // full `Page` rows, so every notebook's whole document went over the wire and
  // `PageSummary.parse` stripped it in the BROWSER, after the download. The
  // Notebooks menu re-reads this list on every open (Copilot, PR #126).
  it("returns summaries, not whole documents — no notebook content crosses the wire", async () => {
    const { tripId } = await seedTrip();
    await listPages(tripId);
    await executePageCommand(
      {
        type: "CreatePage",
        tripId,
        pageId: randomUUID(),
        title: "Heavy",
        context: { tripId },
        content: newPageDoc([{ type: "paragraph", content: [{ type: "text", text: "x".repeat(5000) }] }]),
      },
      "user-1",
    );

    const listed = await listPages(tripId);
    for (const summary of listed) {
      expect(summary).not.toHaveProperty("content");
    }
    // The rest of the summary is still there — a projection, not a truncation.
    const heavy = listed.find((p) => p.title === "Heavy")!;
    expect(heavy.actorId).toBe("user-1");
    expect(heavy.context.tripId).toBe(tripId);
    expect(typeof heavy.updatedAt).toBe("string");
    // And the document itself is still readable one page at a time.
    expect((await getPage(heavy.id))!.content).toBeDefined();
  });

  it("creates, reads, updates, deletes a page", async () => {
    const { tripId } = await seedTrip();
    const pageId = randomUUID();
    const created = await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: "Notes", context: { tripId }, content: newPageDoc() },
      "user-1",
    );
    expect(created.ok && created.page?.title).toBe("Notes");
    const fetched = await getPage(pageId);
    expect(fetched!.id).toBe(pageId);
    const updated = await executePageCommand(
      { type: "EditPage", tripId, pageId, title: "Renamed" },
      "user-1",
    );
    expect(updated.ok && updated.page?.title).toBe("Renamed");
    expect((updated.ok && updated.page!.updatedAt) >= fetched!.updatedAt).toBe(true);
    expect((await executePageCommand({ type: "DeletePage", tripId, pageId }, "user-1")).ok).toBe(true);
    expect(await getPage(pageId)).toBeNull();
  });

  // M58 D6: the AI tools and the v1 API write a poll they cannot give an id
  // (the id is minted at insert), and a poll without one cannot be voted on.
  it("mints a poll's id when the page that holds it is saved, and keeps it on the next save", async () => {
    const { tripId } = await seedTrip();
    const pageId = randomUUID();
    const poll = { type: "macro", attrs: { name: "poll", params: { question: "Where to eat?", options: "Ramen, Sushi" } } };
    const created = await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: "Votes", context: { tripId }, content: newPageDoc([poll as unknown as PageNode]) },
      "user-1",
    );
    expect(created.ok).toBe(true);
    const idOf = async () => {
      const stored = (await getPage(pageId))!.content.content[0] as unknown as { attrs: { params: { pollId?: string } } };
      return stored.attrs.params.pollId;
    };
    const minted = await idOf();
    expect(minted).toMatch(/^[0-9a-f-]{36}$/);
    expect(await pollOnTrip(tripId, minted!)).toMatchObject({ question: "Where to eat?" });
    // Saved again as the client read it back the id is never replaced.
    const stored = (await getPage(pageId))!.content;
    expect((await executePageCommand({ type: "EditPage", tripId, pageId, content: stored }, "user-1")).ok).toBe(true);
    expect(await idOf()).toBe(minted);
  });

  // M58 round 4: an MCP/v1 client that rewrites a poll from its question and
  // options drops the pollId; the stored id must survive or the votes orphan.
  it("keeps a stored poll's id when a write drops it, so its votes still count", async () => {
    const { tripId } = await seedTrip();
    const pageId = randomUUID();
    const poll = { type: "macro", attrs: { name: "poll", params: { question: "Where to eat?", options: "Ramen, Sushi" } } };
    await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: "Votes", context: { tripId }, content: newPageDoc([poll as unknown as PageNode]) },
      "user-1",
    );
    const idOf = async () =>
      ((await getPage(pageId))!.content.content[0] as unknown as { attrs: { params: { pollId?: string } } }).attrs.params.pollId!;
    const minted = await idOf();
    const before = (await pollOnTrip(tripId, minted))!;
    expect(await castVote(tripId, "user-1", before, ["Ramen"], "2026-01-01")).toEqual({ ok: true });
    const stripped = { ...poll, attrs: { ...poll.attrs, params: { question: "Where to eat?", options: "Ramen, Sushi" } } };
    const rewrite = await executePageCommand(
      { type: "EditPage", tripId, pageId, content: newPageDoc([stripped as unknown as PageNode]) },
      "user-1",
    );
    expect(rewrite.ok).toBe(true);
    expect(await idOf()).toBe(minted);
    const after = (await pollOnTrip(tripId, minted))!;
    expect((await tallyFor(tripId, [after], "2026-01-01")).get(minted)?.counts).toMatchObject({ Ramen: 1 });
  });

  // M58 round 5: ids follow the question, never the position. A stripped
  // rewrite that puts a new poll first must not shift A's votes onto it.
  it("keeps each stored poll's id by question when a rewrite drops the ids and adds a poll in front", async () => {
    const { tripId } = await seedTrip();
    const pageId = randomUUID();
    const poll = (question: string) => ({ type: "macro", attrs: { name: "poll", params: { question, options: "Ramen, Sushi" } } });
    await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: "Votes", context: { tripId }, content: newPageDoc([poll("A"), poll("B")] as unknown as PageNode[]) },
      "user-1",
    );
    const idsOf = async () =>
      ((await getPage(pageId))!.content.content as unknown as { attrs: { params: { pollId: string } } }[]).map((n) => n.attrs.params.pollId);
    const [idA, idB] = await idsOf();
    const rewrite = await executePageCommand(
      { type: "EditPage", tripId, pageId, content: newPageDoc([poll("C"), poll("A"), poll("B")] as unknown as PageNode[]) },
      "user-1",
    );
    expect(rewrite.ok).toBe(true);
    const [idC, afterA, afterB] = await idsOf();
    expect([afterA, afterB]).toEqual([idA, idB]);
    expect([idA, idB]).not.toContain(idC);
  });

  // M43 decision 2: the Overview is a column, and the database holds one per
  // trip. Raw, under the command pipeline, because the index is the guard that
  // still holds when a code path gets the rule wrong.
  it("refuses a second Overview on one trip at the database", async () => {
    const { tripId } = await seedTrip();
    await listPages(tripId);
    let cause: { code?: string; constraint?: string } | undefined;
    try {
      await db.execute(sql`
        insert into pages (id, trip_id, title, context, content, created_at, updated_at, actor_id, kind)
        values (${randomUUID()}, ${tripId}, 'Overview', ${JSON.stringify({ tripId })}::jsonb,
                '{"type":"doc","content":[]}'::jsonb, now(), now(), 'system', 'overview')`);
    } catch (error) {
      cause = (error as { cause?: { code?: string; constraint?: string } }).cause;
    }
    expect(cause?.constraint).toBe("pages_overview_unique");
  });

  // While both builds are live, the one before M43 seeds a trip's Overview with
  // its key and no `kind`, after 0070's backfill has run. The Overview is the
  // row keyed `overview`, as the fold says, whatever the column holds.
  it("finds an Overview keyed by the build before M43 as the trip's Overview", async () => {
    const { tripId } = await seedTrip();
    const pageId = randomUUID();
    await db.execute(sql`
      insert into pages (id, trip_id, title, context, content, created_at, updated_at, actor_id, seed_key, kind)
      values (${pageId}, ${tripId}, 'Overview', ${JSON.stringify({ tripId })}::jsonb,
              '{"type":"doc","content":[]}'::jsonb, now(), now(), 'system', 'overview', null)`);
    const overview = (await listPages(tripId)).find((p) => p.kind === OVERVIEW_KIND);
    expect(overview?.id).toBe(pageId);
  });

  // The hole decision 2 closed: the old `kind` marker in a create's context made a
  // second, undeletable Overview. Only seeding sets a page's kind now, so the
  // marker is dropped and the page is an ordinary, deletable notebook.
  it("an editor's create naming the Overview's old marker makes an ordinary page", async () => {
    const { tripId } = await seedTrip();
    await entitleAccounts(["user-1"]); // so the granted editor keeps their role (M20)
    await grantMembership(db, { tripId, userId: "user-2", role: "editor", invitedBy: "user-1", now: new Date().toISOString() });
    currentUserId = "user-2";
    try {
      const res = await POST(
        new Request(`http://test/api/trips/${tripId}/pages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Overview", context: { tripId, kind: OVERVIEW_KIND }, content: { type: "doc", content: [] } }),
        }),
        { params: Promise.resolve({ tripId }) },
      );
      expect(res.status).toBe(201);
      const { page } = await res.json();
      const deleted = await executePageCommand({ type: "DeletePage", tripId, pageId: page.id }, "user-2");
      expect(deleted.ok || deleted.error.message, "it deletes like any page").toBe(true);
    } finally {
      currentUserId = "user-1";
    }
  });
});
