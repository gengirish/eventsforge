import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * What /sign-in and /sign-up render when Clerk is not mounted — a clean clone with no
 * publishable key, or an e2e run under `NEXT_PUBLIC_E2E_BYPASS=1` where identity comes from the
 * `x-e2e-clerk-*` headers instead.
 *
 * The alternative is a page that throws, and "Missing publishable key" in a stack trace is a
 * worse first run than a sentence saying which variable to set.
 */
export function AuthUnavailable({ action }: { action: string }) {
  return (
    <Card className="mx-auto max-w-lg">
      <CardHeader>
        <CardTitle>{action} is not configured</CardTitle>
        <CardDescription>
          This deployment has no Clerk publishable key, so hosted {action.toLowerCase()} is
          unavailable.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm text-muted-foreground">
        <p>
          Set <code className="font-mono">NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY</code> and{" "}
          <code className="font-mono">CLERK_SECRET_KEY</code> in <code>.env.local</code>, then
          restart the server.
        </p>
        <p>
          <Link
            href="/"
            className="underline underline-offset-4 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            Back to the home page
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
