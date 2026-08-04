import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { processRefund } from "@/lib/refunds";
import type { RefundRetryDto } from "@/app/api/_dto";

/**
 * POST /api/refunds/[id]/retry — OWNER. Re-sends a `PENDING` refund to Razorpay.
 *
 * `processRefund()` (`src/lib/refunds.ts`) is org-agnostic — it is also the drain cron's entry
 * point and takes only a refund id — so this route does the org check itself before calling
 * it, the same shape as every other `[id]` route scoping a caller-supplied id against the
 * session's org before it ever reaches a mutation. An id that resolves to another org's refund
 * is reported as 404, not 403: a 403 would confirm the row exists.
 *
 * `processRefund()` never throws for an ordinary outcome — even a terminal `FAILED` is a
 * successful *API call* that reports what happened, not an HTTP error. `NOT_FOUND` is the one
 * outcome mapped to 404, and it should not be reachable given the org check above; it is kept
 * as a defensive fallback rather than assumed impossible.
 */

type Ctx = { params: Promise<{ id: string }> };

export const POST = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("OWNER");
  const { id } = await ctx.params;

  const owned = await prisma.refund.findFirst({
    where: { id, orgId: session.orgId },
    select: { id: true },
  });
  if (!owned) return apiError("Refund not found", 404);

  const result = await processRefund(id);
  if (result.outcome === "NOT_FOUND") {
    return apiError("Refund not found", 404);
  }

  return apiOk<RefundRetryDto>(result);
});
