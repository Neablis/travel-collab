import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { DataText } from "@/components/ui/data-text";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { FrontDoorHeader } from "@/components/front/FrontDoorHeader";
import { cn } from "@/lib/cn";

// The shared shell for `/privacy` and `/terms`: the same panels and footer
// shape as `/security` and `/ai`, with the words owned by each page's own
// screen. Static and signed out, like the other front pages.

/** One legal section: a heading and the paragraphs and lists under it. */
export type LegalSection = {
  id: string;
  heading: string;
  body: React.ReactNode;
};

const sectionClass =
  "flex scroll-mt-20 flex-col gap-4 rounded-xl border border-hairline bg-surface p-5 shadow-raised md:p-8";

/** A section's h2: the landing's section size, under a short brand rule that marks where a section starts. */
function SectionHeading({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <span aria-hidden className="h-1 w-8 rounded-full bg-brand" />
      <Heading level={2} id={id} className="text-3xl text-pretty">
        {children}
      </Heading>
    </div>
  );
}

/**
 * A legal page: kicker, heading, introduction, headed sections, and a footer
 * linking home, privacy, terms, and the support address.
 */
export function LegalScreen({
  kicker,
  heading,
  intro,
  sections,
}: {
  kicker: string;
  heading: string;
  intro: React.ReactNode;
  sections: readonly LegalSection[];
}) {
  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <FrontDoorHeader
        actions={
          <Link href="/signin" className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "no-underline")}>
            Sign in
          </Link>
        }
      />

      <main className="mx-auto flex w-full max-w-180 flex-1 flex-col gap-6 px-4 pt-10 pb-16 md:gap-8 md:px-7 md:pt-14">
        <section className="flex flex-col gap-4 pb-4 md:pb-6">
          <DataText size="xs" className="text-2xs tracking-widest text-brand uppercase">
            {kicker}
          </DataText>
          <Heading level={1} className="text-4xl text-pretty">
            {heading}
          </Heading>
          <Text className="text-md text-pretty">{intro}</Text>
        </section>

        {sections.map((section) => (
          <section key={section.id} aria-labelledby={section.id} className={sectionClass}>
            <SectionHeading id={section.id}>{section.heading}</SectionHeading>
            {section.body}
          </section>
        ))}
      </main>

      <footer className="border-t border-hairline">
        <div className="mx-auto flex w-full max-w-180 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-6 md:px-7">
          <Link href="/" className="text-xs text-slate">
            &larr; Caesura home
          </Link>
          <Text as="span" variant="muted" aria-hidden>
            &middot;
          </Text>
          <Link href="/privacy" className="text-xs text-slate">
            Privacy
          </Link>
          <Text as="span" variant="muted" aria-hidden>
            &middot;
          </Text>
          <Link href="/terms" className="text-xs text-slate">
            Terms
          </Link>
          <Text as="span" variant="muted" aria-hidden>
            &middot;
          </Text>
          <a href="mailto:mitchell@demarcosoftware.com" className="text-xs text-slate">
            mitchell@demarcosoftware.com
          </a>
        </div>
      </footer>
    </div>
  );
}

/** A paragraph of legal copy at the front pages' reading size. */
export function LegalParagraph({ children }: { children: React.ReactNode }) {
  return <Text className="text-pretty">{children}</Text>;
}

/** A bulleted list of legal copy, for enumerations a paragraph would bury. */
export function LegalList({ items }: { items: readonly React.ReactNode[] }) {
  return (
    <ul className="flex list-disc flex-col gap-2 pl-5">
      {items.map((item, index) => (
        <li key={index} className="text-pretty">
          {item}
        </li>
      ))}
    </ul>
  );
}

/** The support and security contact, as a mail link, so every page names the same address the same way. */
export function SupportEmail() {
  return (
    <a href="mailto:mitchell@demarcosoftware.com" className="text-brand underline">
      mitchell@demarcosoftware.com
    </a>
  );
}
