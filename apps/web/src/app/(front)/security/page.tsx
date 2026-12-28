import { JsonLd } from "@/components/JsonLd";
import { SECURITY_FAQ, SecurityScreen } from "@/components/front/SecurityScreen";
import { aiModelsFromEnv } from "@/lib/aiModelConfig";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { faqPageJsonLd, webPageJsonLd } from "@/lib/jsonLd";
import { inferenceHosts } from "@/lib/inferenceHosts";
import { pageMetadata } from "@/lib/siteMetadata";

// M63 static-copy PROPOSAL: the build drafts the words and Mitchell approves
// them at the gate. `absolute`, because the working title leads with the brand
// and the layout's "%s — Caesura" template would push it past 60 characters.
const TITLE = "Security at Caesura: your account, your data, your AI";
const DESCRIPTION =
  "How you sign in to Caesura, what an AI tool can do for you, how to take access back, and how to report a vulnerability.";

export const metadata = pageMetadata({
  title: { absolute: TITLE },
  description: DESCRIPTION,
  canonical: "/security",
  // A fixed path under public/, not the file convention: in the (front) group Next
  // serves the convention's image at a hashed URL, and the unhashed one this tag
  // named was a 404.
  image: { url: "/og/security.png", alt: "Security at Caesura. Your account, your data." },
});

// Public on purpose, like `/ai`: outside `proxy.ts`'s matcher, so a crawler and
// a signed-out visitor get the same page. Rendered per request (so no CDN caches
// it), not prerendered: the "Your data" words follow `AI_MODEL_*`, which the image build
// never has (runtime-only on Coolify), so a static page would always say Anthropic.
export const dynamic = "force-dynamic";

/** `/security`: what protects a Caesura account, in plain words. */
export default function SecurityPage() {
  const origin = deploymentOrigin();
  // The page names the companies the tier config names, so a config change moves
  // the words: the same parse `server/platform/config.ts` uses, from the same env, read
  // when the page is rendered.
  const { aiModelTiers, aiClassifierModel, aiModel, aiModelFallbacks } = aiModelsFromEnv(process.env);
  const hosts = inferenceHosts(
    [...Object.values(aiModelTiers), aiClassifierModel, aiModel],
    Object.values(aiModelFallbacks).flat(),
  );
  return (
    <>
      <JsonLd
        data={[
          webPageJsonLd({ origin, path: "/security", name: TITLE, description: DESCRIPTION }),
          faqPageJsonLd(SECURITY_FAQ),
        ]}
      />
      <SecurityScreen hosts={hosts} />
    </>
  );
}
