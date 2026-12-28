// What `/api/account/mfa/*` and `/api/mfa/verify` say to the Security tab and the
// verify screen (M62). Plain JSON shapes, not contract schemas: no other consumer
// reads them, and a schema in `packages/contracts` would need a changelog entry
// for a surface that is this app talking to itself.

export type MfaFactorKind = "passkey" | "totp";

export interface MfaFactorView {
  id: string;
  name: string;
  kind: MfaFactorKind;
  createdAt: string;
  lastUsedAt: string | null;
  /** Set on a passkey whose key a browser cannot check by itself, so it cannot open the installed app with no signal. It still signs in. */
  needsSignal?: true;
  /** Set on a passkey whose stored key will not decode (or is missing): it cannot sign in at all. */
  broken?: true;
}

/** `GET /api/account/mfa/factors`. */
export interface MfaStatusResponse {
  enabled: boolean;
  factors: MfaFactorView[];
  /** Unspent recovery codes, out of ten; zero while two-step sign-in is off. */
  recoveryCodesLeft: number;
}

/**
 * What a route returns once it has checked a factor. The browser gives it to
 * NextAuth's `update`, which is the only way the token learns it passed
 * (`server/mfa/state.ts`, `mintSecondFactorProof`).
 */
export interface SecondFactorProofBody {
  method: "webauthn" | "otp" | "recovery" | "epoch";
  epoch: number;
  expiresAt: number;
  proof: string;
}

/** A passkey's public half, as the browser's own WebCrypto takes it, for the lock with no signal (M70 part 8). */
export interface DevicePasskey {
  credentialId: string;
  /** The COSE algorithm: ES256, EdDSA or RS256, the three a registration asks for. */
  alg: -7 | -8 | -257;
  jwk: JsonWebKey;
  transports?: string[];
}

/** `GET /api/account/mfa/passkeys`. */
export interface DevicePasskeysResponse {
  /** Whose keys these are: the session's account, which the caller checks against the copy's. */
  account: string;
  passkeys: DevicePasskey[];
}
