import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountPlanChoice } from "@/lib/accountPlan";
import { LANDING_PLANS } from "@/lib/landingPlans";
const trackMock = vi.fn();
vi.mock("@/lib/analytics", () => ({ track: (...args: unknown[]) => trackMock(...args) }));

import { LandingPricing, ladder } from "./LandingPricing";

afterEach(() => {
  cleanup();
  trackMock.mockReset();
});

const plan = (planId: string) => LANDING_PLANS.find((choice) => choice.planId === planId)!;
const steps = (plans: readonly AccountPlanChoice[]) =>
  Object.fromEntries(ladder(plans).map((step) => [step.choice.planId, step.base?.planId ?? null]));

// M51 decision 6: the front door's pricing is a ladder, each step "Everything
// in Free/Plus, and…". A plan is a set, not a rank (M20), so the step below a
// plan is the largest plan whose entitlements it holds, never the cheaper one
// or the one before it: the day a plan stops nesting, the ladder stops saying
// it does (`planVersions.noExtension.test.ts`'s warning).
describe("the pricing ladder", () => {
  it("steps each plan from the largest plan it contains, whatever the prices and the order", () => {
    const shuffled = [
      { ...plan("premium"), priceMinor: 100 },
      { ...plan("free"), priceMinor: 5000 },
      { ...plan("plus"), priceMinor: 0 },
    ];
    expect(steps(shuffled)).toEqual({ free: null, plus: "free", premium: "plus" });
  });

  it("steps a plan that stopped nesting from what it still contains", () => {
    const crewOnly = { ...plan("premium"), entitlements: ["trip.collaborators"] };
    expect(steps([plan("free"), plan("plus"), crewOnly])).toEqual({ free: null, plus: "free", premium: "free" });
  });

  it("reads decision 6's lines", () => {
    render(<LandingPricing />);
    const summary = within(screen.getByTestId("plan-summary"));
    expect(summary.getByText("Every trip you want, as many days as you like — and share any of it with a link.")).toBeDefined();
    // Each step as the C2 prototype sets it: the step it adds to, then what it adds.
    const steps = summary.getAllByTestId("plan-step").map((line) => line.textContent);
    expect(steps).toEqual(["+ Everything in Free, and", "+ Everything in Plus, and"]);
    const adds = summary.getAllByTestId("plan-adds").map((line) => line.textContent);
    expect(adds).toEqual(["Your personal AI trip assistant.", "Bring the whole crew in. Only you need it."]);
    expect(screen.getByRole("region", { name: "Pricing" }).textContent).not.toMatch(/!/);
  });
});

// M65 decision 7: the pricing's one call to action reports where it was pressed.
describe("the pricing's call to action", () => {
  it("reports a cta-click for Compare plans, and still links to it", () => {
    render(<LandingPricing />);
    const link = screen.getByRole("link", { name: "Compare plans" });
    fireEvent.click(link);
    expect(trackMock).toHaveBeenCalledWith("cta-click", { where: "pricing-compare" });
    expect(link.getAttribute("href")).toBe("/signin?callbackUrl=%2Fplans");
  });
});
