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
  keepDevicePasskeys,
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

describe("keepDevicePasskeys", () => {
  afterEach(() => vi.unstubAllGlobals());

  // The route answers for the cookie, which another tab may have moved to another account.
  it("keeps nothing when the answer is for another account", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ account: "u2", passkeys: [] }), { status: 200 })));
    const setPasskeys = vi.fn(async () => undefined);
    await keepDevicePasskeys("u1", { setPasskeys });
    expect(setPasskeys).not.toHaveBeenCalled();
    await keepDevicePasskeys("u2", { setPasskeys });
    expect(setPasskeys).toHaveBeenCalledWith([], "u2");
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
    vi.restoreAllMocks();
    prompt.mockReset();
  });

  /** The server's time limit, run down in milliseconds instead of seconds; records what was asked for. */
  const shortLimit = () => {
    const asked: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      asked.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("slow", "TimeoutError")), ms / 200);
      return controller.signal;
    });
    return asked;
  };
  /** A request that is answered after `ms`, or never, and dies with its signal. */
  const answeredIn = (ms: number | null, response: () => Response, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("slow", "TimeoutError")));
      if (ms !== null) setTimeout(() => resolve(response()), ms);
    });
  const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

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

  it.each([
    ["without the person verified", { flags: 0x01 }],
    ["without the person present", { flags: 0x04 }],
    ["for another site", { rpId: "elsewhere.example" }],
    ["by a registration rather than a sign-in", { type: "webauthn.create" }],
  ])("stays locked for a signature made %s", async (_, wrong) => {
    const mine = softAuthenticator();
    prompt.mockImplementation(async ({ optionsJSON }) => mine.assert(optionsJSON, { origin: ORIGIN, rpId: "caesura.example", ...wrong }) as never);
    expect(await unlockWithPasskey(kept(mine))).toBe("refused");
  });

  it.each(["RS256", "EdDSA"] as const)("opens for a kept %s passkey", async (alg) => {
    const mine = softAuthenticator({ alg });
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
  });

  it("checks here when a gateway answers with nothing behind it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad gateway", { status: 503 })));
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
  });

  it("checks here when the server says nothing for four seconds", async () => {
    const limits = shortLimit();
    vi.stubGlobal("fetch", vi.fn((_: unknown, init?: RequestInit) => answeredIn(null, json(200, {}), init)));
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
    expect(limits).toEqual([4_000]);
  });

  it("waits out a slow server when no key was kept to check against", async () => {
    shortLimit();
    vi.stubGlobal("fetch", vi.fn((_: unknown, init?: RequestInit) => answeredIn(30, json(409, { error: "no-passkey" }), init)));
    expect(await unlockWithPasskey(async () => [])).toBe("unavailable");
  });

  it("checks here when the server's answer stops after its headers", async () => {
    const stalled = new Response(new ReadableStream({ start: (c) => c.error(new DOMException("slow", "TimeoutError")) }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => stalled));
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
  });

  // A signature over the server's challenge is the server's to judge: no local answer to it.
  it("gives up as offline when the server never answers the signature", async () => {
    shortLimit();
    const mine = softAuthenticator();
    answerAs(mine);
    const options = json(200, { options: { challenge: "c2VydmVy" }, ticket: "t" });
    vi.stubGlobal(
      "fetch",
      vi.fn((_: unknown, init?: RequestInit) =>
        String(init?.body).includes('"step":"options"') ? Promise.resolve(options()) : answeredIn(null, options, init),
      ),
    );
    expect(await unlockWithPasskey(kept(mine))).toBe("offline");
    expect(prompt).toHaveBeenCalledTimes(1);
    // The link still answers the options and not the signature: the next press must not loop.
    expect(await unlockWithPasskey(kept(mine))).toBe("unlocked-on-device");
  });

  // The server's no must not be got round by pressing again.
  it.each<[number, unknown]>([
    [200, { unlocked: false }],
    [400, { error: "bad-request" }],
    [403, { error: "forbidden" }],
  ])("asks the server again after it refuses a signature with %s", async (status, body) => {
    const options = json(200, { options: { challenge: "c2VydmVy" }, ticket: "t" });
    const server = vi.fn(async (_: unknown, init?: RequestInit) =>
      String(init?.body).includes('"step":"options"') ? options() : json(status, body)(),
    );
    vi.stubGlobal("fetch", server);
    const mine = softAuthenticator();
    answerAs(mine);
    expect(await unlockWithPasskey(kept(mine))).toBe("refused");
    expect(await unlockWithPasskey(kept(mine))).toBe("refused");
    expect(server).toHaveBeenCalledTimes(4);
  });

  // A passkey with no kept key (ES384, or added elsewhere) is not offered by the device check.
  it("waits longer for the server on the press after a device check that did not unlock", async () => {
    const limits = shortLimit();
    // Answers after the four seconds (20ms here), inside the longer wait.
    vi.stubGlobal("fetch", vi.fn((_: unknown, init?: RequestInit) => answeredIn(50, json(409, { error: "no-passkey" }), init)));
    prompt.mockRejectedValue(Object.assign(new Error("closed"), { name: "NotAllowedError" }));
    const mine = softAuthenticator();
    expect(await unlockWithPasskey(kept(mine))).toBe("cancelled");
    expect(await unlockWithPasskey(kept(mine))).toBe("unavailable");
    expect(limits).toEqual([4_000, 20_000]);
  });
});
