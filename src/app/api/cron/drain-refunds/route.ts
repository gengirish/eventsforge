import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { notifyRefundIssued } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";
import { DRAIN_BATCH_LIMIT, listRefundsToDrain, processRefund } from "@/lib/refunds";
import type { ApiResponse } from "@/lib/api-response";

/**
 * GET/POST /api/cron/drain-refunds — the reason this track exists.
 *
 * PLAN-REFUNDS-SCANNER.md R3: `escalateUnfulfillablePayment()` in `src/lib/checkout.ts` has
 * been queueing full-value `PENDING` `Refund` rows since phase 5 — a payment captured on a
 * hold that expired before it landed — and nothing has ever processed that queue. This cron
 * is what drains it, and it runs against `src/lib/refunds.ts`'s exported surface only:
 * `listRefundsToDrain()` picks the batch, `processRefund()` calls the gateway and records what
 * came back. **Nothing here writes `Refund.status` directly** — that would defeat the one-shot
 * claims those functions already make.
 *
 * `src/middleware.ts` classifies `/api/cron/*` as self-verifying and waves it through without
 * a Clerk session, so — exactly like `cron/release-holds` — this handler checks
 * `Authorization: Bearer ${CRON_SECRET}` itself and nothing else reaches the gateway.
 *
 * ── Why this route reads `Refund` directly ────────────────────────────────────
 *
 * `listRefundsToDrain()` returns ids only (by design — it is the drain order, not a report),
 * and `processRefund()`'s result carries no `orderId` or `amountPaise` (it holds no inventory
 * lock and is deliberately thin). Both are needed here: to notify the buyer once a refund
 * settles, and to judge a refund's age for the stuck-refund report below. This is a plain read
 * by primary key, not a mutation and not a re-derivation of anything `refunds.ts` owns — the
 * same shape `POST /api/webhooks/razorpay` already uses for `prisma.order.findUnique`.
 *
 * ── Bounding the run ───────────────────────────────────────────────────────────
 *
 * Two independent bounds, because either one alone is not enough:
 *
 *   - `DRAIN_BATCH_LIMIT` (`refunds.ts`) caps how many rows one invocation *picks up* — the
 *     drain order, oldest first, so a backlog larger than the limit clears across several
 *     ten-minute ticks rather than the same head-of-queue rows winning forever.
 *   - `WALL_CLOCK_BUDGET_MS` caps how long this invocation *keeps calling the gateway* —
 *     `DRAIN_BATCH_LIMIT` gateway round trips, done sequentially, is not bounded in time by
 *     itself. Hitting the budget stops the loop and returns what was done as a partial
 *     success (mirroring `cron/release-holds`'s "partial failure is reported as partial
 *     success, not a 500"), rather than letting Vercel kill the function mid-refund.
 *
 * ── Stuck refunds — visible, not silent ────────────────────────────────────────
 *
 * There is no `attempts` column, so "give up after N tries" cannot be expressed. What can be
 * expressed is age: a `PENDING` refund that is still `retryable` (gateway unconfigured, or a
 * transient failure — `DEFERRED`) after `STUCK_AFTER_MS` has had roughly one attempt per tick
 * for a full day and is not going to fix itself. This route does not flip it to `FAILED` —
 * only `refunds.ts` may decide that — it surfaces it loudly instead, in the response body and
 * at `console.error`, because a refund that never completes is money owed to a real person and
 * "the cron is still trying" is not the same thing as "someone knows about it".
 */

export const dynamic = "force-dynamic";

/** See the module header, "Bounding the run". Leaves headroom under a Hobby-plan 10s default
 *  and comfortably under a Pro-plan wall clock; `DRAIN_BATCH_LIMIT` still caps the batch size
 *  even when every call is fast enough that this budget is never reached. */
const WALL_CLOCK_BUDGET_MS = 8_000;

/** See the module header, "Stuck refunds". The threshold was chosen against a ten-minute cron
 *  — ~144 attempts in 24h, long enough to rule out a transient gateway blip and short enough
 *  that a human finds out the same day. **The schedule is hourly since 2026-08-27**, not the
 *  ten minutes that threshold was sized against, so a 24h-stuck refund now sits behind ~24
 *  attempts rather than ~144. The window still means what it says — it is long enough to rule
 *  out a transient blip either way — but do not read the attempt count as the dense retry
 *  history the original number implied. */
const STUCK_AFTER_MS = 24 * 60 * 60 * 1000;

type StuckRefund = {
  refundId: string;
  orderId: string;
  ageHours: number;
  message: string;
};

