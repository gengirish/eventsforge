import { NextResponse, type NextRequest } from "next/server";
import { apiOk, requireRole, withApiErrors } from "@/lib/auth";
import type { ApiResponse } from "@/lib/api-response";
import {
  resendOrderTicketsWhatsApp,
  scheduleWhatsAppDispatch,
  type ResendRefusal,
} from "@/lib/whatsapp-outbox";
import type { OrderWhatsappDto } from "@/app/api/_dto";

/**
 * POST /api/orders/[id]/whatsapp — "Resend ticket on WhatsApp". MANAGER+, org-scoped.
 *
 * **Sends through Omnly now, not the hub.** This route used to call `notify()`'s WhatsApp channel,
 * which goes to the IntelliForge hub — never configured, so every press answered "nobody reached".
 * Phase 0 of the WhatsApp work made Omnly the provider; the hub client is kept but nothing here
 * reaches it. The work is `resendOrderTicketsWhatsApp()` (src/lib/whatsapp-outbox.ts): a fresh
 * booking-confirmed message per ticket the buyer still holds, under a new idempotency key, then a
 * dispatch after the response.
 *
 * **One resend per booking per 10 minutes**, decided from the database rather than an in-memory
 * counter (which on serverless is one per instance) — see that function's comment. A refusal is
 * decided before anything is written, so a refused press leaves no row behind.
 *
 *   200 — queued; `queued` may be 0 when a racing press already queued the same resend.
 *   404 — no such order in this organization.
 *   409 — nothing to send: not paid, no phone, no WhatsApp consent on this booking, no held
 *         ticket, or the event is over. `code` says which.
 *   429 — resent less than 10 minutes ago; `Retry-After` says how long.
 *   503 — WhatsApp sending is switched off, Omnly / the template is not configured, or this
 *         deployment has no public origin to put in a ticket link (`unusableBaseUrl()`).
 */

type Ctx = { params: Promise<{ id: string }> };

const STATUS_BY_REASON: Record<ResendRefusal | "TOO_SOON", number> = {
  NOT_FOUND: 404,
  NOT_PAID: 409,
  NO_PHONE: 409,
  NO_CONSENT: 409,
  EVENT_OVER: 409,
  NO_TICKETS: 409,
  TOO_SOON: 429,
  SWITCHED_OFF: 503,
  NOT_CONFIGURED: 503,
  LINK_UNUSABLE: 503,
};

export const POST = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const result = await resendOrderTicketsWhatsApp({ orderId: id, orgId: session.orgId });
  if (!result.ok) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: result.message, code: result.reason },
      {
        status: STATUS_BY_REASON[result.reason],
        headers: result.reason === "TOO_SOON" ? { "retry-after": String(result.retryAfterSeconds) } : undefined,
      }
    );
  }

  scheduleWhatsAppDispatch(`resend ${id}`);
  return apiOk<OrderWhatsappDto>({
    toPhone: result.toPhone,
    queued: result.queued,
    resentAt: new Date().toISOString(),
  });
});
