import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { rejectUpiClaim, type RejectUpiFailureReason } from "@/lib/checkout";
import { rateLimitAsync } from "@/lib/rate-limit";
import { firstIssueMessage, orderNoteSchema } from "@/lib/validations";
import type { OrderRejectDto } from "@/app/api/_dto";

/**
 * POST /api/orders/[id]/reject-payment — an organizer could not match a claimed UTR to a real
 * payment and clears it so the order can be claimed again. MANAGER+, org-scoped. CLAUDE.md,
 * "Direct UPI collection" / `rejectUpiClaim()` in `src/lib/checkout.ts`.
 *
 * The order stays PENDING with its hold and remaining TTL untouched — `rejectUpiClaim()`'s own
 * doc block explains why: the common case is a buyer who fat-fingered a digit, and they should
 * be able to correct it without their seats having been sold out from under them.
 */

type Ctx = { params: Promise<{ id: string }> };

/** Same reasoning as `verify-payment`'s limit: keyed on the order, defence in depth around an
 * otherwise-idempotent conditional UPDATE. */
const REJECT_LIMIT = 5;
const REJECT_WINDOW_MS = 5 * 60_000;

const FAILURE_STATUS: Record<RejectUpiFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PENDING: 409,
  NOT_UPI_ORDER: 409,
  NOT_CLAIMED: 409,
};

export const POST = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const allowed = await rateLimitAsync(`reject-payment:${id}`, REJECT_LIMIT, REJECT_WINDOW_MS);
    if (!allowed) {
      return apiError(
        "This order has been reviewed a few times just now. Wait a few minutes before trying again.",
        429
      );
    }

    const raw = await req.json().catch(() => null);
    const parsed = orderNoteSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }

    const result = await rejectUpiClaim({
      orderId: id,
      adminId: session.adminId,
      note: parsed.data.note ?? null,
      // Pass it — see the identical note in verify-payment/route.ts.
      orgId: session.orgId,
    });

    if (!result.ok) {
      const status = FAILURE_STATUS[result.reason] ?? 400;
      return apiError(result.message, status);
    }

    return apiOk<OrderRejectDto>({
      orderId: result.orderId,
      clearedUtr: result.clearedUtr,
      rejectedAt: result.rejectedAt.toISOString(),
    });
  }
);
