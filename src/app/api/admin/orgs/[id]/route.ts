import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { loadOrgForOperator, type AdminOrgDetail } from "@/lib/admin-console";
import { requireOperator } from "@/lib/operators";

/**
 * GET /api/admin/orgs/[id] — one organization as the console's panel shows it: plan and usage,
 * limit overrides, fee, and its recent operator history. Operator only. Writes go to the
 * existing `/api/admin/orgs/{plan,limits}` and `/api/admin/fees` routes, so validation and
 * logging have one home each.
 */
export const GET = withApiErrors(
  async (req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> => {
    await requireOperator(req);
    const { id } = await ctx.params;
    const detail = await loadOrgForOperator(id);
    if (!detail) return apiError("Organization not found", 404);
    return apiOk<AdminOrgDetail>(detail);
  }
);
