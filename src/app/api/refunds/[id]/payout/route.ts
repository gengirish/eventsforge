import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { recordOfflinePayout } from "@/lib/refunds";
import { firstIssueMessage, refundPayoutSchema } from "@/lib/validations";

/**
 * POST /api/refunds/[id]/payout — OWNER. Records the transfer the organizer made by hand.
 *
 * This is the second half of the instruction `processRefund()` has always printed on an offline
 * refund — "pay the buyer back through the channel that collected it, then mark this refund
 * settled" — which until now had no implementation: `settleRefund()` matches on
 * `razorpayRefundId`, and an offline refund never has one.
 *
 * It records a fact about money that has **already** moved. It does not move any, and it does not
 * change `status`: an offline refund stays terminal at `FAILED`, which means "the gateway cannot
 * do this" and remains true after a human has paid it. What changes is that the row can finally
 * answer whether the buyer got their money.
 */

type Ctx = { params: Promise<{ id: string }> };

export type RefundPayoutDto = {
  refundId: string;
  payoutReference: string;
  markedAt: string;
};

const FAILURE_STATUS = {
  NOT_FOUND: 404,
  ALREADY_MARKED: 409,
  NO_DESTINATION: 409,
  INVALID_REFERENCE: 400,
} as const;

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("OWNER");
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = refundPayoutSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await recordOfflinePayout({
    orgId: session.orgId,
    refundId: id,
    payoutReference: parsed.data.payoutReference,
    adminId: session.adminId,
  });

  if (!result.ok) {
    return apiError(result.message, FAILURE_STATUS[result.reason]);
  }

  return apiOk<RefundPayoutDto>({
    refundId: result.refundId,
    payoutReference: result.payoutReference,
    markedAt: result.markedAt.toISOString(),
  });
});
