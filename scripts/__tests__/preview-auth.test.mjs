// Tests for scripts/preview-auth.mjs.
//
// The failures that matter: a gated preview's 401 read as the app's answer (or
// as a pass), the credential sent when it is unset or to a host that is not
// the preview, and an unset variable changing today's behaviour.

import { test } from "node:test";
import assert from "node:assert/strict";

import { GATED_REASON, PREVIEW_HOST, parseBasicAuth, previewAuthHeaders, previewBasicAuth } from "../preview-auth.mjs";

const PREVIEW = `https://${PREVIEW_HOST}`;

test("builds a Basic header from user:password, splitting on the first colon only", () => {
  const headers = previewAuthHeaders(PREVIEW, { PREVIEW_BASIC_AUTH: "mitchell:pa:ss word" });
  assert.equal(headers.authorization, `Basic ${Buffer.from("mitchell:pa:ss word").toString("base64")}`);
  assert.deepEqual(parseBasicAuth("mitchell:pa:ss word"), { username: "mitchell", password: "pa:ss word" });
});

test("sends nothing when the variable is unset, empty or malformed", () => {
  for (const value of [undefined, "", "\n", ":nouser", "nocolon"]) {
    assert.deepEqual(previewAuthHeaders(PREVIEW, { PREVIEW_BASIC_AUTH: value }), {});
    assert.equal(parseBasicAuth(value), null);
  }
});

test("a 401 has its own reason, naming the gate and the variable", () => {
  assert.match(GATED_REASON, /gated/);
  assert.match(GATED_REASON, /PREVIEW_BASIC_AUTH/);
  assert.doesNotMatch(GATED_REASON, /^HTTP \d+$/);
});

test("never sends the credential to production or any host that is not the preview", () => {
  const env = { PREVIEW_BASIC_AUTH: "u:p" };
  for (const url of [
    "https://caesura.today",
    "https://caesura.today/api/auth/csrf",
    "https://evil.example",
    "https://preview.caesura.today.evil.example",
    "https://evil.example/preview.caesura.today",
    "https://preview.caesura.today@evil.example",
    "http://preview.caesura.today",
    "not a url",
    undefined,
  ]) {
    assert.deepEqual(previewAuthHeaders(url, env), {}, String(url));
    assert.equal(previewBasicAuth(url, env), null, String(url));
  }
  assert.ok(previewAuthHeaders("https://preview.caesura.today/api/health", env).authorization);
  assert.deepEqual(previewBasicAuth(PREVIEW, env), { username: "u", password: "p" });
});

test("keeps spaces in a password and strips only the newlines a secret file adds", () => {
  assert.deepEqual(parseBasicAuth(" u:p \n"), { username: " u", password: "p " });
  assert.deepEqual(parseBasicAuth("u: p"), { username: "u", password: " p" });
  assert.equal(parseBasicAuth("  "), null);
});
