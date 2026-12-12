# STATUS archive — 2026-12-12

Moved here verbatim on 2026-12-12, from `docs/STATUS.md` as it stood at `ab348458`, to restore
the surface budget's headroom (`scripts/__tests__/surface-size.test.mjs` failed at 9.6% on
PR 855's CI). Criterion (`docs/guidelines/retiring-a-rule.md`): history (2). Each is a closed
milestone's paragraph or its *Next action* item, and each milestone's evidence and retro are in
its `docs/milestones/` file.

## M62, M60 and M61 paragraphs, from *Where the work is right now*

**M62 closed 2026-11-21, gate 10 of 10, the walk amended** (*An account can ask for a second factor, and you control every one*; decisions, evidence and retro in `docs/milestones/M62-a-second-factor-you-control.md`, ADR-092), by `pnpm milestone close M62 --confirm` on part 0 (PR 773, `ccr-f7b14b1c-can07a`, prose only), **merged as 5db7b06**. All six code parts are on `main`: PRs 774 to 778 through PR 778 (2557e2e, 18:19Z), then PR 779 (301f28e, 18:26Z). `deploy-production` run 44934907812 on 2557e2e applied `0079_mfa`; run 44935504221 on 301f28e is green. Mitchell walked production the same day with no iPhone: an authenticator app, and a biometric passkey on Android and on desktop. He amended the [walk] box for that (Face ID replaced) and it is ticked. **Not walked on production:** removing a factor, turning MFA off, iOS Safari. One known issue: `KI-20261121-m62-early-lock-script-warns-on-client-navigation`.

**M60 closed 2026-11-14, gate 11 of 11, with two boxes amended out** (*A personal agent can find
Caesura, and act for you within what you allow*; decisions, evidence and retro in
`docs/milestones/M60-personal-agents-act-for-you.md`, mechanisms in ADR-089), by `pnpm milestone
close M60 --confirm` on part 0 (PR 712, `claude/relaxed-pascal-i6125m`, prose only), which **waits
on Mitchell's merge**. All code is on `main`: PRs 714 to 717 in `d05a1fd` and PR 718 in `44eac29`
(2026-11-11). Migration `0075_agent_sessions` is applied (`migrate-production` run 43155805732 on
`678a90d`, which contains `44eac29`). Four boxes (the walk, Disconnect, Claude's connector, the
tasks endpoint and a console report) are ticked on Mitchell's word of 2026-11-14 that he saw them
work on production; PR previews never had working sign-in. **Two boxes are amended out, not
passed:** the kit validator run on `poppy.json` (KI-2026-11-14-a, since run 2026-11-15 and resolved) and a domain-audience token
through v1's gates (KI-2026-11-14-b, since tested 2026-11-15 and resolved); Mitchell confirms both when he merges. KI-2026-11-01-u is
resolved by PR 721.

**M61 closed 2026-11-14, gate 9 of 9, with the *[walk]* box waived, not walked** (*Discover ranks
what's worth borrowing now*; decisions, evidence and retro in
`docs/milestones/M61-discover-ranks-what-is-worth-borrowing.md`, rule in ADR-090). PR 727 landed
parts 1 to 5 as 678a90d on 2026-11-12, `migrate-production` applied `0076_saved_day_ranks`
(run 43155805732), and the Coolify task `discover-rank` ran hourly (`17 * * * *`) until Mitchell
asked on 2026-11-18 for daily (`17 4 * * *`), with the cache cleared only when the order moves
(ADR-090's amendment; the schedule is set in Coolify, not in the repo). Mitchell said
*"Let's close out the gate and merge"* without saying he had walked production; the orchestrator
took that as a waiver, and nobody has opened preview or production in a browser. `pnpm milestone
close M61 --confirm` has run (TODO.md row ticked). Production was down for about 8 minutes after
the merge, because the code deployed before `0076` was applied (inferred, not traced); no known
issue exists for that ordering yet. Part 0 is PR 722 (`ccr-229c0104-j14ya5`, prose only), waiting
for Mitchell to merge.


## M62, M60 and M61 items, from *Next action*

000. **M62:** closed and merged (5db7b06). Optional: walk remove-a-factor and turn-off on production, and an iPhone when one is at hand.
00. **M60:** Mitchell merges PR 712 (part 0, prose only; all code is merged and `0075` is applied, so
   no `migrate-production` is due and no lower draft is open) and confirms the two amended-out boxes. The kit validator ran 2026-11-15
   and was re-run after an Allow (KI-2026-11-14-a resolved; its leftovers are KI-2026-11-15-a, since resolved, and
   KI-2026-11-15-b). The v1 domain-audience test is in (KI-2026-11-14-b resolved).
0a. **M61:** Mitchell merges PR 722. File a known issue for deploy-before-migrate ordering; the
   unwalked *Discover rank* tab and `first_published_at` back-fill are the retro's leftovers. No
   migration is outstanding.
