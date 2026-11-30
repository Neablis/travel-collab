// HTTP basic auth for the preview (https://preview.caesura.today), which sits
// behind Coolify's native Basic Authentication since 2026-11-30. Every
// automated caller reads the credential from `PREVIEW_BASIC_AUTH`
// (`user:password`, the same name as the GitHub secret) through this file.
// Unset, nothing is sent, so a caller behaves as it did before the gate.
//
// Tested by `scripts/__tests__/preview-auth.test.mjs`.

/** What a caller reports for a 401: the gate answered, not the app. */
export const GATED_REASON = "HTTP 401: preview is gated (set PREVIEW_BASIC_AUTH=user:password); the app was not reached";

/** `{ username, password }` from `user:password`, or `null` when unset or not in that form. The password may hold colons. */
export function parseBasicAuth(value) {
  const credential = value?.trim();
  const colon = credential?.indexOf(":") ?? -1;
  if (!credential || colon < 1) return null;
  return { username: credential.slice(0, colon), password: credential.slice(colon + 1) };
}

/** Request headers carrying the credential, or `{}` when there is none. */
export function previewAuthHeaders(env = process.env) {
  const parsed = parseBasicAuth(env.PREVIEW_BASIC_AUTH);
  if (!parsed) return {};
  return { authorization: `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString("base64")}` };
}
