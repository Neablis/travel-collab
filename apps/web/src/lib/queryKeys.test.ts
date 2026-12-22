import { describe, expect, it } from "vitest";
import { tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";
const PAGE = "33333333-3333-4333-8333-333333333333";

describe("tripKeys.pageView", () => {
  it("sits under the trip's prefix, so one invalidate of the trip drops it", () => {
    expect(tripKeys.pageView(TRIP, PAGE).startsWith(tripKeys.all(TRIP))).toBe(true);
  });

  // A page and its view are different answers (the view adds the public token
  // and the server's `publishable`). If the keys were one, a read of one shape
  // would be handed back as the other.
  it("is not the page's own key, nor inside its family", () => {
    expect(tripKeys.pageView(TRIP, PAGE)).not.toBe(tripKeys.page(TRIP, PAGE));
    expect(tripKeys.pageView(TRIP, PAGE).startsWith(tripKeys.page(TRIP, ""))).toBe(false);
  });
});
