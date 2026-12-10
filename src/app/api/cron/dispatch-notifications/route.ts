import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { sweepWhatsApp, type WhatsAppSweepSummary } from "@/lib/whatsapp-outbox";

/**
 * GET/POST /api/cron/dispatch-notifications — send every WhatsApp notification that is due.
 *
 * **Deliberately not in `vercel.json`.** The same step already runs on the daily
 * `reconcile-orders` tick, and a schedule of its own would be a second wake window for the Neon
 * compute (CLAUDE.md, "Crons" — and Hobby refuses anything more frequent than daily at deploy
 * time). This route exists to be driven by hand, like the other cron handlers, when something
 * should go out before 05:30 IST:
 *
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://www.eventsforge.app/api/cron/dispatch-notifications
 *
 * Bookings and event edits already dispatch on their own, after their response; this is for
 * reminders and retries between ticks. The response carries counts only — never a payload, which
 * can hold a ticket's bearer token.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Copied from the sibling cron routes rather than shared — each owns its authentication. */
function bearerMatches(header: string | null, secret: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(secret);
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

async function handle(req: NextRequest): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[cron/dispatch-notifications] CRON_SECRET is not set; refusing to run");
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Cron is not configured" },
      { status: 503 }
    );
  }
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json<ApiResponse<never>>({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const result = await sweepWhatsApp({ budgetMs: 90_000 });
  return NextResponse.json<ApiResponse<WhatsAppSweepSummary>>({ success: true, data: result });
}

export const GET = handle;
export const POST = handle;
