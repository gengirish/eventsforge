import type { NotificationChannel, NotificationType } from "@prisma/client";
import { isAgentMailConfigured, sendEmail } from "@/lib/agentmail";
import { formatPaise } from "@/components/format";
import { prisma } from "@/lib/prisma";

/**
 * The single orchestrator for outbound attendee communication. CLAUDE.md, "Notifications":
 *
 *   > All outbound attendee communication goes through the single orchestrator
 *   > `notify(recipient, type, data)`, which fans out to email (AgentMail) and WhatsApp (hub),
 *   > respects opt-in, and writes a `NotificationLog` row. **Never call the AgentMail or
 *   > WhatsApp client directly from a route or cron job.**
 *
 * That rule is what makes three things true at once, none of which survive a direct client
 * call: every send is recorded, every send is attributable to an org for billing and support,
 * and a channel that is unconfigured degrades to a logged `FAILED` row rather than an
 * exception in the middle of a payment.
 *
 * ── The log row is written first ──────────────────────────────────────────────
 *
 * PENDING before the send, then SENT or FAILED after. A crash between the two leaves a PENDING
 * row, which is a visible "we may have sent this" — strictly better than the alternative
 * ordering, where a crash after a successful send leaves no evidence that a real email reached
 * a real person. Support questions about "did they get it" are answered from this table.
 *
 * ── WhatsApp ─────────────────────────────────────────────────────────────────
 *
 * The channel is modelled here but not yet implemented: `src/lib/whatsapp-hub.ts` does not
 * exist, and the hub requires opt-in before it will send anything. `deliverWhatsApp` therefore
 * returns NOT_CONFIGURED and logs it, so the fan-out shape is real and adding the hub is a
 * matter of filling in one function rather than restructuring callers.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type NotifyRecipient = {
  orgId: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  /**
   * WhatsApp requires explicit opt-in (the hub refuses without it). Absent or false means
   * email only — never "assume yes because we have a number".
   */
  whatsappOptIn?: boolean;
};

export type NotifyContext = {
  orderId?: string | null;
  ticketId?: string | null;
};

export type RenderedMessage = {
  subject: string;
  text: string;
  html?: string;
  /** Short form for WhatsApp, which has no subject and a much tighter length budget. */
  short?: string;
  /**
   * Stable key for the `Idempotency-Key` header. Two calls that mean the same send — a retry
   * after a timeout — must produce the same value, and two genuinely different sends must not.
   */
  idempotencyKey?: string;
};

export type ChannelOutcome = {
  channel: NotificationChannel;
  ok: boolean;
  skipped: boolean;
  error?: string;
  providerMessageId?: string | null;
  logId?: string;
};

export type NotifyResult = {
  /** True when at least one channel actually delivered. */
  delivered: boolean;
  outcomes: ChannelOutcome[];
};

// ─────────────────────────────────────────────────────────────────────────────
// notify
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fan out one notification across every channel the recipient is reachable on.
 *
 * Never throws. Callers are payment and cron paths where an exception would be the expensive
 * failure — `fulfillOrder()` in particular is explicit that a bounced email must not unwind a
 * paid order.
 */
export async function notify(
  recipient: NotifyRecipient,
  type: NotificationType,
  message: RenderedMessage,
  context: NotifyContext = {}
): Promise<NotifyResult> {
  const outcomes: ChannelOutcome[] = [];

  if (recipient.email) {
    outcomes.push(await deliverEmail(recipient, type, message, context));
  }

  // Opt-in is checked before the channel is even attempted, so an un-opted-in recipient
  // produces no row and no call — not a FAILED row that looks like a delivery problem.
  if (recipient.phone && recipient.whatsappOptIn) {
    outcomes.push(await deliverWhatsApp(recipient, type, message, context));
  }

  return { delivered: outcomes.some((o) => o.ok), outcomes };
}

async function deliverEmail(
  recipient: NotifyRecipient,
  type: NotificationType,
  message: RenderedMessage,
  context: NotifyContext
): Promise<ChannelOutcome> {
  const log = await createLog({
    orgId: recipient.orgId,
    channel: "EMAIL",
    type,
    toEmail: recipient.email ?? null,
    subject: message.subject,
    body: message.text,
    context,
  });

  if (!isAgentMailConfigured()) {
    // Recorded as FAILED rather than skipped: from the buyer's point of view the email did not
    // arrive, and an unconfigured provider in production is an incident, not a no-op.
    await finishLog(log, { ok: false, error: "AgentMail is not configured" });
    return { channel: "EMAIL", ok: false, skipped: true, error: "NOT_CONFIGURED", logId: log };
  }

  const result = await sendEmail({
    to: recipient.email!,
    subject: message.subject,
    text: message.text,
    html: message.html,
    idempotencyKey: message.idempotencyKey,
  });

  if (!result.ok) {
    await finishLog(log, { ok: false, error: result.error });
    return { channel: "EMAIL", ok: false, skipped: false, error: result.error, logId: log };
  }

  await finishLog(log, { ok: true, providerMessageId: result.messageId });
  return {
    channel: "EMAIL",
    ok: true,
    skipped: false,
    providerMessageId: result.messageId,
    logId: log,
  };
}

/**
 * The WhatsApp seam. Unimplemented, and deliberately not stubbed as success — see the module
 * header. The app holds no Meta secrets; it is tenant `events` of the central hub on Fly.
 */
