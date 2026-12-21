import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPT_OUT_REASON } from "@/lib/net";

// ADR-099 decision 4: a write is optimistic unless it opts out, and the opt-out
// list only shrinks. This pins both halves: every `optimistic: false` (the
// function, its family and its reason) and every write that carries `affects`, so
// one cannot be converted back unnoticed. Adding an opt-out means adding a row
// here, which is the review moment; converting a write means deleting its row and
// adding it to OPTIMISTIC; an `optimistic: false` that is not in the list, or one
// whose reason changed, fails. M69 part 6 converted the trip's cover writes and opted out
// the member, invite and notebook-page writes, whose screens hold the state they show; what stays opted out is never-optimistic, a write
// with no cached read, one whose result only the server can compute, or one of the
// "other" kinds (chat, polls, snapshots, reviews, publish, preferences) that
// M69 leaves for later.
//
// It reads the source because the thing pinned is what is WRITTEN at each call
// site, and no test can call all ~60 writes with the right arguments to find out.
// (`send()` itself refuses a write that names no opt-out at runtime: `net.test.ts`.)

const NYC = "NOT_YET_CONVERTED";
const ID = "NEEDS_SERVER_ID";
const NOREAD = "NO_CACHED_READ";
const SERVER = "SERVER_RESULT";

