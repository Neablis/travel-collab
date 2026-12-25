"use client";

import * as Sentry from "@sentry/nextjs";
import NextError from "next/error";
import { useEffect } from "react";
import { OpenSavedTripButton, useSavedTripOpens } from "@/components/offline/savedTripOpens";
import { Heading } from "@/components/ui/heading";
import { useOnline } from "@/lib/useOnline";
// This page replaces the root layout, which is what imports the styles.
import "./globals.css";

// Loaded only once asked: see `savedTripOpens.tsx`. A screen of the app has it loaded already.
const readSaved = () => import("@/lib/offline/savedTrip").then((m) => m.readSavedTrip());

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
}) {
  const online = useOnline();
  const opens = useSavedTripOpens(!online, readSaved);
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en" data-look="ledger">
      <body>
        {online ? (
          // `NextError` is the default Next.js error page component. Its type
          // definition requires a `statusCode` prop. However, since the App Router
          // does not expose status codes for errors, we simply pass 0 to render a
          // generic error message.
          <NextError statusCode={0} />
        ) : (
          // With no signal the likeliest error is a screen whose code never loaded.
          <main className="flex flex-col items-start gap-3 p-6">
            <Heading level={1}>This needs a connection</Heading>
            {opens ? <OpenSavedTripButton /> : null}
          </main>
        )}
      </body>
    </html>
  );
}
