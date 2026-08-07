import type { NextRequest } from "next/server";
import { Prisma, type RefundStatus } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getOrderRefundSummary,
  voidAndQueueRefund,
  type RefundTicketSkip,
  type VoidAndQueueFailureReason,
} from "@/lib/refunds";
import { firstIssueMessage, refundCreateSchema, refundListQuerySchema } from "@/lib/validations";
import {
  toOrderRefundSummaryDto,
  toRefundCreateDto,
  toRefundListDto,
  type OrderRefundSummaryDto,
  type RefundCreateDto,
  type RefundListDto,
  type RefundTicketSkipDto,
} from "@/app/api/_dto";

/**
 * POST /api/refunds — void tickets and/or return money. OWNER only.
 * GET  /api/refunds — org-scoped read: `?orderId=` returns that order's refund summary (fee
 *                      actually retained, via `getOrderRefundSummary()`); with no `orderId` it
 *                      is a plain paginated list of the org's `Refund` rows.
 *
 * PLAN-REFUNDS-SCANNER.md §R4. Refunds are the OWNER-only surface CLAUDE.md already names —
 * both verbs require it, not just the write.
 *
 * This route does the four things a handler is allowed to do and nothing else: parse,
 * authorize, delegate to `src/lib/refunds.ts` (which owns the transaction — void, bump
 * `Order.refundedPaise`, insert the `PENDING` `Refund` row, all under one order lock), and
 * shape the response. It never calls Razorpay — that is `processRefund()`, reached only from
 * the retry route and the drain cron.
 */

// ─────────────────────────────────────────────────────────────────────────────
// requestKey — derived from the request, never randomised. See `refundIdempotencyKeySchema`'s
// doc comment and `voidAndQueueRefund()`'s: a randomised key would make a retried POST (the
// exact case this key exists to protect) queue a second refund instead of returning the first.
// ─────────────────────────────────────────────────────────────────────────────

type DeriveKeyResult = { ok: true; key: string } | { ok: false; message: string };

function deriveRequestKey(input: {
  orderId: string;
  ticketIds?: string[];
  idempotencyKey?: string;
}): DeriveKeyResult {
  if (input.ticketIds === undefined) {
    // "Refund everything voidable." The set of tickets this actually claims is not known until
    // `voidAndQueueRefund()` runs under the order lock, but the *request* — "refund this whole
    // order" — is the same request every time, so the key can be derived from just that.
    return { ok: true, key: `refund:${input.orderId}:full` };
  }
  if (input.ticketIds.length === 0) {
    if (!input.idempotencyKey) {
      return { ok: false, message: "A goodwill refund needs an idempotency key" };
    }
    return { ok: true, key: `goodwill:${input.orderId}:${input.idempotencyKey}` };
  }
  // Sorted and deduplicated so the same set of tickets, submitted in any order or repeated in
  // the array, always derives the identical key.
  const sorted = [...new Set(input.ticketIds)].sort();
  return { ok: true, key: `refund:${input.orderId}:${sorted.join(",")}` };
}

// ─────────────────────────────────────────────────────────────────────────────
// Failure shaping
// ─────────────────────────────────────────────────────────────────────────────

const FAILURE_STATUS: Record<VoidAndQueueFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_REFUNDABLE: 409,
  NOTHING_REMAINING: 409,
  NO_ELIGIBLE_TICKETS: 409,
  AMOUNT_REQUIRED: 400,
  AMOUNT_NOT_ALLOWED: 400,
  AMOUNT_INVALID: 400,
  AMOUNT_EXCEEDS_REMAINING: 400,
  TOO_MANY_TICKETS: 400,
  REQUEST_KEY_REQUIRED: 400,
  ORDER_CHANGED: 409,
  NOTHING_VOIDED: 409,
  // 409, and the client is expected to re-submit with `acknowledgeOfflineRefund` once the
  // organizer has read the warning. Not a 400 — the request was well formed; the *order* is in a
  // state that makes a gateway refund impossible.
  GATEWAY_UNREFUNDABLE: 409,
};