/** `file:function family REASON`, one per `optimistic: false`, in source order. */
const PINNED = [
  // apiClient.ts — trip
  `apiClient.ts:createTrip trip ${ID}`,
  `apiClient.ts:sendTripCommand units OWN_QUEUE`,
  `apiClient.ts:postBatch units OWN_QUEUE`,
  `apiClient.ts:duplicateTrip trip ${ID}`,
  `apiClient.ts:leaveTrip trip ${NOREAD}`,
  `apiClient.ts:resetDemoData admin ADMIN`,
  // chat and polls
  `apiClient.ts:postChatMessage chat ${NYC}`,
  `apiClient.ts:writeChatMessage chat ${NYC}`,
  `apiClient.ts:markChatRead chat ${NYC}`,
  `apiClient.ts:callPoll poll ${NYC}`,
  // members, invites, guests
  `apiClient.ts:createTripInvite trip ${ID}`,
  // (People keeps the access it shows in its own state, so a member or invite write has no cached read to show on)
  `apiClient.ts:revokeTripInvite trip ${NOREAD}`,
  `apiClient.ts:writeMember trip ${NOREAD}`,
  `apiClient.ts:createGuest trip ${ID}`,
  `apiClient.ts:updateGuest trip ${NOREAD}`,
  `apiClient.ts:removeGuest trip ${NOREAD}`,
  `apiClient.ts:linkGuest trip ${NOREAD}`,
  `apiClient.ts:unlinkGuest trip ${NOREAD}`,
  `apiClient.ts:acceptInvite trip ${ID}`,
  // suggestions
  `apiClient.ts:createTripSuggestion trip ${NYC}`,
  `apiClient.ts:resolveSuggestionChange trip ${SERVER}`,
  `apiClient.ts:acceptSuggestionChanges trip ${SERVER}`,
  // covers
  // (a playbook day's cover is held in the screen's own state, so it has no cached read to show on)
  `apiClient.ts:putCover cover ${NOREAD}`,
  `apiClient.ts:putCoverUrl cover COVER_LINK`,
  `apiClient.ts:deleteCover cover ${NOREAD}`,
  `apiClient.ts:setSavedDayCoverPosition cover ${NOREAD}`,
  // snapshots and shares. A family is the resource a write changes (net.ts): restoring a snapshot
  // reverts the TRIP, so it is `trip` where saving, renaming and deleting one are `snapshot`; a
  // share's create and revoke are both `share`.
  `apiClient.ts:saveTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:renameTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:deleteTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:restoreTripSnapshot trip ${SERVER}`,
  `apiClient.ts:createTripShare share ${ID}`,
  `apiClient.ts:revokeTripShare share ${NYC}`,
  `apiClient.ts:cloneSharedTrip trip ${ID}`,
  // preferences, saved days, publishing, reviews, reports
  `apiClient.ts:updatePreferences preferences ${NYC}`,
  `apiClient.ts:createSavedDay saved-day ${ID}`,
  `apiClient.ts:deleteSavedDay saved-day ${NYC}`,
  `apiClient.ts:insertSavedDay trip ${SERVER}`,
  `apiClient.ts:publishSavedDay publish ${NYC}`,
  `apiClient.ts:unpublishSavedDay publish ${NYC}`,
  `apiClient.ts:putReview review ${NYC}`,
  `apiClient.ts:deleteReview review ${NYC}`,
  `apiClient.ts:createReport report ${NYC}`,
  `apiClient.ts:actOnReport admin ADMIN`,
  // the assistant
  `apiClient.ts:askAssistant assistant ASSISTANT`,
  `apiClient.ts:stopAsk assistant ASSISTANT`,
  `apiClient.ts:postTurnOutcome assistant ASSISTANT`,
  `apiClient.ts:applyAssistantProposal assistant ASSISTANT`,
  // pagesClient.ts
  `pagesClient.ts:createPageShare page ${ID}`,
  `pagesClient.ts:revokePageShare page ${NYC}`,
  `pagesClient.ts:createPage page ${ID}`,
  // (PageScreen and NotebookScreen hold the page and the list they show, so a save or a delete has no cached read to show on)
  `pagesClient.ts:updatePage page UNLOAD_FLUSH`,
  `pagesClient.ts:updatePage page ${NOREAD}`,
  `pagesClient.ts:deletePage page ${NOREAD}`,
  `pagesClient.ts:pageWrite page ${SERVER}`,
  // savedNotebooksClient.ts
  `savedNotebooksClient.ts:saveNotebookAsTemplate notebook ${NYC}`,
  `savedNotebooksClient.ts:deleteSavedNotebook notebook ${NYC}`,
  `savedNotebooksClient.ts:instantiateSavedNotebook notebook ${ID}`,
  // account, sign-in and the app lock (M69 part 4)
  `CloseAccountSection.tsx:CloseAccountSection account ACCOUNT`,
  `ConnectedAppsSection.tsx:ConnectedAppsSection account ACCOUNT`,
  `PlanSection.tsx:PlanSection account MONEY`,
  `TokensSection.tsx:TokensSection account ACCOUNT`,
  `TokensSection.tsx:TokensSection account ACCOUNT`,
  `TwoStepSection.tsx:TwoStepSection account ACCOUNT`,
  `useReferralLink.ts:mintReferralCode account ACCOUNT`,
  `mfaClient.ts:post account AUTH`,
  `pwaLock.ts:post account AUTH`,
  // the operator console, plans, consent and import (M69 part 5)
  `AccountGrants.tsx:AccountGrants admin ADMIN`,
  `AccountMfaReset.tsx:AccountMfaReset admin ADMIN`,
  `AccountTestMode.tsx:AccountTestMode admin ADMIN`,
  `AgentsTab.tsx:AgentsTab admin ADMIN`,
  `GrantForm.tsx:GrantForm admin ADMIN`,
  `PlansScreen.tsx:PlansScreen account MONEY`,
  `ConsentScreen.tsx:ConsentScreen account ACCOUNT`,
  `ImportTripButton.tsx:ImportTripButton trip ${ID}`,
];

/**
 * `file:function family`, one per write that carries `affects`, in source order.
 * Taking a row off this list, or adding one, is a change to what the screen shows
 * before the server answers, so it is reviewed.
 */
const OPTIMISTIC = [
  `apiClient.ts:putCover cover`,
  `apiClient.ts:deleteCover cover`,
  `apiClient.ts:setTripCoverPosition cover`,
];

/**
 * The cover, notebook-page and trip writes M69 part 6 names, by the function that holds
 * the `send(` call. Each is optimistic or opts out for a reason that is not "not
 * yet converted": none is left behind by accident.
 */
