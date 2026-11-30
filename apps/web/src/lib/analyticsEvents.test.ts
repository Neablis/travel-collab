import { describe, expect, it } from "vitest";
import { EVENT_PAYLOAD_KEYS, looksLikePersonalData } from "./analyticsEvents";

describe("analytics event contract", () => {
  it("lists the sixteen events of M65 decision 7", () => {
    expect(Object.keys(EVENT_PAYLOAD_KEYS).sort()).toEqual(
      [
        "signup",
        "trip-created",
        "playbook-added",
        "playbook-published",
        "notebook-shared",
        "invite-accepted",
        "payment",
        "subscription-started",
        "plan-changed",
        "subscription-canceled",
        "refund",
        "new-trip-step",
        "cta-click",
        "demo-opened",
        "discover-search",
        "install-prompt",
      ].sort(),
    );
  });

  // ADR-094 decision 2: nothing that identifies a person reaches Umami.
  it("bars property keys that look like personal data", () => {
    const offending = Object.entries(EVENT_PAYLOAD_KEYS).flatMap(([name, keys]) =>
      keys.filter(looksLikePersonalData).map((key) => `${name}.${key}`),
    );
    expect(offending).toEqual([]);
  });

  it("recognises personal-data keys by whole word, in any casing", () => {
    for (const key of ["email", "Email", "userEmail", "user_email", "name", "phone", "token", "ip", "user-id", "username", "firstname", "fullname", "phonenumber", "ipaddress", "userpassword"]) {
      expect(looksLikePersonalData(key), key).toBe(true);
    }
    for (const key of ["ref", "slug", "revenue", "signup_week", "plan", "where", "source"]) {
      expect(looksLikePersonalData(key), key).toBe(false);
    }
  });
});
