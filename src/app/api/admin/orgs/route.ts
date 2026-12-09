import type { NextRequest } from "next/server";
import { apiOk, withApiErrors } from "@/lib/auth";
import { listOrgsForOperator, type AdminOrgList } from "@/lib/admin-console";
import { requireOperator } from "@/lib/operators";
import { adminOrgListQuerySchema } from "@/lib/validations";

/**
 * GET /api/admin/orgs — every organization, for the /admin console. Operator only.
 *
 *   ?q=        name, slug or an admin's email (case-insensitive)
 *   ?plan=     FREE | PARTNER | PRO
 *   ?custom=   limits | fee | any — only orgs carrying an operator override
 *   ?page=, ?pageSize= (10–100, default 25)
 *
 * The one cross-tenant list in the product. Every organizer-facing read is scoped by the session's
 * `orgId`; this one is not, which is exactly why it sits behind `requireOperator()` and nothing else.
 */
export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);
  const sp = req.nextUrl.searchParams;
  const query = adminOrgListQuerySchema.parse({
    q: sp.get("q") ?? undefined,
    plan: sp.get("plan") ?? undefined,
    custom: sp.get("custom") ?? undefined,
    page: sp.get("page") ?? undefined,
    pageSize: sp.get("pageSize") ?? undefined,
  });
  return apiOk<AdminOrgList>(await listOrgsForOperator(query));
});
