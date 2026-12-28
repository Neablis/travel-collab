// **Self-serve invite codes and the referral reward** (M20 link 8).
//
// The gate box in full: *"A referral earns one month of the tier the referrer
// holds; a `free` referrer and a trial-only referrer each earn nothing, a code
// redeemed by its own minter earns nothing, and the per-account cap holds under
// repeated redemption."* Plus the resolver box it leans on: a `premium`
// referrer who downgrades to `plus` keeps premium until the grant expires.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { inviteCodes, users } from "@/server/db/schema";
import { upsertUser } from "@/server/identity/users";
import { allGrantsFor, issueGrant, offerTrial } from "./grants";
import { accountCan } from "./resolver";
import {
  OUTSTANDING_CODE_CAP,
  codesMintedBy,
  REFERRAL_REWARD_CAP,
  REFERRAL_REWARD_DAYS,
  mintReferralCode,
  paidPlanHeldBy,
  rewardReferrer,
} from "./referrals";

const newUser = () => `dev-${randomUUID()}`;

async function account(planId: "free" | "plus" | "premium" = "free") {
  const id = newUser();
  await upsertUser({ id, email: null, name: null, image: null });
  await db.update(users).set({ planId, planVersion: 1 }).where(eq(users.id, id));
  return id;
}

async function codeFrom(userId: string): Promise<string> {
  const minted = await mintReferralCode(userId);
  if (!minted.ok) throw new Error(`could not mint: ${minted.reason}`);
  return minted.code;
}

describe("anyone may mint a code", () => {
  // **Minting is not the reward, redeeming is.** Refusing a `free` account a
  // code would make M11a's gate harder to get through for no gain — that gate
  // is about who reaches the product, not about who pays.
  it("lets a free account mint one, and records who minted it", async () => {
    const free = await account("free");
    const code = await codeFrom(free);
    const [row] = await db.select().from(inviteCodes).where(eq(inviteCodes.code, code));
    expect(row!.createdBy).toBe(free);
    expect(row!.redeemedBy).toBeNull();
    // Unambiguous characters only: these get read aloud and retyped.
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
  });

  it("caps how many unredeemed codes one account holds at once", async () => {
    const minter = await account("premium");
    for (let i = 0; i < OUTSTANDING_CODE_CAP; i += 1) await codeFrom(minter);
    expect(await mintReferralCode(minter)).toEqual({ ok: false, reason: "too-many-outstanding" });
  });

  // **A count-then-write is not a cap.** Ten concurrent mints each read the
  // same pre-insert count and each decide there is room; only a lock held
  // across both makes the limit true. Flagged by CodeRabbit on PR #174.
  it("holds the cap under concurrent mints", async () => {
    const minter = await account("premium");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => mintReferralCode(minter)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(OUTSTANDING_CODE_CAP);
    expect(await codesMintedBy(minter)).toHaveLength(OUTSTANDING_CODE_CAP);
  });
});

