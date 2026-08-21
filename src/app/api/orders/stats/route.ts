import type { NextRequest } from "next/server";
import type { OrderStatus, Prisma } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, orderStatsQuerySchema } from "@/lib/validations";
import type { OrderStatsDto } from "@/app/api/_dto";

/**
 * GET /api/orders/stats — MANAGER+. The manual stand-in for `reconcile-orders`, which has a
 * handler but nothing scheduling it: `vercel.json` is `{ "crons": [] }` (CLAUDE.md, "Crons are
 * switched off"). Every number here is computed
 * with Postgres `groupBy`/`count`/`aggregate` — never by fetching rows and counting them in
 * application code, the same discipline CLAUDE.md's "Order search" section requires of the
 * dashboard's filtered list.
 *
 * `orgId` always comes from the session, never from a query param — every query below carries
 * an explicit `where: { orgId: session.orgId }`.
 */

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("MANAGER");

  const parsed = orderStatsQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { eventId, from, to } = parsed.data;

  const where: Prisma.OrderWhereInput = {
    orgId: session.orgId,
    ...(eventId ? { eventId } : {}),
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: new Date(from) } : {}),
            ...(to ? { lte: new Date(to) } : {}),
          },
        }
      : {}),
  };

  // One round trip for every status bucket's count and money totals.
  const rows = await prisma.order.groupBy({
    by: ["status"],
    where,
    _count: { _all: true },
    _sum: { totalPaise: true, refundedPaise: true },
  });

  const bucket = (status: OrderStatus) => rows.find((r) => r.status === status);
  const countOf = (status: OrderStatus) => bucket(status)?._count._all ?? 0;

  const leads = countOf("PENDING");
  // "Paid" = an order that successfully took money, whether or not some of it was later
  // returned. A fully REFUNDED order did pay once, but it is not counted here — it belongs to
  // `refunded` alone, matching what a dashboard tile labelled "Paid" should mean today.
  const paid = countOf("PAID") + countOf("PARTIALLY_REFUNDED");
  const refunded = countOf("REFUNDED") + countOf("PARTIALLY_REFUNDED");

  // Net money currently retained: gross taken, minus whatever has been given back, across every
  // status that ever took a payment.
  const revenuePaise = (["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] as const).reduce((sum, status) => {
    const b = bucket(status);
    return sum + (b?._sum.totalPaise ?? 0) - (b?._sum.refundedPaise ?? 0);
  }, 0);

  const conversionBps = leads + paid > 0 ? Math.round((paid / (leads + paid)) * 10_000) : 0;

  // The verification queue's own access path — `@@index([orgId, status, paymentClaimedAt])`,
  // CLAUDE.md's note on exactly this screen.
  const upiAwaitingVerification = await prisma.order.count({
    where: { ...where, status: "PENDING", paymentClaimedAt: { not: null } },
  });

  // Structurally should be unreachable (minting shares a transaction with the PAID flip), which
  // is exactly why it is counted rather than assumed away — CLAUDE.md's account of the
  // 2026-08-18 incident that this number would have surfaced by hand.
  const stuckPaidNoTicket = await prisma.order.count({
    where: { ...where, status: "PAID", tickets: { none: {} } },
  });

  return apiOk<OrderStatsDto>({
    leads,
    paid,
    refunded,
    revenuePaise,
    conversionBps,
    upiAwaitingVerification,
    stuckPaidNoTicket,
  });
});
