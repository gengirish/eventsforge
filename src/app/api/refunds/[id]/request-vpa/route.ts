import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { requestBuyerVpa } from "@/lib/refunds";
import { firstIssueMessage, refundRequestVpaSchema } from "@/lib/validations";

/**
 * POST /api/refunds/[id]/request-vpa — OWNER. Mints the link the buyer uses to say where their
 * money should go.
 *
 * OWNER rather than MANAGER because this sits on the refund surface, and `POST /api/refunds`
 * and the retry route are both OWNER. The action itself is mild — it moves no money — but a
 * permission split inside one workflow is how an organizer discovers halfway through that they
 * can start something they cannot finish.
 *
 * The claim token is returned **once**, here, and is never read back out of the row for display,
 * the same posture as `TicketTransfer.claimToken` and the scanner PIN. The caller mails it to the
 * buyer; nothing else may surface it.
 */

type Ctx = { params: Promise<{ id: string }> };

export type RefundRequestVpaDto = {
  refundId: string;
  /** Path only — the caller composes the absolute URL through `siteUrl()`, which is the guard
   *  that refuses to mail a localhost link. */
  claimPath: string;
  expiresAt: string;
  /** True when this replaced a destination the buyer had already given. */
  replaced: boolean;
};

const FAILURE_STATUS = {
  NOT_FOUND: 404,
  GATEWAY_REFUND: 409,
  ALREADY_COLLECTED: 409,
  ALREADY_PAID: 409,
} as const;

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("OWNER");
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = refundRequestVpaSchema.safeParse(raw ?? {});
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await requestBuyerVpa({
    orgId: session.orgId,
    refundId: id,
    replace: parsed.data.replace ?? false,
  });

  if (!result.ok) {
    return apiError(result.message, FAILURE_STATUS[result.reason]);
  }

  return apiOk<RefundRequestVpaDto>({
    refundId: result.refundId,
    claimPath: `/refund/${result.claimToken}`,
    expiresAt: result.expiresAt.toISOString(),
    replaced: result.replaced,
  });
});
