"use client";

import Link from "next/link";
import type { ComponentProps } from "react";
import { track } from "@/lib/analytics";

/**
 * A `Link` that reports a `cta-click` with where it sits (M65 decision 7). It
 * exists because the landing and pricing are server components on a static page
 * (ADR-078) and cannot hold a click handler; this is the one client leaf they
 * need. The click goes on to the link as usual.
 */
export function TrackedLink({ where, onClick, ...props }: ComponentProps<typeof Link> & { where: string }) {
  return (
    <Link
      {...props}
      onClick={(event) => {
        track("cta-click", { where });
        onClick?.(event);
      }}
    />
  );
}