const NAMED_BY_THE_PLAN = [
  "putCover",
  "deleteCover",
  "setTripCoverPosition",
  "setSavedDayCoverPosition",
  "updatePage",
  "deletePage",
  "pageWrite",
  "leaveTrip",
  "createTripInvite",
  "revokeTripInvite",
  "writeMember",
  "updateGuest",
  "removeGuest",
  "linkGuest",
  "unlinkGuest",
  "resolveSuggestionChange",
  "acceptSuggestionChanges",
  "restoreTripSnapshot",
  "insertSavedDay",
];

// Paths from `lib/`. Account, sign-in and console writes (M69 parts 4 and 5) sit in components, so a row
// names the file and the top-level function or component around the call.
const FILES = [
  "apiClient.ts",
  "pagesClient.ts",
  "savedNotebooksClient.ts",
  "../components/account/CloseAccountSection.tsx",
  "../components/account/ConnectedAppsSection.tsx",
  "../components/account/PlanSection.tsx",
  "../components/account/TokensSection.tsx",
  "../components/account/TwoStepSection.tsx",
  "../components/account/useReferralLink.ts",
  "mfaClient.ts",
  "pwaLock.ts",
  "../components/admin/AccountGrants.tsx",
  "../components/admin/AccountMfaReset.tsx",
  "../components/admin/AccountTestMode.tsx",
  "../components/admin/AgentsTab.tsx",
  "../components/admin/GrantForm.tsx",
  "../components/plans/PlansScreen.tsx",
  "../components/oauth/ConsentScreen.tsx",
  "../components/home/ImportTripButton.tsx",
];

/** What `scan` could not account for, and the opt-out rows it did read. */
type Scan = { rows: string[]; optimistic: string[]; problems: string[] };

function enclosingFunction(source: string, index: number): string {
  const names = [...source.slice(0, index).matchAll(/^(?:export )?(?:async )?function (\w+)|^(?:export )?const (\w+) =/gm)];
  const last = names.at(-1);
  return last?.[1] ?? last?.[2] ?? "?";
}

