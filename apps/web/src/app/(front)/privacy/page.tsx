import { JsonLd } from "@/components/JsonLd";
import { PrivacyScreen } from "@/components/front/PrivacyScreen";
import { aiModelsFromEnv } from "@/lib/aiModelConfig";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { inferenceHosts } from "@/lib/inferenceHosts";
import { webPageJsonLd } from "@/lib/jsonLd";
import { pageMetadata } from "@/lib/siteMetadata";

// Draft for Mitchell's review, like the other static-copy pages: the words
// trace to the data practices verified against main on 2026-12-12, and the
// facts only he can supply stay marked [TO CONFIRM: ...] in the screen.
// `absolute`, because the title leads with the subject and the layout's
// template would add the brand twice.
const TITLE = "Privacy at Caesura: what we collect and why";
const DESCRIPTION =
  "What Caesura collects, why it needs it, who else processes it, how connected AI tools are scoped, and how long data is kept.";

export const metadata = pageMetadata({
  title: { absolute: TITLE },
  description: DESCRIPTION,
  canonical: "/privacy",
  // A fixed path under public/, not the file convention: in the (front) group Next
  // serves the convention's image at a hashed URL, and the unhashed one this tag
  // named was a 404.
  image: { url: "/og/privacy.png", alt: "Privacy at Caesura. What we collect and why." },
});

// Public on purpose, like `/security`: outside `proxy.ts`'s matcher, so a
// crawler and a signed-out visitor get the same page. Rendered per request,
// not prerendered: the assistant processor names follow `AI_MODEL_*`, which
// the image build never has (runtime-only on Coolify), so a static page would
// always name Anthropic.
export const dynamic = "force-dynamic";
/** `/privacy`: what Caesura collects and why, in plain words. */
export default function PrivacyPage() {
  const origin = deploymentOrigin();
  const { aiModelTiers, aiClassifierModel, aiModel, aiModelFallbacks } = aiModelsFromEnv(process.env);
  const hosts = inferenceHosts(
    [...Object.values(aiModelTiers), aiClassifierModel, aiModel],
    Object.values(aiModelFallbacks).flat(),
  );
  return (
    <>
      <JsonLd data={[webPageJsonLd({ origin, path: "/privacy", name: TITLE, description: DESCRIPTION })]} />
      <PrivacyScreen hosts={hosts} />
    </>
  );
}
