import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { submitBuyerVpa } from "@/lib/refunds";
import { buyerVpaSubmitSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/refund-claim — the buyer says where their refund should go.
 *
 * **Why this is not `/api/refunds/vpa`.** `src/middleware.ts` protects `/api/refunds(.*)`, so a
 * buyer-facing route under that prefix would demand a Clerk session that attendees do not have.
 * The fix is a path outside the prefix, *not* a negative lookahead carved into the matcher: that
 * file's own header records why path patterns are kept coarse — an exception regex that drifts
 * from real routing silently unguards a route, and the dangerous direction of that mistake here
 * would be making an organizer's refund endpoint public. A separate top-level segment cannot fail
 * that way.
 *
 * Public and authorized by the claim token alone, the same bearer-credential posture as
 * `/t/[token]` and `POST /api/transfers/claim`. The token travels in the **body**, not the path,
 * so it stays out of access logs and `Referer` headers — this one decides where a payment lands,
 * which is a step above admission.
 *
 * Writes a destination and nothing else. It cannot settle a refund, move a counter or touch a
 * ticket: `submitBuyerVpa()` is one conditional UPDATE of two columns. Whoever holds this link can
 * name an address; only a human sending money can act on it.
 */

// Tighter than the transfer-claim limit, and for the same reason squared: this is the endpoint
// worth brute-forcing, because a guessed token redirects money rather than admitting one person.
const SUBMIT_LIMIT = 8;
const SUBMIT_WINDOW_MS = 10 * 60_000;

const FAILURE_STATUS = {
  NOT_FOUND: 404,
  EXPIRED: 410,
  ALREADY_SUBMITTED: 409,
  INVALID_VPA: 400,
} as const;

export type BuyerVpaSubmitDto = {
  buyerVpa: string;
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const raw = await req.json().catch(() => null);
  const parsed = buyerVpaSubmitSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const allowed = await rateLimitAsync(
    `refund-vpa:${getClientIp(req)}`,
    SUBMIT_LIMIT,
    SUBMIT_WINDOW_MS
  );
  if (!allowed) return apiError("Too many attempts. Try again in a few minutes.", 429);

  const result = await submitBuyerVpa({
    claimToken: parsed.data.claimToken,
    vpa: parsed.data.vpa,
  });

  if (!result.ok) {
    return apiError(result.message, FAILURE_STATUS[result.reason]);
  }

  return apiOk<BuyerVpaSubmitDto>({ buyerVpa: result.buyerVpa });
});
