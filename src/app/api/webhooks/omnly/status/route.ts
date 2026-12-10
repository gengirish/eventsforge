import type { NextRequest } from "next/server";
import { handleStatusWebhook, type StatusWebhookSummary } from "@/lib/whatsapp-receipts";
import { receiveOmnlyWebhook, webhookJson } from "../_receive";

/**
 * GET/POST /api/webhooks/omnly/status?token=<OMNLY_WEBHOOK_TOKEN> — WhatsApp delivery receipts.
 *
 * Paste into Omnly → Configure Webhook (channel WhatsApp, JSON):
 *
 *   https://www.eventsforge.app/api/webhooks/omnly/status?token=<OMNLY_WEBHOOK_TOKEN>
 *
 * `www`, not the apex: the apex 308s to `www`, and a webhook sender that does not follow redirects
 * would never reach this handler.
 *
 * Omnly sends `Mobile`, `Status`, `Log ID`, `Time`, keys in whatever case and spacing. Each is
 * matched to the notification whose `providerMessageId` is that Log ID and moved forward only
 * (`SENT → DELIVERED → READ`, `FAILED` from `SENT`) — `src/lib/whatsapp-receipts.ts`. GET is
 * accepted as well as POST in case the panel is set to GET.
 *
 * Responses:
 *   200 — recorded. **Including** an unknown Log ID, an unrecognised status word and a malformed
 *         body: each is stored for a human and none would be fixed by Omnly retrying it.
 *   401 / 413 / 503 — see `_receive.ts`.
 *   500 — the database refused the write. Worth a retry, if Omnly retries.
 *
 * `src/middleware.ts` treats `/api/webhooks(.*)` as self-verifying, so no Clerk session is asked for.
 */

export const dynamic = "force-dynamic";

async function handle(req: NextRequest): Promise<Response> {
  const received = await receiveOmnlyWebhook(req, "status");
  if (!received.ok) return received.response;

  try {
    const summary = await handleStatusWebhook(received.body);
    return webhookJson<StatusWebhookSummary>({ success: true, data: summary }, 200);
  } catch (err) {
    console.error("[webhooks/omnly/status] could not record a receipt", err instanceof Error ? err.name : "unknown");
    return webhookJson({ success: false, error: "Failed to record receipt" }, 500);
  }
}

export const GET = handle;
export const POST = handle;
