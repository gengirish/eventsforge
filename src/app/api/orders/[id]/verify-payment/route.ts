import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { verifyUpiPayment, type MarkOrderPaidFailureReason } from "@/lib/checkout";
import { prisma } from "@/lib/prisma";
import { rateLimitAsync } from "@/lib/rate-limit";
import { firstIssueMessage, orderNoteSchema } from "@/lib/validations";
import type { OrderVerifyDto } from "@/app/api/_dto";

/**
 * POST /api/orders/[id]/verify-payment — an organizer confirms a claimed UPI payment actually
 * arrived. MANAGER+, org-scoped. CLAUDE.md, "Direct UPI collection" / `verifyUpiPayment()` in
 * `src/lib/checkout.ts`.
 *
 * This is the **only** path from a claim to a ticket (`claimUpiPayment()` mints nothing). It
 * delegates entirely to `verifyUpiPayment()`, which is `markOrderPaidManually()` under a
 * different name — the same conditional claim, the same single bulk mint, the same
 * `consumeHold()` last, and the same best-effort delivery every other rail uses. Nothing here
 * re-derives any of that.
 *
 * MANAGER rather than OWNER: this confirms money that already moved outside the platform, it
 * does not move any of the platform's own money (contrast `POST /api/refunds`, OWNER-only).
 * Gating routine order review behind OWNER would put it out of reach of the person actually
 * working the verification queue.
 */

type Ctx = { params: Promise<{ id: string }> };

/**
 * Keyed on the **order**, not the caller — the same reasoning `POST /api/orders/[id]/resend`
 * documents: the thing worth bounding is one order being hammered (a mis-clicking admin, or two
 * admins racing the same row), not one admin's overall throughput working through a queue of
 * *different* orders. `verifyUpiPayment()` is idempotent regardless (a second call reports
 * `alreadyPaid: true`), so this is defence in depth rather than the only thing standing between
 * a double-click and a double mint.
 */
const VERIFY_LIMIT = 5;
const VERIFY_WINDOW_MS = 5 * 60_000;

/**
 * Failure → status, exhaustive over `MarkOrderPaidFailureReason` — the same union
 * `checkout/confirm/route.ts` maps, reused here because `verifyUpiPayment()` returns the very
 * same `MarkOrderPaidResult`. Two of its members are reachable through this path with the
 * message doing the explaining rather than the reason (`verifyUpiPayment()`'s own doc block):
 * "not a UPI order" and "nothing claimed yet" both surface as `ORDER_NOT_PAYABLE`.
 */
const FAILURE_STATUS: Record<MarkOrderPaidFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PAYABLE: 409,
  PAYMENT_ID_REQUIRED: 400,
  FREE_REASON_ON_PAID_ORDER: 400,
  AMOUNT_MISMATCH: 409,
  NO_HOLD: 409,
  HOLD_EXPIRED: 409,
  HOLD_EMPTY: 409,
  HOLD_RELEASED: 409,
  HOLD_NOT_FOUND: 409,
  NO_ORDER_ITEMS: 409,
  INVENTORY_MISMATCH: 409,
  WRITE_FAILED: 500,
};

export const POST = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const allowed = await rateLimitAsync(`verify-payment:${id}`, VERIFY_LIMIT, VERIFY_WINDOW_MS);
    if (!allowed) {
      return apiError(
        "This order has been reviewed a few times just now. Wait a few minutes before trying again.",
        429
      );
    }

    // An empty or absent body is the common case — "just approve it" needs no note. `.catch`
    // covers both a genuinely empty request and a body that fails to parse as JSON at all.
    const raw = await req.json().catch(() => null);
    const parsed = orderNoteSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }

    const result = await verifyUpiPayment({
      orderId: id,
      adminId: session.adminId,
      note: parsed.data.note ?? null,
      // Pass it. This turns a cross-tenant order id into ORDER_NOT_FOUND inside
      // verifyUpiPayment() rather than relying on this route to have scoped the read itself.
      orgId: session.orgId,
    });

    if (!result.ok) {
      const status = FAILURE_STATUS[result.reason] ?? 400;
      return apiError(result.message, status);
    }

    // `MarkOrderPaidResult` does not carry `verifiedAt` — it is a durable column
    // (`Order.verifiedAt`), not something the mint path threads back through its return value,
    // and it can legitimately differ from "now" on this request: `result.alreadyPaid === true`
    // means a concurrent verifier's claim won, and their timestamp is the real one. A scoped
    // re-read reports the actual column rather than this request's own clock.
    const order = await prisma.order.findFirst({
      where: { id: result.orderId, orgId: session.orgId },
      select: { verifiedAt: true },
    });

    return apiOk<OrderVerifyDto>({
      orderId: result.orderId,
      status: "PAID",
      ticketCount: result.ticketCount,
      verifiedAt: (order?.verifiedAt ?? new Date()).toISOString(),
      // Exactly what fulfillOrder() reported it sent to, never re-derived. `delivery` is only
      // present when this call did the mint+deliver work; a concurrent winner's delivery result
      // is not returned to the loser, so `alreadyPaid: true` reports an empty list rather than
      // guessing who received a mail this request never sent.
      recipients: result.delivery?.recipients ?? [],
    });
  }
);
