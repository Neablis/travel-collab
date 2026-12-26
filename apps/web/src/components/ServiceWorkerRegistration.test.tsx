import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceWorkerRegistration } from "./ServiceWorkerRegistration";

const update = vi.fn(() => Promise.resolve());
const register = vi.fn(() => Promise.resolve({ update }));
const saveCodeSet = vi.fn(async () => "saved");
vi.mock("@/lib/offline/codeSet", () => ({ saveCodeSet: () => saveCodeSet() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/home" }));
vi.mock("@/lib/whenIdle", () => ({ whenIdle: (run: () => void) => (run(), () => {}) }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  register.mockClear();
  update.mockClear();
  saveCodeSet.mockClear();
  document.cookie = "tc_signed_in=; Max-Age=0; Path=/";
});

function inProduction() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register } });
  vi.stubGlobal("caches", {});
}

// The component's doc says production only: installing is what the worker is
// for, and the dev lane has no use for it.
describe("ServiceWorkerRegistration", () => {
  it("registers /sw.js in a production build", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubGlobal("navigator", { ...navigator, serviceWorker: { register } });
    render(<ServiceWorkerRegistration />);
    expect(register).toHaveBeenCalledWith("/sw.js", expect.objectContaining({ scope: "/" }));
  });

  // Left to itself the browser looks only once the page is quiet, after the files are saved.
  it("asks for a newer worker at once", async () => {
    inProduction();
    render(<ServiceWorkerRegistration />);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  });

  // One failed `sw.js` request left the older worker in charge, with the status page saying to wait.
  it("asks again for a newer worker after a failed ask, and when the signal returns", async () => {
    vi.useFakeTimers();
    try {
      inProduction();
      update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      render(<ServiceWorkerRegistration />);
      await vi.advanceTimersByTimeAsync(0);
      expect(update).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(update).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(update).toHaveBeenCalledTimes(2);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(update).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers nothing under next dev", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubGlobal("navigator", { ...navigator, serviceWorker: { register } });
    render(<ServiceWorkerRegistration />);
    expect(register).not.toHaveBeenCalled();
  });

  // M70: the code the app opens with offline. A visitor reading the landing is not sent the app.
  it("saves the code once idle, in a browser somebody has signed in on", async () => {
    inProduction();
    document.cookie = "tc_signed_in=1; Path=/";
    render(<ServiceWorkerRegistration />);
    await vi.waitFor(() => expect(saveCodeSet).toHaveBeenCalledTimes(1));
  });

  it("saves nothing for a visitor who has not signed in", async () => {
    inProduction();
    render(<ServiceWorkerRegistration />);
    await new Promise((resolve) => setImmediate(resolve));
    expect(saveCodeSet).not.toHaveBeenCalled();
  });

  // One blip in 307 files ended the run, and only a change of screen started another.
  it("tries a failed save again while the page stays open", async () => {
    vi.useFakeTimers();
    try {
      inProduction();
      document.cookie = "tc_signed_in=1; Path=/";
      saveCodeSet.mockResolvedValueOnce("failed");
      render(<ServiceWorkerRegistration />);
      await vi.advanceTimersByTimeAsync(0);
      expect(saveCodeSet).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(saveCodeSet).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(saveCodeSet).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
