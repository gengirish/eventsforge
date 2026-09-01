import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import {
  attachRazorpayOrder,
  createPendingOrder,
  getUpiPaymentInstruction,
  type CreateOrderFailureReason,
  type OrderMoney,
} from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutHoldSchema, firstIssueMessage } from "@/lib/validations";
import type { TierAvailability } from "@/lib/inventory";
import { recordMarketingConsent } from "@/lib/notifications";

/**
 * POST /api/checkout/hold — reserve seats and open a PENDING order.
 *
 * **The DoS-shaped endpoint** (CLAUDE.md, "Rate limiting"). It is public, it is unauthenticated,
 * and it mutates inventory *before* any money changes hands: every accepted request takes seats
 * off sale for `HOLD_TTL_MINUTES`. An attacker who can call it freely can hold an entire event
 * sold out for the price of some HTTP requests. Three layers stand in the way, in order of
 * cost: the schema bounds the payload, the rate limiter bounds the caller, and `takeHold()`'s
 * conditional UPDATE bounds the damage to what the tier actually has.
 *
 * The limit is deliberately tighter than the app default of 10/min. A real buyer holds once and
 * then pays; the second and third attempts are a changed cart or a retry, not a fourth
 * simultaneous checkout. `cron/release-holds` and the inline reap put abandoned seats back, so
 * the blast radius of a burst is one TTL window rather than permanent.
 *
 * This handler parses, rate-limits, delegates, and shapes. Everything real happens in
 * `createPendingOrder()` — form validation, promo quoting, the hold, and the one transaction
 * that writes `Order` + `OrderItem[]`. There is no `prisma` import here on purpose; if this file
 * ever needs one, the logic has landed in the wrong place (CLAUDE.md, "Architecture").
 *
 * Attaching the Razorpay order is a second, separate step against the gateway. It is *not*
 * inside the order transaction: an HTTP call to Razorpay inside a database transaction would
 * hold the row locks `consumeHold()` depends on for the length of a network round trip, which
 * BLUEPRINT §4.2 measured at up to six seconds of every concurrent buyer on that tier.
 */

export const dynamic = "force-dynamic";

/** Per IP, per minute. See the note above on why this is below the app default. */
const HOLD_RATE_LIMIT = 6;
const HOLD_RATE_WINDOW_MS = 60_000;

type HoldDto = {
  orderId: string;
  reference: string;
  /** When the seats go back on sale if this order is not paid. */
  expiresAt: string;
  money: OrderMoney;
  ticketCount: number;
  /** `false` only for a ₹0 total, which skips both rails entirely (§4.7). */
  requiresPayment: boolean;
  promo: { code: string; discountPaise: number } | null;
  /**
   * Present only when payment is required *and* this order was placed on the gateway rail
   * (`PendingOrderSummary.paymentModeSnapshot === "GATEWAY"`) *and* the gateway is configured.
   * `keyId` is the publishable key the browser needs to open Razorpay Checkout; the secret never
   * leaves the server.
   *
   * Exactly one of `razorpay` / `upi` is non-null when `requiresPayment` is true — the rail was
   * decided once, at order creation, and snapshotted onto the order, so this branch reads that
   * snapshot rather than re-deciding anything.
   */
  razorpay: { orderId: string; amountPaise: number; keyId: string | null } | null;
  /**
   * Present only when payment is required *and* this order was placed on the direct-UPI rail.
   * `intentUri` is the tappable `upi://pay?...` link; the other four fields are the same facts
   * as text, because a desktop browser cannot open a `upi://` intent and the buyer has to be
   * able to type the handle into their phone by hand.
   */
  upi: {
    intentUri: string;
    vpa: string;
    payeeName: string;
    amountPaise: number;
    reference: string;
  } | null;
};

/**
 * Failure → status. Every inventory refusal is a 409: the request was well-formed and the
 * caller may reasonably retry with a smaller cart, which is exactly what 409 means and 400
 * does not.
 */
