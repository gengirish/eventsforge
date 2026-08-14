import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { resendOrderDelivery, type ResendFailureReason } from "@/lib/checkout";
import { rateLimitAsync } from "@/lib/rate-limit";
import type { OrderResendDto } from "@/app/api/_dto";

/**
 * POST /api/orders/[id]/resend — re-send a paid order's ticket email. MANAGER+.
 *
 * The organizer-facing half of PRODUCTION-HARDENING §1.2: `fulfillOrder()` has always been safe
 * to re-run, but nothing exposed it, so a ticket that failed to send stayed unsent until a human
 * queried the database.
 *
 * MANAGER rather than OWNER on purpose. Refunds are OWNER-only because they move money; this
 * mints nothing, moves no money and touches no counter — it re-sends an email for tickets that
 * already exist. Gating it behind OWNER would put the routine fix ("it went to spam") out of
 * reach of the person actually working the inbox.
 *
 * The handler does the four permitted things and nothing else: authorize, rate limit, delegate
 * to `resendOrderDelivery()` in `src/lib/checkout.ts`, shape the response.
 */

type Ctx = { params: Promise<{ id: string }> };

/**
 * Keyed on the **order**, not the caller.
 *
 * The thing worth preventing here is one attendee's inbox being filled, and that is a property
 * of the order — three admins hammering one order is the same harm as one admin doing it, while
 * an organizer legitimately working through a backlog of failed deliveries touches a different
 * order each time and must not be throttled for it. Rate limiting per IP would get both
 * backwards.
 *
 * Three per five minutes: enough for "try again, it didn't arrive", far short of a mail-bomb.
 */
const RESEND_LIMIT = 3;
const RESEND_WINDOW_MS = 5 * 60_000;

const FAILURE_STATUS: Record<ResendFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PAID: 409,
  NO_TICKETS: 409,
  // 502, not 500: the order and its tickets are fine and the request was valid — an upstream
  // sender refused. `withApiErrors` would turn a throw into a generic 500 and lose that.
  DELIVERY_FAILED: 502,
};

export const POST = withApiErrors(
  async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const allowed = await rateLimitAsync(`resend:${id}`, RESEND_LIMIT, RESEND_WINDOW_MS);
    if (!allowed) {
      return apiError(
        "This ticket has been re-sent a few times just now. Wait a few minutes before trying again.",
        429
      );
    }
    const result = await resendOrderDelivery({ orderId: id, orgId: session.orgId });

    if (!result.ok) {
      return apiError(result.message, FAILURE_STATUS[result.reason]);
    }

    return apiOk<OrderResendDto>({
      toEmails: result.toEmails,
      resentAt: result.resentAt.toISOString(),
    });
  }
);
