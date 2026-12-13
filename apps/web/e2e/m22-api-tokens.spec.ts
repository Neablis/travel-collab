import { expect, test } from "./fixtures/test";
import { openAccountPage, signInAsDevUser } from "./helpers";
import { grantCollaborators } from "./adminBootstrap";
import { e2eTripName } from "./tripNames";

// **M22 Phase 3, walked end to end** — and it walks further than Phase 3 owns,
// deliberately. The point of a Tokens section is not that a form submits; it is
// that the thing it produces opens the public API and that revoking closes it
// again. So this spec mints a token by clicking, then calls `GET /api/v1/trips`
// with it as a real `Authorization: Bearer` header, then revokes it by clicking
// and calls again.
//
// **Nothing here touches Stripe.** The entitlement arrives through the operator
// console's own grant endpoint — the path a real operator uses — which is what
// M20 built the grant path for and why every tier gate in this repo is provable
// in CI rather than by watching production once.
//
// A fresh dev user, not the shared alice session: this account's plan changes
// mid-spec, and `storageState: undefined` keeps that off every other spec's
// identity. Same reasoning `m17-account-preferences.spec.ts` records.
test.use({ storageState: undefined });

test("api tokens: minted by clicking, opens the API, and revoking closes it", async ({
  page,
  browser,
}) => {
  // Timestamp for readable debris, random suffix for actual uniqueness —
  // Playwright runs workers in parallel against ONE database, so `Date.now()`
  // alone collides within a millisecond (pull request 112).
  const username = `m22${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  await signInAsDevUser(page, username);

  // A trip, so the API call below has something to return that is actually
  // this account's.
  const created = await page.request.post("/api/trips", { data: { name: e2eTripName("M22Api") } });
  expect(created.ok(), `POST /api/trips -> ${created.status()}`).toBe(true);
  const { tripId } = (await created.json()) as { tripId: string };

  // ---- a free account can mint a read token, under the tab's one banner ----
  // **Reading is free; writing is Premium** (decision 10, 2026-12-12). The
  // banner names where the boundary is, creating is offered, and the form
  // withholds only the Premium scopes — every write, and `places:read` for
  // its shared geocoding spend. This used to assert the whole section was
  // locked; that was the pre-decision-10 gate, and CI caught the spec still
  // claiming it after the gate moved to per-scope.
  await openAccountPage(page, "security");
  await expect(page.getByTestId("tokens-section")).toBeVisible();
  await expect(page.getByTestId("security-upgrade")).toContainText("Premium");
  await expect(page.getByTestId("token-new")).toBeVisible();
  await page.getByTestId("token-new").click();
  await expect(page.getByTestId("token-scope-trips:read")).toBeEnabled();
  await expect(page.getByTestId("token-scope-trips:write")).toBeDisabled();
  await expect(page.getByTestId("token-scope-places:read")).toBeDisabled();
  await page.getByTestId("token-cancel").click();

  // ---- entitle it the way an operator would ---------------------------------
  // Grants `premium` at the live version, which since M22 Phase 1 is
  // `premium@v2` — the version carrying `api.tokens`. (The helper's name is
  // M11's; what it does is grant premium.)
  await grantCollaborators(browser, `dev-${username}`);
  await page.reload();
  await openAccountPage(page, "security");
  await expect(page.getByTestId("security-upgrade")).toBeHidden();

  // ---- mint one by clicking -------------------------------------------------
  await page.getByTestId("token-new").click();
  // The grant unlocked the Premium scopes the free form withheld.
  await expect(page.getByTestId("token-scope-trips:write")).toBeEnabled();
  await expect(page.getByTestId("token-scope-places:read")).toBeEnabled();
  await page.getByTestId("token-name").fill("E2E calendar sync");
  await page.getByTestId("token-create").click();

  // **The one-time reveal**, which is the only moment this value exists outside
  // the caller's own storage.
  const reveal = page.getByTestId("token-revealed");
  await expect(reveal).toContainText("not shown again");
  const secret = await page.getByTestId("token-secret").inputValue();
  expect(secret.startsWith("tc_")).toBe(true);

  // Obligation 1: time remaining, not a creation date.
  await expect(page.getByTestId("token-expiry")).toContainText(/Expires in \d+ days/);

  await page.getByTestId("token-reveal-dismiss").click();
  await expect(reveal).toBeHidden();

  // ---- the token actually opens the public API ------------------------------
  const authed = await page.request.get("/api/v1/trips", {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(authed.status(), "a minted token should reach v1").toBe(200);
  const listed = (await authed.json()) as { items: { tripId: string }[]; nextCursor: string | null };
  expect(listed.items.map((t) => t.tripId)).toContain(tripId);

  const detail = await page.request.get(`/api/v1/trips/${tripId}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(detail.status()).toBe(200);

  // And the scope it was NOT given is refused — this token holds `trips:read`
  // only, so the Notebook is out of reach even though the trip is not. The
  // sentence above this used to sit over the `trips:read` call that had just
  // succeeded, so the walk claimed a scope gate it never crossed.
  const notebook = await page.request.get(`/api/v1/trips/${tripId}/pages`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(notebook.status(), "a trips:read token must not reach the Notebook").toBe(403);
  const denied = (await notebook.json()) as { error: { code: string; message: string } };
  expect(denied.error.code).toBe("insufficient-scope");
  // The refusal names the scope to ask for, so nobody has to guess it.
  expect(denied.error.message).toContain("notebook:read");

  // ---- revoking closes it, immediately --------------------------------------
  await page.getByTestId("token-revoke").click();
  await expect(page.getByTestId("token-state")).toHaveText("Revoked");

  const afterRevoke = await page.request.get("/api/v1/trips", {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(afterRevoke.status(), "a revoked token must stop working at once").toBe(401);
  const refusal = (await afterRevoke.json()) as { error: { code: string } };
  // Obligation 2, on the wire: revoked reads differently from expired, so an
  // integrator learns "you were cut off" rather than "mint a new one".
  expect(refusal.error.code).toBe("token-revoked");
  expect(afterRevoke.headers()["www-authenticate"]).toBe("Bearer");

  // ---- and the dead token is still listed ----------------------------------
  // Refused, not deleted: the row is how its owner learns what happened.
  await expect(page.getByTestId("tokens-list")).toContainText("E2E calendar sync");
  await expect(page.getByTestId("token-revoke")).toBeHidden();
});

// **The two public developer pages, signed out.** `/developers/reference` is
// Scalar, mounted client-side under a `'self'`-only CSP — so the ways it breaks
// are all invisible to a server render: the document it fetches is refused
// (the tuple-form `items` that threw before `withoutTupleItems`), a chunk throws
// on mount, or it reaches for another origin and the browser blocks it. Each of
// those leaves the header standing over an empty page. So this asserts content
// that can only come from `/api/v1/openapi` — an operation's declared summary —
// and that nothing threw, nothing tripped the CSP, and nothing left the host.
// The CSP listener goes in before any page script, so zod's `eval` probe (which
// `ApiReferenceClient` turns off with `jitless`) would be caught if it came back.
test("developer pages: the getting-started page links the reference, and the reference renders under the CSP", async ({
  page,
  network,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const host = window as unknown as { __cspViolations: string[] };
    host.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      host.__cspViolations.push(`${event.violatedDirective} blocked ${event.blockedURI || "(inline/eval)"}`);
    });
  });

  await page.goto("/developers");
  await expect(page.getByRole("heading", { level: 1, name: "The Caesura API" })).toBeVisible();
  const referenceLink = page.getByRole("link", { name: "API reference" }).first();
  await expect(referenceLink).toHaveAttribute("href", "/developers/reference");
  await referenceLink.click();
  await expect(page).toHaveURL(/\/developers\/reference$/);

  // The summary is declared on `GET /v1/account` and reaches the page only
  // through the fetched OpenAPI document.
  await expect(page.getByText("Show who this token acts as").first()).toBeVisible();

  const cspViolations = await page.evaluate(
    () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
  );
  expect(cspViolations, "Content-Security-Policy violations").toEqual([]);
  expect(pageErrors, "uncaught page errors").toEqual([]);
  expect(network.offHostRequests(), "requests that left for a third party").toEqual([]);
});