/** Type-only — compiles away, so exporting it from a route file is safe (Next only inspects
 * the runtime exports, and a `type` leaves none). `ef-ui` can import it for the error body's
 * shape without pulling in a runtime dependency. */
export type RefundErrorDto = {
  success: false;
  error: string;
  reason: VoidAndQueueFailureReason;
  /** Present only when non-empty — the per-ticket reasons behind a refusal, e.g.
   * `NO_ELIGIBLE_TICKETS` naming exactly which ticket was already refunded or scanned. */
  skipped?: RefundTicketSkipDto[];
};

function toSkipDto(skip: RefundTicketSkip): RefundTicketSkipDto {
  return {
    ticketId: skip.ticketId,
    reason: skip.reason,
    checkedInAt: skip.checkedInAt ? skip.checkedInAt.toISOString() : null,
    code: skip.code,
    attendeeName: skip.attendeeName,
  };
}

function refundFailure(
  reason: VoidAndQueueFailureReason,
  message: string,
  skipped?: RefundTicketSkip[]
): Response {
  const body: RefundErrorDto = {
    success: false,
    error: message,
    reason,
    ...(skipped && skipped.length > 0 ? { skipped: skipped.map(toSkipDto) } : {}),
  };
  return Response.json(body, { status: FAILURE_STATUS[reason] });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST
// ─────────────────────────────────────────────────────────────────────────────

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const raw = await req.json().catch(() => null);
  const parsed = refundCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  const derived = deriveRequestKey(input);
  if (!derived.ok) {
    return apiError(derived.message, 400);
  }

  // `orgId` from the session, never the body — the same rule as every other route. Ticket ids
  // are passed straight through: `voidAndQueueRefund()` re-checks every one of them against
  // this exact order (WRONG_ORDER in `skipped`) rather than trusting the list.
  const result = await voidAndQueueRefund({
    orgId: session.orgId,
    orderId: input.orderId,
    ticketIds: input.ticketIds,
    amountPaise: input.amountPaise,
    requestKey: derived.key,
    reason: input.reason ?? null,
    initiatedByAdminId: session.adminId,
    acknowledgeOfflineRefund: input.acknowledgeOfflineRefund ?? false,
  });

  if (!result.ok) {
    return refundFailure(result.reason, result.message, result.skipped);
  }

  return apiOk<RefundCreateDto>(
    toRefundCreateDto(result),
    result.alreadyQueued ? 200 : 201
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// GET
// ─────────────────────────────────────────────────────────────────────────────

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const parsed = refundListQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams)
  );
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { orderId, status, limit, offset } = parsed.data;

  if (orderId) {
    // "Fee retained" is computed here, not recomputed — see `getOrderRefundSummary()`'s doc
    // comment on why there is no column for it.
    const summary = await getOrderRefundSummary(orderId, session.orgId);
    if (!summary) return apiError("Order not found", 404);
    return apiOk<OrderRefundSummaryDto>(toOrderRefundSummaryDto(summary));
  }

  const where: Prisma.RefundWhereInput = {
    orgId: session.orgId,
    ...(status ? { status: status as RefundStatus } : {}),
  };

  const [refunds, total] = await Promise.all([
    prisma.refund.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: REFUND_LIST_SELECT,
    }),
    prisma.refund.count({ where }),
  ]);

  return apiOk<RefundListDto>(toRefundListDto(refunds, total, limit, offset));
});

/** Mirrors `src/lib/refunds.ts`'s internal `REFUND_SELECT` — kept local because that constant
 * is not exported (this module reads directly for a plain list, same as every other org-scoped
 * `GET` in `src/app/api`; the write path stays exclusively in `refunds.ts`). */
const REFUND_LIST_SELECT = {
  id: true,
  orgId: true,
  orderId: true,
  amountPaise: true,
  feePortionPaise: true,
  ticketIds: true,
  status: true,
  requestKey: true,
  razorpayRefundId: true,
  reason: true,
  createdAt: true,
} satisfies Prisma.RefundSelect;
