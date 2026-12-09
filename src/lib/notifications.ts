import type { NotificationChannel, NotificationType } from "@prisma/client";
import { isAgentMailConfigured, sendEmail, type EmailAttachment } from "@/lib/agentmail";
import {
  isWhatsAppConfigured,
  normalizePhoneE164,
  sendWhatsAppTemplate,
} from "@/lib/whatsapp-hub";
import { formatPaise } from "@/components/format";
import { renderRefundIssuedHtml } from "@/lib/email/refund-issued";
import { renderTransferCancelledHtml } from "@/lib/email/transfer-cancelled";
import { renderTransferCompletedIncomingHtml } from "@/lib/email/transfer-completed-incoming";
import { renderTransferCompletedOutgoingHtml } from "@/lib/email/transfer-completed-outgoing";
import { renderTransferOfferHtml } from "@/lib/email/transfer-offer";
import { prisma } from "@/lib/prisma";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import { loadWhatsAppSwitch } from "@/lib/whatsapp-switch";
import { WHATSAPP_OFF_REASON } from "@/lib/whatsapp-switch-rules";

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
 * `deliverWhatsApp()` sends through `src/lib/whatsapp-hub.ts` — the central IntelliForge hub on
 * Fly, where EventsForge is tenant `events`. It holds no Meta secrets itself. When the hub env
 * is unset (`isWhatsAppConfigured()` false) it still returns NOT_CONFIGURED and logs it, exactly
 * as before — the app must boot with the integration entirely unset. Only approved templates go
 * out; there is no free-text path, because outside Meta's 24h customer-initiated window a
 * template is the only thing the hub can deliver. See
 * `.claude/skills/otp-whatsapp-tenant-integration/SKILL.md`.
 *
 * ── Transactional vs promotional ────────────────────────────────────────────
 *
 * Every call defaults to `kind: "TRANSACTIONAL"` — a ticket, a refund receipt, a transfer
 * notice — and is never gated on marketing consent. A `kind: "PROMOTIONAL"` call is refused
 * entirely, before any channel is attempted, unless `NotificationPreference.marketingOptIn` is
 * set for the recipient. The two consents are stored on separate columns for a reason: the
 * checkout box that lets someone receive their ticket must never double as a newsletter
 * sign-up, and a marketing opt-out must never take ticket delivery down with it.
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

/**
 * TRANSACTIONAL (the default) is anything the recipient must receive regardless of marketing
 * consent — a ticket, a refund. PROMOTIONAL is gated on `NotificationPreference.marketingOptIn`
 * and refused on every channel, with no log row, when consent is absent. Never infer this from
 * `NotificationType` — collapsing the two is exactly the bug this flag exists to prevent.
 */
export type NotifyKind = "TRANSACTIONAL" | "PROMOTIONAL";

export type NotifyContext = {
  orderId?: string | null;
  ticketId?: string | null;
  kind?: NotifyKind;
};

