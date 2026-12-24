"use client";

import { useEffect, useState } from "react";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { codeSetProgress, type CodeSetProgress } from "@/lib/offline/codeSet";
import { hasSignedInHint } from "@/lib/sessionHint";

const ASK_EVERY_MS = 2_000;

function words({ saved, total, complete }: CodeSetProgress): string {
  if (complete) return "Offline files saved";
  // `ServiceWorkerRegistration` saves nothing until somebody has signed in here.
  if (!hasSignedInHint(document.cookie)) return "Nothing is being saved. Sign in on this device, then come back.";
  return total === 0 ? "Offline files not saved. Connect to see how far they are." : `${saved} of ${total} so far`;
}

/**
 * Whether the app's files have finished saving on this device, and nothing about anyone: the save
 * itself is `ServiceWorkerRegistration`'s. A stand-in until the offline status screen (M70 part 5).
 */
export function OfflineStatus() {
  const [progress, setProgress] = useState<CodeSetProgress | null>(null);
  useEffect(() => {
    let timer: number | undefined;
    let gone = false;
    const later = () => (timer = window.setTimeout(() => void ask(), ASK_EVERY_MS));
    const ask = async () => {
      // Nobody is looking: each ask fetches the file list and opens the caches.
      if (document.visibilityState === "hidden") return void later();
      const next = "caches" in window ? await codeSetProgress().catch(() => null) : null;
      if (gone) return;
      setProgress(next ?? { saved: 0, total: 0, complete: false });
      if (!next?.complete) later();
    };
    void ask();
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <PageContainer as="main">
      <Text role="status">{progress === null ? "Checking…" : words(progress)}</Text>
    </PageContainer>
  );
}
