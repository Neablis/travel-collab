// The one piece of the reviewer password login (2026-12-12 decision 11) that
// client code may know: the Auth.js provider id the sign-in form posts to.
// It lives apart from `lib/reviewerLogin.ts` on purpose: that module reads
// `REVIEWER_LOGIN_EMAIL` and `REVIEWER_PASSWORD_HASH` from the environment,
// and a `"use client"` import of it would drag those names (and, in a
// bundler that inlines `process.env`, worse) into the browser bundle. This
// file is a constant and nothing else, so it is safe anywhere.

/** The Auth.js provider id, named once for the provider, the form and `recordSignIn`. */
export const REVIEWER_PROVIDER_ID = "reviewer-login";