describe("a referral earns one month of the tier the referrer holds", () => {
  it("mints a grant at the referrer's own plan and version", async () => {
    const referrer = await account("premium");
    const code = await codeFrom(referrer);
    const now = new Date("2026-09-13T12:00:00Z");

    expect(await rewardReferrer(code, await account(), now)).toEqual({
      rewarded: true,
      planId: "premium",
    });
    const [grant] = await allGrantsFor(referrer);
    expect(grant!.source).toBe("referral");
    expect(grant!.planId).toBe("premium");
    expect(grant!.planVersion).toBe(1);
    expect(grant!.expiresAt!.getTime() - now.getTime()).toBe(
      REFERRAL_REWARD_DAYS * 24 * 60 * 60 * 1000,
    );
    // No human granted it, and the audit column says so rather than naming one.
    expect(grant!.grantedBy).toBeNull();
  });

  // **A `free` account earns nothing.** This is the narrowing that makes the
  // link safe: most of the anti-abuse surface disappears, because there is no
  // reward a throwaway account could farm.
  it("earns a free referrer nothing", async () => {
    const referrer = await account("free");
    const code = await codeFrom(referrer);
    expect(await rewardReferrer(code, await account())).toEqual({
      rewarded: false,
      reason: "referrer-holds-no-paid-plan",
    });
    expect(await allGrantsFor(referrer)).toHaveLength(0);
  });

  // **A trial is a grant, not a held plan**, so a trial-only account earns
  // nothing either. This is the case the rule is most easily lost on: the
  // account CAN use the assistant, so it looks paid from the outside.
  it("earns a trial-only referrer nothing", async () => {
    const referrer = await account("free");
    await offerTrial(referrer);
    expect(await accountCan(referrer, "ai.ask")).toBe(true);
    const code = await codeFrom(referrer);
    expect(await rewardReferrer(code, await account())).toEqual({
      rewarded: false,
      reason: "referrer-holds-no-paid-plan",
    });
    // The trial grant is the only one they hold; no referral was added.
    const grants = await allGrantsFor(referrer);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.source).toBe("trial");
  });

  // **A plan bought with a test card is not a paid plan** (ADR-076 §4). The
  // admin's switch makes one reachable on production, and a referral grant has
  // no mode: it would outlive the test subscription as a real month of plus.
  it("earns a referrer holding a test-mode plan nothing", async () => {
    const referrer = await account("plus");
    await db.update(users).set({ planLivemode: false }).where(eq(users.id, referrer));
    const code = await codeFrom(referrer);
    expect(await rewardReferrer(code, await account())).toEqual({
      rewarded: false,
      reason: "referrer-holds-no-paid-plan",
    });
    expect(await allGrantsFor(referrer)).toHaveLength(0);
  });

  // The account sheet's `earnsReward` asks this too, so it cannot tell a
  // test-mode tester they earn what the reward then refuses.
  it("counts only a live plan as paid", async () => {
    const live = await account("plus");
    const test = await account("plus");
    await db.update(users).set({ planLivemode: false }).where(eq(users.id, test));
    expect(await paidPlanHeldBy(live)).toMatchObject({ planId: "plus" });
    expect(await paidPlanHeldBy(test)).toBeNull();
  });

  it("earns nothing when a code is redeemed by its own minter", async () => {
    const referrer = await account("premium");
    const code = await codeFrom(referrer);
    expect(await rewardReferrer(code, referrer)).toEqual({ rewarded: false, reason: "self-referral" });
    expect(await allGrantsFor(referrer)).toHaveLength(0);
  });

  // The same race on the reward side: the rolling window is counted and then a
  // grant is written, so concurrent redemptions could push a referrer past the
  // cap. Two redemptions at once against a cap of one is the smallest case that
  // shows it.
  it("holds the reward cap under concurrent redemptions", async () => {
    const referrer = await account("plus");
    const codes = [await codeFrom(referrer), await codeFrom(referrer)];
    const results = await Promise.all(
      codes.map(async (code) => rewardReferrer(code, await account())),
    );
    // Both are legitimate redemptions, so both SHOULD be rewarded under a cap
    // of ten — what is asserted is that the count the cap reads never
    // double-counts or races itself: exactly two grants, never one, never three.
    expect(results.filter((r) => r.rewarded)).toHaveLength(2);
    expect((await allGrantsFor(referrer)).filter((g) => g.source === "referral")).toHaveLength(2);
  });

  // **The cap, at its boundary, under concurrency — which the test above does
  // not prove.** Two redemptions against a cap of ten both succeed with or
  // without the lock, so that test shows the happy path is not double-counted
  // and nothing more. The race only has consequences on the LAST seat: two
  // callers each read `cap - 1`, each decide there is room, and both write.
  // CodeRabbit, PR #174.
  it("lets exactly one of two concurrent redemptions take the last reward", async () => {
    const referrer = await account("plus");
    // **Seeded through `issueGrant`, not through nine redemptions.** Driving
    // the endpoint nine times hits a different cap first — `OUTSTANDING_CODE_CAP`
    // is 5, and `rewardReferrer` does not mark a code redeemed (admission does
    // that), so the ninth mint fails with `too-many-outstanding` and the test
    // never reaches the boundary it is about. The rewards are the precondition
    // here; the race is the subject.
    for (let i = 0; i < REFERRAL_REWARD_CAP - 1; i += 1) {
      await issueGrant({
        userId: referrer,
        planId: "plus",
        planVersion: 1,
        source: "referral",
        grantedBy: null,
        reason: "Seeded precondition: a referral reward already earned.",
        expiresAt: new Date(Date.now() + REFERRAL_REWARD_DAYS * 24 * 60 * 60 * 1000),
      });
    }
    expect(
      (await allGrantsFor(referrer)).filter((g) => g.source === "referral"),
    ).toHaveLength(REFERRAL_REWARD_CAP - 1);

    const codes = [await codeFrom(referrer), await codeFrom(referrer)];
    const results = await Promise.all(
      codes.map(async (code) => rewardReferrer(code, await account())),
    );

    expect(results.filter((r) => r.rewarded)).toHaveLength(1);
    expect(results.filter((r) => !r.rewarded && r.reason === "cap-reached")).toHaveLength(1);
    expect(
      (await allGrantsFor(referrer)).filter((g) => g.source === "referral"),
    ).toHaveLength(REFERRAL_REWARD_CAP);
  });

  it("earns nothing for a code nobody minted", async () => {
    expect(await rewardReferrer("NOSUCHCODE", await account())).toEqual({
      rewarded: false,
      reason: "unknown-code",
    });
  });

  // **The per-account cap holds under repeated redemption.**
  it("stops rewarding once the cap is reached", async () => {
    const referrer = await account("plus");
    for (let i = 0; i < REFERRAL_REWARD_CAP; i += 1) {
      const code = await codeFrom(referrer);
      // The outstanding-code cap is separate; spend each one immediately.
      await db.update(inviteCodes).set({ redeemedBy: "someone", redeemedAt: new Date() }).where(eq(inviteCodes.code, code));
      expect((await rewardReferrer(code, await account())).rewarded).toBe(true);
    }
    const code = await codeFrom(referrer);
    expect(await rewardReferrer(code, await account())).toEqual({
      rewarded: false,
      reason: "cap-reached",
    });
    expect(await allGrantsFor(referrer)).toHaveLength(REFERRAL_REWARD_CAP);
  });
});

describe("the reward outlives the subscription that earned it", () => {
  // **The gate box**: a referrer who earns a `premium` month and then
  // downgrades to `plus` keeps premium entitlements until the grant expires —
  // the resolver's union, with no special case anywhere.
  it("keeps premium after the referrer downgrades to plus", async () => {
    const referrer = await account("premium");
    const code = await codeFrom(referrer);
    const now = new Date("2026-09-13T12:00:00Z");
    expect((await rewardReferrer(code, await account(), now)).rewarded).toBe(true);

    // The downgrade. `users.plan_id` is what a cancelled subscription moves.
    await db.update(users).set({ planId: "plus" }).where(eq(users.id, referrer));

    // Held plan is `plus`; effective entitlements still include premium's.
    expect(await accountCan(referrer, "trip.collaborators", now)).toBe(true);
    // And it ends when the grant does, not when the subscription did.
    const after = new Date(now.getTime() + (REFERRAL_REWARD_DAYS + 1) * 24 * 60 * 60 * 1000);
    expect(await accountCan(referrer, "trip.collaborators", after)).toBe(false);
    expect(await accountCan(referrer, "ai.ask", after)).toBe(true);
  });
});
