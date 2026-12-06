import type { NextRequest } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { getOmnlyWebhookToken } from "@/lib/omnly/config";
import {
  MAX_WEBHOOK_BODY_BYTES,
  readWebhookBody,
  webhookTokenMatches,
  WEBHOOK_TOKEN_PARAM,
  type WebhookBody,
} from "@/lib/omnly/webhook";

/**
 * The first half of both Omnly webhooks: authenticate, bound the size, parse. Shared by
 * `status/route.ts` and `inbound/route.ts` so the token check cannot drift between them — the same
 * reason the two Razorpay receivers share `ingestEvent()`.
 *
 * Answers, in order:
 *   503 — `OMNLY_WEBHOOK_TOKEN` unset or too weak. Fail closed: Omnly does not sign its callbacks,
 *         so this token is the only authentication there is, and a missing one must never mean open.
 *   401 — the token is missing or wrong. Nothing is read, parsed or stored.
 *   413 — over `MAX_WEBHOOK_BODY_BYTES`, after authentication (an anonymous caller gets 401 first).
 *
 * **`req.url` is never logged** — it carries the token. Neither is the body: what is worth keeping is
 * stored, redacted, by `src/lib/whatsapp-receipts.ts`.
 */

export function webhookJson<T>(body: ApiResponse<T>, status: number): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export type Received = { ok: true; body: WebhookBody } | { ok: false; response: Response };

export async function receiveOmnlyWebhook(req: NextRequest, label: string): Promise<Received> {
  const expected = getOmnlyWebhookToken();
  if (!expected) {
    console.error(`[webhooks/omnly/${label}] OMNLY_WEBHOOK_TOKEN is not set (or under 32 characters); refusing`);
    return { ok: false, response: webhookJson({ success: false, error: "Webhook is not configured" }, 503) };
  }

  const url = new URL(req.url);
  if (!webhookTokenMatches(url.searchParams.get(WEBHOOK_TOKEN_PARAM), expected)) {
    return { ok: false, response: webhookJson({ success: false, error: "Unauthorized" }, 401) };
  }

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, response: webhookJson({ success: false, error: "Body too large" }, 413) };
  }
  const text = req.method === "GET" ? "" : await req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, response: webhookJson({ success: false, error: "Body too large" }, 413) };
  }

  return {
    ok: true,
    body: readWebhookBody({
      method: req.method,
      contentType: req.headers.get("content-type"),
      text,
      query: url.searchParams,
    }),
  };
}
