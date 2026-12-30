import Link from "next/link";
import { Banner } from "@/components/ui/banner";
import { buttonVariants } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { HOME_PATH } from "@/lib/homePath";

/** Said wherever a reader finds they were removed: the trip, its chat. */
export const NO_ACCESS_LINE = "You no longer have access to this trip";

/**
 * What stands in a trip's place for someone who is not on it (KI-2026-10-05-h):
 * removed while it was open, or refused when it was read. `children` is
 * anything of theirs the page still holds, such as words that never saved.
 */
export function NoTripAccess({
  removed = false,
  as,
  children,
}: {
  removed?: boolean;
  /** `main` on a page whose shell has none. */
  as?: "main";
  children?: React.ReactNode;
}) {
  return (
    <PageContainer width="full" as={as}>
      <div role="alert" className="flex flex-col items-start gap-3 py-10">
        <Heading level={1}>{removed ? NO_ACCESS_LINE : "You don't have access to this trip"}</Heading>
        <Text as="p" variant="secondary">
          You may have been taken off it, or be signed in with a different account. To get in, ask the trip&apos;s owner to
          invite you.
        </Text>
        {children}
        <Link href={HOME_PATH} className={buttonVariants({ variant: "primary" })}>
          Back to your trips
        </Link>
      </div>
    </PageContainer>
  );
}

/** The same news over a page left standing, because it holds words of the reader's that are saved nowhere. */
export function NoTripAccessBanner({ className }: { className?: string }) {
  return (
    <Banner
      variant="warning"
      role="alert"
      className={className}
      actions={
        <Link href={HOME_PATH} className={buttonVariants({ variant: "secondary", size: "sm" })}>
          Back to your trips
        </Link>
      }
    >
      {NO_ACCESS_LINE}, so nothing you change here will be saved. Copy anything you want to keep.
    </Banner>
  );
}