type DrainRefundsDto = {
  /** Rows `listRefundsToDrain()` handed this invocation. */
  candidates: number;
  /** Candidates not attempted because `WALL_CLOCK_BUDGET_MS` was reached first. */
  skippedForBudget: number;
  /** Razorpay accepted the request; still PENDING, awaiting `refund.processed`. */
  issued: number;
  /** Settled by this call — a ₹0 refund, or a rare instant-settle response. Notified. */
  processed: number;
  /** Already had a gateway id, or already PROCESSED/FAILED — not re-sent. */
  alreadySettled: number;
  /** Not sent this attempt (gateway unconfigured, or a transient failure). Retried next tick. */
  deferred: number;
  /** Terminal failure this attempt — no gateway payment reference, or the gateway rejected it. */
  failed: number;
  /** `Refund` rows named by `listRefundsToDrain()` that no longer exist. Should always be 0. */
  notFound: number;
  /** `retryable` and older than `STUCK_AFTER_MS` — needs a human, not another tick. */
  stuck: StuckRefund[];
  durationMs: number;
};

/**
 * Constant-time, and length-safe: `timingSafeEqual` throws on a length mismatch, so the lengths
 * are compared first. That comparison leaks the secret's length, which is not a secret. Copied
 * from `cron/release-holds` rather than shared — each cron route owns its own authentication
 * end to end, the same way each webhook verifies its own signature.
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
    // Fail closed. An unset secret must never mean "open" on the one endpoint that moves real
    // money back out the door.
    console.error("[cron/drain-refunds] CRON_SECRET is not set; refusing to run");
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
    const ids = await listRefundsToDrain({ limit: DRAIN_BATCH_LIMIT });

    // One read, by primary key, for the fields `processRefund()`'s result does not carry —
    // see the module header, "Why this route reads Refund directly".
    const rows = await prisma.refund.findMany({
      where: { id: { in: ids } },
      select: { id: true, orderId: true, amountPaise: true, createdAt: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    let issued = 0;
    let processed = 0;
    let alreadySettled = 0;
    let deferred = 0;
    let failed = 0;
    let notFound = 0;
    let skippedForBudget = 0;
    const stuck: StuckRefund[] = [];
    const now = new Date();

    for (const id of ids) {
      if (Date.now() - startedAt > WALL_CLOCK_BUDGET_MS) {
        skippedForBudget++;
        continue;
      }

      const meta = byId.get(id);
      const result = await processRefund(id, { now });

      switch (result.outcome) {
        case "ISSUED":
          issued++;
          break;
        case "PROCESSED":
          processed++;
          // Only now — settled, not queued. See notifyRefundIssued()'s header.
          if (meta) {
            await notifyRefundIssued({
              orderId: meta.orderId,
              refundId: id,
              amountPaise: meta.amountPaise,
            });
          } else {
            console.error(
              `[cron/drain-refunds] refund ${id} settled but its row vanished before the ` +
                `notify lookup; no REFUND_ISSUED notification was sent`
            );
          }
          break;
        case "ALREADY_ISSUED":
        case "ALREADY_SETTLED":
          alreadySettled++;
          break;
        case "FAILED":
          failed++;
          break;
        case "NOT_FOUND":
          notFound++;
          console.error(
            `[cron/drain-refunds] listRefundsToDrain() named refund ${id}, which no longer exists`
          );
          break;
        case "DEFERRED":
          deferred++;
          if (meta && now.getTime() - meta.createdAt.getTime() > STUCK_AFTER_MS) {
            const ageHours = Math.floor((now.getTime() - meta.createdAt.getTime()) / 3_600_000);
            stuck.push({ refundId: id, orderId: meta.orderId, ageHours, message: result.message });
          }
          break;
      }
    }

    if (stuck.length > 0) {
      console.error(
        `[cron/drain-refunds] STUCK REFUND(S): ${stuck.length} refund(s) have been retryable ` +
          `for over ${STUCK_AFTER_MS / 3_600_000}h and still have not reached the gateway — ` +
          `this is money owed to a real person and needs a human: ${JSON.stringify(stuck)}`
      );
    }

    const durationMs = Date.now() - startedAt;
    if (issued + processed + failed > 0) {
      console.log(
        `[cron/drain-refunds] issued ${issued}, processed ${processed}, failed ${failed} of ` +
          `${ids.length} candidate(s) in ${durationMs}ms`
      );
    }

    return NextResponse.json<ApiResponse<DrainRefundsDto>>({
      success: true,
      data: {
        candidates: ids.length,
        skippedForBudget,
        issued,
        processed,
        alreadySettled,
        deferred,
        failed,
        notFound,
        stuck,
        durationMs,
      },
    });
  } catch (err) {
    console.error("[cron/drain-refunds] drain failed", err);
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Drain failed" },
      { status: 500 }
    );
  }
}

export const GET = handle;
export const POST = handle;
