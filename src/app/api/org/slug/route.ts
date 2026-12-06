import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import type { ApiResponse } from "@/lib/api-response";
import { changeOrgSlug } from "@/lib/org-slug";
import { firstIssueMessage, orgSlugUpdateSchema } from "@/lib/validations";
import type { OrgSlugDto } from "@/app/api/_dto";

/**
 * `PUT /api/org/slug { slug }` -- change the org's public `/o/<slug>` address (QA D10).
 *
 * OWNER only (owner's decision, Phase 3 Q4): it is the org's public identity, and every link
 * already shared redirects through it. A separate route rather than a field on `PUT /api/org`,
 * because that form sends its whole field set on every save and a slug change must never ride
 * along with an unrelated edit. The old slug keeps working as a permanent redirect.
 */
export const PUT = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const raw = await req.json().catch(() => null);
  const parsed = orgSlugUpdateSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await changeOrgSlug({ orgId: session.orgId, slug: parsed.data.slug });
  if (!result.ok) {
    if (result.code === "ORG_NOT_FOUND") return apiError(result.message, 404);
    return NextResponse.json<ApiResponse<never>>(
      { success: false, code: result.code, error: result.message },
      { status: 409 }
    );
  }
  return apiOk<OrgSlugDto>({
    slug: result.slug,
    previousSlug: result.previousSlug,
    changed: result.changed,
  });
});
