import type { NextRequest } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { verifyWebhookSignature } from "@/lib/razorpay";
import { markRevokedByAccount } from "@/lib/razorpay-connect";
import {
  handleRazorpayEvent,
  ingestEvent,
  partnerFallbackEventId,
  type RazorpayWebhookBody,
} from "@/lib/razorpay-webhook-events";

/**
 * POST /api/webhooks/razorpay-partner — the app-level webhook of IntelliForge's Razorpay
 * Technology Partner application: ONE url for every organizer who used "Connect Razorpay".
 * PLAN-RAZORPAY-CONNECT.md; ported from awaazos `app/api/webhooks/razorpay-partner`.
 *
 * `src/middleware.ts` classifies `/api/webhooks/*` as self-verifying and waves it through with
 * no Clerk session, so this handler authenticates itself. Its one credential is
 * `HMAC_SHA256(raw body)` keyed by `RAZORPAY_PARTNER_WEBHOOK_SECRET`. That secret is
 * PLATFORM-WIDE (one for every host), so the check happens before ANY database read: a forged
 * request must cost us a hash and nothing else. `tests/unit/razorpay-partner-webhook.test.ts`
 * asserts zero prisma calls on a bad signature.
 *
 * The same raw-body rule as the platform webhook applies: `await req.text()` first, parse after.
 *
 * ── Order of operations ───────────────────────────────────────────────────────
 *
 *   1. raw body, signature present, secret configured, HMAC valid     (no DB)
 *   2. parse; event type present
 *   3. INSERT INTO "WebhookEvent" (provider 'razorpay-partner', eventId)  — a unique violation
 *      means the event was already handled: answer 200 and do nothing else
 *   4. read the body's top-level `account_id` — the host's Razorpay account
 *   5. `account.app.authorization_revoked` -> mark that account's LIVE connection revoked
 *      payment.* / refund.*              -> the shared handler, scope `{ account, account_id }`,
 *                                           which matches an order only on its Razorpay order
 *                                           id AND `razorpayAccountId` AND the CONNECT rail
 *
 * ── Status codes (the same retry protocol as the platform webhook) ────────────
 *
 *   200 — handled, a duplicate, an event we do not act on, or one we can never act on
 *   400 — malformed body, or no event type. Retrying will not help.
 *   401 — bad or missing signature. Never processed.
 *   503 — no partner webhook secret configured. Fail closed.
 *   500 — we accepted it and then failed. Please retry.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EVENT_ID_HEADER = "x-razorpay-event-id";
const SIGNATURE_HEADER = "x-razorpay-signature";
const PROVIDER = "razorpay-partner";
const MAX_BODY_BYTES = 256 * 1024;
const ACCOUNT_ID_RE = /^acc_[A-Za-z0-9]{6,40}$/;
const REVOKED_EVENT = "account.app.authorization_revoked";

type WebhookDto = {
  received: true;
  /** False when this delivery was a replay, or one we recorded but cannot act on. */
  processed: boolean;
  eventType: string | null;
};

function json<T>(body: ApiResponse<T>, status: number): Response {
  return Response.json(body, { status });
}

export async function POST(req: NextRequest): Promise<Response> {
  const rawBody = await req.text();

  const signature = req.headers.get(SIGNATURE_HEADER);
  if (!signature) {
    return json({ success: false, error: "Missing signature" }, 401);
  }

  const secret = process.env.RAZORPAY_PARTNER_WEBHOOK_SECRET?.trim();
  if (!secret) {
    // Fail closed, and say so loudly. An unset secret must never mean "accept anything" on the
    // endpoint that turns a host's payments into tickets.
    console.error("[webhooks/razorpay-partner] RAZORPAY_PARTNER_WEBHOOK_SECRET is not set; refusing to process");
    return json({ success: false, error: "Webhooks are not configured" }, 503);
  }

  if (
    Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES ||
    !verifyWebhookSignature(rawBody, signature, secret)
  ) {
    return json({ success: false, error: "Invalid signature" }, 401);
  }

  // ── Verified. Only now is it safe to parse, and only now may the database be touched. ──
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

  // Read before the insert only to build a collision-proof fallback id; it is VALIDATED after.
  const rawAccountId = typeof event.account_id === "string" ? event.account_id : null;
  const eventId =
    req.headers.get(EVENT_ID_HEADER) ?? partnerFallbackEventId(eventType, rawAccountId, event);

  const outcome = await ingestEvent({
    provider: PROVIDER,
    eventId,
    eventType,
    payload: event ?? {},
    logPrefix: "[webhooks/razorpay-partner]",
    handle: async () => {
      if (!rawAccountId || !ACCOUNT_ID_RE.test(rawAccountId)) {
        // Recorded and acknowledged: with no account there is no scope to act in, and a retry
        // cannot conjure one.
        console.warn(`[webhooks/razorpay-partner] ${eventType} carried no valid account_id`);
        return;
      }

      if (eventType === REVOKED_EVENT) {
        // `created_at` is unix SECONDS. A revocation older than the current connection (a late
        // retry of a revoke the host has since reconnected past) must not kill the new one.
        const createdAt =
          typeof event.created_at === "number" && Number.isFinite(event.created_at)
            ? new Date(event.created_at * 1000)
            : null;
        if (!createdAt) {
          console.warn(`[webhooks/razorpay-partner] ${REVOKED_EVENT} carried no created_at; revoking unconditionally`);
        }
        const changed = await markRevokedByAccount(rawAccountId, new Date(), createdAt);
        console.info(`[webhooks/razorpay-partner] ${REVOKED_EVENT}: ${changed} connection(s) revoked`);
        return;
      }

      await handleRazorpayEvent({ kind: "account", accountId: rawAccountId }, eventType, event);
    },
  });

  switch (outcome) {
    case "duplicate":
    case "acknowledged":
      return json<WebhookDto>({ success: true, data: { received: true, processed: false, eventType } }, 200);
    case "processed":
      return json<WebhookDto>({ success: true, data: { received: true, processed: true, eventType } }, 200);
    case "failed":
      return json({ success: false, error: "Failed to process event" }, 500);
  }
}
