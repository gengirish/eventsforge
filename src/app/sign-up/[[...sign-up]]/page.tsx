import type { Metadata } from "next";
import { SignUp } from "@clerk/nextjs";
import { AuthUnavailable } from "@/components/auth-fallback";
import { ClerkBoundary, clerkEnabled } from "@/components/clerk-boundary";

/**
 * `/sign-up` — the other half of the pair. A new account lands on /dashboard with no `Admin`
 * row, which the dashboard layout answers with the org-creation form rather than an error.
 */

export const metadata: Metadata = { title: "Create an account" };

export const dynamic = "force-dynamic";

export default function SignUpPage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center px-6 py-16">
      {clerkEnabled ? (
        <ClerkBoundary>
          <div className="flex justify-center">
            <SignUp
              path="/sign-up"
              signInUrl="/sign-in"
              fallbackRedirectUrl="/dashboard"
            />
          </div>
        </ClerkBoundary>
      ) : (
        <AuthUnavailable action="Sign up" />
      )}
    </main>
  );
}
