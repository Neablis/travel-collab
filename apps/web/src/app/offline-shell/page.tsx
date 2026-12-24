import type { Metadata } from "next";
import { OfflineShell } from "@/components/offline/OfflineShell";

// M70 (ADR-100 decision 3): the one page the service worker answers with when
// an app address cannot be loaded. Static, and it reads no session, so what the
// device keeps of it holds nothing about a person: everything on screen comes
// from the device copy, in the browser. Outside `(app)`, whose layout reads the
// session, and outside the proxy's guarded routes.
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** `/offline-shell`: draws whatever address it was answered at. */
export default function OfflineShellPage() {
  return <OfflineShell />;
}
