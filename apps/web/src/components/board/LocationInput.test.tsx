import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LocationInput } from "./LocationInput";

const server = setupServer(
  http.get("/api/geocode", () =>
    HttpResponse.json({ results: [{ lat: 41.89, lng: 12.49, canonicalName: "Colosseum, Rome, Italy", countryCode: "IT" }] }),
  ),
);
beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

// delay: null (Phase 4, KI-13): no timer in LocationInput itself (search is
// a manual button click, not debounced) — userEvent's own default
// per-keystroke setTimeout was the only real-clock cost here.
const user = userEvent.setup({ delay: null });

describe("LocationInput", () => {
  // KI-2026-11-04.
  it("says a location no geocoder confirmed is not confirmed, and nothing of one that was", () => {
    const at = { name: "Cochon", lat: 29.94, lng: -90.07 };
    const { rerender } = render(<LocationInput value={{ ...at, verified: false }} onChange={vi.fn()} />);
    expect(screen.getByText("Location not confirmed")).toBeTruthy();
    rerender(<LocationInput value={at} onChange={vi.fn()} />);
    expect(screen.queryByText("Location not confirmed")).toBeNull();
  });

  it("geocodes on search and emits the picked Location", async () => {
    const onChange = vi.fn();
    render(<LocationInput value={null} onChange={onChange} />);
    await user.type(screen.getByPlaceholderText(/place/i), "Colosseum");
    await user.click(screen.getByRole("button", { name: /search/i }));
    const pick = await screen.findByRole("option", { name: /Colosseum, Rome/i });
    await user.click(pick);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ name: "Colosseum, Rome, Italy", lat: 41.89, lng: 12.49, countryCode: "IT" }),
    );
  });

  it("passes the geocoder's structured city through to the picked Location", async () => {
    server.use(
      http.get("/api/geocode", () =>
        HttpResponse.json({
          results: [{ lat: 43.1566, lng: -77.6088, canonicalName: "The Strong, Rochester, NY, USA", countryCode: "US", city: "Rochester" }],
        }),
      ),
    );
    const onChange = vi.fn();
    render(<LocationInput value={null} onChange={onChange} />);
    await user.type(screen.getByPlaceholderText(/place/i), "Strong Museum");
    await user.click(screen.getByRole("button", { name: /search/i }));
    const pick = await screen.findByRole("option", { name: /The Strong, Rochester/i });
    await user.click(pick);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ name: "The Strong, Rochester, NY, USA", city: "Rochester" }),
      ),
    );
  });

  // KI-2026-10-30-p: `/api/geocode` names a place by its own name as well as
  // its whole address. The stop is titled "Cochon", not the address, and the
  // row says which Cochon on its second line.
  it("titles the picked stop by the place's own name, with its address on the row's second line", async () => {
    const address = "Cochon, 930, Tchoupitoulas Street, Warehouse District, New Orleans, Orleans Parish, Louisiana, 70130, USA";
    server.use(
      http.get("/api/geocode", () =>
        HttpResponse.json({
          results: [{ lat: 29.94, lng: -90.07, canonicalName: address, name: "Cochon", countryCode: "US", city: "New Orleans" }],
        }),
      ),
    );
    const onChange = vi.fn();
    render(<LocationInput value={null} onChange={onChange} />);
    await user.type(screen.getByPlaceholderText(/place/i), "Cochon");
    await user.click(screen.getByRole("button", { name: /search/i }));
    const option = await screen.findByRole("option", { name: /Cochon/ });
    // The title, then the address: no country line under an address that ends with it.
    expect(option.textContent).toBe(`Cochon${address}`);
    await user.click(option);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        name: "Cochon",
        lat: 29.94,
        lng: -90.07,
        countryCode: "US",
        city: "New Orleans",
        area: undefined,
      }),
    );
  });

  // The geocoder is a third party (LocationIQ, behind our own /api/geocode),
  // and no test may reach it — so what a test CAN pin is what a person sees
  // when it is down. A 5xx is the case worth naming: `fetch` resolves, and
  // only the `res.ok` check stands between it and parsing an error page as
  // results. A network error lands in the same `catch`, so it is not a
  // second failure mode and has no test of its own.
  it("tells the user the search failed when the geocoder answers with a 5xx", async () => {
    server.use(http.get("/api/geocode", () => HttpResponse.json({ error: "upstream unavailable" }, { status: 502 })));
    render(<LocationInput value={null} onChange={vi.fn()} />);
    await user.type(screen.getByPlaceholderText(/place/i), "Colosseum");
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not search for that place");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("renders results as a listbox with primary and secondary text", async () => {
    const onChange = vi.fn();
    render(<LocationInput value={null} onChange={onChange} />);
    await user.type(screen.getByPlaceholderText(/place/i), "Colosseum");
    await user.click(screen.getByRole("button", { name: /search/i }));
    await screen.findByRole("listbox");
    const option = screen.getByRole("option", { name: /Colosseum, Rome/i });
    expect(option.textContent).toContain("Colosseum, Rome, Italy");
    expect(option.textContent).toContain("IT");
  });

  it("pressing Enter in the place-name field searches instead of submitting the surrounding form", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <LocationInput value={null} onChange={onChange} />
      </form>,
    );
    await user.type(screen.getByLabelText(/place name/i), "Colosseum{Enter}");
    await screen.findByRole("listbox");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
