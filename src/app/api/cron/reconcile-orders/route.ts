import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { reconcileOrders, type ReconcileAlert } from "@/lib/reconcile";
import type { ApiResponse } from "@/lib/api-response";
import { sweepWhatsApp, type WhatsAppSweepSummary } from "@/lib/whatsapp-outbox";

/**
 * GET/POST /api/cron/reconcile-orders — the money-and-delivery recovery sweep.
 *
 * It is the recovery path §5.1 and the dual-path idempotency section both name for a payment that
 * arrived when the webhook was lost *and* the buyer closed the tab.
 *
 * **Scheduled hourly (`0 * * * *`) since 2026-08-27**, on the same tick as `drain-refunds` so the
 * Neon compute still gets an idle window — see CLAUDE.md, "Crons". Hourly is a deliberate trade:
 * a lost webhook can leave a buyer paid-with-no-ticket for up to an hour, so on a sale day drive
 * the `POST` by hand in between rather than tightening the schedule.
 *
 * `src/middleware.ts` classifies `/api/cron/*` as self-verifying and waves it through without a
 * Clerk session, so this handler authenticates itself against `Authorization: Bearer
 * ${CRON_SECRET}` and nothing else reaches `reconcileOrders()`.
 *
 * **This route is not a backstop the way `release-holds` is.** An unreaped hold is returned by
 * the next inline reap, so that cron never firing costs staleness. Nothing else in the system
 * performs this sweep. If this route stops running, a lost webhook stays lost, a failed ticket
 * email stays unsent, a neglected UPI claim stays invisible, and an abandoned cart keeps its
 * promo redemption for ever — all four of which have happened in production, all four found by
 * hand.
 *
 * Vercel Cron issues a `GET`. `POST` is exported for manual invocation with the same secret.
 */

export const dynamic = "force-dynamic";

/**
 * The sweep is bounded at 100 orders per pass and makes one Razorpay round trip per candidate,
 * so a large backlog is the slow case. Well inside Vercel's 300s default, and the next tick
 * picks up whatever this one did not reach.
 */
export const maxDuration = 120;

