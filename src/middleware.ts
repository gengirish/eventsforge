import { NextResponse, type NextRequest } from "next/server";
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

/**
 * The single auth choke point. BLUEPRINT.md §3.2 and CLAUDE.md "Auth boundaries":
 * role guards live HERE, not in route handlers. When you add a new admin-only mutation,
 * add its guard to this file — a guard that exists only in the handler is one refactor
 * away from being skipped.
 *
 * Default posture is PUBLIC. `/`, `/[city]`, `/[city]/[category]`, `/e/*`, `/t/*`, `/o/*`
 * and `/checkout/*` are all browsable with no account, and `/[city]` is a top-level
 * dynamic segment that cannot be enumerated in a matcher — so the protected set is the
 * explicit one and everything else falls through.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Route classification
// ─────────────────────────────────────────────────────────────────────────────

/** Requires a Clerk session. Everything not listed here is public. */
const isProtectedRoute = createRouteMatcher([
  "/dashboard(.*)",
  "/scan(.*)",
  "/api/org(.*)",
  "/api/events(.*)",
  "/api/orders(.*)",
  "/api/refunds(.*)",
  "/api/promo(.*)",
  "/api/tickets/(.*)/checkin",
]);

/**
 * Public and self-verifying. Listed for documentation and to make the boundary
 * greppable — these paths never reach `isProtectedRoute`:
 *   /api/webhooks/*  — Razorpay HMAC against RAZORPAY_WEBHOOK_SECRET
 *   /api/checkout/*  — public + rateLimitAsync()
 *   /api/cron/*      — Authorization: Bearer ${CRON_SECRET}
 *   /api/admin/*     — ADMIN_SECRET
 *   /api/tickets/[id]/pdf — bearer ticket token
 */
const isSelfVerifyingRoute = createRouteMatcher([
  "/api/webhooks(.*)",
  "/api/checkout(.*)",
  "/api/cron(.*)",
  "/api/admin(.*)",
]);

/** The only surfaces a SCANNER admin may reach. */
const isScannerAllowedRoute = createRouteMatcher([
  "/scan(.*)",
  "/api/tickets/(.*)/checkin",
  "/api/events/(.*)/manifest",
]);

/** OWNER-only: money, org configuration, and team management. */
const isOwnerOnlyRoute = createRouteMatcher([
  "/api/refunds(.*)",
  "/api/org(.*)",
  "/dashboard/billing(.*)",
  "/dashboard/settings(.*)",
]);

// ─────────────────────────────────────────────────────────────────────────────
// Role resolution — TODO stubs, filled in by phase 1
// ─────────────────────────────────────────────────────────────────────────────

/** Mirrors the AdminRole enum in prisma/schema.prisma. */
type AdminRole = "OWNER" | "MANAGER" | "SCANNER";

/**
 * TODO(phase 1 · ef-api): resolve the caller's org role.
 *
 * Read it from the Clerk session claims (`sessionClaims.metadata.role` /
 * `.metadata.orgId`), populated when the Admin row is created. Do NOT query Prisma from
 * middleware — it runs on every matched request and the client is not available in the
 * middleware runtime.
 *
 * Returning `null` today means "role unknown", and the guards below fall open. That is
 * deliberate for phase 0 (no protected surface exists yet) and MUST become fail-closed —
 * `return forbidden(req)` — in the same commit that ships the first /dashboard route.
 */
function resolveAdminRole(
  sessionClaims: Record<string, unknown> | null
): AdminRole | null {
  void sessionClaims;
  return null;
}

/**
 * TODO(phase 1 · ef-api): resolve the caller's orgId from session claims and forward it
 * as `x-org-id` so handlers never read an org id from the request body
 * (BLUEPRINT.md §3.1). Until then handlers must resolve it themselves from `auth()`.
 */
function resolveOrgId(
  sessionClaims: Record<string, unknown> | null
): string | null {
  void sessionClaims;
  return null;
}

function forbidden(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json(
      { success: false, error: "Forbidden" },
      { status: 403 }
    );
  }
  // A SCANNER who lands on /dashboard gets sent to the surface they can actually use.
  return NextResponse.redirect(new URL("/scan", req.url));
}

// ─────────────────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────────────────

const clerkGuard = clerkMiddleware(async (auth, req) => {
  if (isSelfVerifyingRoute(req) || !isProtectedRoute(req)) {
    return NextResponse.next();
  }

  await auth.protect();

  const { sessionClaims } = await auth();
  const claims = (sessionClaims ?? null) as Record<string, unknown> | null;
  const role = resolveAdminRole(claims);
  const orgId = resolveOrgId(claims);

  // TODO(phase 1): drop this escape hatch and fail closed when the role is unknown.
  if (role !== null) {
    if (role === "SCANNER" && !isScannerAllowedRoute(req)) return forbidden(req);
    if (role !== "OWNER" && isOwnerOnlyRoute(req)) return forbidden(req);
  }

  if (orgId) {
    const headers = new Headers(req.headers);
    headers.set("x-org-id", orgId);
    headers.set("x-org-role", role ?? "");
    return NextResponse.next({ request: { headers } });
  }

  return NextResponse.next();
});

/**
 * Playwright cannot drive Clerk's UI, so e2e swaps the whole middleware for a
 * pass-through (BLUEPRINT.md §8). Same switch as intelliforge-bootcamp.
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
