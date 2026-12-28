import { PublicProfileResponse } from "@/lib/playbooks";
import { citiesKnownBy, discoverDays, publicAuthor } from "@/server/library/playbooks";
import { withDeprecatedProfileAlias } from "@/server/library/playbookWireAliases";
import { publicLibraryReader } from "@/server/library/publicLibraryLimit";

export const runtime = "nodejs";

// A public profile (M11b link 8). **Derived, never authored** — there is no
// public user record to read, and §15 says there does not need to be: every
// number here is computed from that person's days, so a profile can never
// disagree with Discover.
//
// The day list is `discoverDays` itself, scoped to this person, rather than a
// second query shaped like it. That is the whole agreement property: the cards
// on a profile ARE Discover cards, produced by the same function, so "a
// profile's day count and adds agree with the same person's numbers in
// Discover" is true by construction rather than by two queries staying in step.
//
// Open to a reader with no account (ADR-061): a profile is already the page
// everybody sees alike (`publishedOnly` below), so they get exactly it.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const reader = await publicLibraryReader(request);
  if ("refused" in reader) return reader.refused;
  const { userId } = await params;

  const [author, knows, discovered] = await Promise.all([
    publicAuthor(userId),
    citiesKnownBy(userId),
    // `everyone` scope with `authorId` set, NOT the `yours` scope: a profile
    // shows what this person has PUBLISHED, and the reader is usually not them.
    // Their private days stay invisible here even when the reader IS the
    // author — a profile is what other people see, and showing its owner a
    // different page than everybody else is how a profile starts disagreeing
    // with itself.
    //
    // `publishedOnly` is what keeps that true now that `everyone` is a superset
    // including the reader's OWN private days (2026-09-01). It used to be
    // implied by the scope; it is stated here because the scope no longer says
    // it. The two really are different questions — "whose days may I see" and
    // "is this page the public one" — and this is the page where the second
    // one has an answer of its own.
    discoverDays({
      cities: [],
      scope: "everyone",
      authorId: userId,
      publishedOnly: true,
      sort: "newest",
      budget: "any",
      // A profile shows everything somebody published; narrowing it by length
      // is a Discover control, not a property of a profile.
      length: "any",

      readerId: reader.readerId,
    }),
  ]);

  return Response.json(
    withDeprecatedProfileAlias(
      PublicProfileResponse.parse({
        author,
        knows,
        days: discovered.days,
      }),
    ),
  );
}
