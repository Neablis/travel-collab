// The closed list of every analytics event and its payload (ADR-094 decision 2,
// M65 decision 7). An event that is not here does not compile, so a call site
// cannot invent a name or hang a free-form property on one. It lives in `lib/`
// because the client half (`track()`, a later part) imports it too; nothing
// here touches the network or the environment.

/** Property values Umami stores as event data. Numbers stay numbers so `revenue` sums. */
type DataValue = string | number;

// An event with no payload: its `keyof` is `never`, which `EventOf` reads as
// "no `data`".
type NoData = Record<never, never>;

/** Events the server sends for what the database records. */
interface ServerPayloads {
  // The first-touch channel (ADR-079); `direct` when the signup had none.
  signup: { ref: string };
  "trip-created": {
    source: "blank" | "picker" | "playbook" | "import" | "api" | "assistant";
  };
  "playbook-added": { days: number };
  "playbook-published": { days: number };
  // A notebook made public (M58).
  "notebook-shared": NoData;
  "invite-accepted": NoData;
  // `revenue` is the amount in major units: positive for a payment, negative
  // for a refund, so Umami's revenue report is net (M65 decision 6).
  payment: { revenue: number; currency: string; plan: string };
  "subscription-started": { plan: string };
  "plan-changed": { plan: string };
  "subscription-canceled": { plan: string };
  refund: { revenue: number; currency: string };
}

/**
 * Where a visitor is in the New-trip picker (M65 decision 7): it opened, which
 * way they chose, and that a trip came of it. Closed, so a typo cannot start a
 * step the board does not know.
 *
 * Read the ratios with these caveats (not fixed, M65 part 2 review): `opened`
 * is a click on the sheet but an impression on Home's first-run card, and the
 * payload does not say which; `chose-conversation` covers both *Just create
 * it* and *Plan with AI*; and a `chose-*` fires before the run's guard, so a
 * retry after an error counts the choice again.
 */
export type NewTripStep =
  | "opened"
  | "chose-conversation"
  | "chose-empty"
  | "chose-playbook"
  | "chose-import"
  | "created";

/** Events only the browser sees. */
interface ClientPayloads {
  "new-trip-step": { step: NewTripStep };
  "cta-click": { where: string };
  "demo-opened": { slug: string };
  // No payload: the query is the visitor's own words and stays out of Umami.
  "discover-search": NoData;
  "install-prompt": { outcome: string };
}

type EventOf<P> = {
  [N in keyof P & string]: [keyof P[N]] extends [never]
    ? { name: N; data?: undefined }
    : { name: N; data: { [K in keyof P[N]]: P[N][K] & DataValue } };
}[keyof P & string];

export type ServerEvent = EventOf<ServerPayloads>;
export type ClientEvent = EventOf<ClientPayloads>;
export type AnalyticsEvent = ServerEvent | ClientEvent;

// The same shapes as data, because a type cannot be walked at run time and the
// PII test has to. A list that misses one of its payload's keys, or names one
// it does not have, fails to compile (`Exact` is `never` for it).
type KeysOf<P> = { [N in keyof P]: readonly (keyof P[N] & string)[] };
type Exact<P, K extends KeysOf<P>> = {
  [N in keyof P]: [Exclude<keyof P[N], K[N][number]>] extends [never] ? K[N] : never;
};
const keysOf =
  <P>() =>
  <const K extends KeysOf<P>>(keys: K & Exact<P, K>): K =>
    keys;

const SERVER_KEYS = keysOf<ServerPayloads>()({
  signup: ["ref"],
  "trip-created": ["source"],
  "playbook-added": ["days"],
  "playbook-published": ["days"],
  "notebook-shared": [],
  "invite-accepted": [],
  payment: ["revenue", "currency", "plan"],
  "subscription-started": ["plan"],
  "plan-changed": ["plan"],
  "subscription-canceled": ["plan"],
  refund: ["revenue", "currency"],
});

const CLIENT_KEYS = keysOf<ClientPayloads>()({
  "new-trip-step": ["step"],
  "cta-click": ["where"],
  "demo-opened": ["slug"],
  "discover-search": [],
  "install-prompt": ["outcome"],
});

/** Every event name with the property keys its payload may carry. */
export const EVENT_PAYLOAD_KEYS: Readonly<Record<AnalyticsEvent["name"], readonly string[]>> = {
  ...SERVER_KEYS,
  ...CLIENT_KEYS,
};

// Words that make a property key look like personal data (ADR-094 decision 2).
// Matched on whole words of the key, split on case, `_` and `-`, so `slug` and
// `signup_week` pass and `userEmail` does not. Lowercase compounds (`username`,
// `phonenumber`) have no word break, so `PERSONAL_STEMS` also match as
// substrings. By key name only: what a value holds stays the call site's
// responsibility.
const PERSONAL_WORDS = new Set([
  "email",
  "mail",
  "name",
  "phone",
  "token",
  "password",
  "address",
  "ip",
  "user",
  "userid",
]);

const PERSONAL_STEMS = ["email", "phone", "password", "token", "username", "firstname", "lastname", "fullname", "ipaddress"];

/** True when a property key reads as personal data. */
export function looksLikePersonalData(key: string): boolean {
  if (PERSONAL_STEMS.some((stem) => key.toLowerCase().includes(stem))) return true;
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .some((word) => PERSONAL_WORDS.has(word.toLowerCase()));
}
