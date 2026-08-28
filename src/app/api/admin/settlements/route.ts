import type { NextRequest } from "next/server";
import { apiError, apiOk, requireAdminSecret, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { cutSettlement } from "@/lib/settlements";
import { firstIssueMessage, settlementCutSchema } from "@/lib/validations";

/**
 * POST /api/admin/settlements — cut a settlement batch for one event. `ADMIN_SECRET`.
 *
 * **Not OWNER-gated, and that is the point** (PLAN-SETTLEMENT.md D1). `OWNER` is the organizer's
 * own top role; an organizer cutting and settling their own batches makes the ledger
 * self-attested, which removes the audit value it exists for. Organizers read their settlements
 * at `GET /api/org/settlements` and have no write path here.
 *
 * This records nothing about money moving — it decides what an organizer is *owed* for one event
 * and freezes that figure so a later transfer can be recorded against it.
 */

export type SettlementCutDto = {
  id: string;
  reference: string;
  eventId: string;
  status: string;
  grossPaise: number;
  platformFeePaise: number;
  gatewayFeePaise: number;
  refundedPaise: number;
  netPaise: number;
  orderCount: number;
  adjustmentCount: number;
  absorbedRefundCount: number;
  createdAt: string;
};

const FAILURE_STATUS = {
  EVENT_NOT_FOUND: 404,
  NOTHING_TO_SETTLE: 409,
} as const;

const FAILURE_MESSAGE = {
  EVENT_NOT_FOUND: "No such event",
  NOTHING_TO_SETTLE:
    "Nothing to settle: no unsettled orders past the hold window, and no refunds to carry forward",
} as const;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  requireAdminSecret(req);

  // Rate limited despite being secret-gated: this endpoint writes, and a leaked or brute-forced
  // secret should not also get unbounded throughput. Keyed on IP because there is no session and
  // no per-org identity until the body has been parsed.
  if (!(await rateLimitAsync(`admin-settlement-cut:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = settlementCutSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await cutSettlement(parsed.data.eventId, {
    cutoff: parsed.data.cutoff ? new Date(parsed.data.cutoff) : undefined,
  });

  if (!result.ok) {
    return apiError(FAILURE_MESSAGE[result.reason], FAILURE_STATUS[result.reason]);
  }

  const { settlement } = result;
  return apiOk<SettlementCutDto>(
    {
      id: settlement.id,
      reference: settlement.reference,
      eventId: settlement.eventId,
      status: settlement.status,
      grossPaise: settlement.grossPaise,
      platformFeePaise: settlement.platformFeePaise,
      gatewayFeePaise: settlement.gatewayFeePaise,
      refundedPaise: settlement.refundedPaise,
      netPaise: settlement.netPaise,
      orderCount: result.orderCount,
      adjustmentCount: result.adjustmentCount,
      absorbedRefundCount: result.absorbedRefundCount,
      createdAt: settlement.createdAt.toISOString(),
    },
    201
  );
});
