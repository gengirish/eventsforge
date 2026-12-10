import type { NextRequest } from "next/server";
import { isWhatsAppInboundEnabled } from "@/lib/omnly/config";
import { handleInboundWebhook, type InboundWebhookSummary } from "@/lib/whatsapp-receipts";
import { receiveOmnlyWebhook, webhookJson } from "../_receive";

/**
 * POST /api/webhooks/omnly/inbound?token=<OMNLY_WEBHOOK_TOKEN> — replies to our WhatsApp messages
 * (Omnly's "WhatsApp Conversation" webhook). Same token as the status webhook.
 *
 * Behind `WHATSAPP_INBOUND_ENABLED`, default off. **Off, a request is authenticated and then
 * acknowledged with nothing stored and nothing applied** — including STOP. That is why the flag
 * should be turned on together with `WHATSAPP_NOTIFICATIONS_ENABLED`: sending while ignoring
 * opt-outs is the combination to avoid.
 *
 * On: every message is stored as a `NotificationEvent` (source INBOUND), and a message that is
 * exactly `STOP`, `UNSUBSCRIBE` or `CANCEL MESSAGES` stamps `whatsappOptOutAt` for the sender. The
 * dispatcher re-checks consent before every send, so anything already queued for them is skipped.
 * No auto-reply is sent.
 *
 * Omnly does not document this payload. `scripts/omnly-webhook-samples.ts` prints what has arrived.
 */

export const dynamic = "force-dynamic";

type InboundDto = InboundWebhookSummary | { stored: false; reason: "INBOUND_DISABLED" };

export async function POST(req: NextRequest): Promise<Response> {
  const received = await receiveOmnlyWebhook(req, "inbound");
  if (!received.ok) return received.response;

  if (!isWhatsAppInboundEnabled()) {
    return webhookJson<InboundDto>({ success: true, data: { stored: false, reason: "INBOUND_DISABLED" } }, 200);
  }

  try {
    const summary = await handleInboundWebhook(received.body);
    return webhookJson<InboundDto>({ success: true, data: summary }, 200);
  } catch (err) {
    console.error("[webhooks/omnly/inbound] could not record a message", err instanceof Error ? err.name : "unknown");
    return webhookJson({ success: false, error: "Failed to record message" }, 500);
  }
}
