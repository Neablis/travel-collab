// What Umami is told about a signed-in visitor (ADR-094 decision 2, M65
// decision 2): three session properties, refreshed on each identify, and
// nothing else. A property is a column every report can split by, so the list
// is closed here and by a test.

import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { users } from "@/server/db/schema";

export interface AnalyticsIdentity {
  // The held plan, in live mode only: a plan from a test checkout reads `free`
  // (ADR-076, the business sees nothing of test mode).
  plan: string;
  // ISO week the account was made, `2026-W48`, for retention cohorts.
  signup_week: string;
  // The first-touch channel (ADR-079), or `direct`.
  ref: string;
}

/** ISO 8601 week of a date, as `YYYY-Www`. The week belongs to the year of its Thursday. */
function isoWeek(date: Date): string {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The identity for one account; `null` when it has no row. */
export async function identityFor(userId: string): Promise<AnalyticsIdentity | null> {
  const [row] = await db
    .select({
      planId: users.planId,
      planLivemode: users.planLivemode,
      signupRef: users.signupRef,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  return {
    plan: row.planLivemode ? row.planId : "free",
    signup_week: isoWeek(new Date(row.createdAt)),
    ref: row.signupRef ?? "direct",
  };
}