/** Each `send(...)` call's text, by balanced parentheses. */
function sendCalls(source: string): { text: string; index: number }[] {
  const calls: { text: string; index: number }[] = [];
  for (const match of source.matchAll(/(?<![\w.])send\(/g)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (depth > 0 && end < source.length) {
      const char = source[end++];
      if (char === "(") depth++;
      else if (char === ")") depth--;
    }
    calls.push({ text: source.slice(match.index, end), index: match.index });
  }
  return calls;
}

function scan(source: string, file: string): Scan {
  const rows: string[] = [];
  const optimistic: string[] = [];
  const problems: string[] = [];
  for (const match of source.matchAll(/\{[^{}]*?optimistic\s*:\s*false[^{}]*?\}/g)) {
    const family = /family: "([\w-]+)"/.exec(match[0])?.[1] ?? "?";
    const reason = /reason: OPT_OUT_REASON\.(\w+)/.exec(match[0])?.[1] ?? "?";
    rows.push(`${basename(file)}:${enclosingFunction(source, match.index)} ${family} ${reason}`);
  }
  // A literal this regex cannot read (a nested brace) must not slip past the pin.
  if (rows.length !== (source.match(/optimistic\s*:\s*false/g)?.length ?? 0)) {
    problems.push(`${file}: every \`optimistic: false\` must sit in a flat object literal`);
  }
  // The row scan above only finds opt-outs that exist. A write that has none, or whose opt-out
  // lives in a const elsewhere, shows up there as nothing at all, so look at every `send(` for a
  // request that is not a plain read. The one pass-through is `writeGuest`'s `...optOut`: its
  // callers hold the flat literals, and the rows above pin them.
  for (const { text, index } of sendCalls(source)) {
    const mayWrite = /method|\.\.\./.test(text);
    const affects = /\baffects\s*:/.test(text);
    if (affects) {
      optimistic.push(`${basename(file)}:${enclosingFunction(source, index)} ${/family: "([\w-]+)"/.exec(text)?.[1] ?? "?"}`);
    }
    if (mayWrite && !affects && !/optimistic\s*:\s*false/.test(text) && !/\.\.\.optOut\b/.test(text)) {
      problems.push(`${file}:${enclosingFunction(source, index)}: a write with no flat opt-out`);
    }
  }
  return { rows, optimistic, problems };
}

function scanFile(file: string): Scan {
  const result = scan(readFileSync(join(__dirname, file), "utf8"), file);
  expect(result.problems).toEqual([]);
  return result;
}

const optOutsIn = (file: string): string[] => scanFile(file).rows;
const optimisticIn = (file: string): string[] => scanFile(file).optimistic;

describe("the scan itself", () => {
  const send = (request: string, options: string) =>
    `export async function f() {\n  return send(${request}, ${options});\n}\n`;
  const POST = '{ path: "/api/x", method: "POST" }';

  it("sees a write that was added with no opt-out", () => {
    const { problems } = scan(send(POST, '{ family: "trip", scope }'), "x.ts");
    expect(problems).toEqual([expect.stringMatching(/f: a write with no flat opt-out/)]);
  });

  it("sees a write whose opt-out comes from a shared const", () => {
    const { problems } = scan(send(POST, "{ ...SHARED_OPT_OUT, scope }"), "x.ts");
    expect(problems).toEqual([expect.stringMatching(/f: a write with no flat opt-out/)]);
  });

  it("reads `optimistic:false` without the space, so it is neither missed nor miscounted", () => {
    const { rows, problems } = scan(
      send(POST, '{ family: "trip", optimistic:false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED }'),
      "x.ts",
    );
    expect(problems).toEqual([]);
    expect(rows).toEqual(["x.ts:f trip NOT_YET_CONVERTED"]);
  });

  it("takes a write that names its `affects` for an optimistic one, and does not ask it for an opt-out", () => {
    const { rows, optimistic, problems } = scan(send(POST, '{ family: "trip", affects: [{ key: "k" }] }'), "x.ts");
    expect({ rows, optimistic, problems }).toEqual({ rows: [], optimistic: ["x.ts:f trip"], problems: [] });
  });

  it("does not take a read for a write", () => {
    expect(scan(send('{ path: "/api/x" }', "{ family: \"trip\" }"), "x.ts")).toEqual({
      rows: [],
      optimistic: [],
      problems: [],
    });
  });

  it("is not satisfied by comparing nothing to nothing: each pinned file has opt-outs to read", () => {
    for (const file of FILES) {
      expect(optOutsIn(file).length, `${file} has no opt-out rows to scan`).toBeGreaterThan(0);
    }
  });
});

describe("the optimistic opt-out list", () => {
  it("is exactly the pinned list: every write opts out, and none opts out unlisted", () => {
    expect(FILES.flatMap(optOutsIn)).toEqual(PINNED);
  });

  it("is exactly the optimistic list: no write is converted to or from optimism unreviewed", () => {
    expect(FILES.flatMap(optimisticIn)).toEqual(OPTIMISTIC);
  });

  it("leaves none of the writes the plan names as not yet converted", () => {
    // Read from the source, not from the pinned lists above: this is about what the code says now.
    const fn = (row: string) => row.split(":")[1]!.split(" ")[0]!;
    const optedOut = FILES.flatMap(optOutsIn);
    const optimistic = new Set(FILES.flatMap(optimisticIn).map(fn));
    const stillTagged = optedOut.filter((row) => row.endsWith(` ${NYC}`)).map(fn);
    expect(stillTagged.filter((name) => NAMED_BY_THE_PLAN.includes(name))).toEqual([]);
    // ...and each is accounted for one way or the other, so a name that stops matching a function is noticed.
    const optedOutFns = new Set(optedOut.map(fn));
    expect(NAMED_BY_THE_PLAN.filter((name) => !optimistic.has(name) && !optedOutFns.has(name))).toEqual([]);
  });

  it("gives each opt-out a reason that exists", () => {
    const known = new Set(Object.keys(OPT_OUT_REASON));
    const used = FILES.flatMap(optOutsIn).map((row) => row.split(" ")[2]!);
    expect(used.filter((reason) => !known.has(reason))).toEqual([]);
  });
});
