// Which tiers a bake-off runs (`EVAL_TIERS`). Without it a confirmed run paid for
// every tier's candidates, so running the cheap tier alone (Mitchell, 2026-12-14)
// also bought the four mid candidates' turns.

/** The tiers the bake-off has candidates for, in the order it runs them. */
export const BAKE_OFF_TIERS = ["cheap", "mid"] as const;
export type BakeOffTier = (typeof BAKE_OFF_TIERS)[number];

/**
 * Reads `EVAL_TIERS`, a comma list such as `cheap`: only unset runs every tier.
 * The tiers come back in the run's order, each once. A name that is not a
 * bake-off tier, or a value that names none (blank included, as in
 * `EVAL_TIERS=$TIER` with TIER unset), is an error the run refuses on before
 * anything is sent, never a silent "every tier".
 */
export function bakeOffTiersFrom(raw: string | undefined): { ok: true; tiers: BakeOffTier[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, tiers: [...BAKE_OFF_TIERS] };
  const named = raw.split(",").map((name) => name.trim()).filter(Boolean);
  const known = new Set<string>(BAKE_OFF_TIERS);
  const unknown = named.filter((name) => !known.has(name));
  if (named.length === 0 || unknown.length > 0) {
    const what = named.length === 0 ? `EVAL_TIERS="${raw}" names no tier` : `EVAL_TIERS names ${unknown.map((name) => `"${name}"`).join(", ")}`;
    return { ok: false, error: `${what}; the bake-off's tiers are ${BAKE_OFF_TIERS.join(", ")} (a comma list, or unset for all of them). Nothing was sent.` };
  }
  return { ok: true, tiers: BAKE_OFF_TIERS.filter((tier) => named.includes(tier)) };
}
