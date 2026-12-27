import type { Metadata } from "next";
import { OfflineTrip } from "@/components/offline/OfflineTrip";

// M70 (ADR-100 decision 2): the saved trip, a page of its own. Static, and it
// reads no session, so what a device keeps of it holds nothing about a person:
// everything on screen comes from the device copy, in the browser. Outside
// `(app)`, whose layout reads the session, and outside the proxy's guarded routes.
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** `/offline-trip`: the trip kept on this device. */
export default function OfflineTripPage() {
  return <OfflineTrip />;
}
