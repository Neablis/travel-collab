// HTTP basic auth for the preview (https://preview.caesura.today), which sits
// behind Coolify's native Basic Authentication since 2026-11-30. Every
// automated caller reads the credential from `PREVIEW_BASIC_AUTH`
// (`user:password`, the same name as the GitHub secret) through this file.
// Unset, nothing is sent, so a caller behaves as it did before the gate.
//
// Tested by `scripts/__tests__/preview-auth.test.mjs`.

/** What a caller reports for a 401: the gate answered, not the app. */
export const GATED_REASON = "HTTP 401: preview is gated (set PREVIEW_BASIC_AUTH=user:password); the app was not reached";

export const PREVIEW_HOST = "preview.caesura.today";

/** `{ username, password }` from `user:password`, or `null` when unset or not in that form. The password may hold colons and spaces. */
export function parseBasicAuth(value) {
  // Only the newlines a secret file adds: a password may begin or end in a space.
  const credential = value?.replace(/^[\r\n]+|[\r\n]+$/g, "");
  const colon = credential?.indexOf(":") ?? -1;
  if (!credential || colon < 1) return null;
  return { username: credential.slice(0, colon), password: credential.slice(colon + 1) };
}

/**
 * The credential for a request to `url`, or `null`. The one place the host is
 * checked, so no caller can send the preview's password to production or any
 * other host. `URL.host` is the real authority: `preview.caesura.today@evil`
 * and `preview.caesura.today.evil` do not pass.
 */
export function previewBasicAuth(url, env = process.env) {
  if (!URL.canParse(url ?? "")) return null;
  const { protocol, host } = new URL(url);
  if (protocol !== "https:" || host !== PREVIEW_HOST) return null;
  return parseBasicAuth(env.PREVIEW_BASIC_AUTH);
}

/** Request headers carrying the credential for `url`, or `{}`. */
export function previewAuthHeaders(url, env = process.env) {
  const parsed = previewBasicAuth(url, env);
  if (!parsed) return {};
  return { authorization: `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString("base64")}` };
}
