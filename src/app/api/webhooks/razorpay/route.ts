import type { NextRequest } from "next/server";
import { verifyWebhookSignatureFromEnv } from "@/lib/razorpay";
import {
  fallbackEventId,
  handleRazorpayEvent,
  ingestEvent,
  type RazorpayWebhookBody,
} from "@/lib/razorpay-webhook-events";
import type { ApiResponse } from "@/lib/api-response";

/**
 * POST /api/webhooks/razorpay — the **authoritative** payment path.
 *
 * `src/middleware.ts` classifies `/api/webhooks/*` as self-verifying and waves it through with
 * no Clerk session, so this handler is responsible for its own authentication. It has exactly
 * one credential: `HMAC_SHA256(raw body)` keyed by `RAZORPAY_WEBHOOK_SECRET`.
 *
 * ── Why the raw body ──────────────────────────────────────────────────────────
 *
 * `await req.text()` first, parse afterwards. Re-serializing parsed JSON changes key order and
 * whitespace, and the digest is over bytes — `JSON.stringify(await req.json())` produces a
 * signature that never matches and a webhook that never works. This is the single most common
 * way to break a webhook receiver and it fails only against the live gateway.
 *
 * ── Insert first, process second ──────────────────────────────────────────────
 *
 * Razorpay retries on any non-2xx and may deliver the same event more than once regardless.
 * Every event id is inserted into `WebhookEvent` **before** any work happens, against a unique
 * index on `(provider, eventId)`. A duplicate delivery loses that insert and returns 200
 * without touching an order — so replay protection is a database constraint rather than a
 * check-then-act race between two concurrent deliveries of the same event.
 *
 * That is belt to `markOrderPaid()`'s braces: even if two deliveries did get through, the
 * conditional `PENDING → PAID` claim means only one mints. Two independent guards, because the
 * failure they prevent is issuing a second batch of real tickets for one payment.
 *
 * ── Status codes are a retry protocol, not decoration ─────────────────────────
 *
 *   200 — handled, or a duplicate, or an event we do not act on. Do not send it again.
 *   400 — malformed body. Retrying will not help.
 *   401 — bad or missing signature. Never retried, never processed.
 *   503 — no webhook secret configured. Fail closed; a retry may succeed after a deploy.
 *   500 — we accepted it and then failed. **Please retry** — this is the case where a
 *         transient database error must not silently swallow a real payment.
 */

export const dynamic = "force-dynamic";

/** Razorpay sends the event id in a header; the body carries type and payload. */
const EVENT_ID_HEADER = "x-razorpay-event-id";
const SIGNATURE_HEADER = "x-razorpay-signature";

type WebhookDto = {
  received: true;
  /** False when this delivery was a replay of an event id already recorded. */
  processed: boolean;
  eventType: string | null;
};

function json<T>(body: ApiResponse<T>, status: number): Response {
  return Response.json(body, { status });
}

export async function POST(req: NextRequest): Promise<Response> {
  // Raw bytes, before anything parses them. See the note above.
  const rawBody = await req.text();

  const signature = req.headers.get(SIGNATURE_HEADER);
  if (!signature) {
    return json({ success: false, error: "Missing signature" }, 401);
  }

  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    // Fail closed, and say so loudly. An unset secret must never mean "accept anything" on the
    // one endpoint that turns money into tickets.
    console.error("[webhooks/razorpay] RAZORPAY_WEBHOOK_SECRET is not set; refusing to process");
    return json({ success: false, error: "Webhooks are not configured" }, 503);
  }

  if (!verifyWebhookSignatureFromEnv(rawBody, signature)) {
    return json({ success: false, error: "Invalid signature" }, 401);
  }

  // Signature checked — only now is it safe to parse.
  let event: RazorpayWebhookBody;
  try {
    event = JSON.parse(rawBody) as RazorpayWebhookBody;
  } catch {
    return json({ success: false, error: "Malformed JSON body" }, 400);
  }

  const eventType = typeof event?.event === "string" ? event.event : null;
  if (!eventType) {
    return json({ success: false, error: "Missing event type" }, 400);
  }

  // Prefer the header id. Fall back to a deterministic key derived from the payload so an
  // event without the header still dedupes rather than reprocessing on every retry.
  const eventId = req.headers.get(EVENT_ID_HEADER) ?? fallbackEventId(eventType, event);

  // ── Insert first, process second ────────────────────────────────────────────
  //
  // Both halves live in `ingestEvent()` / `handleRazorpayEvent()` (src/lib/razorpay-webhook-
  // events.ts), shared with the partner webhook so the two receivers cannot drift. Scope
  // `platform` never touches an order on the RAZORPAY_CONNECT rail.
  const outcome = await ingestEvent({
    provider: "razorpay",
    eventId,
    eventType,
    payload: event ?? {},
    handle: () => handleRazorpayEvent({ kind: "platform" }, eventType, event),
    logPrefix: "[webhooks/razorpay]",
  });

  switch (outcome) {
    case "duplicate":
    case "acknowledged":
      // Already seen, or an unmatched payment: final, not transient. Acknowledge it so Razorpay
      // stops retrying, and leave the recorded row as the thing to reconcile.
      return json<WebhookDto>(
        { success: true, data: { received: true, processed: false, eventType } },
        200
      );
    case "processed":
      return json<WebhookDto>(
        { success: true, data: { received: true, processed: true, eventType } },
        200
      );
    case "failed":
      return json({ success: false, error: "Failed to process event" }, 500);
  }
}
