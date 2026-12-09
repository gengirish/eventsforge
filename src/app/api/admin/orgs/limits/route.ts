import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { reasonRefusal, requireOperator } from "@/lib/operators";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  listOrgPlanOverrides,
  loadOrgPlanOverrides,
  setOrgPlanOverrides,
  type OrgPlanOverridesView,
} from "@/lib/plans";
import { firstIssueMessage, orgPlanOverridesSetSchema } from "@/lib/validations";

/**
 * Per-organization overrides of the plan limits. Operator only (`requireOperator`: the /admin
 * console, or `ADMIN_SECRET` over curl). Every change is logged in `OperatorAction`.
 *
 *   # read: every org with an override, or one org's plan, overrides and effective limits
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" https://www.eventsforge.app/api/admin/orgs/limits
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" "https://www.eventsforge.app/api/admin/orgs/limits?orgSlug=some-run-club"
 *
 *   # change some limits; keys left out are left as they are
 *   curl -X POST ... -d '{"orgSlug":"some-run-club","limits":{"maxSeatsPerEvent":500,"fileQuestions":true}}'
 *   # null = unlimited on a numeric limit; "inherit" = back to the plan for that one limit
 *   curl -X POST ... -d '{"orgSlug":"some-run-club","limits":{"maxLiveEvents":null,"maxSeatsPerEvent":"inherit"}}'
 *   # drop every override
 *   curl -X POST ... -d '{"orgSlug":"some-run-club","inherit":true}'
 *
 * The four limits are `PlanLimits`: `maxLiveEvents`, `maxSeatsPerEvent`, `fileQuestions`,
 * `razorpayConnect`. An override wins over the plan in both directions — it can raise a FREE org
 * or hold a PRO one tighter — and survives a later plan change: `POST /api/admin/orgs/plan` moves
 * the base the overrides sit on, and the response here always shows the combined result.
 *
 * **Operator-only, never OWNER**, for the reason the plan and fee routes give: an organizer
 * choosing their own limits is a self-granted upgrade.
 *
 * Like a plan change, an override is enforced at the org's next configure (publish, tier size,
 * question type, rail), never at checkout: a tightened limit unpublishes nothing and refuses no
 * buyer.
 */

export type OrgPlanOverridesDto = OrgPlanOverridesView;

export type OrgPlanOverridesListDto = { orgs: OrgPlanOverridesView[] };

export type OrgPlanOverridesSetDto = OrgPlanOverridesView & {
  /** False when the call stored nothing new (the overrides already said this). */
  changed: boolean;
};

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);

  const params = req.nextUrl.searchParams;
  const orgId = params.get("orgId")?.trim() || undefined;
  const orgSlug = params.get("orgSlug")?.trim() || undefined;
  if (orgId && orgSlug) return apiError("Name the organization by orgId or orgSlug, not both", 400);

  if (!orgId && !orgSlug) {
    return apiOk<OrgPlanOverridesListDto>({ orgs: await listOrgPlanOverrides() });
  }

  const org = await prisma.organization.findUnique({
    where: orgId ? { id: orgId } : { slug: orgSlug },
    select: { id: true },
  });
  const view = org ? await loadOrgPlanOverrides(org.id) : null;
  if (!view) return apiError("Organization not found", 404);
  return apiOk<OrgPlanOverridesDto>(view);
});

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const operator = await requireOperator(req);

  if (!(await rateLimitAsync(`admin-org-limits:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = orgPlanOverridesSetSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;
  const noReason = reasonRefusal(operator, input.reason);
  if (noReason) return apiError(noReason, 400);

  const org = await prisma.organization.findUnique({
    where: input.orgId ? { id: input.orgId } : { slug: input.orgSlug },
    select: { id: true },
  });
  if (!org) return apiError("Organization not found", 404);

  const result = await setOrgPlanOverrides(
    org.id,
    "inherit" in input ? { clearAll: true } : { patch: input.limits },
    { operator, reason: input.reason }
  );
  if (!result) return apiError("Organization not found", 404);

  return apiOk<OrgPlanOverridesSetDto>({ ...result.view, changed: result.changed });
});
