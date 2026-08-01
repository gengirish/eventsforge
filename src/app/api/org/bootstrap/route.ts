import type { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  bootstrapOrganization,
  getClerkIdentityWithEmail,
  withApiErrors,
} from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { firstIssueMessage, orgBootstrapSchema, slugify } from "@/lib/validations";
import type { OrgBootstrapDto } from "@/app/api/_dto";

/**
 * POST /api/org/bootstrap — a signed-in Clerk user with no `Admin` row creates an
 * Organization and becomes its OWNER.
 *
 * The one route that cannot call `requireRole()`, because the whole point is that the caller
 * has no role yet. It is still not unauthenticated: a Clerk user is required, and the absence
 * of an Admin row is checked rather than assumed. Every *other* admin lands here via an
 * AdminInvite (phase 9), never through this route.
 *
 * Idempotency is enforced by the unique index on `Admin.clerkUserId` inside
 * `bootstrapOrganization()`, so two concurrent calls cannot both create an organization.
 */

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const identity = await getClerkIdentityWithEmail();
  if (!identity) return apiError("Sign in to continue", 401);

  // Not a public POST, but this one creates a tenant — rate limited per user, then per IP,
  // so a single compromised session cannot fill the table with organizations.
  const allowed = await rateLimitAsync(
    `org-bootstrap:${identity.clerkUserId}:${getClientIp(req)}`,
    5,
    60_000
  );
  if (!allowed) return apiError("Too many requests. Try again shortly.", 429);

  if (!identity.email) {
    return apiError("Your account needs a verified email address first", 400);
  }

  const raw = await req.json().catch(() => null);
  const parsed = orgBootstrapSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const slug = parsed.data.slug ?? slugify(parsed.data.name);
  if (slug.length < 3) {
    return apiError("Choose a handle with at least 3 letters or numbers", 400);
  }

  const result = await bootstrapOrganization({
    clerkUserId: identity.clerkUserId,
    email: identity.email,
    name: identity.name ?? "",
    orgName: parsed.data.name,
    slug,
  });

  if (!result.ok) {
    return apiError(result.error, result.status);
  }

  return apiOk<OrgBootstrapDto>(result.value, 201);
});

/**
 * GET /api/org/bootstrap — "does this Clerk user still need to bootstrap?"
 *
 * The dashboard shell asks this before rendering, so it can route a brand-new user to the
 * create-organization form instead of showing them an empty console. Returns only a boolean
 * about the caller's own account.
 */
export const GET = withApiErrors(async (): Promise<Response> => {
  const identity = await getClerkIdentityWithEmail();
  if (!identity) return apiError("Sign in to continue", 401);

  const admin = await prisma.admin.findUnique({
    where: { clerkUserId: identity.clerkUserId },
    select: { orgId: true, role: true },
  });

  return apiOk<{ needsBootstrap: boolean; orgId: string | null }>({
    needsBootstrap: admin === null,
    orgId: admin?.orgId ?? null,
  });
});