export type RenderedMessage = {
  subject: string;
  text: string;
  html?: string;
  /** Short form for WhatsApp, which has no subject and a much tighter length budget. */
  short?: string;
  /**
   * Email-only. Inline images referenced from `html` as `cid:{contentId}`; WhatsApp ignores
   * these entirely, which is correct — it cannot carry them and the text half stands alone.
   */
  attachments?: EmailAttachment[];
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
  if ((context.kind ?? "TRANSACTIONAL") === "PROMOTIONAL") {
    const consented = await hasMarketingConsent(recipient);
    if (!consented) {
      // No row, no call, on any channel — refusing an un-opted-in promotional send is not a
      // delivery failure, and logging it as FAILED would make a working integration look
      // broken. Checked before email or WhatsApp is touched, the same way WhatsApp opt-in is
      // checked below before that channel is attempted.
      return { delivered: false, outcomes: [] };
    }
  }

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
    attachments: message.attachments,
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
 * The WhatsApp channel, via the central hub (`src/lib/whatsapp-hub.ts`). Never throws — every
 * failure mode (unconfigured, bad phone, no approved template, hub error) comes back as a
 * FAILED log row and a `skipped`/`ok:false` outcome, exactly like `deliverEmail()`.
 *
 * The app holds no Meta secrets; it is tenant `events` of the hub on Fly, which requires opt-in
 * before it will send to a contact — `notify()` already gates the call on
 * `recipient.whatsappOptIn` before this function runs, but the hub keeps its own opt-in state
 * too, and disagreement between them surfaces here as an ordinary HTTP_ERROR from the hub, not a
 * thrown exception.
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

  if (!isWhatsAppConfigured()) {
    const error =
      "WhatsApp hub is not configured (WHATSAPP_HUB_URL / WHATSAPP_HUB_API_KEY — see src/lib/whatsapp-hub.ts)";
    await finishLog(log, { ok: false, error });
    return { channel: "WHATSAPP", ok: false, skipped: true, error: "NOT_CONFIGURED", logId: log };
  }

  // The same four switches the Omnly outbox obeys (src/lib/whatsapp-switch.ts). Checked after the
  // hub guard so an unconfigured hub — every deployment today — costs no query.
  const gate = await loadWhatsAppSwitch(recipient.orgId);
  if (!gate.enabled) {
    const error = WHATSAPP_OFF_REASON[gate.offBy!];
    await finishLog(log, { ok: false, error });
    return { channel: "WHATSAPP", ok: false, skipped: true, error: "SWITCHED_OFF", logId: log };
  }

  const phone = normalizePhoneE164(recipient.phone);
  if (!phone) {
    const error = "recipient phone is not a usable E.164 / Indian number";
    await finishLog(log, { ok: false, error });
    return { channel: "WHATSAPP", ok: false, skipped: true, error, logId: log };
  }

  // Only approved templates, never free text — outside Meta's 24h customer-initiated window a
  // template is the only thing that delivers. Each `NotificationType` needs its own approved
  // template name, supplied as `WHATSAPP_TEMPLATE_{TYPE}`; a type with none configured is a
  // logged FAILED rather than a guess at which template might apply.
  const templateName = whatsAppTemplateNameFor(type);
  if (!templateName) {
    const error = `no approved WhatsApp template configured for ${type} (set WHATSAPP_TEMPLATE_${type})`;
    await finishLog(log, { ok: false, error });
    return { channel: "WHATSAPP", ok: false, skipped: true, error, logId: log };
  }

  // The short form carries the one thing WhatsApp can actually deliver here — a link — as a
  // template variable. It is never interpolated into free-form text.
  const body = (message.short ?? message.text).slice(0, 1024);

  const result = await sendWhatsAppTemplate({ to: phone, templateName, bodyParams: [body] });

  if (!result.ok) {
    await finishLog(log, { ok: false, error: result.error });
    return { channel: "WHATSAPP", ok: false, skipped: false, error: result.error, logId: log };
  }

  await finishLog(log, { ok: true, providerMessageId: result.waMessageId });
  return {
    channel: "WHATSAPP",
    ok: true,
    skipped: false,
    providerMessageId: result.waMessageId,
    logId: log,
  };
}

