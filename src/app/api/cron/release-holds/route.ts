import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { sweepExpiredHolds } from "@/lib/inventory";
import type { ApiResponse } from "@/lib/api-response";

/**
 * GET/POST /api/cron/release-holds — the inventory backstop.
 *
 * `src/middleware.ts` classifies `/api/cron/*` as self-verifying and waves it through without a
 * Clerk session, so this handler is responsible for its own authentication. It checks
 * `Authorization: Bearer ${CRON_SECRET}` and nothing else reaches `sweepExpiredHolds()`.
 *
 * **This route is not the primary path.** BLUEPRINT.md §4.1 "Release-on-read (added
 * 2026-08-01)": sub-daily Vercel crons require a Pro plan and the plan is not exposed through
 * the API, so correctness cannot hinge on a billing question. Expired holds are reaped inline
 * at the start of every availability read and every hold attempt. If this cron never fires
 * again, no seat is lost — the next reader returns it. What the cron adds is bounded staleness
 * for events nobody is currently browsing, so the organizer's dashboard numbers are right even
 * when the public page is idle.
 *
 * **It still does not fire on a schedule**, and the sentence above is why it is the one that
 * stayed off when the other two were restored on 2026-08-27 (CLAUDE.md, "Crons"). This route ran
 * `* * * * *`, which kept the Neon compute from ever idling and exhausted its quota, taking
 * production down with it. **Do not restore a per-minute schedule to freshen a dashboard
 * number** — and if it is ever scheduled again, it goes on the same `0 * * * *` tick as the
 * others, because staggered wake windows interleave into continuous uptime.
 *
 * It is deliberately safe to run concurrently with itself and with any inline reap: the reap
 * claims each hold with a conditional `ACTIVE → EXPIRED` update in the same statement that
 * decrements `quantityHeld`, so an overlapping invocation decrements nothing twice.
 *
 * **One event's bad data must not stop another event's holds from being reaped.** This calls
 * `sweepExpiredHolds()`, which gives each event its own statement, rather than
 * `reapExpiredHolds()`, which is one statement over every event in the database. The earlier
 * version of this comment claimed a failure here was "an alert, not an outage" on the grounds
 * that the inline reap would return the seats anyway. That was wrong twice over: a batch abort
 * took up to 499 *unrelated* holds down with it, and the hold that caused it was never claimed,
 * so it stayed in the candidate set and aborted every subsequent sweep too. Permanent, not
 * transient. The fix is in `src/lib/inventory.ts` (a clamped decrement plus per-event batches);
 * what this route adds is that partial success is now reported as partial success.
 *
 * Vercel Cron issues a `GET`. `POST` is exported for manual invocation with the same secret.
 */

export const dynamic = "force-dynamic";

type ReleaseHoldsDto = {
  /** Holds moved ACTIVE → EXPIRED by this invocation. */
  holdsReleased: number;
  /** Distinct tiers whose `quantityHeld` was decremented. */
  tiersTouched: number;
  /** Seats returned to sale. */
  seatsReturned: number;
  /** Events given a batch, and how many of those batches threw. */
  eventsSwept: number;
  eventsFailed: number;
  /**
   * Tiers whose `quantityHeld` was already below the seats their own ACTIVE holds account for.
   * Non-zero means data corruption that the clamp absorbed — an alarm, not a statistic.
   */
  tiersClamped: number;
  /** Claimed holds carrying no `HoldItem` rows. Also an alarm; also always 0 when healthy. */
  holdsWithoutItems: number;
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
    const sweep = await sweepExpiredHolds();
    const durationMs = Date.now() - startedAt;

    if (sweep.holdsReleased > 0) {
      console.log(
        `[cron/release-holds] released ${sweep.holdsReleased} expired hold(s) ` +
          `(${sweep.seatsReturned} seat(s)) across ${sweep.tiersTouched} tier(s) and ` +
          `${sweep.eventsSwept} event(s) in ${durationMs}ms`
      );
    }

    // Corruption the clamp absorbed. Logged at error level rather than folded into the success
    // line, because the sweep succeeding is exactly what makes it easy to miss: `quantityHeld`
    // on these tiers was below the seats their own ACTIVE holds account for, which no code path
    // in this application can produce.
    if (sweep.tiersClamped > 0 || sweep.holdsWithoutItems > 0) {
      console.error(
        `[cron/release-holds] INVENTORY CORRUPTION: ${sweep.tiersClamped} tier(s) had ` +
          `quantityHeld below their own ACTIVE ledger (the decrement was clamped at 0), and ` +
          `${sweep.holdsWithoutItems} claimed hold(s) had no HoldItem rows. Both are 0 in a ` +
          `healthy database — investigate before trusting these tiers' availability.`
      );
    }

    // Partial failure is reported as partial success, not as a 500. The events that did sweep
    // really did return their seats, and a blanket 500 would hide that.
    if (sweep.eventsFailed > 0) {
      console.error(
        `[cron/release-holds] ${sweep.eventsFailed} of ${sweep.eventsSwept} event batch(es) ` +
          `failed; their holds stay ACTIVE for the next sweep or the next inline reap`
      );
    }

    return NextResponse.json<ApiResponse<ReleaseHoldsDto>>({
      success: true,
      data: {
        holdsReleased: sweep.holdsReleased,
        tiersTouched: sweep.tiersTouched,
        seatsReturned: sweep.seatsReturned,
        eventsSwept: sweep.eventsSwept,
        eventsFailed: sweep.eventsFailed,
        tiersClamped: sweep.tiersClamped,
        holdsWithoutItems: sweep.holdsWithoutItems,
        durationMs,
      },
    });
  } catch (err) {
    // Only reached if the sweep could not even enumerate the events with work — per-event
    // batch failures are absorbed and reported as `eventsFailed` above. Seats are still
    // returned by the next inline reap, which is the primary path.
    console.error("[cron/release-holds] sweep failed", err);
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Reap failed" },
      { status: 500 }
    );
  }
}

export const GET = handle;
export const POST = handle;
