import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { UserButton } from "@clerk/nextjs";
import { AdminConsole } from "@/components/admin/admin-console";
import { clerkEnabled } from "@/components/clerk-boundary";
import { PageHeader } from "@/components/dashboard/states";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getClerkUserId } from "@/lib/auth";
import { isOperatorClerkId, operatorAllowlist } from "@/lib/operators";

export const dynamic = "force-dynamic";

/**
 * /admin — the operator console. The server decides who sees it, before any client code runs:
 *
 *   signed out          → /sign-in, back here afterwards
 *   not on the list     → a dead end that says why and shows the Clerk id to add
 *   on the list         → the console, whose every request is re-checked by `requireOperator()`
 *
 * Deliberately no link from the organizer dashboard: operators bookmark the URL.
 */
export default async function AdminPage() {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) redirect("/sign-in?redirect_url=/admin");

  const account = clerkEnabled ? <UserButton /> : null;

  if (!isOperatorClerkId(clerkUserId)) {
    const empty = operatorAllowlist().size === 0;
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-6 py-16">
        <Card>
          <CardHeader>
            <CardTitle>
              <h1>This account is not an operator</h1>
            </CardTitle>
            <CardDescription>
              The operator console changes what organizations may do and what they are charged, so it is limited to an allowlist
              of Clerk users — never an organization role.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              {empty ? "No operator is configured yet. " : null}
              To grant access, add this account&apos;s id to <code className="font-mono text-[0.85em]">OPERATOR_CLERK_USER_IDS</code> (comma-separated)
              in the Vercel project&apos;s environment variables, then redeploy:
            </p>
            <p className="rounded-[var(--radius-base)] bg-[var(--surface-sunk)] px-3 py-2 font-mono text-xs break-all">{clerkUserId}</p>
            <p className="flex items-center gap-3">
              <Link href="/dashboard" className="underline underline-offset-4">
                Go to your dashboard
              </Link>
              {account}
            </p>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-7xl flex-1 space-y-6 px-6 py-8">
      <PageHeader
        title="Operator console"
        description="Plans, limits and fees for every organization, settlements and WhatsApp delivery. Every change asks why and is logged with your name."
        action={
          <div className="flex items-center gap-3">
            <ThemeSwitcher />
            {account}
          </div>
        }
      />
      {/* useSearchParams needs a Suspense boundary. */}
      <Suspense fallback={<p className="text-sm text-[var(--ink-muted)]">Loading…</p>}>
        <AdminConsole />
      </Suspense>
    </main>
  );
}
