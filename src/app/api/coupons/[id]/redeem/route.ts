import type { NextRequest } from "next/server";
import { apiError, apiOk, requireScannerAccess, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, mealCouponRedeemSchema } from "@/lib/validations";
import { redeemMealCoupon, verifyMealCouponQr } from "@/lib/meal-coupons";
import type { MealCouponRedeemDto, MealCouponRedeemForbiddenReason } from "@/app/api/_dto";

/**
 * POST /api/coupons/[id]/redeem — the food-stall counter. Mirrors
 * `POST /api/tickets/[id]/checkin` field for field, including `requireScannerAccess()`: parse
 * first (authorization needs `eventId` out of the body), authorize second, then resolve the
 * coupon exactly the way the checkin route resolves a ticket — QR re-verified server-side via
 * `verifyMealCouponQr()`, manual code looked up by its own unique column. The URL `[id]` alone
 * is never trusted as authorization for a redemption.
 *
 * **The whole guarded write is delegated.** `redeemMealCoupon()` in `src/lib/meal-coupons.ts`
 * already does the read, the event/ticket-status checks and the conditional-`UPDATE` latch in
 * one place, including a rich "when and by whom" on a refusal — this handler's only remaining
 * job is resolving which coupon a request means (a QR payload or a typed code) and finding the
 * `orgId` to scope the call with, since a PIN-only counter has no `Admin` row and therefore no
 * session to read one from. That `orgId` comes from the event itself: `requireScannerAccess()`
 * has already established this identity may act on `eventId`, and an `Event` belongs to exactly
 * one organization.
 */

type Ctx = { params: Promise<{ id: string }> };

function forbidden(message: string, reason: MealCouponRedeemForbiddenReason): Response {
  return Response.json({ success: false, error: message, reason }, { status: 403 });
}

const REFUSAL_MESSAGE: Record<MealCouponRedeemForbiddenReason, string> = {
  BAD_SIGNATURE: "This code is not valid",
  WRONG_EVENT: "This coupon is for a different event",
  // The ticket this coupon hangs off was refunded or voided — reported as REFUNDED, the exact
  // label `POST /api/tickets/[id]/checkin` already uses for that condition. Never
  // "TICKET_NOT_VALID": the scanner PWA's shared rejection copy only knows these three words.
  REFUNDED: "The ticket this meal belongs to was refunded or cancelled",
};

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = mealCouponRedeemSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { eventId, qr, code } = parsed.data;

  // Authorize, second — see the file header on why parse comes first here (mirrors
  // POST /api/tickets/[id]/checkin exactly).
  const identity = await requireScannerAccess(eventId);

  let couponId: string;
  if (qr) {
    const verified = verifyMealCouponQr(qr);
    if (!verified.ok) {
      return forbidden(REFUSAL_MESSAGE.BAD_SIGNATURE, "BAD_SIGNATURE");
    }
    // The URL id is whatever the scanner displayed after its own local check; the id decoded by
    // the server's re-verification is the one actually trusted — a mismatch means the URL was
    // tampered with independently of the QR payload.
    if (verified.couponId !== id) {
      return forbidden(REFUSAL_MESSAGE.BAD_SIGNATURE, "BAD_SIGNATURE");
    }
    couponId = verified.couponId;
  } else {
    // Manual code entry has no signature to re-verify — the counter staff typed it, which is
    // the trust boundary for that fallback, same as the checkin route's manual path. `code` is
    // its own unique column (`MealCoupon.code`), so this is a direct lookup, not a scan.
    const found = await prisma.mealCoupon.findUnique({
      where: { code: code as string },
      select: { id: true },
    });
    if (!found) {
      return forbidden(REFUSAL_MESSAGE.BAD_SIGNATURE, "BAD_SIGNATURE");
    }
    couponId = found.id;
  }

  // `requireScannerAccess(eventId)` already proved this identity may act on this event; the
  // event's own org is the tenant scope `redeemMealCoupon()` needs, whether the caller has a
  // Clerk session or only a PIN token.
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { orgId: true } });
  if (!event) {
    return forbidden(REFUSAL_MESSAGE.BAD_SIGNATURE, "BAD_SIGNATURE");
  }

  const adminId = identity.kind === "admin" ? identity.adminId : null;
  // Mirrors `Ticket.checkInSource` exactly: "admin" for a Clerk scanner, "pin:<label>" for a
  // door-PIN device with no Admin row of its own.
  const source = identity.kind === "admin" ? "admin" : `pin:${identity.label}`;

  const result = await redeemMealCoupon({
    orgId: event.orgId,
    couponId,
    eventId,
    adminId,
    source,
  });

  if (!result.ok) {
    if (result.reason === "ALREADY_REDEEMED") {
      return conflict(result);
    }
    if (result.reason === "WRONG_EVENT") {
      return forbidden(REFUSAL_MESSAGE.WRONG_EVENT, "WRONG_EVENT");
    }
    if (result.reason === "TICKET_NOT_VALID") {
      return forbidden(REFUSAL_MESSAGE.REFUNDED, "REFUNDED");
    }
    // NOT_FOUND
    return forbidden(REFUSAL_MESSAGE.BAD_SIGNATURE, "BAD_SIGNATURE");
  }

  return apiOk<MealCouponRedeemDto>({
    code: result.coupon.code,
    ticketId: result.coupon.ticketId,
    attendeeName: result.coupon.attendeeName,
    tierName: result.coupon.tierName,
    redeemedAt: result.redeemedAt.toISOString(),
  });
});

/** 409 MUST say when and by whom — `redeemMealCoupon()` already carries both on this branch. */
function conflict(
  result: Extract<
    Awaited<ReturnType<typeof redeemMealCoupon>>,
    { ok: false; reason: "ALREADY_REDEEMED" }
  >
): Response {
  return Response.json(
    {
      success: false,
      error: "Already collected",
      alreadyRedeemedAt: result.redeemedAt.toISOString(),
      by: result.by,
    },
    { status: 409 }
  );
}
