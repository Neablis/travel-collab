import Link from "next/link";
import { LegalList, LegalParagraph, LegalScreen, SupportEmail, type LegalSection } from "./LegalScreen";

// `/terms`: the agreement for using Caesura, in plain words. Claims about how
// the product behaves trace to the facts verified against main on 2026-12-12
// for the Muse Connector Platform submission packet, plus the policy
// decisions recorded 2026-12-12 in the submission plan. The effective date
// is filled in on the day these terms are published, never backdated. No em
// dashes, per the site copy rule.

const SECTIONS: readonly LegalSection[] = [
  {
    id: "terms-agreement",
    heading: "The agreement",
    body: (
      <>
        <LegalParagraph>
          These terms are the agreement between you and the operator of Caesura, an individual sole proprietor
          doing business as Caesura at caesura.today, for using Caesura. By creating an account or continuing to use Caesura you agree to these
          terms and to the{" "}
          <Link href="/privacy" className="text-brand underline">
            privacy notice
          </Link>
          . If you do not agree, do not use Caesura.
        </LegalParagraph>
        <LegalParagraph>
          Effective date: these terms take effect on the day they are published on caesura.today. [TO CONFIRM at
          deploy: replace this note with that date. Do not backdate.]
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-account",
    heading: "Your account",
    body: (
      <>
        <LegalParagraph>
          Signup is open to anyone who meets the age rules below and has a Google account, and Google is the only
          sign-in method for your account. There is no Caesura password for it. You are responsible for your Google account and for what
          happens under your Caesura account. Two-step sign-in with a passkey or authenticator app is optional and
          recommended; if you turn it on, keep your recovery codes somewhere safe.
        </LegalParagraph>
        <LegalParagraph>
          You must be at least 13 years old to have a Caesura account. Accounts for people under 13 are not
          allowed, and if Caesura learns an account belongs to someone under 13, the account will be closed. If
          the law where you live sets a higher age for consenting to a service like Caesura, you may only use
          Caesura with permission from a parent or guardian until you reach that age. Caesura is available
          worldwide, except where prohibited by law.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-service",
    heading: "What Caesura is",
    body: (
      <>
        <LegalParagraph>
          Caesura is a trip-planning app built around days and stops. You plan trips, keep research in a Notebook
          attached to a trip, invite other people to plan with you, and save or publish Playbooks: day plans other
          travelers can find in Discover and borrow for their own trips. Some features need a paid plan, as
          described below.
        </LegalParagraph>
        <LegalParagraph>
          Caesura is a planning tool, not a travel agent, booking service, or source of travel advice. Opening
          hours, prices, weather, place details and other information shown in Caesura can be wrong or out of date.
          Check the things that matter for your trip with the place itself before you rely on them.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-acceptable-use",
    heading: "Acceptable use",
    body: (
      <>
        <LegalParagraph>Use Caesura to plan trips and share day plans. Do not:</LegalParagraph>
        <LegalList
          items={[
            "break the law, or help anyone else break it, through Caesura;",
            "publish or share content you do not have the right to publish or share, or content that infringes someone else's rights;",
            "harass, impersonate, or mislead other people, including in published Playbooks, reviews, chat, or invites;",
            "try to reach another person's account, trips, or private content without their permission, or probe, overload, or disrupt the service;",
            "scrape or bulk-copy the service or its library outside the API and tools Caesura provides for that;",
            "use invites, share links, or connected tools to send spam or to give access to people the account holder did not mean to let in.",
          ]}
        />
        <LegalParagraph>
          If you find a security problem, report it privately to <SupportEmail /> instead of exploiting it or
          posting it publicly. The{" "}
          <Link href="/security" className="text-brand underline">
            security page
          </Link>{" "}
          says what is in scope.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-content",
    heading: "Your content",
    body: (
      <>
        <LegalParagraph>
          Your trips, Notebook pages, Playbooks, notes, and other content you create in Caesura remain yours.
          Caesura does not claim ownership of them. You give Caesura the permission it needs to operate the
          service: to store, copy, back up, and display your content to you and to the people you share it with,
          and to process it as the{" "}
          <Link href="/privacy" className="text-brand underline">
            privacy notice
          </Link>{" "}
          describes.
        </LegalParagraph>
        <LegalParagraph>
          That permission lasts while the content is in Caesura. It does not let Caesura sell your content, and
          Caesura does not sell your personal data. Caesura may use anonymized data to improve the service.
        </LegalParagraph>
        <LegalParagraph>
          You are responsible for the content you add, including places, notes, costs, and cover photos. Only add
          cover photos and other material you have the right to use, and keep credit where credit is due.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-publishing",
    heading: "Publishing Playbooks",
    body: (
      <>
        <LegalParagraph>
          Playbooks are private by default. When you publish a Playbook, you make it public in Discover: anyone can
          find it, read it, rate or review it, and borrow its days for their own trips. Publishing also gives
          Caesura permission to display, index, and promote that Playbook as part of Discover while it is
          published. Unpublishing takes it out of Discover and makes it private again, but copies other travelers
          already borrowed into their own trips remain theirs to keep planning with.
        </LegalParagraph>
        <LegalParagraph>
          Published Playbooks must follow the acceptable use rules above. Caesura may unpublish or remove content,
          and may limit or close accounts, that break these terms or that put other people or the service at risk.
          If your content is reported, Caesura may review it to decide what to do.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-plans",
    heading: "Plans and payment",
    body: (
      <>
        <LegalParagraph>
          Some plans are paid, and you must be at least 18 years old to buy a paid plan. Paid plans are bought on
          the Caesura website through Stripe. The price shown at checkout is the price that applies, along with
          the billing period and what the plan includes, all shown before you pay. Taxes are added where required.
          Card details are handled by Stripe, not stored by Caesura.
        </LegalParagraph>
        <LegalParagraph>
          Paid plans renew automatically until you cancel, at the price that applies to your plan at renewal.
          Caesura will give at least 30 days of notice of a price change, and a changed price applies from your
          next renewal after that notice, never partway through a period you already paid for.
        </LegalParagraph>
        <LegalParagraph>
          Connecting an AI tool or using an API token to read your data is free on every plan. Writing through a
          connected tool or token, and place search through one, require the Premium plan. A trial of another plan
          does not include those Premium permissions unless the trial says so. If a paid plan ends or lapses, the
          features it granted stop, including the Premium permissions of connected tools and tokens, which are
          disabled rather than revoked and return if you resubscribe; read access keeps working. Your trips and
          Playbooks are not deleted just because a paid plan ends.
        </LegalParagraph>
        <LegalParagraph>
          You can cancel a paid plan online in your account at any time. Cancelling stops future charges, and you
          keep what you have until the end of the period you paid for.
        </LegalParagraph>
        <LegalParagraph>
          If you change your mind, write to <SupportEmail /> and Caesura will give you a full refund if you ask
          within 30 days of a charge, whether it is your first purchase or a renewal, no questions asked. Refunds
          go back to your original payment method. When a refund is issued, the paid access it covers ends right
          away, including Premium access, and renewal is cancelled automatically, so there is no further charge
          for that plan. Your account and your data remain. After 30 days there are no partial refunds, except for
          duplicate or erroneous charges, a material outage that prevented you from using what you paid for, or
          where the law requires a refund. Nothing in this section limits consumer rights that cannot be waived
          where you live, and those rights apply instead where they give you more.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-ai",
    heading: "AI tools and the API",
    body: (
      <>
        <LegalParagraph>
          On any plan you can connect AI tools and create API tokens for read access; the Premium plan adds write
          permissions and place search. A connected tool acts as you, within
          the permissions you grant on the consent screen. Read permissions start ticked and write permissions
          start unticked. Anything a tool does with your permission counts as something you did, including
          publishing a Playbook, so review what a tool proposes before you approve a public or hard-to-undo action.
        </LegalParagraph>
        <LegalParagraph>
          You can disconnect a tool or revoke a token at any time under Account, Security, Connected apps, and
          access stops at once. Caesura rate-limits API and tool traffic to keep the service healthy, and may limit or revoke
          access that abuses the service or breaks these terms. Place search spends a daily allowance on your
          account, and a tool that searches places uses that allowance the same way you would.
        </LegalParagraph>
        <LegalParagraph>
          The assistant inside Caesura and any AI tool you connect can make mistakes. Check dates, places, prices,
          and bookings yourself before relying on anything an AI tool produced or changed in your plan.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-availability",
    heading: "Availability and changes to Caesura",
    body: (
      <>
        <LegalParagraph>
          Caesura is a small, independently run service. Features may change, be added, or be removed, and the
          service may be unavailable for maintenance or because something broke. Caesura will try to avoid losing
          your content, and backups are kept as the privacy notice describes, but you should export anything you
          cannot afford to lose. Per-trip and per-Playbook export as JSON is available in the app.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-ending",
    heading: "Ending your use",
    body: (
      <>
        <LegalParagraph>
          You may stop using Caesura at any time. You can close your account yourself under Account, or write to{" "}
          <SupportEmail /> to ask for it to be closed. Closing your account flags it as closed and
          ends access to it. It does not delete your data: Caesura retains your data after closing, so closing an
          account is not the same as erasing it. The{" "}
          <Link href="/privacy" className="text-brand underline">
            privacy notice
          </Link>{" "}
          explains export, closing, and erasure where the law requires it.
        </LegalParagraph>
        <LegalParagraph>
          Caesura may suspend or close an account that breaks these terms, puts other people or the service at
          risk, or is required by law. Where it is practical and safe to do so, Caesura will tell you why.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-liability",
    heading: "Disclaimers and liability",
    body: (
      <>
        <LegalParagraph>
          Caesura is provided as it is and as available, without warranties of any kind, to the extent the law
          allows. Caesura does not guarantee that the service will be uninterrupted or error-free, or that
          information in it, including information from other travelers, place data, weather, or AI tools, is
          accurate or complete.
        </LegalParagraph>
        <LegalParagraph>
          To the extent the law allows, Caesura and its operator are not liable for indirect, incidental, or
          consequential losses, or for lost trips, bookings, or plans that result from using or being unable to
          use Caesura. The total liability of Caesura and its operator for any claim about these terms or the
          service will not exceed
          the greater of $100 or the amount you paid Caesura in the 12 months before the claim arose. Nothing in
          this section limits liability for fraud or willful misconduct, or consumer rights that cannot be waived
          where you live.
        </LegalParagraph>
      </>
    ),
  },
  {
    id: "terms-law",
    heading: "Governing law and changes to these terms",
    body: (
      <>
        <LegalParagraph>
          These terms are governed by California law. Any dispute about these terms or Caesura will be resolved in
          the state or federal courts located in Alameda County, California, except that either of us may bring a
          claim in small claims court. These terms do not require arbitration, and they do not waive jury trials or
          class actions. Nothing here limits consumer rights that cannot be waived where you live.
        </LegalParagraph>
        <LegalParagraph>
          If these terms change in a way that matters, the change will be posted on this page with a new effective
          date, and takes effect when it is posted. Continuing to use Caesura after a change takes
          effect means you accept the updated terms. Questions about these terms go to <SupportEmail />.
        </LegalParagraph>
      </>
    ),
  },
];

/** The public terms page: the agreement for using Caesura, including publishing, plans, and AI tools. */
export function TermsScreen() {
  return (
    <LegalScreen
      kicker="Terms"
      heading="Terms at Caesura"
      intro="The agreement for using Caesura: your account, your content, publishing Playbooks, paid plans, and AI tools. Plain words throughout."
      sections={SECTIONS}
    />
  );
}
