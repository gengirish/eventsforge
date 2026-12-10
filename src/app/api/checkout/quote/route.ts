import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { quoteOrder, type OrderMoney } from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutQuoteSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/quote — what this cart would cost, itemised: tickets, discount, platform
 * fee, GST on the fee, GST on the tickets and the total. Public and anonymous, like the hold.
 *
 * It exists so the buyer sees the aggregated value — GST included — *before* any seat is held.
 * The browser still never computes a price: it renders these numbers, which come from the same
 * `priceCart()` the hold runs (`quoteOrder()` in src/lib/checkout.ts). **It writes nothing and
 * reserves nothing**, so it is not DoS-shaped the way `/hold` is, but it is a public POST and is
 * rate-limited all the same — generously, because it fires as the buyer changes quantity.
 *
 * A quote is a preview. The hold re-prices, and the hold's number is the one charged.
 */

export const dynamic = "force-dynamic";

const QUOTE_RATE_LIMIT = 60;
const QUOTE_RATE_WINDOW_MS = 60_000;

export type QuoteDto = {
  money: OrderMoney;
  promo: { code: string; discountPaise: number } | null;
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  if (!(await rateLimitAsync(`checkout-quote:${getClientIp(req)}`, QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_MS))) {
    return apiError("Too many requests — please wait a moment", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutQuoteSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await quoteOrder(parsed.data);
  if (!result.ok) {
    // Coarse on purpose (see `quoteOrder()`): a draft event and a missing one read the same.
    const status = result.reason === "NOT_ON_SALE" ? 404 : result.reason === "PROMO_INVALID" ? 422 : 400;
    return apiError(result.message, status);
  }

  const res = apiOk<QuoteDto>({ money: result.money, promo: result.promo });
  res.headers.set("cache-control", "no-store");
  return res;
});
