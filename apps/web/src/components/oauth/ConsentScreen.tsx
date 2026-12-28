"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { SCOPE_CATALOGUE, scopeRequiresPremium, type ApiScope } from "@tc/contracts";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CheckboxField } from "@/components/ui/checkbox";
import { Heading } from "@/components/ui/heading";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { FreshCheckOnDemand } from "@/components/account/FreshCheckOnDemand";
import { send, OPT_OUT_REASON } from "@/lib/net";
import { useIsCoarsePointer } from "@/lib/useIsPhone";

// **The consent page is the defence** (ADR-083 §6). Registration is open, so
// anyone can show a person this screen under any name. What it can say for
// certain is where access goes, so that is what it puts first:
//
// - the name only as the app's own claim, marked unverified, unless the code
//   goes to Claude's own callback (amendment F);
// - the redirect host large: the place the person is about to send access to;
// - for a client metadata document, the host that published it (amendment G);
// - for a loopback redirect, a warning that access goes to a program on this
//   computer, whoever it claims to be (amendment F; Claude Code included);
// - for a loopback redirect, a way to finish when the app is on another device:
//   that address opens nothing here, so the code is shown to copy instead
//   (amendment N; KI-2026-11-12-b);
// - no logo, except a Personal Agent's (Poppy 4.1), whose document is checked
//   to name it on the agent's own domain; it sits beside a name still marked
//   unverified, so it is never what vouches for the app.
//
// Allow posts with `fetch` and then assigns `window.location`: a form POST that
// redirected to another origin would be blocked by the CSP's `form-action 'self'`.

/** How the server marked this client (`server/oauth/recognised.ts`). */
export type ConsentMarking = "recognised" | "localhost-warning" | "unverified";

export interface ConsentScreenProps {
  clientName: string;
  marking: ConsentMarking;
  /** The host the code goes to, port included for a loopback redirect. */
  redirectHost: string;
  /** The host of the client's metadata document, for a CIMD client. */
  cimdHost: string | null;
  /** Set for a Personal Agent (`private_key_jwt`), which signs in as itself; its logo, if its document names one. */
  personalAgent?: { logoUri: string | null } | null;
  /** What the app asked for. */
  scopes: readonly ApiScope[];
  /**
   * Whether this account holds Premium (`api.tokens`). Reading is free on
   * every plan; without Premium the write boxes, and places search, cannot
   * be ticked (decision 10).
   */
  premium: boolean;
  /** The authorize request, posted back so the server checks it again. */
  params: Readonly<Record<string, string>>;
}

/**
 * Reading is ticked and every write is an opt-in (Mitchell, 2026-10-28): a
 * phished grant that can only read does no lasting harm.
 */
const isRead = (scope: ApiScope) => scope.endsWith(":read");

/** The two sections, each with its own Select all and Clear all. */
const SECTIONS = [
  { title: "Read", kind: "read", holds: isRead },
  { title: "Write", kind: "write", holds: (scope: ApiScope) => !isRead(scope) },
] as const;

