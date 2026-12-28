import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const signInMock = vi.fn();
vi.mock("next-auth/react", () => ({ signIn: (...args: unknown[]) => signInMock(...args) }));

let searchParams = new URLSearchParams();
vi.mock("next/navigation", () => ({ useSearchParams: () => searchParams }));

import { ADMISSION_FIELD_COPY } from "./authCopy";
import { AuthScreen } from "./AuthScreen";

// Stands in for the Server Action signup/page.tsx passes down. Async on
// purpose: the ordering this whole mechanism exists for (cookie written
// before the browser leaves for Google) only means anything if the write is
// a real round trip the component waits for.
const storeAdmissionCodeMock = vi.fn(async (_code: string) => {});

// The field sits behind "Have an invite code?" (M54 decision 5), so a test
// that types a code opens it the way a person does.
async function inviteCodeField(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole("button", { name: "Have an invite code?" }));
  return screen.getByLabelText("Invite code");
}

afterEach(() => {
  cleanup();
  signInMock.mockReset();
  storeAdmissionCodeMock.mockClear();
  searchParams = new URLSearchParams();
});

describe("AuthScreen", () => {
  it("greets a returning user in signin mode", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeDefined();
    expect(screen.getByText(/Google is the only way in/)).toBeDefined();
    expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe("/signup");
  });

  it("pitches the product in signup mode", () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByRole("heading", { name: "Your next trip starts here" })).toBeDefined();
    expect(screen.getByText(/name, email and profile picture/)).toBeDefined();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/signin");
  });

  it("dispatches a real Google sign-in", async () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" });
  });

  // I3 (final review): before this branch, Auth.js's own default sign-in
  // page honoured `?callbackUrl=`, so a signed-out deep link to a trip
  // landed back on that trip after signing in. `server/identity/auth.ts` now points
  // at this screen, which used to hardcode `callbackUrl: "/"` regardless of
  // the query param — a real regression this branch introduced. This test
  // is the return-to-destination behavior's coverage.
  it("carries a same-origin callbackUrl through to the Google sign-in", async () => {
    searchParams = new URLSearchParams("callbackUrl=/trips/abc-123");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/trips/abc-123" });
  });

  // One of the three places the "Make this trip mine" intent was being dropped
  // (Mitchell, 2026-09-01): you press it on `/demo`, land on
  // `/signin?callbackUrl=/demo`, follow "Create an account" because you
  // have none — and arrive at a bare `/signup` that has forgotten where you
  // were going. Someone with no account is exactly who that CTA sends here, so
  // this hop is the common path.
  it("carries the callbackUrl across the sign-in / sign-up swap", async () => {
    searchParams = new URLSearchParams("callbackUrl=/trips/abc-123?lens=Map");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe(
        `/signup?callbackUrl=${encodeURIComponent("/trips/abc-123?lens=Map")}`,
      ),
    );
  });

  // CodeRabbit (pull request 104): `next/link` renders a real anchor in the
  // server-rendered HTML, and `AuthSearchParams`' effect only resolves the
  // real callbackUrl post-render — so before this fix a click that beat the
  // effect landed on a bare `/signup`. `initialCallbackUrl` is what
  // `signin/page.tsx` / `signup/page.tsx` compute server-side from the same
  // `?callbackUrl=` and pass down, so it should already be correct on the
  // very FIRST render, with no wait for anything to resolve — unlike the
  // three tests around this one (which rely on `AuthSearchParams`' effect
  // and so all `await waitFor`), this assertion is synchronous on purpose:
  // if the fix regressed to reading the value only from the effect, this
  // is the test that would start needing a `waitFor` to pass, and that
  // regression is exactly what this test exists to catch.
  it("renders the swap link correctly on the very first render, from initialCallbackUrl", () => {
    searchParams = new URLSearchParams("callbackUrl=/trips/abc-123?lens=Map");
    render(
      <AuthScreen
        mode="signin"
        devLoginEnabled={false}
        googleAvailable
        initialCallbackUrl="/trips/abc-123?lens=Map"
      />,
    );
    expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe(
      `/signup?callbackUrl=${encodeURIComponent("/trips/abc-123?lens=Map")}`,
    );
  });

  it("leaves the swap link plain when there is nowhere in particular to go back to", async () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe(
        "/signup",
      ),
    );
  });

  // A hostile `?callbackUrl=` is normalised to Home before anything reads it
  // (`safeCallbackUrl`), and the swap link is built from the NORMALISED value —
  // so an open-redirect attempt cannot ride across the hop either.
  it("does not carry a hostile callbackUrl across the swap", async () => {
    searchParams = new URLSearchParams("callbackUrl=//evil.example/steal");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe(
        "/signup",
      ),
    );
  });

  // "Pressing enter in many fields doesnt submit — Signin (input from code)"
  // (Mitchell, 2026-09-01). The invite code is the only field on the screen and
  // the button under it is the only thing to do with what you typed, so Enter
  // has to mean that button — including the code reaching the cookie writer
  // first, which is the whole ordering this mechanism exists for.
  it("continues with Google when Enter is pressed in the invite-code field", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "LET-ME-IN{Enter}");
    await waitFor(() => expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" }));
    expect(storeAdmissionCodeMock).toHaveBeenCalledWith("LET-ME-IN");
  });

  it("does not sign in on Enter when Google is not configured", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable={false}
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "LET-ME-IN{Enter}");
    expect(signInMock).not.toHaveBeenCalled();
  });

  it("carries a same-origin callbackUrl through to the dev-login sign-in", async () => {
    searchParams = new URLSearchParams("callbackUrl=/trips/abc-123");
    render(<AuthScreen mode="signin" devLoginEnabled googleAvailable />);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await userEvent.click(screen.getByRole("button", { name: /sign in with dev login/i }));
    expect(signInMock).toHaveBeenCalledWith("dev-login", { username: "sam", callbackUrl: "/trips/abc-123" });
  });

  // Security constraint: `callbackUrl` is untrusted input taken straight off
  // the URL and handed to next-auth's signIn(), which redirects the browser
  // there. A protocol-relative URL ("//evil.example") "starts with /" but
  // the browser resolves it against the current protocol, so it is an
  // open-redirect vector unless explicitly rejected — this is that
  // rejection's regression guard, exercised through the real component, not
  // just the safeCallbackUrl unit tests.
  it("rejects a protocol-relative callbackUrl and falls back to / (open-redirect guard)", async () => {
    searchParams = new URLSearchParams("callbackUrl=//evil.example");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" });
  });

  it("rejects an absolute cross-origin callbackUrl and falls back to /", async () => {
    searchParams = new URLSearchParams("callbackUrl=https://evil.example/phish");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" });
  });

  it("explains a declined Google grant instead of showing a code", () => {
    searchParams = new URLSearchParams("error=AccessDenied");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/didn't hand us an account/)).toBeDefined();
    expect(screen.queryByText("AccessDenied")).toBeNull();
  });

  it("falls back to plain language for an unrecognised error code", () => {
    searchParams = new URLSearchParams("error=SomethingNewFromAuthJs");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/Something went wrong signing you in/)).toBeDefined();
    expect(screen.queryByText("SomethingNewFromAuthJs")).toBeNull();
  });

  // I2 (final review): `ERROR_MESSAGES[code] ?? FALLBACK` on a plain object
  // literal inherits from `Object.prototype`, so a `?error=` value matching
  // an inherited member (`__proto__`, `toString`, `constructor`, ...)
  // resolved to that inherited object/function instead of the fallback
  // string — `errorMessage`'s `string | null` contract was a lie for these
  // inputs. React would then either throw rendering an object child
  // (`__proto__`) or silently drop a function child (`toString`), producing
  // exactly the blank/broken error state this milestone's gate claims can't
  // happen. These adversarial codes are the regression guard for that fix.
  it.each(["__proto__", "toString", "constructor", "hasOwnProperty"])(
    "falls back to plain language for the adversarial error code %j, never rendering the raw code",
    (code) => {
      searchParams = new URLSearchParams({ error: code });
      render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
      expect(screen.getByText(/Something went wrong signing you in/)).toBeDefined();
      expect(screen.queryByText(code)).toBeNull();
    },
  );

  // M11a link 6. Three refusals, three next actions — a shared message would
  // be a dead end for two of the three people who see it, so each is asserted
  // on a phrase only it contains, and on NOT being the generic fallback.
  it("tells someone with no invite at all that they no longer need one", () => {
    searchParams = new URLSearchParams("error=MISSING_INVITE_CODE");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/Invite codes are no longer required/)).toBeDefined();
    expect(screen.queryByText(/Something went wrong signing you in/)).toBeNull();
    expect(screen.queryByText("MISSING_INVITE_CODE")).toBeNull();
  });

  // 2026-09-06 preview feedback, finding 2. The refusal used to be one dense
  // line joining two instructions with an em dash, which buried the second one.
  // The paragraph split is the fix, so it is the thing worth pinning: asserting
  // only on the words would still pass if they collapsed back into one block.
  it("breaks the missing-invite refusal into why and what-to-do paragraphs", () => {
    searchParams = new URLSearchParams("error=MISSING_INVITE_CODE");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);

    const why = screen.getByText(/Invite codes are no longer required/);
    const what = screen.getByText(/Follow Create an account below/);

    expect(why.tagName).toBe("P");
    expect(what.tagName).toBe("P");
    // Two separate paragraphs, not one element holding both sentences.
    expect(why).not.toBe(what);
    expect(why.textContent).not.toMatch(/Follow Create an account below/);
    // The em dash that joined the two instructions is gone.
    expect(screen.getByRole("status").textContent).not.toContain("—");
  });

  it("tells someone with an unrecognised code to check it and who to ask", () => {
    searchParams = new URLSearchParams("error=INVALID_INVITE_CODE");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/not one of ours/)).toBeDefined();
    expect(screen.queryByText(/Something went wrong signing you in/)).toBeNull();
    expect(screen.queryByText("INVALID_INVITE_CODE")).toBeNull();
  });

  it("tells someone whose code was already redeemed that each one works once", () => {
    searchParams = new URLSearchParams("error=SPENT_INVITE_CODE");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/has already been used, and each one works only once/)).toBeDefined();
    expect(screen.queryByText(/Something went wrong signing you in/)).toBeNull();
    expect(screen.queryByText("SPENT_INVITE_CODE")).toBeNull();
  });

  // M50 decision 12. Signup is open, so a refusal that still says the door is
  // shut sends away someone who could have walked in. The three keys stay
  // (the `AdmissionRefusal` contract is unchanged); each now says a code is
  // optional and only earns referral credit, and none joins two thoughts with
  // an em dash.
  it.each(["MISSING_INVITE_CODE", "INVALID_INVITE_CODE", "SPENT_INVITE_CODE"])(
    "tells someone refused with %s that they can sign up without a code",
    (code) => {
      searchParams = new URLSearchParams({ error: code });
      render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
      const status = screen.getByRole("status").textContent ?? "";
      expect(status).toMatch(/referral credit/);
      expect(status).not.toMatch(/invite-only|requiring invite codes/i);
      expect(status).not.toContain("—");
    },
  );

  // SPEC §14's copy rule, on the auth screens (the landing's own guard is in
  // LandingScreen.test.tsx): no "open source", and no claim that Caesura is
  // invite-only now that anyone can sign up.
  it.each([
    ["signup", ""],
    ["signin", "error=MISSING_INVITE_CODE"],
  ] as const)("never calls Caesura open source or invite-only in %s mode (%j)", (mode, query) => {
    searchParams = new URLSearchParams(query);
    render(<AuthScreen mode={mode} devLoginEnabled={false} googleAvailable />);
    expect(screen.queryAllByText(/open[ -]source|invite-only/i).map((el) => el.textContent)).toEqual([]);
  });

  // The refusals are a closed set (`AdmissionRefusal` in @tc/contracts) and
  // `errorMessage` parses the param against it rather than indexing a map, so
  // nothing that merely *looks* like one of ours gets our copy: wrong case, a
  // trailing space, a regex alternation, a near-miss name. Each has to land on
  // the generic fallback without throwing.
  it.each([
    "NOT_A_REAL_CODE",
    "missing_invite_code",
    "MISSING_INVITE_CODE ",
    "MISSING_INVITE_CODE|SPENT_INVITE_CODE",
    "INVITE_CODE",
    ".*",
  ])("refuses the near-miss admission code %j and shows the fallback instead", (code) => {
    searchParams = new URLSearchParams({ error: code });
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/Something went wrong signing you in/)).toBeDefined();
    expect(screen.queryByText(/Invite codes are no longer required/)).toBeNull();
  });

  // Adding the admission map must not have cost the Auth.js codes their
  // handling — they arrive on the same `?error=` param and are checked second.
  it("still resolves Auth.js's own error codes after the admission parse", () => {
    searchParams = new URLSearchParams("error=OAuthAccountNotLinked");
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/already here under a different sign-in method/)).toBeDefined();
  });

  // The invite-code field is signup-only. On `/signin` the visitor either has
  // a `users` row already (the gate waves them through) or arrived on a trip
  // invite link `proxy.ts` has already banked — neither has a code to type,
  // and a field asking for one would read as a requirement that isn't one.
  it("asks for an invite code in signup mode", async () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable />);
    expect(await inviteCodeField()).toBeDefined();
  });

  // M54 decision 5: the code is not the common path, so it waits behind a
  // small question instead of taking a third of the card, and the field has
  // focus once asked for.
  it("keeps the invite code behind a disclosure until it is asked for", async () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable />);
    expect(screen.queryByLabelText("Invite code")).toBeNull();
    const field = await inviteCodeField();
    expect(field.matches(":focus")).toBe(true);
    expect(screen.queryByRole("button", { name: "Have an invite code?" })).toBeNull();
  });

  // A referral link's code is one the person did not type and may not know is
  // there; hiding it would hide what is about to be sent.
  it("opens the disclosure on its own when a code is already present", () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable initialAdmissionCode="REFER23456" />);
    expect(screen.getByLabelText("Invite code")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Have an invite code?" })).toBeNull();
  });

  // The field is hidden on every screen until asked for, so its absence alone
  // proves nothing here: the question that would open it must be absent too.
  it("does not ask for an invite code in signin mode", () => {
    render(<AuthScreen mode="signin" devLoginEnabled googleAvailable />);
    expect(screen.queryByLabelText("Invite code")).toBeNull();
    expect(screen.queryByRole("button", { name: "Have an invite code?" })).toBeNull();
  });

  // A labelled box with no explanation is the defect this closes: a first-time
  // visitor could not tell whether the code was required or where to get one.
  // Asserted through ADMISSION_FIELD_COPY rather than as literals, so revising
  // the wording (it is awaiting design sign-off) does not fail the test for
  // the wrong reason — what is pinned is that both strings reach the screen.
  it("says why the invite code is being asked for, and when it may be left empty", async () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable />);
    await inviteCodeField();
    expect(screen.getByText(ADMISSION_FIELD_COPY.note)).toBeDefined();
    expect(screen.getByText(ADMISSION_FIELD_COPY.hint)).toBeDefined();
  });

  it("carries neither line in signin mode, where there is no field to explain", () => {
    render(<AuthScreen mode="signin" devLoginEnabled googleAvailable />);
    expect(screen.queryByText(ADMISSION_FIELD_COPY.note)).toBeNull();
    expect(screen.queryByText(ADMISSION_FIELD_COPY.hint)).toBeNull();
  });

  // The ordering assertion this whole mechanism exists for. The code has to be
  // in the httpOnly `pending_admission` cookie BEFORE the browser leaves for
  // Google, because the OAuth callback comes back with no memory of the form.
  // `invocationCallOrder` is what pins "before" — asserting both were called
  // would pass on the broken ordering too.
  it("writes the invite code server-side before it leaves for Google", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "SPRING-2026");
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" }));
    expect(storeAdmissionCodeMock).toHaveBeenCalledWith("SPRING-2026");
    expect(storeAdmissionCodeMock.mock.invocationCallOrder[0]).toBeLessThan(
      signInMock.mock.invocationCallOrder[0]!,
    );
  });

  // A referral link (`/signup?code=`) arrives with the field filled, and the
  // code reaches the gate without the invited person typing anything.
  it("stores a code prefilled from a referral link without it being typed", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
        initialAdmissionCode="REFER23456"
      />,
    );
    expect((screen.getByLabelText("Invite code") as HTMLInputElement).value).toBe("REFER23456");
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(storeAdmissionCodeMock).toHaveBeenCalledWith("REFER23456"));
  });

  it("trims a pasted code before storing it", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "  SPRING-2026  ");
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(signInMock).toHaveBeenCalled());
    expect(storeAdmissionCodeMock).toHaveBeenCalledWith("SPRING-2026");
  });

  // An empty submit must write NOTHING, not an empty cookie: `proxy.ts` stores
  // a pending trip-invite token under the same name, so someone who opened
  // `/invite/<token>` and then walked to `/signup` would have their admission
  // erased by a blank write. Sign-in still has to proceed — the code is
  // optional here and the gate decides, not this screen.
  it.each(["", "   "])(
    "writes nothing for the blank code %j, so a stored invite token survives",
    async (code) => {
      render(
        <AuthScreen
          mode="signup"
          devLoginEnabled={false}
          googleAvailable
          storeAdmissionCode={storeAdmissionCodeMock}
        />,
      );
      if (code) await userEvent.type(await inviteCodeField(), code);
      await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
      await waitFor(() => expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" }));
      expect(storeAdmissionCodeMock).not.toHaveBeenCalled();
    },
  );

  // Build-plan decision 3: dev login goes THROUGH admission rather than
  // carrying an exemption, so it needs the same cookie written first. This is
  // also the only admission path the e2e lane can walk for real (KI-50 blocks
  // a Google round trip from an unregistered preview host).
  it("writes the invite code before a dev-login sign-in too", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "SPRING-2026");
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await userEvent.click(screen.getByRole("button", { name: /sign in with dev login/i }));
    await waitFor(() =>
      expect(signInMock).toHaveBeenCalledWith("dev-login", { username: "sam", callbackUrl: "/home" }),
    );
    expect(storeAdmissionCodeMock.mock.invocationCallOrder[0]).toBeLessThan(
      signInMock.mock.invocationCallOrder[0]!,
    );
  });

  // A Server Action is a network round trip and can fail. Since signup opened
  // (ADR-063), continuing to the provider would create the account WITHOUT the
  // code, and a returning account never redeems one — the inviter's referral
  // would be lost for good. So a failed write stops, says so, and lets the
  // person retry or clear the code.
  it("does not sign in when the cookie write fails, and says why", async () => {
    storeAdmissionCodeMock.mockRejectedValueOnce(new Error("network"));
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "SPRING-2026");
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));

    expect(await screen.findByText(ADMISSION_FIELD_COPY.saveFailed)).toBeDefined();
    expect(signInMock).not.toHaveBeenCalled();
  });

  it("signs in on a retry once the cookie write succeeds, and clears the warning", async () => {
    storeAdmissionCodeMock.mockRejectedValueOnce(new Error("network"));
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.type(await inviteCodeField(), "SPRING-2026");
    const button = screen.getByRole("button", { name: "Continue with Google" });
    await userEvent.click(button);
    await screen.findByText(ADMISSION_FIELD_COPY.saveFailed);

    await userEvent.click(button);
    await waitFor(() => expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" }));
    expect(screen.queryByText(ADMISSION_FIELD_COPY.saveFailed)).toBeNull();
  });

  // `/signin` never renders the field, so it must never call the action even
  // if a caller passes one — otherwise the mode gate is cosmetic.
  it("never stores a code from signin mode", async () => {
    render(
      <AuthScreen
        mode="signin"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(signInMock).toHaveBeenCalled());
    expect(storeAdmissionCodeMock).not.toHaveBeenCalled();
  });

  // M54 (gate: "cannot be double-submitted"). Each press used to start its own
  // sign-in: a second admission write and a second redirect racing the first.
  // A pending button already swallows its own second click, so the presses
  // that reach `startSignIn` twice are the ones that skip the button: Enter in
  // the invite field, which calls it directly.
  it("starts one Google sign-in however often it is pressed", async () => {
    render(
      <AuthScreen
        mode="signup"
        devLoginEnabled={false}
        googleAvailable
        storeAdmissionCode={storeAdmissionCodeMock}
      />,
    );
    const field = await inviteCodeField();
    await userEvent.type(field, "SPRING-2026");
    const google = screen.getByRole("button", { name: "Continue with Google" });
    await userEvent.click(google);
    await userEvent.type(field, "{Enter}");
    await waitFor(() => expect(signInMock).toHaveBeenCalled());
    expect(storeAdmissionCodeMock).toHaveBeenCalledTimes(1);
    expect(signInMock).toHaveBeenCalledTimes(1);
    expect(google.getAttribute("aria-busy")).toBe("true");
  });

  // Two presses in one turn of the event loop land before the re-render that
  // marks the button pending, as a fast double click can.
  it("starts one dev-login sign-in however often it is submitted", async () => {
    render(<AuthScreen mode="signin" devLoginEnabled googleAvailable />);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    const submit = screen.getByRole("button", { name: /sign in with dev login/i });
    submit.click();
    submit.click();
    await waitFor(() => expect(signInMock).toHaveBeenCalled());
    expect(signInMock).toHaveBeenCalledTimes(1);
    expect(submit.getAttribute("aria-busy")).toBe("true");
  });

  // `signIn()` can reject without leaving the page (its CSRF or POST fetch
  // fails on a bad connection). The guard must not outlive that, or the
  // button keeps its dots and only a reload signs in.
  it("lets a sign-in that failed before leaving be tried again", async () => {
    signInMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<AuthScreen mode="signin" devLoginEnabled googleAvailable />);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    const submit = screen.getByRole("button", { name: /sign in with dev login/i });
    await userEvent.click(submit);
    await waitFor(() => expect(submit.getAttribute("aria-busy")).not.toBe("true"));
    await userEvent.click(submit);
    await waitFor(() => expect(signInMock).toHaveBeenCalledTimes(2));
  });

  it("hides the dev-login form unless it is enabled", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.queryByRole("button", { name: /sign in with dev login/i })).toBeNull();
  });

  // `auth.setup.ts` runs before every e2e project and authenticates through
  // exactly these two selectors, so breaking either fails the whole lane at
  // setup rather than in one spec. Both modes, because the invite-code field
  // added a second input to the signup card and `input[name="username"]` has
  // to stay unambiguous.
  it.each(["signin", "signup"] as const)(
    "keeps the dev-login selectors e2e/helpers.ts depends on, in %s mode",
    (mode) => {
      const { container } = render(<AuthScreen mode={mode} devLoginEnabled googleAvailable />);
      // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      expect(container.querySelectorAll('input[name="username"]')).toHaveLength(1);
      expect(screen.getByRole("button", { name: /sign in with dev login/i })).toBeDefined();
      expect(screen.getByLabelText("Username")).toBeDefined();
    },
  );

  // KI: `signIn("google", ...)` for an unregistered provider bounces the
  // browser through /api/auth/providers -> /api/auth/signin and back with no
  // `?error=` at all — that round trip happens entirely client-side, inside
  // next-auth/react, before Auth.js's own error redirect can ever fire. So
  // this state has to be caught server-side (the `googleAvailable` prop) and
  // the button must never be able to trigger that bounce.
  it("explains an unconfigured Google deployment and disables the button instead of bouncing", async () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable={false} />);
    expect(screen.getByText(/Sign-in isn't set up on this deployment/)).toBeDefined();
    const button = screen.getByRole("button", { name: "Continue with Google" });
    expect(button.hasAttribute("disabled")).toBe(true);
    await userEvent.click(button);
    expect(signInMock).not.toHaveBeenCalled();
  });

  // Correction to the banner added above: `copy.scopeLine` ("Google is the
  // only way in...") sits directly under that banner and would otherwise
  // assert something false in this state — there IS no password to lose
  // because there's no working sign-in at all, not because Google is safe.
  it("hides the scope line when Google is unavailable, since it promises a Google-only sign-in", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable={false} />);
    expect(screen.queryByText(/Google is the only way in/)).toBeNull();
  });

  it("shows the scope line when Google is available", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.getByText(/Google is the only way in/)).toBeDefined();
  });

  // signin's footnote promises an invite-matched account is "waiting" at the
  // address the invite went to — a guarantee only Google's email-verified
  // OAuth can keep, not the dev-login form's arbitrary username. It goes
  // false in the same state the scope line does.
  it("hides the invite-address footnote in signin mode when Google is unavailable", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable={false} />);
    expect(screen.queryByText(/Invited to someone's trip/)).toBeNull();
  });

  // signup's footnote is generic terms/privacy copy that doesn't presume
  // Google works, so it stays even when Google is unavailable.
  it("keeps the generic terms footnote in signup mode even when Google is unavailable", () => {
    render(<AuthScreen mode="signup" devLoginEnabled={false} googleAvailable={false} />);
    expect(screen.getByRole("link", { name: "terms" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "privacy notice" }).getAttribute("href")).toBe("/privacy");
  });

  it("still runs the dev-login form when Google is unavailable but dev login is enabled", async () => {
    const { container } = render(<AuthScreen mode="signin" devLoginEnabled googleAvailable={false} />);
    expect(screen.getByText(/Sign-in isn't set up on this deployment/)).toBeDefined();
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    expect(container.querySelector('input[name="username"]')).not.toBeNull();
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await userEvent.click(screen.getByRole("button", { name: /sign in with dev login/i }));
    expect(signInMock).toHaveBeenCalledWith("dev-login", { username: "sam", callbackUrl: "/home" });
  });

  it("still explains itself with no dead form when Google and dev login are both unavailable", () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable={false} />);
    expect(screen.getByText(/Sign-in isn't set up on this deployment/)).toBeDefined();
    expect(screen.queryByRole("button", { name: /sign in with dev login/i })).toBeNull();
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled")).toBe(true);
  });

  it("leaves Google sign-in unchanged when it is available", async () => {
    render(<AuthScreen mode="signin" devLoginEnabled={false} googleAvailable />);
    expect(screen.queryByText(/Sign-in isn't set up on this deployment/)).toBeNull();
    const button = screen.getByRole("button", { name: "Continue with Google" });
    expect(button.hasAttribute("disabled")).toBe(false);
    await userEvent.click(button);
    expect(signInMock).toHaveBeenCalledWith("google", { callbackUrl: "/home" });
  });
});
