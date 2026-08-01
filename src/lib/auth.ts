import { auth, currentUser } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { Prisma, type AdminRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ApiResponse } from "@/lib/api-response";

/**
 * The authorization spine. BLUEPRINT.md §3.2 "Amended 2026-08-01":
 *
 *   - `src/middleware.ts` does AUTHENTICATION only — session or no session.
 *   - AUTHORIZATION lives here, called as the first statement of every protected handler:
 *         const session = await requireRole("MANAGER");
 *
 * `grep -rn "requireRole\|requireSession" src/app/api/` enumerates every guarded route, and
 * a handler missing that call is a visible omission rather than an invisible gap in a regex.
 *
 * Fail-closed is the whole point. Phase 0 left `resolveAdminRole()` returning null with the
 * guards falling open; that is gone. No Clerk user → deny. Clerk user with no `Admin` row →
 * deny. There is no branch here where an unknown caller is treated as authorized.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Session
// ─────────────────────────────────────────────────────────────────────────────

export type Session = {
  adminId: string;
  orgId: string;
  role: AdminRole;
  email: string;
  clerkUserId: string;
};

/**
 * Role ordering. OWNER > MANAGER > SCANNER, so `requireRole("MANAGER")` admits OWNER and
 * MANAGER and rejects SCANNER. Ranks are compared, never string-equality — a new role added
 * to the enum without a rank here is a type error, not a silent bypass.
 */
export const ROLE_RANK: Record<AdminRole, number> = {
  OWNER: 3,
  MANAGER: 2,
  SCANNER: 1,
};

export function hasRole(role: AdminRole, minimum: AdminRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

// ─────────────────────────────────────────────────────────────────────────────
// How authorization failures surface
// ─────────────────────────────────────────────────────────────────────────────

export type AuthErrorCode = "UNAUTHENTICATED" | "NO_ADMIN" | "FORBIDDEN";

/**
 * Thrown by `requireSession()` / `requireRole()`. Handlers do not catch it — `withApiErrors`
 * does, and turns it into a 401/403 `ApiResponse`. Throwing rather than returning a union is
 * deliberate: a forgotten check cannot silently continue into the query, and a handler that
 * forgets the wrapper fails closed with a 500 rather than open with a 200.
 */
export class AuthError extends Error {
  readonly status: 401 | 403;
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

/** Client-safe JSON body. Never carries a Prisma error, a stack, or a record id. */
export function apiError(error: string, status: number): NextResponse {
  return NextResponse.json<ApiResponse<never>>({ success: false, error }, { status });
}

export function apiOk<T>(data: T, status = 200): NextResponse {
  return NextResponse.json<ApiResponse<T>>({ success: true, data }, { status });
}

/**
 * Wraps a route handler so `AuthError` becomes 401/403 and anything unexpected becomes a
 * generic 500 — the error detail goes to the server log, never to the client.
 *
 * Every handler under src/app/api is wrapped. That is what makes "it is impossible to forget
 * to check the session" true: `requireRole()` throws, and the wrapper is the only thing that
 * converts a throw into a response.
 */
export function withApiErrors<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof AuthError) {
        return apiError(err.message, err.status);
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        // A unique-constraint violation that reached here is a collision the handler did not
        // anticipate. 409, with no field names or record ids leaked.
        if (err.code === "P2002") {
          return apiError("That value is already taken", 409);
        }
        if (err.code === "P2025") {
          return apiError("Not found", 404);
        }
      }
      console.error("[api] unhandled error", err);
      return apiError("Something went wrong", 500);
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Clerk identity
// ─────────────────────────────────────────────────────────────────────────────

export type ClerkIdentity = {
  clerkUserId: string;
  email: string | null;
  name: string | null;
};

/**
 * Playwright cannot drive Clerk's hosted UI, so BLUEPRINT.md §8 already sanctions swapping
 * the middleware for a pass-through behind `E2E_BYPASS_CLERK=1` — phase 0 shipped that switch
 * in `src/middleware.ts`. In that mode `auth()` throws ("clerkMiddleware() was not run"), so
 * the identity has to come from a header instead.
 *
 * Two locks, both required, and the production one cannot be flipped by an env var alone:
 *   1. NODE_ENV !== "production"
 *   2. E2E_BYPASS_CLERK === "1"
 *
 * Even in bypass mode this only supplies a *claimed* clerkUserId — the Admin row still has to
 * exist for `getSession()` to return anything, so it grants no role it was not seeded with.
 */
function e2eBypassEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" && process.env.E2E_BYPASS_CLERK === "1"
  );
}

async function e2eIdentity(): Promise<ClerkIdentity | null> {
  const h = await headers();
  const clerkUserId = h.get("x-e2e-clerk-user-id");
  if (!clerkUserId) return null;
  return {
    clerkUserId,
    email: h.get("x-e2e-clerk-email"),
    name: h.get("x-e2e-clerk-name"),
  };
}

