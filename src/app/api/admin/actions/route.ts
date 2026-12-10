import type { NextRequest } from "next/server";
import { apiOk, withApiErrors } from "@/lib/auth";
import { loadOperatorActions, requireOperator, type OperatorActionPage } from "@/lib/operators";
import { adminActionListQuerySchema } from "@/lib/validations";

/**
 * GET /api/admin/actions — the operator change log, newest first. Operator only.
 *
 *   ?orgId=    one org's history
 *   ?kind=     repeatable: PLAN_SET, LIMITS_SET, ORG_FEE_SET, PLATFORM_FEE_SET, SETTLEMENT_CUT,
 *              SETTLEMENT_PAID, WHATSAPP_PLATFORM_SET, WHATSAPP_ORG_BLOCK_SET
 *   ?cursor=   the previous page's `nextCursor`; ?take= (1–100, default 30)
 */
export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);
  const sp = req.nextUrl.searchParams;
  const q = adminActionListQuerySchema.parse({
    orgId: sp.get("orgId") ?? undefined,
    kinds: sp.getAll("kind"),
    cursor: sp.get("cursor") ?? undefined,
    take: sp.get("take") ?? undefined,
  });
  return apiOk<OperatorActionPage>(await loadOperatorActions(q));
});