const STATUS_BY_REASON: Record<CreateOrderFailureReason, number> = {
  EMPTY_REQUEST: 400,
  INVALID_QUANTITY: 400,
  FORM_INVALID: 400,
  PROMO_INVALID: 400,
  EVENT_NOT_FOUND: 404,
  TIER_NOT_FOUND: 404,
  // A draft or cancelled event is a 404, not a 403 — same reasoning as /e/[slug]: confirming
  // that an unpublished event exists is an enumeration oracle.
  EVENT_NOT_PUBLISHED: 404,
  TIER_ARCHIVED: 404,
  // An invite-only tier is never rendered on a public surface, so a caller naming one got the
  // id out of band. 404 for the same reason `EVENT_NOT_PUBLISHED` is: "that ticket type is
  // issued by invitation only" confirms which cuids are live crew tiers, and there is nothing a
  // buyer can do with the answer anyway.
  TIER_INVITE_ONLY: 404,
  EVENT_ENDED: 409,
  // A published, future event whose registration deadline has passed. 409, not 404: the event
  // page is live and the visitor is looking at it, so pretending the event does not exist would
  // contradict the page they arrived from.
  REGISTRATION_CLOSED: 409,
  SALES_NOT_STARTED: 409,
  SALES_ENDED: 409,
  BELOW_MIN_PER_ORDER: 409,
  ABOVE_MAX_PER_ORDER: 409,
  SOLD_OUT: 409,
  DUPLICATE_ORDER: 409,
  // The event sells on the direct-UPI rail but its organizer has set no collection VPA.
  // The request is well formed and the cart is fine; the configuration on the other side is
  // missing, so this is a 409 like every other "not right now" refusal above, not a 400.
  UPI_NOT_CONFIGURED: 409,
  ORDER_WRITE_FAILED: 500,
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(ip, HOLD_RATE_LIMIT, HOLD_RATE_WINDOW_MS))) {
    return apiError("Too many checkout attempts. Wait a minute and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutHoldSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  // Marketing consent is recorded independent of whether the cart itself can be honoured — a
  // sold-out tier does not un-say what the buyer just told us about future events. `optIn` is
  // exactly `input.marketingOptIn` (default false), never inferred from anything else on the
  // cart. `recordMarketingConsent()` never throws — it reports `{ ok: false }` on its own
  // failures — so this cannot turn a marketing-consent write into a failed checkout.
  await recordMarketingConsent({
    email: input.buyer.email,
    phone: input.buyer.phone ?? null,
    optIn: input.marketingOptIn,
  });

  const result = await createPendingOrder({
    eventId: input.eventId,
    buyer: input.buyer,
    items: input.items,
    form: input.form,
    attendees: input.attendees,
    promoCode: input.promoCode,
    ipAddress: ip === "unknown" ? null : ip,
    userAgent: req.headers.get("user-agent"),
  });

  if (!result.ok) {
    const status = STATUS_BY_REASON[result.reason] ?? 400;
    // A refusal that carries the numbers is the difference between "sold out" and a buyer
    // reloading the page to find out how many are left. `availability` is attached to every
    // inventory refusal by `takeHold()`, and `issues` to every form rejection.
    return failure(result.message, status, {
      reason: result.reason,
      availability: result.availability,
      issues: result.issues,
    });
  }

  // A ₹0 order never touches either rail; the client confirms it directly. Every downstream
  // path treats free and paid identically from here on.
  //
  // Which branch runs is decided by `paymentModeSnapshot` — the rail this order was actually
  // placed on — never by re-reading `Event.paymentMode`, which can move under a live event
  // between the order being created a moment ago and this request. A GATEWAY order must never
  // touch Razorpay-attachment logic on a UPI order or vice versa: `attachRazorpayOrder()` would
  // happily attach a gateway order to a UPI-rail order (it only checks `Order.status`), which
  // would silently route an organizer's takings through a merchant account they were never
  // onboarded to — exactly what `createPendingOrder()`'s own `UPI_NOT_CONFIGURED` guard exists
  // to prevent one step upstream of here.
  let razorpay: HoldDto["razorpay"] = null;
  let upi: HoldDto["upi"] = null;
  if (result.requiresPayment) {
    if (result.order.paymentModeSnapshot === "GATEWAY") {
      const attached = await attachRazorpayOrder(result.order.id);
      if (!attached.ok) {
        // The seats are held and the order is written; only the gateway handshake failed. Report
        // it rather than unwinding — the hold expires on its own, and a buyer who retries gets
        // the same gateway order back because `attachRazorpayOrder` is idempotent on
        // `Order.razorpayOrderId`.
        const status = attached.reason === "NOT_CONFIGURED" ? 503 : 502;
        return apiError(attached.message, status);
      }
      razorpay = {
        orderId: attached.razorpayOrderId,
        amountPaise: attached.amountPaise,
        keyId: attached.keyId,
      };
    } else {
      const instruction = await getUpiPaymentInstruction(result.order.id);
      if (!instruction.ok) {
        // Same posture as the gateway branch: the order is written and the seats are held, only
        // the payment instruction could not be built. `VPA_MISSING` is a 409 like
        // `UPI_NOT_CONFIGURED` above — the organizer's own setting is the thing to fix, not a
        // retry. Reaching it here at all means the org's VPA was cleared or corrupted in the
        // instant between `createPendingOrder()`'s own check and this call.
        const status = instruction.reason === "VPA_MISSING" ? 409 : 502;
        return apiError(instruction.message, status);
      }
      upi = {
        intentUri: instruction.instruction.intentUri,
        vpa: instruction.instruction.vpa,
        payeeName: instruction.instruction.payeeName,
        amountPaise: instruction.instruction.amountPaise,
        reference: instruction.instruction.reference,
      };
    }
  }

  return apiOk<HoldDto>(
    {
      orderId: result.order.id,
      reference: result.order.reference,
      expiresAt: result.hold.expiresAt.toISOString(),
      money: result.order.money,
      ticketCount: result.order.ticketCount,
      requiresPayment: result.requiresPayment,
      promo: result.promo
        ? { code: result.promo.code, discountPaise: result.promo.discountPaise }
        : null,
      razorpay,
      upi,
    },
    201
  );
});

/**
 * `apiError` carries only a message, which is right for most routes and not enough for this
 * one: a sold-out response has to say what is left, and a form rejection has to say which field.
 * The envelope stays the `ApiResponse` discriminated union — this only adds fields alongside it.
 */
function failure(
  error: string,
  status: number,
  extra: { reason: string; availability?: TierAvailability[]; issues?: unknown[] }
): Response {
  return Response.json(
    {
      success: false,
      error,
      reason: extra.reason,
      ...(extra.availability ? { availability: extra.availability } : {}),
      ...(extra.issues ? { issues: extra.issues } : {}),
    },
    { status }
  );
}
