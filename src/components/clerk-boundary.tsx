import type { ReactNode } from "react";
import { ClerkProvider } from "@clerk/nextjs";

/**
 * ClerkProvider, scoped rather than mounted at the root.
 *
 * Phase 0 deliberately kept `<ClerkProvider>` out of `src/app/layout.tsx` so `npm run build`
 * succeeds on a clean clone with no Clerk keys. That property is worth keeping, so the provider
 * is mounted here and used only by the three segments that need it — /dashboard, /sign-in,
 * /sign-up — and it renders nothing extra when Clerk is not configured.
 *
 * Two switches turn it off:
 *
 *   - no `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` — a clean clone; the provider would throw.
 *   - `NEXT_PUBLIC_E2E_BYPASS=1` — Playwright cannot drive Clerk's hosted UI, so
 *     playwright.config.ts sets this alongside `E2E_BYPASS_CLERK=1`, and identity arrives as
 *     the `x-e2e-clerk-*` headers `src/lib/auth.ts` reads instead. Mounting Clerk in that mode
 *     would have its client trying to resolve a session that does not exist.
 *
 * `clerkEnabled` is exported so the nav can decide whether to render `<UserButton>` — the
 * X / XClerk / XStub split playwright.config.ts already assumes.
 */

export const clerkEnabled =
  Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) &&
  process.env.NEXT_PUBLIC_E2E_BYPASS !== "1";

export function ClerkBoundary({ children }: { children: ReactNode }) {
  if (!clerkEnabled) return <>{children}</>;
  return <ClerkProvider>{children}</ClerkProvider>;
}
