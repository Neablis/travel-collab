"use client";

import { useState } from "react";
import { signIn } from "next-auth/react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormField } from "@/components/ui/form-field";
import { Heading } from "@/components/ui/heading";
import { Input } from "@/components/ui/input";
import { Text } from "@/components/ui/text";
import { FrontDoorHeader } from "@/components/front/FrontDoorHeader";
import { REVIEWER_PROVIDER_ID } from "@/lib/reviewerProvider";

// The reviewer sign-in form (2026-12-12 decision 11), reached only by its
// direct route: nothing in the normal UI links here, and the page 404s when
// the login is not configured. One generic failure message for every
// refusal, matching the server, which answers every refusal alike so the
// form cannot be used to probe which address is allowlisted.

/** Email and password form for the one allowlisted reviewer account. */
export function ReviewerSignInForm({ callbackUrl }: { callbackUrl: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function submit() {
    if (pending) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await signIn(REVIEWER_PROVIDER_ID, {
        email,
        password,
        callbackUrl,
        redirect: false,
      });
      if (result?.ok) {
        window.location.assign(callbackUrl);
        return;
      }
      setFailed(true);
    } catch {
      setFailed(true);
    }
    setPending(false);
  }

  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <FrontDoorHeader />
      <main className="grid flex-1 place-items-center px-6 pt-3 pb-20">
        <div className="flex w-full max-w-101 flex-col gap-4.5">
          <div className="flex flex-col gap-2">
            <Heading level={1}>Reviewer sign in</Heading>
            <Text as="p" variant="secondary" className="text-pretty">
              Sign in with the reviewer account details you were given.
            </Text>
          </div>
          <Card raised className="flex flex-col gap-3.5">
            {failed && (
              <Banner variant="danger">
                Sign in failed. Check your details and try again.
              </Banner>
            )}
            <form
              className="flex flex-col gap-3.5"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <FormField id="reviewer-email" label="Email">
                <Input
                  id="reviewer-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  spellCheck={false}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </FormField>
              <FormField id="reviewer-password" label="Password">
                <Input
                  id="reviewer-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
              </FormField>
              <Button
                type="submit"
                variant="secondary"
                className="h-11.5 w-full text-md font-semibold"
                disabled={pending}
              >
                {pending ? "Signing in" : "Sign in"}
              </Button>
            </form>
          </Card>
        </div>
      </main>
    </div>
  );
}
