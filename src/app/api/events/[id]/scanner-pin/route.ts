import type { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  requireRole,
  setEventScannerPin,
  withApiErrors,
} from "@/lib/auth";
import { firstIssueMessage, scannerPinSetSchema } from "@/lib/validations";

/**
 * PUT /api/events/[id]/scanner-pin — set or clear the door PIN. MANAGER+.
 *
 * Split out of `PATCH /api/events/[id]` deliberately (PLAN-REFUNDS-SCANNER.md §S0/§S1):
 * migration 0003 replaced the plaintext `Event.scannerPin` column with `scannerPinHash`, and a
 * PIN has to be hashed before it is ever written — so it gets its own endpoint instead of
 * sharing `eventUpdateSchema` with fields that are written verbatim.
 *
 * The hash itself never leaves this handler. The response — and `_dto.ts`'s `EventDto` —
 * expose only `hasScannerPin` and `scannerPinSetAt`.
 */

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/events/[id] and PATCH /api/events/[id] carry the same two fields on `EventDto`;
 * this is the narrower response for the PIN-only endpoint. */
export type ScannerPinDto = { hasScannerPin: boolean; scannerPinSetAt: string | null };

export const PUT = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  // A missing/empty body is a valid request here — it means "clear the PIN" — so a JSON parse
  // failure falls back to `{}` rather than a 400, and the schema treats an absent `pin` the
  // same way it treats `pin: null` or `pin: ""`.
  const raw = await req.json().catch(() => ({}));
  const parsed = scannerPinSetSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const pin = parsed.data.pin || null;

  const result = await setEventScannerPin(session.orgId, id, pin);
  if (!result.ok) return apiError("Event not found", 404);

  return apiOk<ScannerPinDto>({
    hasScannerPin: result.hasScannerPin,
    scannerPinSetAt: result.scannerPinSetAt ? result.scannerPinSetAt.toISOString() : null,
  });
});
