# Reviewer password login: provisioning runbook

2026-12-12 decision 11. One allowlisted account signs in with a password at
the unlinked `/signin/reviewer` route, for connector review by someone who
cannot use Google sign-in. This file is the operator procedure. It contains
no credentials: the address, the password and the hash live only in the
deployment environment and the password manager.

Consolidation note: the Muse connector submission plan
(`docs/plans/2026-12-12-muse-connector-submission.md`) lives on the PR 862
branch, so this runbook lands as its own ops file here. When that plan
merges, link this file from it rather than copying the steps.

## How it works, in one paragraph

`REVIEWER_LOGIN_EMAIL` is the one address that may use the path and
`REVIEWER_PASSWORD_HASH` is its scrypt hash. Both set: the provider is
registered and the page exists. Either unset: no provider, the page 404s,
and the path is gone. The account's durable id is `reviewer-account`
regardless of the address, so rotating the address to a different reviewer
keeps the seeded data and the Premium grant. Five failed attempts inside
fifteen minutes lock the path for fifteen minutes. Every attempt is audited
in `reviewer_login_attempts` (outcome, internal reason, source address,
never the password) and logged as a `reviewer-login` event. The account
runs with MFA off by decision, and the password path refuses outright if a
second factor is ever enabled on the account, so it cannot bypass MFA.

**Never put `reviewer-account` in `ADMIN_USER_IDS`.** That list is the
operator bootstrap: it makes the account an admin. The reviewer account is
handed to someone outside the project with a shared password, so admin on
it would hand them the operator console. Premium is granted as an ordinary
entitlement grant (step 5) and nothing more.

## Provisioning

1. **Choose the address and password.** The address is the reviewer's (or a
   dedicated review inbox). Generate a long random password (20 characters
   minimum, enforced by the hashing script) in the password manager. It is
   shared with the reviewer through the submission's secure channel, never
   committed, never emailed in plain text alongside the address if that can
   be avoided.
2. **Mint the hash.** Pipe the password on stdin so it stays out of shell
   history:

   ```sh
   pbpaste | node scripts/hash-reviewer-password.mjs
   ```

3. **Set the environment** on the deployment under review (Coolify, the
   production application for a production review): `REVIEWER_LOGIN_EMAIL`
   and `REVIEWER_PASSWORD_HASH`. Redeploy or restart: provider registration
   is read at process start. Do not set these on Preview unless the review
   happens there; Preview and Production share `AUTH_SECRET`, and the
   session token's environment claim is what keeps a preview session out of
   production.
4. **Create the account.** Sign in once yourself at `/signin/reviewer` with
   the reviewer credentials. The first sign-in creates the
   `reviewer-account` row. It deliberately gets no trial and no welcome
   email. Sign out afterwards.
5. **Grant Premium.** In the operator console (`/admin`), grant the
   `premium` plan to user id `reviewer-account`, with an expiry past the
   expected review window and a reason naming the review. The grant pins
   the live premium version, the same mechanism as any admin comp; nothing
   is charged. (Equivalent API: `POST /api/admin/grants` as an operator
   with `{ "userId": "reviewer-account", "planId": "premium",
   "expiresAt": "<ISO date>", "reason": "<review>" }`.)
6. **Seed data.** Signed in as the reviewer account, create or copy a small
   set of trips and playbooks through the normal UI or API, so the reviewer
   sees a lived-in account: a trip with days and stops, a published
   playbook, a private one. Synthetic data only, nothing copied from a real
   account. Confirm the connector scopes the reviewer will test work
   against this account before handing over credentials.
7. **Hand over** the sign-in address (`https://caesura.today/signin/reviewer`),
   the email and the password through the submission's secure channel. Tell
   the reviewer not to enable two-step sign-in on the account: the password
   path refuses while a second factor is on, by design.

## Revoking everything the account holds

The password is only one of the credentials this account can hold. A
reviewer who signs in can mint API tokens and approve OAuth grants for the
connector under review, and those are bearer credentials of their own: they
survive a password change, a security-epoch bump, unsetting the environment
and the Premium grant lapsing (a lapsed grant stops the entitlement check
today, but re-granting Premium for the next review would silently revive
every token the last reviewer minted). So rotation, handover and disabling
all revoke them explicitly, in the database, every time. There is no
operator-console button for another account's tokens; this SQL is the step.
Run it against the deployment's database and check the row counts it
reports:

```sql
-- API tokens the reviewer minted.
UPDATE api_tokens
SET revoked_at = now(), revoked_reason = 'owner'
WHERE owner_id = 'reviewer-account' AND revoked_at IS NULL;

-- OAuth grants the reviewer approved, and the tokens and unused codes
-- issued under them.
UPDATE oauth_tokens SET revoked_at = now()
WHERE revoked_at IS NULL
  AND grant_id IN (SELECT id FROM oauth_grants WHERE owner_id = 'reviewer-account');
DELETE FROM oauth_codes
WHERE used_at IS NULL
  AND grant_id IN (SELECT id FROM oauth_grants WHERE owner_id = 'reviewer-account');
UPDATE oauth_grants
SET revoked_at = now(), revoked_reason = 'owner'
WHERE owner_id = 'reviewer-account' AND revoked_at IS NULL;

-- Live sessions: refuse every JWT minted before now.
UPDATE users SET security_epoch = security_epoch + 1 WHERE id = 'reviewer-account';
```

