import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { releaseCheckoutHold, type ReleaseCheckoutResult } from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutReleaseSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/release — give back an unpaid order's seats and promo redemption.
 *
 * Called by the checkout review step when the buyer changes the quantity or goes back to edit
 * their details: the old order is released here, then a fresh `/hold` prices the new cart. Public
 * and unauthenticated like every `/api/checkout/*` route (attendees have no accounts); the binding
 * is the `orderId` + `razorpayOrderId` pair only the holding browser was given. Everything real is
 * `releaseCheckoutHold()` — this file parses, rate-limits, delegates and shapes.
 *
 * Rate-limited above `/hold`'s 6/min because every legitimate release is followed by a hold, so
 * the hold limit is already the binding constraint on a real buyer.
 */

export const dynamic = "force-dynamic";

const RELEASE_RATE_LIMIT = 10;
const RELEASE_RATE_WINDOW_MS = 60_000;

type ReleaseFailureReason = Extract<ReleaseCheckoutResult, { ok: false }>["reason"];

const STATUS_BY_REASON: Record<ReleaseFailureReason, number> = {
  NOT_FOUND: 404,
  ALREADY_PAID: 409,
  NOT_PENDING: 409,
  PAYMENT_IN_PROGRESS: 409,
};

export type CheckoutReleaseDto = { released: boolean };

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(`release:${ip}`, RELEASE_RATE_LIMIT, RELEASE_RATE_WINDOW_MS))) {
    return apiError("Too many attempts. Wait a minute and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutReleaseSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await releaseCheckoutHold(parsed.data);
  if (!result.ok) {
    return Response.json(
      { success: false, error: result.message, reason: result.reason },
      { status: STATUS_BY_REASON[result.reason] }
    );
  }
  return apiOk<CheckoutReleaseDto>({ released: result.released });
});
