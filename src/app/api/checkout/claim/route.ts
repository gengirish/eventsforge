import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { claimUpiPayment, type ClaimUpiFailureReason } from "@/lib/checkout";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { checkoutClaimSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/claim — the buyer reports the 12-digit UTR after paying an organizer's
 * UPI VPA directly. CLAUDE.md, "Auth boundaries" / the `claimUpiPayment()` doc block in
 * `src/lib/checkout.ts`.
 *
 * Public and unauthenticated, like `/api/checkout/hold` — a buyer has no account. Unlike
 * `/hold`, this mutates no inventory and mints nothing: `claimUpiPayment()` writes two columns
 * on a PENDING order and puts it in front of a human. `rateLimitAsync()` still guards it,
 * because it is a public POST that writes to the database and the natural attack — guessing at
 * other people's UTRs to jam a verification queue — costs nothing to attempt otherwise.
 *
 * This handler parses, rate-limits, delegates to `claimUpiPayment()`, and shapes the response.
 * There is no `prisma` import here on purpose, matching `/hold` — if this file ever needs one,
 * the logic has landed in the wrong place.
 */

export const dynamic = "force-dynamic";

/** Per IP, per minute. Generous relative to `/hold`: this reserves nothing, so the natural
 * "I mistyped, let me retry" case should not be throttled the way a seat-holding endpoint is. */
const CLAIM_RATE_LIMIT = 10;
const CLAIM_RATE_WINDOW_MS = 60_000;

type UpiClaimDto = {
  orderId: string;
  reference: string;
  utr: string;
  claimedAt: string;
  /** True when this exact UTR was already on the order — a resubmit, not a second claim. */
  alreadyClaimed: boolean;
};

/**
 * Failure → status, exhaustive over `ClaimUpiFailureReason` as a `Record<>` so a reason added to
 * `src/lib/checkout.ts` without a status here is a type error, not a silent 400.
 *
 * `UTR_ALREADY_USED` and `ALREADY_CLAIMED` are both 409 and mean opposite things to the person
 * typing — "someone else already used that reference" versus "you already gave us a different
 * one" — which is exactly why the `reason` travels in the body, not just the status.
 */
const STATUS_BY_REASON: Record<ClaimUpiFailureReason, number> = {
  INVALID_UTR: 400,
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PENDING: 409,
  NOT_UPI_ORDER: 409,
  FREE_ORDER: 409,
  ALREADY_CLAIMED: 409,
  UTR_ALREADY_USED: 409,
  WRITE_FAILED: 500,
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(ip, CLAIM_RATE_LIMIT, CLAIM_RATE_WINDOW_MS))) {
    return apiError("Too many attempts. Wait a minute and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutClaimSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const result = await claimUpiPayment({
    orderId: parsed.data.orderId,
    utr: parsed.data.utr,
  });

  if (!result.ok) {
    const status = STATUS_BY_REASON[result.reason] ?? 400;
    return failure(result.message, status, result.reason);
  }

  return apiOk<UpiClaimDto>({
    orderId: result.orderId,
    reference: result.reference,
    utr: result.utr,
    claimedAt: result.claimedAt.toISOString(),
    alreadyClaimed: result.alreadyClaimed,
  });
});

/**
 * `apiError` carries only a message. This route's failures are ones a buyer has to act on
 * differently depending on which they got, so `reason` rides alongside it — the same precedent
 * `hold/route.ts`'s local `failure()` sets, for the same reason.
 */
function failure(error: string, status: number, reason: ClaimUpiFailureReason): Response {
  return Response.json({ success: false, error, reason }, { status });
}