/** The consent screen: where access goes, what the app asked for, and Allow or Deny posted back for the server to check again. */
export function ConsentScreen({
  clientName,
  marking,
  redirectHost,
  cimdHost,
  personalAgent = null,
  scopes,
  premium,
  params,
}: ConsentScreenProps) {
  const logoUri = personalAgent?.logoUri ?? null;
  // A logo is shown only once a probe has loaded it. The CSP's `img-src`
  // may refuse the agent's origin, and the old onError-only guard attached
  // after hydration, so a fast refusal showed a broken image before React
  // could hide it. Absence is the default — only the probe's `onload`
  // reveals the logo — so a logo that does not load is left out rather than
  // shown broken, whatever refuses it.
  const [logoLoaded, setLogoLoaded] = useState(false);
  useEffect(() => {
    setLogoLoaded(false);
    setLogoFailed(false);
    if (logoUri === null) return;
    const probe = new Image();
    probe.onload = () => setLogoLoaded(true);
    probe.src = logoUri;
    return () => {
      probe.onload = null;
    };
  }, [logoUri]);
  const [logoFailed, setLogoFailed] = useState(false);
  // Ticked by default: every read this plan may grant. A free account's
  // places:read stays unticked with the writes, because it is Premium too.
  const [chosen, setChosen] = useState<ApiScope[]>(() =>
    scopes.filter((scope) => isRead(scope) && (premium || !scopeRequiresPremium(scope))),
  );
  const sectionId = useId();
  const noneHintId = useId();
  const noneChosen = chosen.length === 0;
  // When nothing tickable was asked for, the plan banner is the reason Allow
  // is disabled, not an empty choice the person can fix by ticking.
  const showNoneHint = noneChosen && scopes.some((scope) => premium || !scopeRequiresPremium(scope));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Allow answered 403: two-step sign-in is on and no second factor has passed lately
  // (M62 D8). Passing the check sends the same Allow again.
  const [checking, setChecking] = useState(false);
  // Under a finger the app is almost surely elsewhere: a program that listens
  // on this device is a computer's. Until the person says, that is the guess.
  const coarse = useIsCoarsePointer();
  const [elsewhere, setElsewhere] = useState<boolean | null>(null);
  const loopback = marking === "localhost-warning";
  const carried = loopback && (elsewhere ?? coarse);
  const [denied, setDenied] = useState(false);
  // Where Allow would have gone, held on screen for the person to copy.
  const [handedOver, setHandedOver] = useState<{ code: string; address: string } | null>(null);

  async function decide(decision: "allow" | "deny") {
    setBusy(true);
    setError(null);
    try {
      const res = await send(
        {
          path: "/api/oauth/authorize",
          method: "POST",
          headers: { "content-type": "application/json" },
          // The name too: the server refuses Allow if the app's name changed since this page showed it.
          body: JSON.stringify({ params, decision, scopes: chosen, clientName, carried }),
        },
        { family: "account", optimistic: false, reason: OPT_OUT_REASON.ACCOUNT },
      );
      const body = (await res.json().catch(() => null)) as { redirectTo?: unknown; error?: unknown } | null;
      // By name: the route's other 403 (a cross-origin post) would only be refused
      // again after the check, and the person would never see why.
      if (res.status === 403 && body?.error === "fresh-check-required") {
        setChecking(true);
        setBusy(false);
        return;
      }
      if (res.ok && typeof body?.redirectTo === "string") {
        const code = new URL(body.redirectTo).searchParams.get("code");
        if (carried && decision === "allow" && code !== null) {
          setHandedOver({ code, address: body.redirectTo });
          return;
        }
        if (carried && decision === "deny") {
          setDenied(true);
          return;
        }
        // Stays busy: the page is leaving.
        window.location.assign(body.redirectTo);
        return;
      }
      setError("That did not go through. Reload the page and try again.");
    } catch {
      setError("Could not reach Caesura. Check your connection and try again.");
    }
    setBusy(false);
  }

  if (handedOver !== null) return <CarryCode clientName={clientName} redirectHost={redirectHost} {...handedOver} />;

  if (denied) {
    return (
      <PageContainer width="measure" as="main" className="py-10">
        <Card className="flex flex-col gap-2 p-6">
          <ArrivedHeading>Access denied</ArrivedHeading>
          <Text>The app calling itself &quot;{clientName}&quot; got no access to your account. You can close this page.</Text>
        </Card>
      </PageContainer>
    );
  }

  const recognised = marking === "recognised";
  return (
    <PageContainer width="measure" as="main" className="py-10">
      <Card className="flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-2">
          {logoUri !== null && logoLoaded && !logoFailed ? (
            // eslint-disable-next-line @next/next/no-img-element -- an agent's own https logo, which next/image would proxy through our optimizer
            <img
              src={logoUri}
              alt=""
              className="size-12 rounded-md"
              onError={() => setLogoFailed(true)}
            />
          ) : null}
          <Heading level={1}>
            {recognised
              ? "Claude wants to connect to your Caesura account"
              : personalAgent !== null
                ? `${clientName} (${cimdHost}) wants to act for you on Caesura`
                : `An app calling itself "${clientName}" wants to connect to your Caesura account`}
          </Heading>
          {recognised ? (
            <Badge variant="success" className="self-start">
              Recognised: Claude
            </Badge>
          ) : (
            <Text variant="secondary">
              <Badge variant="warning">Unverified</Badge> Anyone can give an app this name. Check where access
              goes before you allow it.
            </Text>
          )}
        </div>

        <div className="flex flex-col gap-1">
          <Text variant="secondary">Access goes to</Text>
          <Heading level={2} className="break-all">
            {redirectHost}
          </Heading>
          {cimdHost === null ? null : (
            <Text variant="secondary">
              This app is described by <span className="font-semibold text-ink">{cimdHost}</span>.
            </Text>
          )}
        </div>

        {loopback ? (
          <>
            <Banner variant="warning">
              Access goes to a program {carried ? "on another device" : "on this computer"}, not to a website. Continue
              only if you started this connection yourself, in an app you trust.
            </Banner>
            <CheckboxField
              checked={carried}
              disabled={busy}
              onCheckedChange={setElsewhere}
              title="The app is on another device"
              description="It cannot be reached from here, so after you allow it we show a code to copy back to it."
            />
          </>
        ) : null}

        {!premium ? (
          <Banner variant="info">
            Reading through a connected app is free. Changing anything, and searching places, needs Premium, so those
            boxes cannot be ticked on this plan. You can allow reading now; after upgrading, the app would ask you to
            allow it again for changes.{" "}
            <Link href="/plans" className={buttonVariants({ variant: "secondary", size: "sm" })}>
              See plans
            </Link>
          </Banner>
        ) : null}

        <fieldset className="flex flex-col gap-5" disabled={busy}>
          <legend className="mb-2 text-sm font-semibold text-ink">It will be able to</legend>
          {SECTIONS.map(({ title, kind, holds }) => {
            const section = scopes.filter(holds);
            if (section.length === 0) return null;
            const tickable = section.filter((scope) => premium || !scopeRequiresPremium(scope));
            const others = (current: ApiScope[]) => current.filter((scope) => !holds(scope));
            return (
              // Named by its heading alone: a legend would fold the buttons' names into the group's.
              // An h3, under the redirect host's h2: the host stays the largest thing on the page (ADR-083 §6).
              <fieldset key={kind} className="flex flex-col gap-3" aria-labelledby={`${sectionId}-${kind}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Heading level={3} id={`${sectionId}-${kind}`}>
                    {title}
                  </Heading>
                  <span className="flex gap-2">
                    <Button
                      size="sm"
                      aria-label={`Select all ${kind} access`}
                      onClick={() => setChosen((current) => [...others(current), ...tickable])}
                    >
                      Select all
                    </Button>
                    <Button size="sm" aria-label={`Clear all ${kind} access`} onClick={() => setChosen(others)}>
                      Clear all
                    </Button>
                  </span>
                </div>
                {section.map((scope) => (
                  <CheckboxField
                    key={scope}
                    checked={chosen.includes(scope)}
                    disabled={!premium && scopeRequiresPremium(scope)}
                    title={SCOPE_CATALOGUE[scope].title}
                    description={SCOPE_CATALOGUE[scope].description}
                    onCheckedChange={(checked) =>
                      setChosen((current) => (checked ? [...current, scope] : current.filter((s) => s !== scope)))
                    }
                  />
                ))}
              </fieldset>
            );
          })}
        </fieldset>

        {error === null ? null : <Banner variant="danger">{error}</Banner>}

        <div className="flex flex-col gap-2">
          {/* Clear all makes an empty grant one press away, and a disabled Allow alone does not say why. */}
          {showNoneHint ? (
            <Text variant="secondary" id={noneHintId}>
              Choose at least one thing this app may do.
            </Text>
          ) : null}
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={busy || noneChosen}
              aria-describedby={showNoneHint ? noneHintId : undefined}
              onClick={() => void decide("allow")}
            >
              Allow
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => void decide("deny")}>
              Deny
            </Button>
          </div>
        </div>
      </Card>
      {checking ? (
        <FreshCheckOnDemand
          purpose="Connecting an app"
          // Signed out under the page, the person signs in again and comes back to this app's request.
          returnTo={`${window.location.pathname}${window.location.search}`}
          onClose={() => setChecking(false)}
          onChecked={() => {
            setChecking(false);
            void decide("allow");
          }}
        />
      ) : null}
    </PageContainer>
  );
}

// The button that led here has gone, and focus with it: a screen reader starts again from this heading.
function ArrivedHeading({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <Heading level={1} ref={ref} tabIndex={-1}>
      {children}
    </Heading>
  );
}

// A pasted code is what an attacker who sent the link would ask for, so the
// page says who may have it before it offers the copy.
function CarryCode({ clientName, redirectHost, code, address }: { clientName: string; redirectHost: string; code: string; address: string }) {
  const [copied, setCopied] = useState<"code" | "address" | "failed" | null>(null);
  const copy = async (what: "code" | "address") => {
    try {
      await navigator.clipboard.writeText(what === "code" ? code : address);
      setCopied(what);
    } catch {
      setCopied("failed");
    }
  };
  return (
    <PageContainer width="measure" as="main" className="py-10">
      <Card className="flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-2">
          <ArrivedHeading>Copy this code back to the app</ArrivedHeading>
          <Text>
            Paste it where the app calling itself &quot;{clientName}&quot; asks for it. It works once, for five minutes.
          </Text>
        </div>
        <Banner variant="warning">
          Give it only to the app you started this from. If a person or a website asked you for it, close this page:
          whoever uses the code gets the access you just allowed.
        </Banner>
        <div className="flex flex-col gap-2">
          <code className="rounded-md bg-moss p-3 font-mono text-sm break-all text-ink select-all">{code}</code>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={() => void copy("code")}>
              Copy code
            </Button>
            <Button variant="secondary" onClick={() => void copy("address")}>
              Copy full address
            </Button>
            <Text as="span" variant="muted" role="status">
              {copied === "failed"
                ? "Could not copy. Select the code and copy it."
                : copied === null
                  ? ""
                  : copied === "code"
                    ? "Code copied."
                    : "Address copied."}
            </Text>
          </div>
          <Text variant="secondary">Some apps ask for the full address they sent you to instead of the code.</Text>
        </div>
        <a href={address} className={`${buttonVariants({ variant: "secondary", size: "sm" })} self-start`}>
          The app is on this device: open {redirectHost}
        </a>
      </Card>
    </PageContainer>
  );
}

/**
 * An app's error, once its redirect is proven, for an app that is not
 * recognised (ADR-083 amendment M). The link carries `error`, `state` and
 * `iss` as a redirect would; the person follows it or not.
 */
export function ConsentErrorBack({ description, redirectTo }: { description: string; redirectTo: string }) {
  return (
    <PageContainer width="measure" as="main" className="py-10">
      <Card className="flex flex-col gap-3 p-6">
        <Heading level={1}>This app&apos;s request was refused</Heading>
        <Text>Caesura could not connect the app that sent you here: {description}.</Text>
        <Text variant="secondary">Nothing was shared. You can close this page, or tell the app what went wrong.</Text>
        <a href={redirectTo} className={`${buttonVariants({ variant: "secondary", size: "sm" })} self-start`}>
          Return to {new URL(redirectTo).host}
        </a>
      </Card>
    </PageContainer>
  );
}

/** An authorize request we will not show consent for, and will not redirect: the app or its redirect is not proven. */
export function ConsentRefused({ description }: { description: string }) {
  return (
    <PageContainer width="measure" as="main" className="py-10">
      <Card className="flex flex-col gap-3 p-6">
        <Heading level={1}>This app cannot connect</Heading>
        <Text>Caesura could not check the app that sent you here: {description}.</Text>
        <Text variant="secondary">Nothing was shared. You can close this page.</Text>
      </Card>
    </PageContainer>
  );
}