/**
 * The signed-in Clerk user, independent of whether they have an `Admin` row. Only
 * `/api/org/bootstrap` needs this — every other route wants `getSession()`.
 * `email` costs a round trip to Clerk, so it is fetched lazily by `getClerkIdentityWithEmail`.
 */
export async function getClerkUserId(): Promise<string | null> {
  if (e2eBypassEnabled()) {
    return (await e2eIdentity())?.clerkUserId ?? null;
  }
  try {
    const { userId } = await auth();
    return userId ?? null;
  } catch {
    // auth() throws when clerkMiddleware did not run for this path. Deny, never assume.
    return null;
  }
}

export async function getClerkIdentityWithEmail(): Promise<ClerkIdentity | null> {
  if (e2eBypassEnabled()) return e2eIdentity();

  const userId = await getClerkUserId();
  if (!userId) return null;

  const user = await currentUser().catch(() => null);
  const email =
    user?.primaryEmailAddress?.emailAddress ??
    user?.emailAddresses?.[0]?.emailAddress ??
    null;
  const name =
    user?.fullName ??
    [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() ??
    null;
  return { clerkUserId: userId, email, name: name || null };
}

// ─────────────────────────────────────────────────────────────────────────────
// getSession / requireSession / requireRole
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolves the Clerk user, then loads their `Admin` row for `orgId` and `role`.
 * Returns null — never a partially populated session — when either half is missing.
 *
 * The Admin row is the source of truth for role and org, not Clerk session claims: claims are
 * cached in the token and go stale for up to a minute after a role change, which is the wrong
 * behaviour for a demotion.
 */
export async function getSession(): Promise<Session | null> {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) return null;

  const admin = await prisma.admin.findUnique({
    where: { clerkUserId },
    select: { id: true, orgId: true, role: true, email: true },
  });
  if (!admin) return null;

  return {
    adminId: admin.id,
    orgId: admin.orgId,
    role: admin.role,
    email: admin.email,
    clerkUserId,
  };
}

/** A session or a thrown `AuthError`. There is no third outcome. */
export async function requireSession(): Promise<Session> {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) {
    throw new AuthError("UNAUTHENTICATED", 401, "Sign in to continue");
  }

  const admin = await prisma.admin.findUnique({
    where: { clerkUserId },
    select: { id: true, orgId: true, role: true, email: true },
  });
  if (!admin) {
    // Signed in to Clerk but not a member of any organization. Distinct from 401 so the
    // dashboard can route them to the bootstrap flow instead of back to sign-in.
    throw new AuthError("NO_ADMIN", 403, "No organization is linked to this account");
  }

  return {
    adminId: admin.id,
    orgId: admin.orgId,
    role: admin.role,
    email: admin.email,
    clerkUserId,
  };
}

/**
 * The guard. `await requireRole("OWNER")` in a handler that a MANAGER hits throws, and the
 * request never reaches the query.
 */
export async function requireRole(minimum: AdminRole): Promise<Session> {
  const session = await requireSession();
  if (!hasRole(session.role, minimum)) {
    throw new AuthError("FORBIDDEN", 403, "You do not have access to this action");
  }
  return session;
}

// ─────────────────────────────────────────────────────────────────────────────
// Org provisioning
// ─────────────────────────────────────────────────────────────────────────────

export type BootstrapInput = {
  clerkUserId: string;
  email: string;
  name: string;
  orgName: string;
  slug: string;
};

export type BootstrapResult =
  | {
      ok: true;
      value: { orgId: string; slug: string; adminId: string; role: AdminRole };
    }
  | { ok: false; error: string; status: 409 };

/**
 * Turns a signed-in Clerk user with no `Admin` row into the OWNER of a new Organization.
 *
 * Lives in src/lib because it is a two-table `$transaction` — BLUEPRINT.md §3 keeps that out
 * of route handlers. Idempotency is structural rather than best-effort: `Admin.clerkUserId` is
 * unique, so two concurrent bootstraps cannot both land, and the loser is reported as a
 * conflict rather than silently creating a second orphan organization.
 */
export async function bootstrapOrganization(
  input: BootstrapInput
): Promise<BootstrapResult> {
  const existing = await prisma.admin.findUnique({
    where: { clerkUserId: input.clerkUserId },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      status: 409,
      error: "This account already belongs to an organization",
    };
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: { name: input.orgName, slug: input.slug },
        select: { id: true, slug: true },
      });
      const admin = await tx.admin.create({
        data: {
          orgId: org.id,
          clerkUserId: input.clerkUserId,
          email: input.email,
          name: input.name || null,
          role: "OWNER",
        },
        select: { id: true, role: true },
      });
      return { org, admin };
    });

    return {
      ok: true,
      value: {
        orgId: created.org.id,
        slug: created.org.slug,
        adminId: created.admin.id,
        role: created.admin.role,
      },
    };
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const target = String(err.meta?.target ?? "");
      if (target.includes("clerkUserId")) {
        return {
          ok: false,
          status: 409,
          error: "This account already belongs to an organization",
        };
      }
      return {
        ok: false,
        status: 409,
        error: "That organization handle is already taken",
      };
    }
    throw err;
  }
}
