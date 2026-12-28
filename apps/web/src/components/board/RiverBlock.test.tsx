import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityView } from "@tc/contracts";
import { activityFactory } from "@tc/factories";
import { RiverBlock } from "./RiverBlock";

afterEach(cleanup);

// The chip acts for editor and owner, by the trip's role (not by `readOnly`).
const trip = vi.hoisted(() => ({ myRole: "owner" as string | null }));
vi.mock("@/components/trip/context/tripContext", () => ({ useOptionalTrip: () => ({ myRole: trip.myRole }) }));

// jsdom has no clipboard.
function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}

// M44 decision 1: a booked stop says so on its card. The tap is the editor's
// way to the code; below editor the server has already taken the code out
// (part 3), so what is checked here is that nothing is offered without one.
function renderBlock(booking: ActivityView["booking"], role: string | null = "owner", over: Partial<ActivityView> = {}) {
  trip.myRole = role;
  const stop = activityFactory.build({ title: "Hotel", booking, timeWindow: { start: "14:00", end: "16:00" }, ...over });
  render(
    <ul>
      <RiverBlock
        activity={stop}
        window={{ start: "14:00", end: "16:00" }}
        placement={{ id: stop.activityId, topPx: 0, heightPx: 120, lane: 0, lanes: 1, tier: "tall" }}
        accent="brand"
        hasConflict={false}
        overlap={null}
        overlapPartners={[]}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onDismissOverlap={vi.fn()}
        readOnly={false}
      />
    </ul>,
  );
}

describe("RiverBlock — the Booked chip", () => {
  it("is absent when nothing is booked", () => {
    renderBlock(null);
    expect(screen.queryByText(/^Booked/)).toBeNull();
  });

  it("copies the confirmation for an editor, says so, and offers the link", async () => {
    const writeText = stubClipboard();
    renderBlock({ confirmation: "ABC123", provider: "Hotel Okura", url: "https://okura.example/manage" });
    await userEvent.click(screen.getByRole("button", { name: "Booked · Hotel Okura, copy confirmation" }));
    expect(writeText).toHaveBeenCalledWith("ABC123");
    expect(await screen.findByText("Confirmation copied")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open link" })).toBeTruthy();
  });

  it("is inert for a suggester, even on a stop that is not read-only", async () => {
    renderBlock({ confirmation: "ABC123", provider: "Hotel Okura" }, "suggester");
    expect(screen.queryByRole("button", { name: /Booked/ })).toBeNull();
  });

  // No provider yet, or a role this client does not know: nothing to act on.
  it("is inert while the trip's role is unknown", () => {
    renderBlock({ confirmation: "ABC123", provider: "Hotel Okura" }, null);
    expect(screen.getByText("Booked · Hotel Okura")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Booked/ })).toBeNull();
  });

  // KI-2026-11-03-a. Both forms are rendered for an editor and CSS shows one:
  // the button where the 44px floor is released, the label everywhere else.
  // jsdom matches no media query, so which one shows, and that a tap on the
  // label reaches the card's editor, is `m44-booking.spec.ts` at 390px.
  it("renders the phone's plain label beside the button for an editor", () => {
    renderBlock({ confirmation: "ABC123", provider: "Hotel Okura" });
    expect(screen.getByRole("button", { name: "Booked · Hotel Okura, copy confirmation" })).toBeTruthy();
    expect(screen.getByTestId("booking-chip-label").textContent).toBe("Booked · Hotel Okura");
  });

  it("reads just Booked with no provider", () => {
    renderBlock({ confirmation: "ABC123" });
    expect(screen.getByRole("button", { name: "Booked, copy confirmation" })).toBeTruthy();
  });

  it("is inert for a reader, whose booking is only a provider", async () => {
    renderBlock({ provider: "Hotel Okura" }, "viewer");
    expect(screen.getByText("Booked · Hotel Okura")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Booked/ })).toBeNull();
    await userEvent.click(screen.getByText("Booked · Hotel Okura"));
    expect(screen.queryByTestId("toast")).toBeNull();
  });

  // Below editor a code-only booking arrives as { provider: null } (part 3).
  it("reads just Booked, inert, for a reader whose booking has no provider", () => {
    renderBlock({ provider: null }, "viewer");
    expect(screen.getByText("Booked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Booked/ })).toBeNull();
  });

  // A read-side snapshot is not re-validated (part 2 review), and
  // `javascript:` is a valid URL: it must never become something to follow.
  it("never offers a javascript: link", async () => {
    stubClipboard();
    renderBlock({ confirmation: "ABC123", url: "javascript:alert(1)" });
    await userEvent.click(screen.getByRole("button", { name: "Booked, copy confirmation" }));
    expect(await screen.findByText("Confirmation copied")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open link" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});

// KI-2026-11-04: the card read the same whether or not anyone had confirmed the place.
describe("RiverBlock: a guessed location", () => {
  const at = { name: "Cochon", lat: 29.94, lng: -90.07 };
  it.each([
    ["its own place", { location: { ...at, verified: false as const } }, true],
    ["where a leg ends", { kind: "transit" as const, location: at, endLocation: { ...at, name: "Depot", verified: false as const } }, true],
    ["neither", { location: at }, false],
  ])("is said on the card and in its name when it is %s", (_, over, said) => {
    renderBlock(null, "owner", over);
    expect(screen.queryAllByText(/location not confirmed/).length > 0).toBe(said);
    expect(screen.queryByRole("button", { name: /^Edit Hotel,.*location not confirmed/ }) !== null).toBe(said);
  });
});
