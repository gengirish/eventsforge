import type { Metadata } from "next";
import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { UserButton } from "@clerk/nextjs";
import { ClerkBoundary, clerkEnabled } from "@/components/clerk-boundary";
import { loadDashboard } from "@/components/dashboard/data";
import { DashboardNav } from "@/components/dashboard/nav";
import { BootstrapForm } from "@/components/dashboard/bootstrap-form";
import { ROLE_LABELS } from "@/components/dashboard/states";
import { Toaster } from "@/components/ui/sonner";

/**
 * The organizer console shell.
 *
 * **ClerkProvider is mounted here, not in the root layout.** Phase 0 kept it out on purpose so
 * `npm run build` works on a clean clone with no Clerk keys, and that is still true — see
 * `src/components/clerk-boundary.tsx`.
 *
 * This layout resolves the three auth states once, and `loadDashboard()` is `cache()`d so the
 * page below re-reads the answer without a second pair of queries:
 *
 *   signed out       → redirect to /sign-in. Middleware already does this in normal operation,
 *                      but under `E2E_BYPASS_CLERK=1` the middleware is a pass-through, so the
 *                      layout has to fail closed on its own rather than inherit the redirect.
 *   no Admin row     → the org-creation form, in place of the console. Every /dashboard route
 *                      lands here, so no sub-page has to handle the state itself.
 *   ready            → nav + page.
 *
 * A role too low for a given page is handled by the page, since "too low" differs per route.
 */

export const metadata: Metadata = {
  title: "Dashboard",
};

function Shell({ children }: { children: ReactNode }) {
  return (
    <ClerkBoundary>
      <div className="flex min-h-dvh flex-col">
        {children}
        <Toaster />
      </div>
    </ClerkBoundary>
  );
}

export default async function DashboardLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const state = await loadDashboard();

  if (state.kind === "signed-out") {
    // A layout cannot see the requested pathname, so the round trip lands on /dashboard. The
    // middleware redirect preserves the deep link on every normal request.
    redirect("/sign-in?redirect_url=/dashboard");
  }

  if (state.kind === "needs-bootstrap") {
    return (
      <Shell>
        <main className="mx-auto w-full max-w-6xl px-6 py-16">
          <BootstrapForm />
        </main>
      </Shell>
    );
  }

  return (
    <Shell>
      <DashboardNav
        orgName={state.org.name}
        roleLabel={ROLE_LABELS[state.session.role]}
        // Driven off the finance block, which GET /api/org returns only to an OWNER — not off
        // a role string this component assembled for itself.
        showOwnerLinks={state.org.finance !== null}
        accountSlot={clerkEnabled ? <UserButton /> : null}
      />
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">{children}</main>
    </Shell>
  );
}
