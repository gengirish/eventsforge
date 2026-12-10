import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { reasonRefusal, requireOperator } from "@/lib/operators";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  getPlatformFee,
  resolveGatewayFee,
  setOrgFeeOverride,
  setPlatformFee,
  type FeeRate,
  type GatewayFee,
} from "@/lib/platform-fees";
import { feeSetSchema, firstIssueMessage } from "@/lib/validations";

/**
 * The platform take rate on GATEWAY orders, at platform or org level. Operator only
 * (`requireOperator`: the /admin console, or `ADMIN_SECRET` over curl). Logged in `OperatorAction`.
 *
 *   # read: the platform rate and every org override (or one org's effective rate)
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" https://www.eventsforge.app/api/admin/fees
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" "https://www.eventsforge.app/api/admin/fees?orgSlug=some-run-club"
 *
 *   # the platform rate (every org without an override follows it)
 *   curl -X POST ... -d '{"scope":"PLATFORM","bps":300,"flatPaise":300}'
 *   # one org's override, always a pair
 *   curl -X POST ... -d '{"scope":"ORG","orgSlug":"some-run-club","bps":200,"flatPaise":0}'
 *   # back to the platform rate
 *   curl -X POST ... -d '{"scope":"ORG","orgSlug":"some-run-club","inherit":true}'
 *
 * **Operator-only, never OWNER**, for the reason the settlement and plan routes give: `OWNER` is
 * the organizer's role, and an organizer setting their own take rate is a self-granted discount.
 * `PUT /api/org` refuses the fee fields outright (`FEE_OPERATOR_ONLY`).
 *
 * A change prices **new orders only**. Every order snapshots its rate
 * (`platformFeeBpsSnapshot`, `platformFeePaise`), and a historical fee is never recomputed. Change
 * a rate between sales, not during one: a sale window that straddles a change charges early and
 * late buyers on the same tier differently.
 */

export type FeeOverrideRow = { orgId: string; slug: string; name: string } & FeeRate;

export type FeesDto = {
  platform: FeeRate & { updatedAt: string | null };
  /** Present when the request named an org: its effective rate and where it came from. */
  org: ({ orgId: string; slug: string } & GatewayFee) | null;
  /** Present when the request named no org: every org currently overriding the platform rate. */
  overrides: FeeOverrideRow[] | null;
};

const OVERRIDE_LIST_LIMIT = 500;

async function buildDto(orgRef: { orgId?: string; orgSlug?: string } | null): Promise<FeesDto | null> {
  const platform = await getPlatformFee();
  const platformDto = {
    bps: platform.bps,
    flatPaise: platform.flatPaise,
    updatedAt: platform.updatedAt?.toISOString() ?? null,
  };

  if (orgRef) {
    const org = await prisma.organization.findUnique({
      where: orgRef.orgId ? { id: orgRef.orgId } : { slug: orgRef.orgSlug },
      select: { id: true, slug: true, platformFeeBps: true, platformFeeFlatPaise: true },
    });
    if (!org) return null;
    return {
      platform: platformDto,
      org: { orgId: org.id, slug: org.slug, ...resolveGatewayFee(org, platform) },
      overrides: null,
    };
  }

  const rows = await prisma.organization.findMany({
    where: { platformFeeBps: { not: null } },
    select: { id: true, slug: true, name: true, platformFeeBps: true, platformFeeFlatPaise: true },
    orderBy: { slug: "asc" },
    take: OVERRIDE_LIST_LIMIT,
  });
  return {
    platform: platformDto,
    org: null,
    overrides: rows.map((r) => ({
      orgId: r.id,
      slug: r.slug,
      name: r.name,
      bps: r.platformFeeBps ?? 0,
      flatPaise: r.platformFeeFlatPaise ?? 0,
    })),
  };
}

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);

  const params = req.nextUrl.searchParams;
  const orgId = params.get("orgId")?.trim() || undefined;
  const orgSlug = params.get("orgSlug")?.trim() || undefined;
  if (orgId && orgSlug) return apiError("Name the organization by orgId or orgSlug, not both", 400);

  const dto = await buildDto(orgId || orgSlug ? { orgId, orgSlug } : null);
  if (!dto) return apiError("Organization not found", 404);
  return apiOk<FeesDto>(dto);
});

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const operator = await requireOperator(req);

  if (!(await rateLimitAsync(`admin-fees:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = feeSetSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;
  const noReason = reasonRefusal(operator, input.reason);
  if (noReason) return apiError(noReason, 400);
  const audit = { operator, reason: input.reason };

  if (input.scope === "PLATFORM") {
    await setPlatformFee({ bps: input.bps, flatPaise: input.flatPaise }, audit);
    return apiOk<FeesDto>((await buildDto(null))!);
  }

  const ref = { orgId: input.orgId, orgSlug: input.orgSlug };
  const org = await prisma.organization.findUnique({
    where: ref.orgId ? { id: ref.orgId } : { slug: ref.orgSlug },
    select: { id: true },
  });
  if (!org) return apiError("Organization not found", 404);

  await setOrgFeeOverride(org.id, "inherit" in input ? null : { bps: input.bps, flatPaise: input.flatPaise }, audit);
  const dto = await buildDto({ orgId: org.id });
  if (!dto) return apiError("Organization not found", 404);
  return apiOk<FeesDto>(dto);
});
