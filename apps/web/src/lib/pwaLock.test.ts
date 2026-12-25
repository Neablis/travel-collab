import { generateKeyPairSync } from "node:crypto";
import { startAuthentication } from "@simplewebauthn/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The authenticator and the route's own conversion, so what is checked here is what the server would send.
// eslint-disable-next-line no-restricted-imports -- a test reaching for the server's half of the ceremony
import { devicePasskeyOf } from "@/server/mfa/passkey";
// eslint-disable-next-line no-restricted-imports -- as above
import { softAuthenticator, type SoftAuthenticator } from "@/server/test-support/softAuthenticator";
import {
  isPastIdle,
  lastActiveAt,
  lockSetting,
  recordActivity,
  setLockSetting,
  unlockWithPasskey,
  type LockAfter,
} from "./pwaLock";

vi.mock("@simplewebauthn/browser", async (original) => ({
  ...(await original<typeof import("@simplewebauthn/browser")>()),
  startAuthentication: vi.fn(),
}));
const prompt = vi.mocked(startAuthentication);

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 21, 12, 0);

describe("isPastIdle", () => {
  it.each<[string, LockAfter, number | null, boolean]>([
    ["15 minutes, one second short", "15m", NOW - 15 * MIN + 1000, false],
    ["15 minutes, exactly", "15m", NOW - 15 * MIN, true],
    ["an hour, at 59 minutes", "1h", NOW - 59 * MIN, false],
    ["an hour, at 61 minutes", "1h", NOW - 61 * MIN, true],
    ["a day, at 23 hours", "1d", NOW - 23 * 60 * MIN, false],
    ["a day, at 25 hours", "1d", NOW - 25 * 60 * MIN, true],
    ["off, however long", "off", NOW - 1000 * 60 * MIN, false],
    ["no record of activity", "15m", null, false],
    ["a last activity in the future, a clock set back", "15m", NOW + 60 * MIN, false],
  ])("%s", (_, setting, lastActive, expected) => {
    expect(isPastIdle(setting, lastActive, NOW)).toBe(expected);
  });
});

// A Storage in memory, or one that throws on every call (Safari's private mode).
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}
const throwingStorage = () => {
  throw new DOMException("denied", "SecurityError");
};

describe("the lock setting on this device", () => {
  it("starts the idle clock when it is turned on, so it does not lock over an old timestamp", () => {
    const storage = memoryStorage();
    recordActivity(NOW - 48 * 60 * MIN, () => storage);
    expect(setLockSetting("15m", NOW, () => storage)).toBe(true);
    expect(lockSetting(() => storage)).toBe("15m");
    expect(isPastIdle(lockSetting(() => storage), lastActiveAt(() => storage), NOW)).toBe(false);
    setLockSetting("off", NOW, () => storage);
    expect(lockSetting(() => storage)).toBe("off");
  });

  it("reads a garbled setting as off", () => {
    const storage = memoryStorage();
    storage.setItem("caesura_lock_after", "forever");
    expect(lockSetting(() => storage)).toBe("off");
  });

  it("is off, and never throws, when storage throws", () => {
    expect(lockSetting(throwingStorage)).toBe("off");
    expect(setLockSetting("1h", NOW, throwingStorage)).toBe(false);
    expect(() => recordActivity(NOW, throwingStorage)).not.toThrow();
    expect(lastActiveAt(throwingStorage)).toBeNull();
  });
});

describe("unlockWithPasskey", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is offline, not refused, when the request cannot leave the device", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await unlockWithPasskey()).toBe("offline");
  });
});

// M70 part 8 (ADR-100 decision 10): with no server, the passkey is checked here.
describe("unlockWithPasskey on the device", () => {
  const ORIGIN = "https://caesura.example";
  const kept = (who: SoftAuthenticator) => async () => [
    devicePasskeyOf({ id: "f1", credentialId: who.credentialId, publicKey: who.publicKey, counter: 0, transports: ["internal"] })!,
  ];
  /** The prompt answers as `who` would, over whatever challenge it is handed. */
  const answerAs = (who: SoftAuthenticator, origin = ORIGIN) =>
    prompt.mockImplementation(async ({ optionsJSON }) => who.assert(optionsJSON, { origin, rpId: "caesura.example" }) as never);

  beforeEach(() => {
    vi.stubGlobal("location", { origin: ORIGIN, hostname: "caesura.example" });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    prompt.mockReset();
  });

  it("opens for a kept passkey, asking for the person to be verified", async () => {
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
    expect(prompt.mock.calls[0]![0].optionsJSON).toMatchObject({ userVerification: "required", rpId: "caesura.example" });
  });

  it("stays locked for a signature from another key", async () => {
    // The kept credential's id and public key, signed by a different private key.
    const forger = softAuthenticator({ key: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey });
    answerAs(forger);
    expect(await unlockWithPasskey(kept(forger))).toBe("refused");
  });

  it("stays locked for a replayed signature", async () => {
    const mine = softAuthenticator();
    let captured: unknown;
    prompt.mockImplementation(async ({ optionsJSON }) => {
      captured ??= mine.assert(optionsJSON, { origin: ORIGIN, rpId: "caesura.example" });
      return captured as never;
    });
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
    expect(await unlockWithPasskey(kept(mine))).toBe("refused");
  });

  it("stays locked for a signature made on another origin", async () => {
    const mine = softAuthenticator();
    answerAs(mine, "https://elsewhere.example");
    expect(await unlockWithPasskey(kept(mine))).toBe("refused");
  });

  it("leaves the answer to the server whenever the server gives one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no-passkey" }), { status: 409 })));
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unavailable");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("is offline when no key was kept", async () => {
    expect(await unlockWithPasskey(async () => [])).toBe("offline");
    expect(prompt).not.toHaveBeenCalled();
  });
});
