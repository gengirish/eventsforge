import { NextResponse, type NextRequest } from "next/server";
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

/**
 * AUTHENTICATION ONLY. BLUEPRINT.md §3.2 "Amended 2026-08-01".
 *
 * This file decides one thing: does the request need a signed-in Clerk user, yes or no.
 * It does not decide what that user may do. Clerk 7 deprecates `createRouteMatcher` for
 * authorization precisely because path patterns drift from real routing, and a route the
 * matcher fails to cover is then silently unguarded.
 *
 * Authorization lives in `requireRole()` (src/lib/auth.ts), called as the first statement of
 * every protected handler. A missing guard is then a visible omission in the handler instead
 * of an invisible gap in a regex here.
 *
 * Phase 0's `resolveAdminRole()` / `resolveOrgId()` stubs returned null and let the guards
 * fall open. Both are deleted. Nothing in this file grants access any more — it only refuses
 * anonymous requests, and handlers assume nothing from it.
 *
 * Default posture stays PUBLIC. `/`, `/[city]`, `/[city]/[category]`, `/e/*`, `/t/*`, `/o/*`
 * and `/checkout/*` are browsable with no account, and `/[city]` is a top-level dynamic
 * segment that cannot be enumerated in a matcher — so the protected set is the explicit one
 * and everything else falls through.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Route classification
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Requires a Clerk session. Everything not listed here is public.
 *
 * Coarse on purpose: "does this segment need a session at all". Which role, and which org's
 * rows, is settled inside the handler where the Admin row is actually available.
 */
const isProtectedRoute = createRouteMatcher([
  "/dashboard(.*)",
  "/admin(.*)",
  "/api/org(.*)",
  "/api/events(.*)",
  "/api/orders(.*)",
  "/api/refunds(.*)",
  "/api/promo(.*)",
]);

/**
 * Public and self-verifying. Listed for documentation and to make the boundary greppable —
 * these paths never reach `isProtectedRoute`:
 *   /api/webhooks/*          — Razorpay HMAC against RAZORPAY_WEBHOOK_SECRET
 *   /api/webhooks/omnly/*    — ?token= against OMNLY_WEBHOOK_TOKEN, constant-time (Omnly does
 *                              not sign its callbacks); see webhooks/omnly/_receive.ts
 *   /api/checkout/*          — public + rateLimitAsync()
 *   /api/cron/*              — Authorization: Bearer ${CRON_SECRET}
 *   /api/admin/*             — ADMIN_SECRET
 *   /api/tickets/[id]/pdf    — bearer ticket token
 *   /scan/*                  — venue staff running the door PWA have no Clerk account by
 *                              design (PLAN-REFUNDS-SCANNER.md §S1 "The problem"); a Clerk
 *                              gate here would make the PIN-only path unreachable, which is
 *                              the whole reason it exists. The page itself verifies the
 *                              scanner's identity client-side against a signed PIN token
 *                              before doing anything sensitive.
 *   /api/tickets/[id]/checkin
 *   /api/scan/*               — same reasoning, server-side. The handler calls
 *                              `requireScannerAccess(eventId)` (src/lib/auth.ts) as its first
 *                              statement, and accepts *either* a Clerk session whose Admin row
 *                              is SCANNER-or-higher for the event's org, *or* a valid
 *                              event-scoped PIN token minted by `/api/scan/[eventId]/auth`.
 *                              Routing these through Clerk-only middleware would make the PIN
 *                              branch dead code. Authentication for these routes moves into the
 *                              handler; this file's invariant — authentication here,
 *                              authorization in the handler — is unchanged, only *which* layer
 *                              authenticates these surfaces.
 *   /api/events/[id]/manifest*
 *                            — the scanner's offline verification set, and the one entry here
 *                              that is NOT matched by its own prefix. It sits under
 *                              `/api/events(.*)`, which is Clerk-required above, so without
 *                              this line a PIN-only volunteer is refused at the edge before
 *                              `requireScannerAccess()` ever runs — the same bug this block
 *                              already fixes for `/api/tickets/[id]/checkin`, reintroduced by
 *                              nesting under a protected prefix. `isSelfVerifyingRoute` is
 *                              tested *before* `isProtectedRoute`, so listing it here is what
 *                              makes the PIN branch reachable. Guarded in the handler by
 *                              `requireScannerAccess(eventId)`.
 *
 * Adding any route under an already-protected prefix? It needs a line here, or its
 * self-verification is dead code.
 */
const isSelfVerifyingRoute = createRouteMatcher([
  "/api/webhooks(.*)",
  "/api/checkout(.*)",
  "/api/cron(.*)",
  "/api/admin(.*)",
  "/scan(.*)",
  "/api/tickets/(.*)/checkin",
  "/api/scan(.*)",
  "/api/events/(.*)/manifest(.*)",
]);

// ─────────────────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where a signed-out browser is sent. `auth.protect()` on its own answers a signed-out
 * request with a bare 404 — correct for an API (it leaks nothing) but a dead end for a person
 * who just clicked "Dashboard". Pages get a redirect, APIs get the same JSON 401 shape every
 * other error uses, so a fetch() never has to parse an HTML error page.
 */
const SIGN_IN_URL = process.env.NEXT_PUBLIC_CLERK_SIGN_IN_URL || "/sign-in";

const clerkGuard = clerkMiddleware(async (auth, req: NextRequest) => {
  if (isSelfVerifyingRoute(req) || !isProtectedRoute(req)) {
    return NextResponse.next();
  }

  // Signed in or not. That is the entire decision made here.
  const { userId } = await auth();
  if (userId) return NextResponse.next();

  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json(
      { success: false, error: "Sign in to continue" },
      { status: 401 }
    );
  }

  const signIn = new URL(SIGN_IN_URL, req.url);
  signIn.searchParams.set("redirect_url", req.nextUrl.pathname + req.nextUrl.search);
  return NextResponse.redirect(signIn);
});

/**
 * Playwright cannot drive Clerk's UI, so e2e swaps the whole middleware for a pass-through
 * (BLUEPRINT.md §8). Same switch as intelliforge-bootcamp.
 *
 * `src/lib/auth.ts` honours the same flag and accepts an `x-e2e-clerk-user-id` header in its
 * place — but only when NODE_ENV is not "production", and only for a clerkUserId that already
 * has an Admin row, so the bypass grants no role that was not seeded in the database.
 */
export default process.env.E2E_BYPASS_CLERK === "1"
  ? () => NextResponse.next()
  : clerkGuard;

export const config = {
  matcher: [
    // Everything except Next internals and static files, unless a search param is present.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes.
    "/(api|trpc)(.*)",
  ],
};
