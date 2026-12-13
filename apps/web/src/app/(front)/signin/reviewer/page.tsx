import { notFound } from "next/navigation";
import { ReviewerSignInForm } from "@/components/front/ReviewerSignInForm";
import { isReviewerLoginConfigured } from "@/lib/reviewerLogin";
import { safeCallbackUrl } from "@/lib/safeCallbackUrl";
import { NOINDEX, pageMetadata } from "@/lib/siteMetadata";

// The reviewer sign-in route (2026-12-12 decision 11). Unlinked from every
// screen and noindexed: the reviewer is handed this address with their
// credentials. When the login is not configured on the deployment the route
// does not exist at all, which is also how it is switched off after a
// review. Server component because the configuration check reads the
// environment; only the form crosses to the client.

/** Metadata for `/signin/reviewer`: noindexed, like the main sign-in page. */
export const metadata = pageMetadata({
  title: "Reviewer sign in",
  description: "Sign in with the reviewer account details you were given.",
  robots: NOINDEX,
});

/** The reviewer sign-in page, or a 404 when the login is not configured. */
export default async function ReviewerSignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!isReviewerLoginConfigured()) notFound();
  const { callbackUrl } = await searchParams;
  return (
    <ReviewerSignInForm
      callbackUrl={safeCallbackUrl(typeof callbackUrl === "string" ? callbackUrl : null)}
    />
  );
}
