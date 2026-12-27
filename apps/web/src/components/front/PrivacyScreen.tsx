import Link from "next/link";
import type { InferenceHosts } from "@/lib/inferenceHosts";
import { LegalList, LegalParagraph, LegalScreen, SupportEmail, type LegalSection } from "./LegalScreen";

// `/privacy`: what Caesura collects and why, in plain words. Every claim here
// traces to the data practices verified against main on 2026-12-12 for the
// Muse Connector Platform submission packet (section 4), plus the policy
// decisions recorded 2026-12-12 in the submission plan. The effective date
// is filled in on the day this page is published, never backdated. No em
// dashes, per the site copy rule.

const joinNames = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

const sections = (hosts: InferenceHosts): readonly LegalSection[] => [
  {
    id: "privacy-who",
    heading: "Who this is",
    body: (
      <>
        <LegalParagraph>
          Caesura is a trip-planning app at caesura.today, operated by an individual sole proprietor doing
          business as Caesura. This page explains what personal data Caesura holds, why, who else processes it, and
          how long it is kept. It covers the website, the public API, and AI tools you connect to your account.
        </LegalParagraph>
        <LegalParagraph>
          Effective date: this page takes effect on the day it is published on caesura.today. [TO CONFIRM at
          deploy: replace this note with that date. Do not backdate.] For anything on this page, write to{" "}
          <SupportEmail />.
        </LegalParagraph>
        <LegalParagraph>
          You must be at least 13 years old to have a Caesura account. Accounts for people under 13 are not
          allowed, and if Caesura learns an account belongs to someone under 13, the account will be closed. If
          the law where you live sets a higher age for consenting to a service like Caesura, you may only use
          Caesura with permission from a parent or guardian until you reach that age. You must be at least 18
          years old to buy a paid plan. Caesura is available worldwide, except where prohibited by law.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-account",
    heading: "Your account",
    body: (
      <>
        <LegalParagraph>
          You sign in with Google, and Google is the only way in to your account. Caesura receives your Google account identifier,
          name, email address and profile picture, and stores them on your account. Your name, email and picture are
          refreshed from Google each time you sign in. Caesura does not store a password for your account.
        </LegalParagraph>
        <LegalParagraph>
          Caesura also stores the choices you make in the app: display name, home airport, distance unit, time
          format, avatar and color choices, and whether your display name may be shown publicly. That public display
          choice is off unless you turn it on. Your plan, your signup referral channel, and account timestamps are
          stored too.
        </LegalParagraph>
        <LegalParagraph>
          Two-step sign-in is optional. If you turn it on, Caesura stores passkey public keys, a sealed
          authenticator secret, hashes of your recovery codes, and records of sign-in attempts, so it can check the
          second step and spot guessing.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-content",
    heading: "What you put in Caesura",
    body: (
      <>
        <LegalParagraph>
          Caesura stores the planning content you create: trips with their days, stops, locations, times, notes,
          tags, costs, currency and budgets; Notebook pages and saved templates; Playbooks and saved days, with
          their visibility, where they came from, and any ratings or reviews; cover photo addresses and credit;
          trip members; invites, including the invitee email address; the tokens behind invite and share links,
          stored so the owner can copy a link again later; trip chat messages; poll votes; a last-seen time for
          trip presence; suggestions; and content reports. Trip changes keep an event history, with what changed,
          who changed it, and when, so undo and history can work.
        </LegalParagraph>
        <LegalParagraph>
          Playbooks and saved Notebooks are private by default. Publishing a Playbook is an explicit step that
          makes it public in Discover, where anyone can find and read it. Trips are visible to their members
          unless you create a share or invite link. A trip share link gives whoever holds it access to a pinned
          snapshot of the trip, and a Notebook page share gives whoever holds it access to the live page, so treat
          those links like keys and only send them to people you mean to let in.
        </LegalParagraph>
        <LegalParagraph>
          Cover photos work two ways. A cover picked from Unsplash loads in your browser directly from Unsplash
          (images.unsplash.com), which can see that request. A cover set from an image address you supply is
          fetched by the Caesura server and served to viewers from the Caesura address, cached for up to 30
          days, so the image host never sees the address, cookies, or referring page of a viewer, and a cached
          copy of the image exists for that time. Either way, Caesura stores the image address and credit.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-ai",
    heading: "AI tools you connect",
    body: (
      <>
        <LegalParagraph>
          Connecting an AI tool or an API token for read access is free on every plan; write permissions and place
          search through a tool or token require the Premium plan. When you connect one, Caesura shows a
          consent screen listing each permission in plain language. Read permissions start ticked and write
          permissions start unticked, so read-only access is the default unless you opt in. The tool then acts as
          you, only within the permissions you granted, and it can never do more than you can do in the app.
        </LegalParagraph>
        <LegalParagraph>
          What a connected tool can reach depends on those permissions: your trips, Notebook pages, Playbooks,
          cover photos, place search, and basic account and plan details. Publishing a Playbook through a tool
          makes it public, the same as publishing it yourself. You can disconnect a tool or revoke a token at any
          time under Account, Security, Connected apps, and access stops at once. Disconnecting deletes nothing; it only ends
          access. If Premium lapses, the Premium permissions are disabled rather than revoked, read access keeps
          working, and resubscribing restores the Premium permissions without a new consent.
        </LegalParagraph>
        <LegalParagraph>
          Place search sends the search text, which can contain place names or addresses you or your tool typed, to
          LocationIQ, and returns locations. When a cover photo is set from an address you supply, the Caesura
          server fetches that image from its host to check it, and fetches it again when someone views the cover
          and no cached copy is fresh. The host sees the server request from Caesura and the address path, not
          a request from the viewer.
        </LegalParagraph>
        <LegalParagraph>
          The assistant inside Caesura is separate from connected tools. When it is switched on, your question, the
          conversation context, and the trip data needed for that turn go to the model hosts named below
          {hosts.viaOpenRouter ? ", some of them through OpenRouter" : ""}, to produce the answer. A
          connected AI tool is different: Caesura sends tool results to that tool under your relationship with its
          provider, and the tool provider handles them under its own terms.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-data-use",
    heading: "How data is used",
    body: (
      <LegalParagraph>
        Caesura uses your data to run the service described on this page. Caesura does not sell your personal
        data. Caesura may use anonymized data to improve the service.
      </LegalParagraph>
    ),
  },
  {
    id: "privacy-processors",
    heading: "Who else processes data",
    body: (
      <>
        <LegalParagraph>
          Caesura is a small service and relies on other companies for parts of it. Each one receives only what its
          job needs:
        </LegalParagraph>
        <LegalList
          items={[
            <>
              <strong>Google</strong> for sign-in.
            </>,
            <>
              <strong>LocationIQ</strong> for place search and geocoding.
            </>,
            <>
              <strong>Stripe</strong> for paid plans bought on the website. Card details are handled by Stripe
              and are not stored by Caesura.
            </>,
            <>
              <strong>Resend</strong> for transactional email.
            </>,
            <>
              <strong>Sentry</strong> for error reporting.
            </>,
            <>
              <strong>Umami</strong>, self-hosted by Caesura, for counting visits and which features people use.
            </>,
            <>
              <strong>{joinNames(hosts.vendors)}</strong>
              {hosts.viaOpenRouter ? (
                <>
                  {" "}
                  and <strong>OpenRouter</strong>, which routes some requests to those models
                </>
              ) : null}{" "}
              for the assistant inside Caesura only, as described above.
              {hosts.inChina.length > 0 ? ` ${joinNames(hosts.inChina)} are companies in China.` : ""}
            </>,
            <>
              <strong>MET Norway and NASA POWER</strong> for weather on trip days. We send them a stop&rsquo;s
              location, rounded to about 1 km.
            </>,
            <>
              <strong>Unsplash</strong> for cover photo search.
            </>,
            <>
              <strong>Cloudflare</strong> for DNS, proxying the site, and storing backups.{" "}
              <strong>Netcup</strong> hosts the production server, managed with <strong>Coolify</strong>.
            </>,
          ]}
        />
        <LegalParagraph>These providers process data under their own terms.</LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-cookies",
    heading: "Cookies and local storage",
    body: (
      <>
        <LegalParagraph>
          Caesura uses cookies to keep you signed in and to make sign-in safe: a session cookie that lasts up to
          30 days, sign-in protection and callback cookies, a 10-minute cookie that carries a pending signup
          across the Google round trip, a 30-day referral cookie that is copied to your account if you sign up, a
          signed-in hint cookie, and a 60-second welcome cue cookie. There is no advertising cookie and no cookie
          consent banner, because the counting described above is first-party, respects Do Not Track and Global
          Privacy Control, and sets no analytics cookie of its own. Some preferences and app state are also kept in
          your browser local storage.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-retention",
    heading: "How long data is kept",
    body: (
      <>
        <LegalParagraph>
          Account content is kept while your account and that content exist, including after an account is
          closed, as described below. Caesura does not yet have a general retention schedule that deletes account
          content after a set time, and this page will say so plainly rather than promise one. Some operational data does expire: feedback from connected agents is kept for
          90 days by default, agent session records are swept 60 days after they were last seen, and nightly
          database backups are kept for 14 days, so deleted content can remain in a backup until it rotates out.
        </LegalParagraph>
        <LegalParagraph>
          Some records are kept deliberately and are not swept: billing events, entitlement grant history, revoked
          or expired token records, two-step sign-in attempt records, and weather and geocode caches. Two AI
          records are also kept for now: short paraphrases of tasks the assistant could not help with, which can
          still mention a place, a date, or a companion, with how long to keep them still undecided; and usage
          metadata for assistant turns, which is not pruned. Soft deletes
          and trip event history also mean that deleted or undone planning content can remain in history. Deletion
          is therefore not always immediate or total, and Caesura will not promise otherwise until that changes.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-choices",
    heading: "Export, closing your account, and your choices",
    body: (
      <>
        <LegalParagraph>
          You can export a trip or a Playbook as JSON from inside Caesura. There is not yet a whole-account export.
          You can close your account yourself under Account, or write to <SupportEmail /> to ask for it to be
          closed. Closing your account flags it as closed and ends access to it. It does not delete
          your data: Caesura retains your data after closing, so closing an account is not the same as erasing
          it.
        </LegalParagraph>
        <LegalParagraph>
          If the law where you live gives you a right to have your personal data erased, write to <SupportEmail />{" "}
          to ask, and Caesura will erase it where the law requires. Questions about export or closing your account
          can go to the same address.
        </LegalParagraph>
        <LegalParagraph>
          You can also unpublish a Playbook to take it out of Discover, disconnect AI tools and revoke tokens under
          Account, Security, Connected apps, turn two-step sign-in off, and choose whether your display name may
          be shown publicly.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-security",
    heading: "How data is protected",
    body: (
      <>
        <LegalParagraph>
          Connections to Caesura are encrypted. Connected tools use OAuth with PKCE and scoped permissions, reads
          are the default, each grant is rate limited, and disconnecting stops access at once. API tokens and app
          connection tokens are stored only as fingerprints that cannot be turned back into the tokens. Two-step
          sign-in with a passkey or authenticator app is available on top of Google sign-in. The{" "}
          <Link href="/security" className="text-brand underline">
            security page
          </Link>{" "}
          explains this in plain words and says how to report a vulnerability.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "privacy-changes",
    heading: "Changes and contact",
    body: (
      <>
        <LegalParagraph>
          If this page changes in a way that matters, the change will be posted on this page with a new effective
          date, and takes effect when it is posted. Questions, corrections, and requests about your data
          go to <SupportEmail />. Security reports go to the same address; please send them privately rather than
          opening a public issue.
        </LegalParagraph>
      </>
    ),
  },
];

/** The public privacy page: what Caesura collects, why, who processes it, and how long it is kept. */
export function PrivacyScreen({ hosts }: { hosts: InferenceHosts }) {
  return (
    <LegalScreen
      kicker="Privacy"
      heading="Privacy at Caesura"
      intro="What Caesura collects, why it needs it, who else processes it, and how long it is kept. Plain words, and honest about the parts that are not finished yet, like whole-account export."
      sections={sections(hosts)}
    />
  );
}
