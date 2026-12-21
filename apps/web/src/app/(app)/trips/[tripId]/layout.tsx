import { OfflineTripRouter } from "@/components/offline/OfflineTripRouter";

/**
 * Every screen of a trip, under one client router that draws them from the
 * device copy when there is no signal (`OfflineTripRouter`). With a signal this
 * renders `children` and nothing else, so no route's own output changes.
 */
export default async function TripLayout({
  params,
  children,
}: {
  params: Promise<{ tripId: string }>;
  children: React.ReactNode;
}) {
  const { tripId } = await params;
  return <OfflineTripRouter tripId={tripId}>{children}</OfflineTripRouter>;
}
