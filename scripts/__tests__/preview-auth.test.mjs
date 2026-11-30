// Tests for scripts/preview-auth.mjs.
//
// The failures that matter: a gated preview's 401 read as the app's answer (or
// as a pass), the credential sent when it is unset or to a host that is not
// the preview, and an unset variable changing today's behaviour.

import { test } from "node:test";
import assert from "node:assert/strict";

import { GATED_REASON, parseBasicAuth, previewAuthHeaders } from "../preview-auth.mjs";

test("builds a Basic header from user:password, splitting on the first colon only", () => {
  const headers = previewAuthHeaders({ PREVIEW_BASIC_AUTH: "mitchell:pa:ss word" });
  assert.equal(headers.authorization, `Basic ${Buffer.from("mitchell:pa:ss word").toString("base64")}`);
  assert.deepEqual(parseBasicAuth("mitchell:pa:ss word"), { username: "mitchell", password: "pa:ss word" });
});

test("sends nothing when the variable is unset, empty or malformed", () => {
  for (const value of [undefined, "", "  ", "nocolon"]) {
    assert.deepEqual(previewAuthHeaders({ PREVIEW_BASIC_AUTH: value }), {});
    assert.equal(parseBasicAuth(value), null);
  }
});

test("a 401 has its own reason, naming the gate and the variable", () => {
  assert.match(GATED_REASON, /gated/);
  assert.match(GATED_REASON, /PREVIEW_BASIC_AUTH/);
  assert.doesNotMatch(GATED_REASON, /^HTTP \d+$/);
});
