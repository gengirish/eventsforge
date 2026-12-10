import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { settlementsOrg } from "@/lib/admin-console";
import { reasonRefusal, recordOperatorAction, requireOperator } from "@/lib/operators";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { markSettlementsPaid } from "@/lib/settlements";
import { firstIssueMessage, settlementSettleSchema } from "@/lib/validations";

/**
 * POST /api/admin/settlements/settle — record one bank transfer against one or more batches.
 * `ADMIN_SECRET`.
 *
 * **A collection endpoint, deliberately not `/[id]/settle`** (PLAN-SETTLEMENT.md D2). Batches are
 * per-event, so one real transfer routinely covers several of them, and they must take the same
 * `utrReference` in one transaction — a per-id route would let a three-event transfer half-succeed
 * and leave two batches claiming a UTR the third does not.
 *
 * This records an assertion about a transfer that has **already** happened. It moves no money, in
 * exactly the sense `recordOfflinePayout()` does not on the refund side.
 */

export type SettlementSettleDto = {
  /** Batches this call moved PENDING → SETTLED. */
  settled: string[];
  /**
   * Batches that were already SETTLED. Reported rather than treated as an error: a replayed call
   * is a double-click, and the second assertion is not more true than the first, so nothing is
   * overwritten.
   */
  alreadySettled: string[];
};

const FAILURE_STATUS = {
  NOT_FOUND: 404,
  MIXED_ORGS: 400,
  EMPTY: 400,
} as const;

const FAILURE_MESSAGE = {
  NOT_FOUND: "One or more of those settlements does not exist",
  MIXED_ORGS: "Those settlements belong to different organizations",
  EMPTY: "Nothing to settle",
} as const;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const operator = await requireOperator(req);

  if (!(await rateLimitAsync(`admin-settlement-settle:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = settlementSettleSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const noReason = reasonRefusal(operator, parsed.data.reason);
  if (noReason) return apiError(noReason, 400);

  const result = await markSettlementsPaid(parsed.data.ids, {
    utrReference: parsed.data.utrReference,
    notes: parsed.data.notes ?? null,
  });

  if (!result.ok) {
    return apiError(FAILURE_MESSAGE[result.reason], FAILURE_STATUS[result.reason]);
  }

  // After the commit, for the reason the cut route gives. A replay that settled nothing logs nothing.
  if (result.settled.length > 0) {
    await recordOperatorAction(prisma, { operator, reason: parsed.data.reason }, {
      kind: "SETTLEMENT_PAID",
      org: await settlementsOrg(result.settled),
      before: null,
      after: { settlementIds: result.settled, utrReference: parsed.data.utrReference.trim() },
    });
  }

  return apiOk<SettlementSettleDto>({
    settled: result.settled,
    alreadySettled: result.alreadySettled,
  });
});
