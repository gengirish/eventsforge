import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { reapExpiredHolds } from "@/lib/inventory";
import type { ApiResponse } from "@/lib/api-response";

/**
 * GET/POST /api/cron/release-holds — the inventory backstop.
 *
 * `src/middleware.ts` classifies `/api/cron/*` as self-verifying and waves it through without a
 * Clerk session, so this handler is responsible for its own authentication. It checks
 * `Authorization: Bearer ${CRON_SECRET}` and nothing else reaches `reapExpiredHolds()`.
 *
 * **This route is not the primary path.** BLUEPRINT.md §4.1 "Release-on-read (added
 * 2026-08-01)": sub-daily Vercel crons require a Pro plan and the plan is not exposed through
 * the API, so correctness cannot hinge on a billing question. Expired holds are reaped inline
 * at the start of every availability read and every hold attempt. If this cron never fires
 * again, no seat is lost — the next reader returns it. What the cron adds is bounded staleness
 * for events nobody is currently browsing, so the organizer's dashboard numbers are right even
 * when the public page is idle.
 *
 * It is deliberately safe to run concurrently with itself and with any inline reap: the reap
 * claims each hold with a conditional `ACTIVE → EXPIRED` update in the same statement that
 * decrements `quantityHeld`, so an overlapping invocation decrements nothing twice.
 *
 * Vercel Cron issues a `GET`. `POST` is exported for manual invocation with the same secret.
 */

export const dynamic = "force-dynamic";

type ReleaseHoldsDto = {
  /** Holds moved ACTIVE → EXPIRED by this invocation. */
  holdsReleased: number;
  /** Distinct tiers whose `quantityHeld` was decremented. */
  tiersTouched: number;
  durationMs: number;
};

/**
 * Constant-time, and length-safe: `timingSafeEqual` throws on a length mismatch, so the lengths
 * are compared first. That comparison leaks the secret's length, which is not a secret.
 */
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
    // Fail closed. An unset secret must never mean "open" — this endpoint mutates inventory.
    console.error("[cron/release-holds] CRON_SECRET is not set; refusing to run");
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Cron is not configured" },
      { status: 503 }
    );
  }

  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const startedAt = Date.now();
  try {
    const { holdsReleased, tiersTouched } = await reapExpiredHolds();
    const durationMs = Date.now() - startedAt;
    if (holdsReleased > 0) {
      console.log(
        `[cron/release-holds] released ${holdsReleased} expired hold(s) across ${tiersTouched} tier(s) in ${durationMs}ms`
      );
    }
    return NextResponse.json<ApiResponse<ReleaseHoldsDto>>({
      success: true,
      data: { holdsReleased, tiersTouched, durationMs },
    });
  } catch (err) {
    // Logged, not swallowed. A 500 here is visible in Vercel's cron history; the seats are
    // still returned by the next inline reap, so this is an alert, not an outage.
    console.error("[cron/release-holds] reap failed", err);
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Reap failed" },
      { status: 500 }
    );
  }
}

export const GET = handle;
export const POST = handle;