async function deliverWhatsApp(
  recipient: NotifyRecipient,
  type: NotificationType,
  message: RenderedMessage,
  context: NotifyContext
): Promise<ChannelOutcome> {
  const log = await createLog({
    orgId: recipient.orgId,
    channel: "WHATSAPP",
    type,
    toPhone: recipient.phone ?? null,
    subject: null,
    body: message.short ?? message.text,
    context,
  });

  const error = "WhatsApp hub is not wired up yet (src/lib/whatsapp-hub.ts)";
  await finishLog(log, { ok: false, error });
  return { channel: "WHATSAPP", ok: false, skipped: true, error, logId: log };
}

// ─────────────────────────────────────────────────────────────────────────────
// notifyRefundIssued
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tell a buyer their money is back — **only once the refund has actually settled.**
 *
 * PLAN-REFUNDS-SCANNER.md R3. The only two legitimate callers are `POST
 * /api/webhooks/razorpay` (the `refund.processed` event) and `GET /api/cron/drain-refunds`
 * (when `processRefund()` settles a refund immediately — a ₹0 refund, or the rare instant-
 * settle response). Both call this rather than `notify()` directly so the lookup, the copy and
 * the idempotency key live in one place instead of being duplicated across a webhook and a
 * cron.
 *
 * **Never call this when a refund is merely queued (`PENDING`).** Telling someone their money
 * is back before it is is worse than telling them late — see CLAUDE.md and R3's brief. Neither
 * caller may write `Refund.status` themselves; only `settleRefund()` / `processRefund()` in
 * `src/lib/refunds.ts` may say the money moved, and this function trusts that decision rather
 * than re-deriving it.
 *
 * Never throws — both callers are a webhook and a cron, where an exception here must not turn
 * a settled refund into a 500 that gets retried into a duplicate notification attempt.
 */
export async function notifyRefundIssued(input: {
  orderId: string;
  /** `Refund.id` — the idempotency key is keyed on this, not the order, so two separate
   *  refunds on the same order (e.g. two partial refunds of an identical amount) each notify. */
  refundId: string;
  amountPaise: number;
}): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: input.orderId },
      select: {
        orgId: true,
        reference: true,
        buyerName: true,
        buyerEmail: true,
        buyerPhone: true,
        org: { select: { name: true, supportEmail: true } },
      },
    });
    if (!order) {
      console.error(`[notify] REFUND_ISSUED: order ${input.orderId} not found; nothing sent`);
      return;
    }

    const amount = formatPaise(input.amountPaise);
    const subject = `Your refund of ${amount} — order ${order.reference}`;
    const text = [
      `Hi ${order.buyerName},`,
      ``,
      `We've refunded ${amount} for order ${order.reference}. It should reach your original`,
      `payment method within a few business days, depending on your bank.`,
      order.org?.supportEmail ? `\nQuestions? ${order.org.supportEmail}` : ``,
      ``,
      `— ${order.org?.name ?? "EventsForge"}`,
    ].join("\n");

    await notify(
      {
        orgId: order.orgId,
        name: order.buyerName,
        email: order.buyerEmail,
        phone: order.buyerPhone,
        // No WhatsApp opt-in column on Order yet — see deliverOrder() in ticket-delivery.ts.
        // Explicitly false rather than assumed.
        whatsappOptIn: false,
      },
      "REFUND_ISSUED",
      {
        subject,
        text,
        // Keyed on the refund row, not the order: a second, independent refund on the same
        // order must still notify, and a genuine retry of the *same* settlement (a replayed
        // webhook, or the cron re-observing an already-PROCESSED row) must not.
        idempotencyKey: `refund-${input.refundId}`,
      },
      { orderId: input.orderId }
    );
  } catch (err) {
    console.error(`[notify] notifyRefundIssued failed for order ${input.orderId}`, err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Logging
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A logging failure must never fail the send. Returns an empty id and lets delivery continue —
 * a missing audit row is a much cheaper problem than a ticket email that was not sent because
 * the log table was briefly unavailable.
 */
async function createLog(input: {
  orgId: string;
  channel: NotificationChannel;
  type: NotificationType;
  toEmail?: string | null;
  toPhone?: string | null;
  subject: string | null;
  body: string;
  context: NotifyContext;
}): Promise<string> {
  try {
    const row = await prisma.notificationLog.create({
      data: {
        orgId: input.orgId,
        channel: input.channel,
        type: input.type,
        status: "PENDING",
        toEmail: input.toEmail ?? null,
        toPhone: input.toPhone ?? null,
        subject: input.subject,
        // Bounded: the body is here for support ("what did we actually send them"), not as a
        // second copy of the email.
        body: input.body.slice(0, 4000),
        orderId: input.context.orderId ?? null,
        ticketId: input.context.ticketId ?? null,
      },
      select: { id: true },
    });
    return row.id;
  } catch (err) {
    console.error("[notify] could not write NotificationLog", err);
    return "";
  }
}

async function finishLog(
  id: string,
  result: { ok: boolean; error?: string; providerMessageId?: string | null }
): Promise<void> {
  if (!id) return;
  try {
    await prisma.notificationLog.update({
      where: { id },
      data: {
        status: result.ok ? "SENT" : "FAILED",
        sentAt: result.ok ? new Date() : null,
        providerMessageId: result.providerMessageId ?? null,
        error: result.error?.slice(0, 1000) ?? null,
      },
    });
  } catch (err) {
    console.error("[notify] could not finalise NotificationLog", err);
  }
}
