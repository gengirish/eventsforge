import type { NextRequest } from "next/server";
import { apiError, apiOk, exchangeScannerPin, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { firstIssueMessage, scannerPinExchangeSchema } from "@/lib/validations";

/**
 * POST /api/scan/[eventId]/auth — trade a door PIN for a stateless, event-scoped scanner
 * token. Public and self-verifying (src/middleware.ts) — a venue volunteer has no Clerk
 * account, so this route *is* the authentication step for the PIN branch of
 * `requireScannerAccess()` (PLAN-REFUNDS-SCANNER.md §S1/§S2).
 *
 * `rateLimitAsync()` is mandatory, not optional. A 4-8 digit PIN is at most 10^8 guesses, and
 * this is the only thing standing between that and a brute force — bounded per IP *and* per
 * event via `getClientIp()` (prefers the unspoofable `x-vercel-forwarded-for`, see its doc
 * comment): the per-event bucket stops an attacker spraying guesses across many source IPs at
 * one event, and the per-IP bucket stops a single source hammering many events at once. A
 * shared venue IP (many devices behind one gate NAT) is still bounded by the per-event bucket
 * alone, so legitimate concurrent PIN entry at one door is not starved by the per-IP limit.
 */

type Ctx = { params: Promise<{ eventId: string }> };

/**
 * `eventTitle` (2026-12-09, docs/scanner/PROPOSAL-progress.md §B) lets the scanner's top bar name
 * the event. It is returned only on a correct PIN, so it tells an unauthenticated caller nothing.
 */
export type ScannerAuthDto = { token: string; expiresAt: string; eventTitle: string };

const IP_RATE_LIMIT = 10;
const IP_RATE_WINDOW_MS = 60_000;
const EVENT_RATE_LIMIT = 20;
const EVENT_RATE_WINDOW_MS = 60_000;

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const { eventId } = await ctx.params;
  const ip = getClientIp(req);

  if (!(await rateLimitAsync(`scan-auth:ip:${ip}`, IP_RATE_LIMIT, IP_RATE_WINDOW_MS))) {
    return apiError("Too many attempts. Wait a moment and try again.", 429);
  }
  if (
    !(await rateLimitAsync(
      `scan-auth:event:${eventId}`,
      EVENT_RATE_LIMIT,
      EVENT_RATE_WINDOW_MS
    ))
  ) {
    return apiError("Too many attempts for this event. Wait a moment and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = scannerPinExchangeSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const result = await exchangeScannerPin(eventId, parsed.data.pin, parsed.data.label);
  if (!result.ok) {
    // One message for every failure reason — event not found, no PIN ever set, wrong PIN, or
    // signing unconfigured. Distinguishing them for an unauthenticated caller would be an
    // oracle for "does this event id exist" and "has this organizer set a PIN yet".
    return apiError("Incorrect PIN", 401);
  }

  return apiOk<ScannerAuthDto>({
    token: result.token,
    expiresAt: result.expiresAt,
    eventTitle: result.eventTitle,
  });
});
