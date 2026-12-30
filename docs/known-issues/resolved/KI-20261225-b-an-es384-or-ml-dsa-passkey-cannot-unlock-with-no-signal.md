### KI-2026-12-25-b — An ES384 or ML-DSA passkey cannot unlock with no signal — RESOLVED
- **Severity:** minor (it still signs in, and unlocks with a signal).
- **Area:** `apps/web/src/server/mfa/passkey.ts` (`PASSKEY_ALGORITHMS`, `devicePasskeyOf`).
- **Symptom / What happens:** passkeys registered before M70 part 8 could be ES384, or ML-DSA-44 where the runtime has it. No key is kept on the device for one, so the saved trip's lock says it is offline. No screen says why. With another passkey that does have a key, a server slower than 4 seconds gets a device prompt that does not offer this one: close it and press again, which waits 20 seconds for the server. A passkey added elsewhere and not yet kept behaves the same.
- **Why not fixed here:** the app lock checks ES256, EdDSA and RS256 only; new registrations are limited to those.
- **Suggested fix:** remove the passkey in Account and add it again (adding a second one on the same authenticator is refused while the first is there; and when it is the only second factor, Remove is refused too, so add another factor first or turn two-step sign-in off), or have the Security tab say which passkeys cannot unlock offline.
- **First noted:** 2026-12-25.
- **Resolved:** 2026-12-28, the Security tab says so on such a passkey, with what to do: "Can't unlock the installed app with no signal", then remove it and add it again, adding an authenticator app first when it is the only one. Tests in `mfa.int.test.ts` and `TwoStepSection.test.tsx`.
