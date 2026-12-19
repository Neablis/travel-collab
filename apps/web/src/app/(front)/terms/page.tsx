import { JsonLd } from "@/components/JsonLd";
import { TermsScreen } from "@/components/front/TermsScreen";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { webPageJsonLd } from "@/lib/jsonLd";
import { pageMetadata } from "@/lib/siteMetadata";

// Draft for Mitchell's review, like the other static-copy pages: the words
// trace to the product behavior verified against main on 2026-12-12, and the
// facts only he can supply stay marked [TO CONFIRM: ...] in the screen.
// `absolute`, because the title leads with the subject and the layout's
// template would add the brand twice.
const TITLE = "Terms at Caesura: using the trip planner";
const DESCRIPTION =
  "The agreement for using Caesura: your account, your content, publishing Playbooks, paid plans through Stripe, and connected AI tools.";

export const metadata = pageMetadata({
  title: { absolute: TITLE },
  description: DESCRIPTION,
  canonical: "/terms",
  // A fixed path under public/, not the file convention: in the (front) group Next
  // serves the convention's image at a hashed URL, and the unhashed one this tag
  // named was a 404.
  image: { url: "/og/terms.png", alt: "Terms at Caesura. Using the trip planner." },
});

// Public on purpose and static, like `/security`: outside `proxy.ts`'s matcher,
// nothing per request, so a crawler, a CDN and a signed-out visitor all get
// the same page.
/** `/terms`: the agreement for using Caesura, in plain words. */
export default function TermsPage() {
  const origin = deploymentOrigin();
  return (
    <>
      <JsonLd data={[webPageJsonLd({ origin, path: "/terms", name: TITLE, description: DESCRIPTION })]} />
      <TermsScreen />
    </>
  );
}