(`revoked_reason = 'owner'` because the check constraints on both tables
only allow the reasons the product itself writes; the operator revoking on
the account's behalf is the owner revocation, recorded as such.)

Then verify nothing live is left, rather than trusting the updates:

```sql
SELECT
  (SELECT count(*) FROM api_tokens
    WHERE owner_id = 'reviewer-account' AND revoked_at IS NULL) AS live_api_tokens,
  (SELECT count(*) FROM oauth_grants
    WHERE owner_id = 'reviewer-account' AND revoked_at IS NULL) AS live_oauth_grants;
-- Both must be 0.
```

Share links and trip memberships are the remaining persistence, and they
need a decision rather than a blanket revoke, because seeded data may be
meant to survive for the next review. A share link the reviewer created
keeps working for whoever holds it, and a membership keeps the account (and
whoever next holds its password) inside that trip. List them and decide
per review:

```sql
SELECT id, trip_id, created_at FROM trip_shares
WHERE created_by = 'reviewer-account' AND revoked_at IS NULL;
SELECT id, page_id, trip_id, created_at FROM page_shares
WHERE created_by = 'reviewer-account' AND revoked_at IS NULL;
SELECT trip_id, role, created_at FROM trip_memberships
WHERE user_id = 'reviewer-account';
```

Revoke a share link by setting its `revoked_at = now()`; remove a
membership by deleting its `trip_memberships` row. Pending invites the
account sent (`trip_invites.invited_by = 'reviewer-account'`,
`status = 'pending'`) belong in the same decision.

## Rotation

Generate a new password, mint a new hash (step 2), replace
`REVIEWER_PASSWORD_HASH`, restart. That alone only stops the old password
at the form. A rotation is complete only with the full revocation above:
the `security_epoch` bump (existing sessions are JWTs and survive a
password change) **and** revoking every API token and OAuth grant, since
those were minted under the old credential and are exactly what a leaked
password would have been used to create. Rotate on any suspicion of
leakage, and between reviewers if the address changes hands.

## Handover to a different reviewer

1. Run the full revocation above (tokens, grants, epoch) and make the
   share-link and membership decision: the next reviewer inherits the
   account's seeded trips and playbooks by design, but must not inherit
   live share links, memberships in real trips, or any credential the
   previous reviewer minted.
2. Set `REVIEWER_LOGIN_EMAIL` to the new reviewer's address and
   `REVIEWER_PASSWORD_HASH` to a freshly minted hash of a new password
   (steps 1-3). Never reuse the previous password across reviewers.
3. Re-grant Premium if the previous grant was revoked or is near expiry
   (step 5), sign in once yourself to confirm the new credentials work,
   sign out, and hand over through the secure channel (step 7).

## Disabling after review

1. Unset `REVIEWER_LOGIN_EMAIL` and `REVIEWER_PASSWORD_HASH` on the
   deployment and restart. The provider disappears and `/signin/reviewer`
   404s. This stops new password sign-ins and nothing else.
2. Run the full revocation above: `security_epoch` bump for live sessions,
   and explicit revocation of every API token and OAuth grant. Do not rely
   on the Premium grant lapsing to neutralise them; it does not revoke
   anything, and the next Premium grant would revive them.
3. Revoke the Premium grant in the operator console. Letting it lapse is
   not a substitute for step 2, and revoking it is not either; do both.
4. Make the share-link and membership decision above, and decide on the
   seeded data: leave the account and its trips in place for the next
   review, or clean them up. The audit rows in `reviewer_login_attempts`
   stay either way; they are the record of who signed in during the
   review. Locked-attempt rows are capped per lock episode in code, so a
   hammered route cannot have flooded the table in the meantime.

## Watching it

`reviewer_login_attempts` is the audit trail: `success`, `failure` (with an
internal reason such as `bad-password` or `not-allowlisted`) and `locked`
rows, with source addresses (the last forwarding hop, validated; earlier
hops are browser-supplied and never recorded). Locked rows are capped at
five per lock episode so hammering a locked path cannot flood the table;
every locked attempt still emits the `reviewer-login` log line. A run of
failures from an address that is not the reviewer means someone found the
route and is guessing; the lockout caps them at five guesses per fifteen
minutes, and rotating the password (with the full revocation above) and
disabling the login are the responses if it persists. Note the accepted
tradeoff: the lock is global to the one account, so an attacker who finds
the route can keep the reviewer locked out in fifteen-minute stretches for
as long as they keep failing five attempts per window. That denial of
service against the review is accepted, because the alternative (per-IP
limits) does not stop a distributed guesser and the source address is not
trustworthy enough to gate the one legitimate sign-in on.