type ReconcileOrdersDto = {
  paymentsScanned: number;
  paymentsRecovered: number;
  paymentsUnpaid: number;
  paymentsAlreadyPaid: number;
  paymentsUnfulfillable: number;
  deliveriesScanned: number;
  deliveriesRecovered: number;
  deliveriesFailed: number;
  deliveriesAbandoned: number;
  upiClaimsStale: number;
  upiClaimsOrphaned: number;
  /** Abandoned carts found still holding a promo redemption. */
  promosScanned: number;
  /** …of which the redemption was handed back to the code's remaining supply. */
  promosReleased: number;
  /** True when Razorpay is unset and the payment sweep was skipped. A configuration, not a fault. */
  gatewaySkipped: boolean;
  /** The `RAZORPAY_CONNECT` rail's recovery, asked of each host's own account. */
  connectedPaymentsScanned: number;
  connectedPaymentsRecovered: number;
  connectedPaymentsUnpaid: number;
  connectedPaymentsAlreadyPaid: number;
  connectedPaymentsUnfulfillable: number;
  connectedPaymentsSkipped: number;
  /** Razorpay connections near their refresh-token expiry, and how many were renewed. */
  connectionsDueForRenewal: number;
  connectionsRenewed: number;
  alerts: ReconcileAlert[];
  durationMs: number;
  /** The WhatsApp outbox step. Counts only — never a payload, which can carry a ticket token. */
  whatsapp: WhatsAppSweepSummary;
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
    // Fail closed, exactly like the sibling crons. This one recovers payments and sends email;
    // an unset secret must never mean "open".
    console.error("[cron/reconcile-orders] CRON_SECRET is not set; refusing to run");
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

  try {
    const result = await reconcileOrders();

    // The WhatsApp outbox's daily step (src/lib/whatsapp-outbox.ts): reminders that came due,
    // retries, and any paid order whose after-response enqueue never ran. On this tick rather than
    // a schedule of its own — CLAUDE.md, "Crons": one tick, so the compute still gets to idle.
    // Never throws; a WhatsApp problem cannot fail the money sweep above.
    const whatsapp = await sweepWhatsApp();
    if (whatsapp.dispatch.failed > 0 || whatsapp.dispatch.recovered > 0) {
      console.error(
        `[cron/reconcile-orders] WHATSAPP: ${whatsapp.dispatch.failed} notification(s) failed and ` +
          `${whatsapp.dispatch.recovered} were found interrupted mid-send.`
      );
    }

    // A quiet tick logs nothing. This runs 96 times a day and a log line per tick is how the one
    // that matters gets scrolled past.
    if (
      result.paymentsRecovered > 0 ||
      result.connectedPaymentsRecovered > 0 ||
      result.deliveriesRecovered > 0
    ) {
      console.log(
        `[cron/reconcile-orders] recovered ${result.paymentsRecovered} payment(s), ` +
          `${result.connectedPaymentsRecovered} connected-account payment(s) and ` +
          `${result.deliveriesRecovered} delivery(s) in ${result.durationMs}ms ` +
          `(scanned ${result.paymentsScanned} pending, ${result.deliveriesScanned} undelivered)`
      );
    }

    // Money taken for tickets that cannot be issued. The single loudest thing this sweep can
    // find, and the reason it exists at error level rather than folded into the line above.
    const unfulfillable = result.paymentsUnfulfillable + result.connectedPaymentsUnfulfillable;
    if (unfulfillable > 0 || result.upiClaimsOrphaned > 0) {
      console.error(
        `[cron/reconcile-orders] MONEY WITHOUT TICKETS: ${unfulfillable} captured ` +
          `payment(s) could not be fulfilled and ${result.upiClaimsOrphaned} UPI claim(s) have ` +
          `lost their hold. Each is a buyer who paid and cannot be admitted; refunds are queued ` +
          `for the former, the latter need a human today.`
      );
    }

    if (result.deliveriesAbandoned > 0 || result.upiClaimsStale > 0) {
      console.error(
        `[cron/reconcile-orders] NEEDS A HUMAN: ${result.deliveriesAbandoned} order(s) have ` +
          `exhausted automatic delivery retries and ${result.upiClaimsStale} UPI claim(s) are ` +
          `waiting on verification.`
      );
    }

    // Connected orders nobody could ask about, and connections about to lapse. Each alert below
    // names which; this says there are some.
    const unrenewed = result.connectionsDueForRenewal - result.connectionsRenewed;
    if (result.connectedPaymentsSkipped > 0 || unrenewed > 0) {
      console.error(
        `[cron/reconcile-orders] CONNECTED ACCOUNTS: ${result.connectedPaymentsSkipped} pending ` +
          `connected order(s) could not be checked and ${unrenewed} Razorpay connection(s) ` +
          `near expiry could not be renewed.`
      );
    }

    // Every alert, once, with its reference — the log line above says how many, this says which.
    for (const alert of result.alerts) {
      console.error(`[cron/reconcile-orders] ${alert.kind} ${alert.reference}: ${alert.detail}`);
    }

    return NextResponse.json<ApiResponse<ReconcileOrdersDto>>({
      success: true,
      data: {
        paymentsScanned: result.paymentsScanned,
        paymentsRecovered: result.paymentsRecovered,
        paymentsUnpaid: result.paymentsUnpaid,
        paymentsAlreadyPaid: result.paymentsAlreadyPaid,
        paymentsUnfulfillable: result.paymentsUnfulfillable,
        deliveriesScanned: result.deliveriesScanned,
        deliveriesRecovered: result.deliveriesRecovered,
        deliveriesFailed: result.deliveriesFailed,
        deliveriesAbandoned: result.deliveriesAbandoned,
        upiClaimsStale: result.upiClaimsStale,
        upiClaimsOrphaned: result.upiClaimsOrphaned,
        promosScanned: result.promosScanned,
        promosReleased: result.promosReleased,
        gatewaySkipped: result.gatewaySkipped,
        connectedPaymentsScanned: result.connectedPaymentsScanned,
        connectedPaymentsRecovered: result.connectedPaymentsRecovered,
        connectedPaymentsUnpaid: result.connectedPaymentsUnpaid,
        connectedPaymentsAlreadyPaid: result.connectedPaymentsAlreadyPaid,
        connectedPaymentsUnfulfillable: result.connectedPaymentsUnfulfillable,
        connectedPaymentsSkipped: result.connectedPaymentsSkipped,
        connectionsDueForRenewal: result.connectionsDueForRenewal,
        connectionsRenewed: result.connectionsRenewed,
        alerts: result.alerts,
        durationMs: result.durationMs,
        whatsapp,
      },
    });
  } catch (err) {
    // Only reached when a sweep could not run its own query — per-order problems are absorbed
    // and reported as counters and alerts above. Nothing partial is rolled back: an order this
    // tick already recovered stays recovered, and the next tick starts from the new state.
    console.error("[cron/reconcile-orders] sweep failed", err);
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Reconcile failed" },
      { status: 500 }
    );
  }
}

export const GET = handle;
export const POST = handle;
