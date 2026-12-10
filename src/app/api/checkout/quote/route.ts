import type { NextRequest } from "next/server";
import type { PaymentMode } from "@prisma/client";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { quoteOrder, type OrderMoney, type QuoteFailureReason } from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutQuoteSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/quote — what a cart would cost, before "Confirm and pay".
 *
 * Feeds the order summary and the promo **Apply** button on the checkout form. It prices the cart
 * with the functions `/api/checkout/hold` prices it with (`quoteOrder()` shares `buildCartLines()`
 * and `priceCart()` with `createPendingOrder()`), and **writes nothing**: no hold, no order, no
 * promo redemption. The hold re-prices from scratch and is the authority on what is charged; a
 * quote is advisory and carries nothing the hold will accept as a price.
 *
 * Public and unauthenticated, like `/hold`. Rate-limited on its **own bucket** (`checkout-quote:`
 * prefix) — `/hold`, `/claim` and `/confirm` share the bare-IP bucket, and a buyer re-quoting
 * while changing quantity and trying codes must not spend the six-per-minute hold budget they
 * need to actually check out. The limit also bounds promo-code guessing, which `/hold` already
 * permits at a lower rate.
 *
 * Parse, rate-limit, delegate, shape. No `prisma` import here, matching every checkout route.
 */

export const dynamic = "force-dynamic";

const QUOTE_RATE_LIMIT = 30;
const QUOTE_RATE_WINDOW_MS = 60_000;

export type QuoteDto = {
  money: OrderMoney;
  items: {
    ticketTypeId: string;
    tierName: string;
    quantity: number;
    unitPricePaise: number;
    lineTotalPaise: number;
  }[];
  promo: { code: string; discountPaise: number } | null;
  paymentMode: PaymentMode;
  requiresPayment: boolean;
};

/** Same statuses `/hold` gives the same reasons, so the two cannot describe one cart differently. */
const STATUS_BY_REASON: Record<QuoteFailureReason, number> = {
  EMPTY_REQUEST: 400,
  INVALID_QUANTITY: 400,
  PROMO_INVALID: 400,
  EVENT_NOT_FOUND: 404,
  EVENT_NOT_PUBLISHED: 404,
  TIER_NOT_FOUND: 404,
  TIER_ARCHIVED: 404,
  TIER_INVITE_ONLY: 404,
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(`checkout-quote:${ip}`, QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_MS))) {
    return apiError("Too many requests. Wait a minute and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutQuoteSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const result = await quoteOrder({
    eventId: parsed.data.eventId,
    items: parsed.data.items,
    promoCode: parsed.data.promoCode,
  });

  if (!result.ok) {
    return Response.json(
      {
        success: false,
        error: result.message,
        reason: result.reason,
        // `WRONG_EVENT` is reported as `NOT_FOUND`: the two messages are deliberately the same
        // sentence (promo.ts), and a distinct reason would confirm a code exists on a sibling
        // event — an oracle `/hold` never offered (review, 2026-12-09).
        ...(result.promoReason
          ? { promoReason: result.promoReason === "WRONG_EVENT" ? "NOT_FOUND" : result.promoReason }
          : {}),
      },
      { status: STATUS_BY_REASON[result.reason] ?? 400 }
    );
  }

  const q = result.quote;
  return apiOk<QuoteDto>({
    money: q.money,
    items: q.items.map((l) => ({
      ticketTypeId: l.ticketTypeId,
      tierName: l.tierNameSnapshot,
      quantity: l.quantity,
      unitPricePaise: l.unitPricePaise,
      lineTotalPaise: l.lineTotalPaise,
    })),
    promo: q.promo,
    paymentMode: q.paymentMode,
    requiresPayment: q.requiresPayment,
  });
});
