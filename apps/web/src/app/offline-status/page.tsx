import type { Metadata } from "next";
import { OfflineStatus } from "@/components/offline/OfflineStatus";

export const metadata: Metadata = { title: "Offline files", robots: { index: false, follow: false } };

/** `/offline-status`: how far the save of the app's files has got (M70 part 2; part 5 replaces it). */
export default function OfflineStatusPage() {
  return <OfflineStatus />;
}
