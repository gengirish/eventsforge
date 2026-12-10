import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { cancelOrderByBuyer, type BuyerCancelFailureReason } from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutCancelSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/cancel — "Release seats and start over" on the direct-UPI payment step.
 *
 * Before it, Back from that step left the PENDING order and its hold alive (up to three hours on
 * this rail), so the seats sat unsellable and a retry held a second set (live test 2026-12-09,
 * B4). `cancelOrderByBuyer()` gives them back through `cancelPendingOrder()` and refuses — changing
 * nothing — when the order is not PENDING, is not a `UPI_VPA` order, or carries a payment claim.
 * Its doc comment says why each refusal is there.
 *
 * **Only ever called from an explicit button.** Never from an unmount, a `pagehide` or a
 * navigation: a buyer switching to their UPI app backgrounds this tab, and an auto-cancel would
 * take their order away mid-payment.
 *
 * Authorization posture is `/api/checkout/claim`'s: public, the order id is the capability, and it
 * is returned only to the buyer who took the hold. Rate-limited on its own bucket so it never
 * spends the buyer's `/hold` budget for the retry that follows it.
 *
 * Parse, rate-limit, delegate, shape. No `prisma` import here.
 */

export const dynamic = "force-dynamic";

const CANCEL_RATE_LIMIT = 10;
const CANCEL_RATE_WINDOW_MS = 60_000;

export type CheckoutCancelDto = {
  orderId: string;
  reference: string;
  seatsReturned: number;
  promoReleased: boolean;
};

const STATUS_BY_REASON: Record<BuyerCancelFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PENDING: 409,
  NOT_UPI_ORDER: 409,
  PAYMENT_CLAIMED: 409,
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(`checkout-cancel:${ip}`, CANCEL_RATE_LIMIT, CANCEL_RATE_WINDOW_MS))) {
    return apiError("Too many attempts. Wait a minute and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutCancelSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const result = await cancelOrderByBuyer(parsed.data.orderId);
  if (!result.ok) {
    return Response.json(
      { success: false, error: result.message, reason: result.reason },
      { status: STATUS_BY_REASON[result.reason] ?? 400 }
    );
  }

  return apiOk<CheckoutCancelDto>({
    orderId: result.orderId,
    reference: result.reference,
    seatsReturned: result.seatsReturned,
    promoReleased: result.promoReleased,
  });
});
