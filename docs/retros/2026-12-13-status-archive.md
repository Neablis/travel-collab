# STATUS archive — 2026-12-13

Moved here verbatim on 2026-12-13, from `docs/STATUS.md` on current `main`
during PR 863's restack. The original pass was written against `ba07a61b`, where
STATUS was 27,109 B against its 30,000 B surface budget (9.6% headroom) and
`test / scripts` failed on every connector PR; recorded as
`docs/known-issues/resolved/KI-20261213-status-headroom-fails-scripts-on-main.md`.
Main has since archived the M62, M60 and M61 close-outs itself
(`docs/retros/2026-12-12-status-archive.md`), so they are not duplicated here;
what remains of the pass, the M59 and M63 close-outs and the stale Vercel
paragraphs, is below. The budget was not raised.

Why each went (`docs/guidelines/retiring-a-rule.md`'s criteria):

- The M59 and M63 paragraphs: history (2). Each is the close-out
  of a closed milestone, and that milestone's file holds its gate evidence,
  retro and spend. Their *Next action* items stay in `docs/STATUS.md` untouched,
  so no open follow-up moved with them.
- The two Vercel preview-bypass paragraphs at the end: stale (5) and history
  (2). The first says itself that it is no longer pending (previews moved to
  Coolify and are public, M59), and the second describes a bypass secret for a
  deployment-protection layer that no longer fronts previews.

## Closed-milestone close-outs (history, criterion 2)

**M59 closed 2026-11-24, folded into M64** (gate 9 of 9, two boxes amended out to M64 by Mitchell's decision "Fold M59 into M64": the Vercel pause and PR previews). Production has served from the Hetzner box since 2026-11-09. Evidence, retro and spend are in `docs/milestones/M59-self-host-on-coolify-vps.md`; its old STATUS section is in `docs/retros/2026-11-24-status-archive.md`.

**M63 closed 2026-11-22, gate 18 of 18** (*Two pages say Caesura is AI first, and safe to hand to your AI*: `/ai`, `/security`, a *Connect your AI* section on `/developers`, code samples per endpoint, and `/agents.md`; decisions, evidence and retro in `docs/milestones/M63-caesura-works-with-your-ai.md`), by `pnpm milestone close M63 --confirm` on part 0 (PR 783, `ccr-8a6d904d-vhaiet`, prose only), which **merges last**. The five code parts are on `main` through PR 788 (merge `ded937e`). Every clause was checked on production; the last two, the sitemap clause for `/ai` and `/security`, passed only after Mitchell purged Cloudflare's copy of `/sitemap.xml` on 2026-11-22, because it had served a pre-merge file (`s-maxage=86400`). A task to shorten that cache or purge on deploy was suggested and is not filed. ChatGPT was cut by decision 20 (Gemini is the Gemini CLI; Muse is named). Open known issue that recurred: KI-20261111-b. Retro: the orchestrator's share of spend missed its target again (44.5% and 37%, against 15%).

## Stale Vercel preview-bypass paragraphs (stale, criterion 5; history, criterion 2)

**No longer pending (M59):** previews moved to Coolify and are public, so the
Vercel Protection Bypass secret this paragraph asked for does not exist and is
not needed.

**The `_vercel_share` fallback was tested on 2026-08-30 and is not a substitute
— tried while looking for M18b's gate evidence.** A freshly minted link gets
*past* Deployment Protection and is then stopped by `429 Vercel Security
Checkpoint` at the redeem step, twice, five minutes apart, before any app
response. That is Vercel's anti-bot interstitial challenging the client —
headless Chromium on a datacenter IP — not rate limiting and not the protection
layer. It suits a person in a browser; it does not reliably suit the automated
walk. The bypass secret is honoured before the checkpoint renders, which is why
it is the only dependable route. `docs/guidelines/cloud-agent-sessions.md`
carries the detail. Treat the secret like `FLAGS_SECRET`:
it unlocks every protected deployment this project has.
