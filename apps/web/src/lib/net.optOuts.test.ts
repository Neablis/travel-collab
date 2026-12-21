import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPT_OUT_REASON } from "@/lib/net";

// ADR-099 decision 4: a write is optimistic unless it opts out, and the opt-out
// list only shrinks. Until part 6 makes the default real, EVERY write in the three
// client modules opts out, so this pins the whole list: the function, its family
// and its reason. Adding a write means adding a row here, which is the review
// moment; converting one means deleting its row; an `optimistic: false` that is not
// in the list, or one whose reason changed, fails.
//
// It reads the source because the thing pinned is what is WRITTEN at each call
// site, and no test can call all ~60 writes with the right arguments to find out.
// (`send()` itself refuses a write that names no opt-out at runtime: `net.test.ts`.)

const NYC = "NOT_YET_CONVERTED";
const ID = "NEEDS_SERVER_ID";

/** `file:function family REASON`, one per `optimistic: false`, in source order. */
const PINNED = [
  // apiClient.ts — trip
  `apiClient.ts:createTrip trip ${ID}`,
  `apiClient.ts:sendTripCommand units OWN_QUEUE`,
  `apiClient.ts:postBatch units OWN_QUEUE`,
  `apiClient.ts:duplicateTrip trip ${ID}`,
  `apiClient.ts:leaveTrip trip ${NYC}`,
  `apiClient.ts:resetDemoData admin ADMIN`,
  // chat and polls
  `apiClient.ts:postChatMessage chat ${NYC}`,
  `apiClient.ts:writeChatMessage chat ${NYC}`,
  `apiClient.ts:markChatRead chat ${NYC}`,
  `apiClient.ts:callPoll poll ${NYC}`,
  // members, invites, guests
  `apiClient.ts:createTripInvite trip ${NYC}`,
  `apiClient.ts:revokeTripInvite trip ${NYC}`,
  `apiClient.ts:writeMember trip ${NYC}`,
  `apiClient.ts:createGuest trip ${ID}`,
  `apiClient.ts:updateGuest trip ${NYC}`,
  `apiClient.ts:removeGuest trip ${NYC}`,
  `apiClient.ts:linkGuest trip ${NYC}`,
  `apiClient.ts:unlinkGuest trip ${NYC}`,
  `apiClient.ts:acceptInvite trip ${ID}`,
  // suggestions
  `apiClient.ts:createTripSuggestion trip ${NYC}`,
  `apiClient.ts:resolveSuggestionChange trip ${NYC}`,
  `apiClient.ts:acceptSuggestionChanges trip ${NYC}`,
  // covers
  `apiClient.ts:putCover cover ${NYC}`,
  `apiClient.ts:putCoverUrl cover COVER_LINK`,
  `apiClient.ts:deleteCover cover ${NYC}`,
  `apiClient.ts:setTripCoverPosition cover ${NYC}`,
  `apiClient.ts:setSavedDayCoverPosition cover ${NYC}`,
  // snapshots and shares. A family is the resource a write changes (net.ts): restoring a snapshot
  // reverts the TRIP, so it is `trip` where saving, renaming and deleting one are `snapshot`; a
  // share's create and revoke are both `share`.
  `apiClient.ts:saveTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:renameTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:deleteTripSnapshot snapshot ${NYC}`,
  `apiClient.ts:restoreTripSnapshot trip ${NYC}`,
  `apiClient.ts:createTripShare share ${ID}`,
  `apiClient.ts:revokeTripShare share ${NYC}`,
  `apiClient.ts:cloneSharedTrip trip ${ID}`,
  // preferences, saved days, publishing, reviews, reports
  `apiClient.ts:updatePreferences preferences ${NYC}`,
  `apiClient.ts:createSavedDay saved-day ${ID}`,
  `apiClient.ts:deleteSavedDay saved-day ${NYC}`,
  `apiClient.ts:insertSavedDay trip ${NYC}`,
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
  `pagesClient.ts:updatePage page ${NYC}`,
  `pagesClient.ts:deletePage page ${NYC}`,
  `pagesClient.ts:pageWrite page ${NYC}`,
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
type Scan = { rows: string[]; problems: string[] };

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
    if (mayWrite && !/optimistic\s*:\s*false/.test(text) && !/\.\.\.optOut\b/.test(text)) {
      problems.push(`${file}:${enclosingFunction(source, index)}: a write with no flat opt-out`);
    }
  }
  return { rows, problems };
}

function optOutsIn(file: string): string[] {
  const { rows, problems } = scan(readFileSync(join(__dirname, file), "utf8"), file);
  expect(problems).toEqual([]);
  return rows;
}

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

  it("does not take a read for a write", () => {
    expect(scan(send('{ path: "/api/x" }', "{ family: \"trip\" }"), "x.ts")).toEqual({ rows: [], problems: [] });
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

  it("gives each opt-out a reason that exists", () => {
    const known = new Set(Object.keys(OPT_OUT_REASON));
    const used = FILES.flatMap(optOutsIn).map((row) => row.split(" ")[2]!);
    expect(used.filter((reason) => !known.has(reason))).toEqual([]);
  });
});
