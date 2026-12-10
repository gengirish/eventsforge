import type { NextRequest } from "next/server";
import type { OrgPlan } from "@prisma/client";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { reasonRefusal, requireOperator } from "@/lib/operators";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { setOrgPlan } from "@/lib/plans";
import { firstIssueMessage, orgPlanSetSchema } from "@/lib/validations";

/**
 * POST /api/admin/orgs/plan — move an organization onto a plan. Operator only (`requireOperator`:
 * the /admin console, or `ADMIN_SECRET` over curl). Logged in `OperatorAction`.
 *
 *   curl -X POST https://www.eventsforge.app/api/admin/orgs/plan \
 *     -H "Authorization: Bearer $ADMIN_SECRET" -H 'content-type: application/json' \
 *     -d '{"orgSlug":"some-run-club","plan":"PARTNER"}'
 *
 * **Operator-only, never OWNER**, for the reason the settlement routes give: `OWNER` is the
 * organizer's role, and an organizer choosing their own plan is a self-granted upgrade.
 *
 * A downgrade unpublishes nothing and refuses no buyer — limits are enforced where an organizer
 * configures (src/lib/plans.ts). It only refuses the org's next change that would exceed the plan.
 */

export type OrgPlanSetDto = {
  orgId: string;
  slug: string;
  plan: OrgPlan;
  /** What it was before this call. Equal to `plan` when the call changed nothing. */
  previous: OrgPlan;
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const operator = await requireOperator(req);

  if (!(await rateLimitAsync(`admin-org-plan:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = orgPlanSetSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;
  const noReason = reasonRefusal(operator, input.reason);
  if (noReason) return apiError(noReason, 400);

  const org = await prisma.organization.findUnique({
    where: input.orgId ? { id: input.orgId } : { slug: input.orgSlug },
    select: { id: true },
  });
  if (!org) return apiError("Organization not found", 404);

  const result = await setOrgPlan(org.id, input.plan, { operator, reason: input.reason });
  if (!result) return apiError("Organization not found", 404);

  return apiOk<OrgPlanSetDto>(result);
});
