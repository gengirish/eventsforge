import type { Metadata } from "next";
import { SignIn } from "@clerk/nextjs";
import { AuthUnavailable } from "@/components/auth-fallback";
import { ClerkBoundary, clerkEnabled } from "@/components/clerk-boundary";

/**
 * `/sign-in` — required, not optional.
 *
 * `src/middleware.ts` redirects an unauthenticated *page* request to
 * `NEXT_PUBLIC_CLERK_SIGN_IN_URL || "/sign-in"` carrying a `redirect_url`. Without this route
 * a signed-out visitor who clicks anything under /dashboard gets a bare 404 instead of a way
 * back in.
 *
 * A catch-all segment because Clerk's path-based flows navigate to sub-paths of their own —
 * /sign-in/factor-one, /sign-in/sso-callback — and each of those has to resolve here.
 */

export const metadata: Metadata = { title: "Sign in" };

// Never prerendered: the page depends on Clerk's runtime configuration, and a build on a clean
// clone must not have to resolve it.
export const dynamic = "force-dynamic";

export default function SignInPage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center px-6 py-16">
      {clerkEnabled ? (
        <ClerkBoundary>
          <div className="flex justify-center">
            <SignIn
              path="/sign-in"
              signUpUrl="/sign-up"
              fallbackRedirectUrl="/dashboard"
            />
          </div>
        </ClerkBoundary>
      ) : (
        <AuthUnavailable action="Sign in" />
      )}
    </main>
  );
}