/** `NotificationType` (a schema enum) → the env var naming an approved hub template. */
function whatsAppTemplateNameFor(type: NotificationType): string | null {
  const value = process.env[`WHATSAPP_TEMPLATE_${type}`];
  return value && value.trim().length > 0 ? value.trim() : null;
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
        html: renderRefundIssuedHtml({
          buyerName: order.buyerName,
          amount,
          orderReference: order.reference,
          orgName: order.org?.name ?? "EventsForge",
          supportEmail: order.org?.supportEmail ?? null,
        }),
        // Keyed on the refund row, not the order: a second, independent refund on the same
        // order must still notify, and a genuine retry of the *same* settlement (a replayed
        // webhook, or the cron re-observing an already-PROCESSED row) must not.
        //
        // Deliberately NOT hashed on `text`/`html` the way the ticket-delivery key is — a
        // refund's content never changes between sends the way a corrected ticket link might,
        // so there is nothing for a content hash to distinguish here.
        idempotencyKey: `refund-${input.refundId}`,
      },
      { orderId: input.orderId }
    );
  } catch (err) {
    console.error(`[notify] notifyRefundIssued failed for order ${input.orderId}`, err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Marketing consent
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether *any* `NotificationPreference` row matching this recipient's email or phone has
 * opted in to marketing. Fails closed: a lookup error means "not consented", never "assume
 * yes" — a missed promotional send is a cheap problem, an unconsented one is a legal one.
 *
 * Deliberately not exported. The only legitimate caller is `notify()`'s own gate; nothing else
 * should be deciding whether a send counts as promotional.
 */
async function hasMarketingConsent(recipient: NotifyRecipient): Promise<boolean> {
  const email = recipient.email?.trim() || null;
  const phone = recipient.phone?.trim() || null;
  if (!email && !phone) return false;

  try {
    const rows = await prisma.notificationPreference.findMany({
      where: {
        OR: [
          ...(email ? [{ email }] : []),
          ...(phone ? [{ phone }] : []),
        ],
      },
      select: { marketingOptIn: true },
    });
    return rows.some((r) => r.marketingOptIn);
  } catch (err) {
    console.error("[notify] hasMarketingConsent lookup failed", err);
    return false;
  }
}

/**
 * Record (or withdraw) marketing consent for an email and/or phone. This is the only writer of
 * `NotificationPreference.marketingOptIn` — call it from the checkout consent checkbox and any
 * later preference-centre unsubscribe, never write the column directly.
 *
 * `marketingOptInAt` is set together with the flag on the way IN, never independently: the DB
 * CHECK `NotificationPreference_marketing_consent_dated` requires the timestamp whenever the flag
 * is true, and this function is what keeps that pair atomic from the caller's point of view.
 *
 * **Opting out leaves the timestamp standing.** It is not a stale field — it is the record that
 * this person did once agree, and when. Clearing it destroys the only evidence of consent at the
 * exact moment somebody is most likely to later dispute having given it, and an unsubscribe is a
 * withdrawal of permission, not a retraction of history. The CHECK is deliberately asymmetric
 * (`flag = false OR timestamp IS NOT NULL`) to allow precisely this, and the migration that added
 * it says so. Re-consenting overwrites it with the newer date, which is the one that matters.
 *
 * Upserts by email when one is given (setting phone alongside it if also given), falling back
 * to phone alone otherwise. `email` and `phone` are independent `@unique` columns on the same
 * model, not a composite key, so a caller that only ever has one of the two still gets a
 * correct row rather than a failed write.
 */
export async function recordMarketingConsent(input: {
  email?: string | null;
  phone?: string | null;
  optIn: boolean;
  now?: Date;
}): Promise<{ ok: boolean; error?: string }> {
  const email = input.email?.trim() || null;
  const phone = input.phone?.trim() || null;
  if (!email && !phone) {
    return { ok: false, error: "at least one of email or phone is required" };
  }

  // Written only when consent is GIVEN. On withdrawal the field is omitted from the update
  // entirely, so whatever date is already there survives — see the note above.
  const stamp = input.optIn ? { marketingOptInAt: input.now ?? new Date() } : {};

  try {
    if (email) {
      await prisma.notificationPreference.upsert({
        where: { email },
        // A row created by an opt-OUT has never consented, so it correctly starts with a null
        // timestamp; the CHECK permits that because the flag is false.
        create: { email, phone, marketingOptIn: input.optIn, ...stamp },
        update: { marketingOptIn: input.optIn, ...stamp, ...(phone ? { phone } : {}) },
      });
    } else if (phone) {
      await prisma.notificationPreference.upsert({
        where: { phone },
        create: { phone, marketingOptIn: input.optIn, ...stamp },
        update: { marketingOptIn: input.optIn, ...stamp },
      });
    }
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("[notify] recordMarketingConsent failed", err);
    return { ok: false, error };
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

// ─────────────────────────────────────────────────────────────────────────────
// Ticket transfers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The claim link, to the incoming holder. **The ticket has not moved yet.**
 *
 * This email is entirely a link, so it goes through `unusableBaseUrl()` for the same reason
 * ticket delivery does — a claim link pointing at localhost is dead and indistinguishable from a
 * live one until it is tapped.
 *
 * Returns whether it sent, unlike the other notifiers here. The caller needs to know: a transfer
 * whose claim email never arrived is an offer nobody can accept, and the sender should be told
 * rather than left believing it is on its way.
 */
export async function notifyTransferRequested(input: {
  orgId: string;
  transferId: string;
  ticketId: string;
  claimToken: string;
  toEmail: string;
  toName?: string | null;
  fromName: string;
  eventTitle: string;
  eventWhen: string;
  eventWhere: string;
  expiresAt: Date;
  timezone: string;
}): Promise<{ sent: boolean; error: string | null }> {
  try {
    const base = siteUrl();
    const unusable = unusableBaseUrl(base);
    if (unusable) return { sent: false, error: unusable };

    const link = `${base}/transfer/${input.claimToken}`;
    const org = await prisma.organization.findUnique({
      where: { id: input.orgId },
      select: { name: true, supportEmail: true },
    });
    const until = new Intl.DateTimeFormat("en-IN", {
      timeZone: input.timezone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(input.expiresAt);

    const subject = `${input.fromName} has passed you a ticket for ${input.eventTitle}`;
    const text = [
      `Hi${input.toName ? ` ${input.toName}` : ""},`,
      ``,
      `${input.fromName} cannot attend ${input.eventTitle} and has offered you their ticket.`,
      ``,
      `When: ${input.eventWhen}`,
      `Where: ${input.eventWhere}`,
      ``,
      `Claim it here — you will be asked for your name and a few details:`,
      `  ${link}`,
      ``,
      `This link expires ${until}. Until you claim it, the ticket stays with ${input.fromName}.`,
      ``,
      `Keep this link private; whoever opens it gets the ticket.`,
      org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
      ``,
      `— ${org?.name ?? "EventsForge"}`,
    ].join("\n");

    const result = await notify(
      {
        orgId: input.orgId,
        name: input.toName ?? null,
        email: input.toEmail,
        phone: null,
        whatsappOptIn: false,
      },
      "TICKET_TRANSFER_REQUESTED",
      {
        subject,
        text,
        html: renderTransferOfferHtml({
          fromName: input.fromName,
          toName: input.toName ?? null,
          eventTitle: input.eventTitle,
          eventWhen: input.eventWhen,
          eventWhere: input.eventWhere,
          link,
          expiresAt: until,
          orgName: org?.name ?? "EventsForge",
          supportEmail: org?.supportEmail ?? null,
        }),
        // Keyed on the transfer row. A re-offer to the same person after a withdrawal is a new
        // row and therefore a new key, so it genuinely sends.
        idempotencyKey: `transfer-req-${input.transferId}`,
      },
      { ticketId: input.ticketId }
    );

    if (!result.delivered) {
      const reason = result.outcomes.map((o) => `${o.channel}: ${o.error ?? "failed"}`).join("; ");
      return { sent: false, error: reason || "No channel delivered" };
    }
    return { sent: true, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[notify] notifyTransferRequested failed for ${input.transferId}`, err);
    return { sent: false, error: message };
  }
}

/**
 * Both sides, after the claim lands.
 *
 * The outgoing holder is told **because their link is already dead** — silently revoking
 * somebody's ticket and letting them discover it at the door is the failure this prevents. The
 * incoming holder gets their wallet link, which is the actual ticket.
 *
 * Never throws: the ticket has already changed hands by the time this runs, and an email problem
 * must not unwind that.
 */
export async function notifyTransferCompleted(input: {
  orgId: string;
  transferId: string;
  ticketId: string;
  ticketToken: string;
  ticketCode: string;
  eventTitle: string;
  eventWhen: string;
  eventWhere: string;
  toEmail: string;
  toName: string;
  fromEmail: string | null;
  fromName: string;
}): Promise<void> {
  const base = siteUrl();
  if (unusableBaseUrl(base)) {
    console.error(
      `[notify] TICKET_TRANSFER_COMPLETED for ${input.transferId}: unusable origin, not sent`
    );
    return;
  }
  const org = await prisma.organization
    .findUnique({ where: { id: input.orgId }, select: { name: true, supportEmail: true } })
    .catch(() => null);
  const orgName = org?.name ?? "EventsForge";
  const link = `${base}/t/${input.ticketToken}`;

  try {
    await notify(
      {
        orgId: input.orgId,
        name: input.toName,
        email: input.toEmail,
        phone: null,
        whatsappOptIn: false,
      },
      "TICKET_TRANSFER_COMPLETED",
      {
        subject: `Your ticket for ${input.eventTitle}`,
        text: [
          `Hi ${input.toName},`,
          ``,
          `The ticket ${input.fromName} offered you for ${input.eventTitle} is now yours.`,
          ``,
          `When: ${input.eventWhen}`,
          `Where: ${input.eventWhere}`,
          `Ticket: ${input.ticketCode}`,
          ``,
          `Open this on your phone and show the QR code at the door:`,
          `  ${link}`,
          ``,
          `Screenshot it — it works without a connection. Keep it private; it is your ticket.`,
          org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
          ``,
          `— ${orgName}`,
        ].join("\n"),
        html: renderTransferCompletedIncomingHtml({
          toName: input.toName,
          fromName: input.fromName,
          eventTitle: input.eventTitle,
          eventWhen: input.eventWhen,
          eventWhere: input.eventWhere,
          ticketCode: input.ticketCode,
          link,
          orgName,
          supportEmail: org?.supportEmail ?? null,
        }),
        idempotencyKey: `transfer-done-to-${input.transferId}`,
      },
      { ticketId: input.ticketId }
    );
  } catch (err) {
    console.error(`[notify] transfer-completed (incoming) failed for ${input.transferId}`, err);
  }

  if (!input.fromEmail) return;
  try {
    await notify(
      {
        orgId: input.orgId,
        name: input.fromName,
        email: input.fromEmail,
        phone: null,
        whatsappOptIn: false,
      },
      "TICKET_TRANSFER_COMPLETED",
      {
        subject: `You transferred your ticket for ${input.eventTitle}`,
        text: [
          `Hi ${input.fromName},`,
          ``,
          `${input.toName} has claimed your ticket for ${input.eventTitle}.`,
          ``,
          `Your old ticket link no longer works, and ${input.toName} will be admitted in your`,
          `place. If this was not you, reply to this email straight away.`,
          org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
          ``,
          `— ${orgName}`,
        ].join("\n"),
        html: renderTransferCompletedOutgoingHtml({
          fromName: input.fromName,
          toName: input.toName,
          eventTitle: input.eventTitle,
          orgName,
          supportEmail: org?.supportEmail ?? null,
        }),
        idempotencyKey: `transfer-done-from-${input.transferId}`,
      },
      { ticketId: input.ticketId }
    );
  } catch (err) {
    console.error(`[notify] transfer-completed (outgoing) failed for ${input.transferId}`, err);
  }
}

/**
 * The offer was withdrawn before it was claimed. Tells the invitee, so a dead link is explained
 * rather than merely broken.
 */
export async function notifyTransferCancelled(input: {
  orgId: string;
  transferId: string;
  ticketId: string;
  toEmail: string;
  toName: string | null;
  fromName: string;
  eventTitle: string;
}): Promise<void> {
  try {
    const org = await prisma.organization.findUnique({
      where: { id: input.orgId },
      select: { name: true, supportEmail: true },
    });
    await notify(
      {
        orgId: input.orgId,
        name: input.toName,
        email: input.toEmail,
        phone: null,
        whatsappOptIn: false,
      },
      "TICKET_TRANSFER_CANCELLED",
      {
        subject: `The ticket offer for ${input.eventTitle} was withdrawn`,
        text: [
          `Hi${input.toName ? ` ${input.toName}` : ""},`,
          ``,
          `${input.fromName} has withdrawn the ticket they offered you for ${input.eventTitle}.`,
          `The claim link no longer works.`,
          org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
          ``,
          `— ${org?.name ?? "EventsForge"}`,
        ].join("\n"),
        html: renderTransferCancelledHtml({
          toName: input.toName,
          fromName: input.fromName,
          eventTitle: input.eventTitle,
          orgName: org?.name ?? "EventsForge",
          supportEmail: org?.supportEmail ?? null,
        }),
        idempotencyKey: `transfer-cancelled-${input.transferId}`,
      },
      { ticketId: input.ticketId }
    );
  } catch (err) {
    console.error(`[notify] notifyTransferCancelled failed for ${input.transferId}`, err);
  }
}
