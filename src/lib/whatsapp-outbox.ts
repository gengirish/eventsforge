import "server-only";
import { after } from "next/server";
import { Prisma, type NotificationStatus } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  getOmnlyConfig,
  getOmnlyTemplateWid,
  OMNLY_WID_ENV,
  readReminderOffsets,
  REMINDER_TYPE_BY_OFFSET,
  type OmnlyNotificationType,
} from "@/lib/omnly/config";
import { sendTemplate, type OmnlyDeps } from "@/lib/omnly/client";
import { splitE164 } from "@/lib/omnly/phone";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import { adoptOrphanReceipts } from "@/lib/whatsapp-receipts";
import { WHATSAPP_RESEND_COOLDOWN_MS } from "@/lib/whatsapp-status";
import {
  loadPlatformGates,
  loadWhatsAppSwitch,
  newWhatsAppSwitchCache,
  type WhatsAppSwitchCache,
} from "@/lib/whatsapp-switch";
import { WHATSAPP_OFF_REASON } from "@/lib/whatsapp-switch-rules";
import {
  bookingConfirmedTemplate,
  eventCancelledTemplate,
  eventReminderTemplate,
  eventUpdatedTemplate,
  organiserNewBookingTemplate,
  type ScheduleChange,
  type TemplateEvent,
  type TemplateMessage,
} from "@/lib/notification-templates";

/**
 * The WhatsApp outbox: transactional messages sent through Omnly, recorded on `NotificationLog`.
 *
 * ── Why an outbox and not `notify()` ─────────────────────────────────────────────────────────────
 *
 * `notify()` sends synchronously, in the caller's request, and fits email: one rendered body, one
 * call. A WhatsApp template is not a body — it is a template id plus numbered variables — and three
 * of these messages are *scheduled* (a reminder a day before the event) or *fanned out* (every
 * attendee of a rescheduled event), which no request should do inline. So a WhatsApp notification
 * is written QUEUED with a send time and a unique idempotency key, and `dispatchDueNotifications()`
 * sends it. `notify()` keeps email and the legacy hub path; this module is the only thing that
 * calls the Omnly client outside `scripts/`.
 *
 * ── The four rules ───────────────────────────────────────────────────────────────────────────────
 *
 *   1. **Nothing here throws to its caller.** The callers are the ticket-delivery path (after a
 *      payment commits), an organizer's event edit and a cron. Every failure becomes a row status.
 *   2. **The idempotency key is the guard, not a read.** `{TYPE}:{orderId|ticketId|eventId[:vN]}:{e164}`
 *      is unique in Postgres, so a replayed webhook, a reconcile retry and a resend all land on
 *      the row that already exists. A conflict returns that row; it is not an error.
 *   3. **The WhatsApp switch is read twice** — at enqueue (off → `SKIPPED_DISABLED`, as the brief
 *      says) and again at send time, so turning it off stops what is already queued instead of
 *      only what comes next. A due row found while it is off is recorded as skipped, not left
 *      queued to go out in a burst the day it is switched back on. "The switch" is four gates
 *      since 2026-12-09 — the deployment's `WHATSAPP_NOTIFICATIONS_ENABLED`, the operator's
 *      platform switch, the operator's per-org block and the organizer's own switch — and
 *      `loadWhatsAppSwitch()` (src/lib/whatsapp-switch.ts) is the only reader of all four.
 *   4. **Consent is checked twice as well** — at enqueue, and again just before the call, because a
 *      reminder queued at checkout may be due weeks after the buyer replied STOP.
 *
 * ── Scheduling ───────────────────────────────────────────────────────────────────────────────────
 *
 * Vercel Hobby allows a daily cron at most (CLAUDE.md, "Crons"), so there is no per-minute
 * dispatcher. Two things drive it instead:
 *   - `runAfterResponse()` — `after()` from `next/server`, once a booking's response has gone out
 *     or an organizer's edit has saved. A ticket arrives in seconds, and the buyer's request never
 *     waits on Omnly.
 *   - the daily `reconcile-orders` tick, which sends whatever is due (reminders, retries) and
 *     catches up any order whose after-response enqueue never ran.
 * A reminder is therefore sent at the first dispatch *at or after* its time. The dispatcher cancels
 * one whose event has already started rather than sending a reminder for something under way.
 *
 * ── What a row's columns mean here ───────────────────────────────────────────────────────────────
 *
 * `status`: QUEUED → PENDING (claimed; the brief's "sending") → SENT, then DELIVERED / READ from
 * receipts (Phase 4). FAILED is terminal. A retryable failure goes back to QUEUED with a later
 * `scheduledFor`. CANCELLED means "no longer true or no longer wanted" — a reminder for a cancelled
 * event, a ticket that was transferred before its message went out.
 *
 * `payload` holds the template variables, frozen at enqueue — and for a TICKET_ISSUED row the
 * ticket's bearer token (the URL button suffix). It must never reach a DTO.
 */

type Env = Readonly<Record<string, string | undefined>>;

export type OutboxDeps = {
  /** Read for the flag, template ids and reminder offsets. Defaults to `process.env`. */
  env?: Env;
  /** Passed straight to the Omnly client — tests inject a mocked `fetch` here. */
  omnly?: OmnlyDeps;
  now?: () => Date;
  random?: () => number;
  /** Memo for the WhatsApp switches; the dispatcher makes one per run. */
  switches?: WhatsAppSwitchCache;
};

function switchDeps(deps: OutboxDeps) {
  return { env: deps.env, cache: deps.switches };
}

function nowOf(deps: OutboxDeps): Date {
  return deps.now ? deps.now() : new Date();
}

/** Dispatcher-level retries, counted by `NotificationLog.attempts`. The client retries inside each. */
export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_BATCH_SIZE = 50;
/** A row claimed this long ago and still PENDING belongs to a dispatcher that died. */
export const OUTBOX_STALE_CLAIM_MS = 15 * 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_CAP_MS = 6 * 60 * 60_000;
/** How far back the daily sweep looks for paid orders whose enqueue may never have run. */
export const OUTBOX_CATCH_UP_WINDOW_MS = 48 * 60 * 60_000;

// ── Payload ──────────────────────────────────────────────────────────────────────────────────────

const messagePayloadSchema = z.object({
  kind: z.literal("MESSAGE"),
  bodyValues: z.record(z.string(), z.string()),
  buttonParamValue: z.string().optional(),
  /** `Event.scheduleVersion` the message was written for — reminders and updates only. */
  scheduleVersion: z.number().int().optional(),
});

const fanoutPayloadSchema = z.object({
  kind: z.literal("FANOUT"),
  scheduleVersion: z.number().int(),
  change: z.object({ time: z.boolean(), venue: z.boolean() }).optional(),
});

const payloadSchema = z.discriminatedUnion("kind", [messagePayloadSchema, fanoutPayloadSchema]);

export type MessagePayload = z.infer<typeof messagePayloadSchema>;
export type FanoutPayload = z.infer<typeof fanoutPayloadSchema>;

function messagePayload(message: TemplateMessage, scheduleVersion?: number): MessagePayload {
  return {
    kind: "MESSAGE",
    bodyValues: message.bodyValues,
    ...(message.buttonParamValue ? { buttonParamValue: message.buttonParamValue } : {}),
    ...(scheduleVersion !== undefined ? { scheduleVersion } : {}),
  };
}

/** What support reads on the row. The variables in order — never the button suffix (a credential). */
function describeMessage(payload: MessagePayload): string {
  return Object.keys(payload.bodyValues)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => payload.bodyValues[k])
    .join(" · ")
    .slice(0, 4000);
}

// ── Idempotency keys ─────────────────────────────────────────────────────────────────────────────

export const outboxKey = {
  ticketIssued: (ticketId: string, phone: string) => `TICKET_ISSUED:${ticketId}:${phone}`,
  organiserNewOrder: (orderId: string, phone: string) => `ORGANIZER_NEW_ORDER:${orderId}:${phone}`,
  reminder: (type: "EVENT_REMINDER_24H" | "EVENT_REMINDER_2H", orderId: string, version: number, phone: string) =>
    `${type}:${orderId}:v${version}:${phone}`,
  eventUpdated: (orderId: string, version: number, phone: string) => `EVENT_UPDATED:${orderId}:v${version}:${phone}`,
  /** Keyed on when it was cancelled, so a cancel → reopen → cancel tells people the second time. */
  eventCancelled: (orderId: string, cancelledAtMs: number, phone: string) =>
    `EVENT_CANCELLED:${orderId}:c${cancelledAtMs}:${phone}`,
  updateFanout: (eventId: string, version: number) => `EVENT_UPDATED:${eventId}:v${version}:fanout`,
  cancelFanout: (eventId: string, cancelledAtMs: number) => `EVENT_CANCELLED:${eventId}:c${cancelledAtMs}:fanout`,
} as const;

// ── Consent ──────────────────────────────────────────────────────────────────────────────────────

export type ConsentRow = {
  whatsappOptIn: boolean;
  whatsappOptInAt: Date | null;
  whatsappOptOutAt: Date | null;
};

/**
 * Opted in, with a date, and not withdrawn since. A STOP after the tick wins; a later tick after a
 * STOP wins back — whichever is newer is the person's current answer.
 */
export function hasWhatsAppConsent(row: ConsentRow | null | undefined): boolean {
  if (!row || !row.whatsappOptIn || !row.whatsappOptInAt) return false;
  return !row.whatsappOptOutAt || row.whatsappOptOutAt < row.whatsappOptInAt;
}

async function attendeeConsents(phone: string): Promise<boolean> {
  const row = await prisma.notificationPreference.findUnique({
    where: { phone },
    select: { whatsappOptIn: true, whatsappOptInAt: true, whatsappOptOutAt: true },
  });
  return hasWhatsAppConsent(row);
}

/**
 * An organiser's number needs no checkout tick — the OWNER typing it into settings is the consent —
 * but a STOP sent from it (Phase 4b) is still an instruction to stop, and it wins until a later
 * opt-in supersedes it. Re-enabling from settings is a Phase 5 decision.
 */
async function organiserOptedOut(phone: string): Promise<boolean> {
  const row = await prisma.notificationPreference.findUnique({
    where: { phone },
    select: { whatsappOptIn: true, whatsappOptInAt: true, whatsappOptOutAt: true },
  });
  return !!row?.whatsappOptOutAt && !hasWhatsAppConsent(row);
}

// ── enqueueNotification ──────────────────────────────────────────────────────────────────────────

export type EnqueueInput = {
  orgId: string;
  type: OmnlyNotificationType;
  toPhone: string;
  idempotencyKey: string;
  scheduledFor: Date;
  orderId?: string | null;
  ticketId?: string | null;
  eventId?: string | null;
  payload: MessagePayload;
} & (
  | {
      /**
       * Sent only when BOTH hold: this booking's checkout box was ticked (`bookingConsent`, from
       * `Order.whatsappOptIn`) and the number has not withdrawn consent since
       * (`NotificationPreference`). Required, so a new caller cannot forget the booking's half.
       */
      recipientRole: "ATTENDEE";
      bookingConsent: boolean;
    }
  | {
      /**
       * `toPhone` is the org's own `notificationPhone`, which an OWNER set — that setting is the
       * consent — unless the number has since replied STOP.
       */
      recipientRole: "ORGANIZER";
    }
);

export type EnqueueResult =
  | { ok: true; id: string; status: NotificationStatus; created: boolean }
  | { ok: false; error: string };

/**
 * Write one WhatsApp notification, or return the one already written under the same key.
 *
 * Status on creation, in this order:
 *   - SKIPPED_NO_CONSENT — a booking whose WhatsApp box was not ticked, a number that has opted
 *                          out since (STOP), or an organiser number that replied STOP;
 *   - FAILED             — a number Omnly cannot address (outside India), so it is visible;
 *   - SKIPPED_DISABLED   — a WhatsApp switch is off (deployment, platform, operator block, or the
 *                          organizer's own — `loadWhatsAppSwitch()`), the reason naming which;
 *   - QUEUED             — everything else, due at `scheduledFor`.
 * Consent is decided before the switch so a row says the more permanent of the two reasons.
 */
export async function enqueueNotification(input: EnqueueInput, deps: OutboxDeps = {}): Promise<EnqueueResult> {
  try {
    const existing = await prisma.notificationLog.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { id: true, status: true },
    });
    if (existing) return { ok: true, id: existing.id, status: existing.status, created: false };

    let status: NotificationStatus;
    let error: string | null = null;
    // The reason is recorded with the skip, so the organiser's notifications list can say *why*
    // nothing was sent rather than only that it was not.
    const noConsentReason =
      input.recipientRole === "ATTENDEE"
        ? !input.bookingConsent
          ? "The buyer did not tick WhatsApp on this booking"
          : !(await attendeeConsents(input.toPhone))
            ? "This number has not agreed to WhatsApp, or replied STOP"
            : null
        : (await organiserOptedOut(input.toPhone))
          ? "The organiser's number replied STOP"
          : null;
    if (noConsentReason) {
      status = "SKIPPED_NO_CONSENT";
      error = noConsentReason;
    } else {
      const phone = splitE164(input.toPhone);
      const gate = phone.ok ? await loadWhatsAppSwitch(input.orgId, switchDeps(deps)) : null;
      if (!phone.ok) {
        status = "FAILED";
        error = phone.error;
      } else if (gate && !gate.enabled) {
        status = "SKIPPED_DISABLED";
        error = WHATSAPP_OFF_REASON[gate.offBy!];
      } else {
        status = "QUEUED";
      }
    }

    return await insertOrFind({
      orgId: input.orgId,
      channel: "WHATSAPP",
      type: input.type,
      status,
      recipientRole: input.recipientRole,
      toPhone: input.toPhone,
      body: describeMessage(input.payload),
      orderId: input.orderId ?? null,
      ticketId: input.ticketId ?? null,
      eventId: input.eventId ?? null,
      payload: input.payload as Prisma.InputJsonValue,
      idempotencyKey: input.idempotencyKey,
      scheduledFor: input.scheduledFor,
      error,
    });
  } catch (err) {
    console.error(`[whatsapp] enqueue failed for ${input.type}`, errorName(err));
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Insert; on a unique conflict, the row that won. Never a second row, never a throw for a replay. */
async function insertOrFind(data: Prisma.NotificationLogUncheckedCreateInput): Promise<EnqueueResult> {
  try {
    const row = await prisma.notificationLog.create({ data, select: { id: true, status: true } });
    return { ok: true, id: row.id, status: row.status, created: true };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const row = await prisma.notificationLog.findUnique({
        where: { idempotencyKey: data.idempotencyKey! },
        select: { id: true, status: true },
      });
      if (row) return { ok: true, id: row.id, status: row.status, created: false };
    }
    throw err;
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// ── Domain loaders ───────────────────────────────────────────────────────────────────────────────

const EVENT_SELECT = {
  id: true,
  orgId: true,
  title: true,
  status: true,
  startsAt: true,
  endsAt: true,
  timezone: true,
  isOnline: true,
  venueName: true,
  city: true,
  scheduleVersion: true,
  cancelledAt: true,
} as const;

type EventRow = Prisma.EventGetPayload<{ select: typeof EVENT_SELECT }>;

function templateEvent(event: EventRow): TemplateEvent {
  return {
    title: event.title,
    startsAt: event.startsAt,
    timezone: event.timezone,
    isOnline: event.isOnline,
    venueName: event.venueName,
    city: event.city,
  };
}

type ReminderOrder = { id: string; orgId: string; reference: string; buyerName: string; buyerPhone: string };

/** Every configured reminder whose time is still ahead. A booking made 3 hours out gets no 24h one. */
async function enqueueReminders(
  order: ReminderOrder,
  event: EventRow,
  deps: OutboxDeps
): Promise<EnqueueResult[]> {
  const now = nowOf(deps);
  const results: EnqueueResult[] = [];
  for (const offset of readReminderOffsets(deps.env).offsets) {
    const at = new Date(event.startsAt.getTime() - offset * 60 * 60_000);
    if (at <= now) continue;
    const type = REMINDER_TYPE_BY_OFFSET[offset];
    results.push(
      await enqueueNotification(
        {
          orgId: order.orgId,
          type,
          recipientRole: "ATTENDEE",
          bookingConsent: true, // only reached for a ticked booking — see enqueueOrderWhatsApp()
          toPhone: order.buyerPhone,
          idempotencyKey: outboxKey.reminder(type, order.id, event.scheduleVersion, order.buyerPhone),
          scheduledFor: at,
          orderId: order.id,
          eventId: event.id,
          payload: messagePayload(
            eventReminderTemplate({ buyerName: order.buyerName, event: templateEvent(event), reference: order.reference }),
            event.scheduleVersion
          ),
        },
        deps
      )
    );
  }
  return results;
}

// ── Trigger 1: a paid order ──────────────────────────────────────────────────────────────────────

export type OrderEnqueueSummary = { attempted: boolean; results: EnqueueResult[] };

/**
 * Everything a paid order sends over WhatsApp: one TICKET_ISSUED per ticket the buyer still holds,
 * the reminders, and the organiser's new-booking notice. Idempotent — every row is keyed — so the
 * ticket-delivery path, a reconcile retry and a dashboard resend may all call it.
 *
 * One message per **ticket**, not per order: the template's URL button carries one wallet link,
 * and each ticket has its own. A ticket that has been transferred is skipped — its token now belongs
 * to somebody else, and sending it to the buyer is the credential leak `groupByCurrentHolder()`
 * exists to prevent on the email side.
 */
export async function enqueueOrderWhatsApp(orderId: string, deps: OutboxDeps = {}): Promise<OrderEnqueueSummary> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orgId: true,
        eventId: true,
        reference: true,
        status: true,
        buyerName: true,
        buyerPhone: true,
        whatsappOptIn: true,
        totalPaise: true,
        org: { select: { notificationPhone: true } },
        tickets: {
          select: {
            id: true,
            token: true,
            code: true,
            status: true,
            ticketType: { select: { name: true } },
            transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } },
          },
          orderBy: { code: "asc" },
        },
      },
    });
    if (!order || order.status !== "PAID") return { attempted: false, results: [] };

    const event = await prisma.event.findUnique({ where: { id: order.eventId }, select: EVENT_SELECT });
    if (!event || event.status === "CANCELLED") return { attempted: false, results: [] };

    const now = nowOf(deps);
    const results: EnqueueResult[] = [];
    const buyerPhone = order.buyerPhone;

    if (buyerPhone) {
      const held = order.tickets.filter((t) => t.status === "ISSUED" && t.transfers.length === 0);
      for (const [index, ticket] of held.entries()) {
        results.push(
          await enqueueNotification(
            {
              orgId: order.orgId,
              type: "TICKET_ISSUED",
              recipientRole: "ATTENDEE",
              bookingConsent: order.whatsappOptIn,
              toPhone: buyerPhone,
              idempotencyKey: outboxKey.ticketIssued(ticket.id, buyerPhone),
              scheduledFor: now,
              orderId: order.id,
              ticketId: ticket.id,
              eventId: event.id,
              payload: messagePayload(
                bookingConfirmedTemplate({
                  buyerName: order.buyerName,
                  event: templateEvent(event),
                  ticket: { token: ticket.token, code: ticket.code, tierName: ticket.ticketType.name },
                  position: index + 1,
                  ticketCount: held.length,
                  reference: order.reference,
                  totalPaise: order.totalPaise,
                })
              ),
            },
            deps
          )
        );
      }
      // An unticked booking keeps its "No consent" ticket rows (the dashboard badge reads them)
      // but writes no reminder rows — there is nothing to remind about on a channel it never chose.
      if (held.length > 0 && order.whatsappOptIn) {
        results.push(
          ...(await enqueueReminders(
            { id: order.id, orgId: order.orgId, reference: order.reference, buyerName: order.buyerName, buyerPhone },
            event,
            deps
          ))
        );
      }
    }

    const organiserPhone = order.org.notificationPhone;
    if (organiserPhone) {
      // Counted once, at enqueue, and frozen in the payload: "so far" means as of this booking.
      const totalBookings = await prisma.order.count({
        where: { eventId: event.id, status: { in: ["PAID", "PARTIALLY_REFUNDED"] } },
      });
      results.push(
        await enqueueNotification(
          {
            orgId: order.orgId,
            type: "ORGANIZER_NEW_ORDER",
            recipientRole: "ORGANIZER",
            toPhone: organiserPhone,
            idempotencyKey: outboxKey.organiserNewOrder(order.id, organiserPhone),
            scheduledFor: now,
            orderId: order.id,
            eventId: event.id,
            payload: messagePayload(
              organiserNewBookingTemplate({
                eventTitle: event.title,
                ticketCount: order.tickets.length,
                totalPaise: order.totalPaise,
                reference: order.reference,
                totalBookings,
              })
            ),
          },
          deps
        )
      );
    }

    return { attempted: true, results };
  } catch (err) {
    console.error(`[whatsapp] enqueueOrderWhatsApp failed for order ${orderId}`, errorName(err));
    return { attempted: false, results: [] };
  }
}

// ── Resend (the organiser's "Resend ticket on WhatsApp") ──────────────────────────────────────────

/** Marks a resend's idempotency key: `TICKET_ISSUED:{ticketId}:{e164}:resend{n}`. */
const RESEND_MARKER = ":resend";
const RESEND_NUMBER = /:resend(\d+)$/;

export type ResendRefusal =
  | "NOT_FOUND"
  | "NOT_PAID"
  | "NO_PHONE"
  | "NO_CONSENT"
  | "EVENT_OVER"
  | "NO_TICKETS"
  | "SWITCHED_OFF"
  | "NOT_CONFIGURED"
  | "LINK_UNUSABLE";

export type ResendResult =
  | { ok: true; queued: number; toPhone: string; resendNumber: number }
  | { ok: false; reason: ResendRefusal; message: string }
  | { ok: false; reason: "TOO_SOON"; message: string; retryAfterSeconds: number };

/**
 * Queue the booking-confirmed message again for every ticket the buyer still holds, under a fresh
 * idempotency key, and start a dispatch. Organiser-initiated; the route is MANAGER+ and org-scoped.
 *
 * **Once per booking per `WHATSAPP_RESEND_COOLDOWN_MS` (10 min), and the database decides.** The
 * window is measured from the newest resend row for the order — not an in-memory counter, which on
 * serverless is one per instance. Two clicks racing past that read compute the same resend number,
 * so they write the same keys and the unique index collapses them into one; a later resend gets the
 * next number and therefore new keys. A fresh key is the whole point: the original row's key is
 * spent, and reusing it would return the old row and send nothing.
 *
 * Refused **before anything is written** when it could not be sent — no consent for this booking,
 * the switch off, Omnly or the template not configured — so a refusal never leaves a row behind
 * and the organiser is told why rather than seeing a quiet "skipped" later.
 */
export async function resendOrderTicketsWhatsApp(
  input: { orderId: string; orgId: string },
  deps: OutboxDeps = {}
): Promise<ResendResult> {
  // The org-independent gates first; the org's own after the order is found, so another
  // organization's order still answers NOT_FOUND rather than describing a switch.
  const platformGate = await loadPlatformGates(switchDeps(deps));
  if (!platformGate.enabled) {
    return { ok: false, reason: "SWITCHED_OFF", message: `${WHATSAPP_OFF_REASON[platformGate.offBy!]}.` };
  }
  const config = deps.omnly?.config !== undefined ? deps.omnly.config : getOmnlyConfig(deps.env);
  if (!config || !getOmnlyTemplateWid("TICKET_ISSUED", deps.env)) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "WhatsApp delivery is not set up yet." };
  }
  // The same guard `deliverOrder()` applies before it queues anything: a ticket button carrying a
  // token this deployment's public origin cannot serve (a localhost dev box) is a dead link.
  const linkProblem = unusableBaseUrl(deps.env?.NEXT_PUBLIC_APP_URL ?? siteUrl());
  if (linkProblem) {
    return {
      ok: false,
      reason: "LINK_UNUSABLE",
      message: "This site cannot send ticket links yet: its public address is not set.",
    };
  }

  const order = await prisma.order.findFirst({
    where: { id: input.orderId, orgId: input.orgId },
    select: {
      id: true,
      orgId: true,
      eventId: true,
      reference: true,
      status: true,
      buyerName: true,
      buyerPhone: true,
      whatsappOptIn: true,
      totalPaise: true,
      tickets: {
        select: {
          id: true,
          token: true,
          code: true,
          status: true,
          ticketType: { select: { name: true } },
          transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } },
        },
        orderBy: { code: "asc" },
      },
    },
  });
  if (!order) return { ok: false, reason: "NOT_FOUND", message: "Order not found." };
  const gate = await loadWhatsAppSwitch(input.orgId, switchDeps(deps));
  if (!gate.enabled) {
    return { ok: false, reason: "SWITCHED_OFF", message: `${WHATSAPP_OFF_REASON[gate.offBy!]}.` };
  }
  if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
    return { ok: false, reason: "NOT_PAID", message: "Only a paid booking has a ticket to resend." };
  }
  const phone = order.buyerPhone;
  if (!phone) return { ok: false, reason: "NO_PHONE", message: "This booking has no phone number." };
  if (!order.whatsappOptIn || !(await attendeeConsents(phone))) {
    return {
      ok: false,
      reason: "NO_CONSENT",
      message: "The buyer did not ask for WhatsApp on this booking, or has replied STOP. Use email instead.",
    };
  }
  const event = await prisma.event.findUnique({ where: { id: order.eventId }, select: EVENT_SELECT });
  if (!event || event.status === "CANCELLED" || event.endsAt <= nowOf(deps)) {
    return { ok: false, reason: "EVENT_OVER", message: "The event is over or cancelled." };
  }
  const held = order.tickets.filter((t) => t.status === "ISSUED" && t.transfers.length === 0);
  if (held.length === 0) {
    return { ok: false, reason: "NO_TICKETS", message: "The buyer holds no valid ticket on this booking." };
  }

  const previous = await prisma.notificationLog.findMany({
    where: {
      orderId: order.id,
      channel: "WHATSAPP",
      type: "TICKET_ISSUED",
      idempotencyKey: { contains: RESEND_MARKER },
    },
    orderBy: { createdAt: "desc" },
    select: { idempotencyKey: true, createdAt: true },
    take: 200,
  });
  const now = nowOf(deps);
  if (previous.length > 0) {
    const waitMs = previous[0].createdAt.getTime() + WHATSAPP_RESEND_COOLDOWN_MS - now.getTime();
    if (waitMs > 0) {
      const minutes = Math.ceil(waitMs / 60_000);
      return {
        ok: false,
        reason: "TOO_SOON",
        message: `Already resent recently. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      };
    }
  }
  const resendNumber =
    1 + Math.max(0, ...previous.map((p) => Number(RESEND_NUMBER.exec(p.idempotencyKey ?? "")?.[1] ?? 0)));

  let queued = 0;
  for (const [index, ticket] of held.entries()) {
    const result = await enqueueNotification(
      {
        orgId: order.orgId,
        type: "TICKET_ISSUED",
        recipientRole: "ATTENDEE",
        bookingConsent: order.whatsappOptIn,
        toPhone: phone,
        idempotencyKey: `${outboxKey.ticketIssued(ticket.id, phone)}${RESEND_MARKER}${resendNumber}`,
        scheduledFor: now,
        orderId: order.id,
        ticketId: ticket.id,
        eventId: event.id,
        payload: messagePayload(
          bookingConfirmedTemplate({
            buyerName: order.buyerName,
            event: templateEvent(event),
            ticket: { token: ticket.token, code: ticket.code, tierName: ticket.ticketType.name },
            position: index + 1,
            ticketCount: held.length,
            reference: order.reference,
            totalPaise: order.totalPaise,
          })
        ),
      },
      deps
    );
    if (result.ok && result.created && result.status === "QUEUED") queued++;
  }
  return { ok: true, queued, toPhone: phone, resendNumber };
}

// ── Trigger 2: an event's schedule changed, or it was cancelled ──────────────────────────────────

const REMINDER_TYPES = ["EVENT_REMINDER_24H", "EVENT_REMINDER_2H"] as const;

export type EventChangeSummary = {
  /** QUEUED rows for this event moved to CANCELLED. */
  cancelled: number;
  /** The fan-out job, when one was written (the event has bookings to tell). */
  fanout: EnqueueResult | null;
};

async function hasLiveBookings(eventId: string): Promise<boolean> {
  const order = await prisma.order.findFirst({
    where: { eventId, status: { in: ["PAID", "PARTIALLY_REFUNDED"] }, tickets: { some: { status: "ISSUED" } } },
    select: { id: true },
  });
  return order !== null;
}

/** A fan-out job: one row the dispatcher expands, so no organizer request loops over attendees. */
async function enqueueFanoutJob(
  input: { orgId: string; eventId: string; type: "EVENT_UPDATED" | "EVENT_CANCELLED"; key: string; payload: FanoutPayload },
  deps: OutboxDeps
): Promise<EnqueueResult> {
  const gate = await loadWhatsAppSwitch(input.orgId, switchDeps(deps));
  return insertOrFind({
    orgId: input.orgId,
    channel: "WHATSAPP",
    type: input.type,
    status: gate.enabled ? "QUEUED" : "SKIPPED_DISABLED",
    ...(gate.enabled ? {} : { error: WHATSAPP_OFF_REASON[gate.offBy!] }),
    recipientRole: "ATTENDEE",
    toPhone: null,
    body: input.type === "EVENT_UPDATED" ? "Fan-out: tell every booking about the change" : "Fan-out: tell every booking about the cancellation",
    eventId: input.eventId,
    payload: input.payload as Prisma.InputJsonValue,
    idempotencyKey: input.key,
    scheduledFor: nowOf(deps),
  });
}

/**
 * The event's time or venue moved and `scheduleVersion` was bumped to `scheduleVersion`.
 *
 * Synchronously, one UPDATE: every QUEUED reminder and update for the event is cancelled, so a
 * dispatch in the next second cannot send the old time. Then one fan-out job is written. The job —
 * not this call — writes a message per booking and the new reminders, in the dispatcher.
 */
export async function onEventScheduleChanged(
  input: { orgId: string; eventId: string; scheduleVersion: number; change: ScheduleChange },
  deps: OutboxDeps = {}
): Promise<EventChangeSummary> {
  try {
    const cancelled = await prisma.notificationLog.updateMany({
      where: {
        eventId: input.eventId,
        channel: "WHATSAPP",
        status: "QUEUED",
        type: { in: [...REMINDER_TYPES, "EVENT_UPDATED"] },
      },
      data: { status: "CANCELLED", error: "Superseded: the event's date, time or venue changed" },
    });
    if (!(await hasLiveBookings(input.eventId))) return { cancelled: cancelled.count, fanout: null };
    const fanout = await enqueueFanoutJob(
      {
        orgId: input.orgId,
        eventId: input.eventId,
        type: "EVENT_UPDATED",
        key: outboxKey.updateFanout(input.eventId, input.scheduleVersion),
        payload: { kind: "FANOUT", scheduleVersion: input.scheduleVersion, change: input.change },
      },
      deps
    );
    return { cancelled: cancelled.count, fanout };
  } catch (err) {
    console.error(`[whatsapp] onEventScheduleChanged failed for event ${input.eventId}`, errorName(err));
    return { cancelled: 0, fanout: null };
  }
}

/** The event was cancelled. Everything still queued for it is cancelled; one fan-out job tells bookings. */
export async function onEventCancelled(
  input: { orgId: string; eventId: string; cancelledAt: Date; scheduleVersion: number },
  deps: OutboxDeps = {}
): Promise<EventChangeSummary> {
  try {
    const cancelled = await prisma.notificationLog.updateMany({
      where: { eventId: input.eventId, channel: "WHATSAPP", status: "QUEUED", type: { not: "EVENT_CANCELLED" } },
      data: { status: "CANCELLED", error: "The event was cancelled" },
    });
    if (!(await hasLiveBookings(input.eventId))) return { cancelled: cancelled.count, fanout: null };
    const fanout = await enqueueFanoutJob(
      {
        orgId: input.orgId,
        eventId: input.eventId,
        type: "EVENT_CANCELLED",
        key: outboxKey.cancelFanout(input.eventId, input.cancelledAt.getTime()),
        payload: { kind: "FANOUT", scheduleVersion: input.scheduleVersion },
      },
      deps
    );
    return { cancelled: cancelled.count, fanout };
  } catch (err) {
    console.error(`[whatsapp] onEventCancelled failed for event ${input.eventId}`, errorName(err));
    return { cancelled: 0, fanout: null };
  }
}

// ── The dispatcher ───────────────────────────────────────────────────────────────────────────────

type ClaimedRow = {
  id: string;
  orgId: string;
  type: OmnlyNotificationType | string;
  recipientRole: "ATTENDEE" | "ORGANIZER";
  toPhone: string | null;
  orderId: string | null;
  ticketId: string | null;
  eventId: string | null;
  payload: unknown;
  attempts: number;
};

export type DispatchSummary = {
  /** The master switch was off: due rows were recorded as skipped and nothing was sent. */
  disabled: boolean;
  claimed: number;
  sent: number;
  failed: number;
  retried: number;
  cancelled: number;
  skipped: number;
  /** Fan-out jobs expanded, and the per-booking rows they wrote. */
  fanouts: number;
  fannedOut: number;
  /** Rows a dead dispatcher left mid-send. */
  recovered: number;
};

export type DispatchOptions = OutboxDeps & {
  batchSize?: number;
  /** Stop claiming new batches after this many. In-flight rows always finish. */
  maxBatches?: number;
  /** Stop claiming new batches after this long. */
  budgetMs?: number;
  /** Rows sent at once inside a batch. */
  concurrency?: number;
};

function emptySummary(): DispatchSummary {
  return { disabled: false, claimed: 0, sent: 0, failed: 0, retried: 0, cancelled: 0, skipped: 0, fanouts: 0, fannedOut: 0, recovered: 0 };
}

/**
 * Claim due rows and send them. Safe to run concurrently with itself: the claim is
 *
 *   UPDATE … SET status = 'PENDING' FROM (SELECT … FOR UPDATE SKIP LOCKED) …
 *
 * one statement, so two dispatchers take disjoint batches — a row locked by one is *skipped* by the
 * other, not waited on and not sent twice. `attempts` is counted at the claim.
 */
export async function dispatchDueNotifications(opts: DispatchOptions = {}): Promise<DispatchSummary> {
  const summary = emptySummary();
  const started = Date.now();
  const batchSize = opts.batchSize ?? OUTBOX_BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? 20;
  const budgetMs = opts.budgetMs ?? 60_000;
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  // One memo per run: a switch flipped mid-run applies from the next run, never later.
  opts = { ...opts, switches: opts.switches ?? newWhatsAppSwitchCache() };

  try {
    summary.recovered = await recoverStaleClaims(opts);

    // The org-independent gates, once. Per-org gates are checked per row in `processRow()`.
    const platform = await loadPlatformGates(switchDeps(opts));
    if (!platform.enabled) {
      summary.disabled = true;
      const skipped = await prisma.notificationLog.updateMany({
        where: { channel: "WHATSAPP", status: "QUEUED", scheduledFor: { lte: nowOf(opts) } },
        data: { status: "SKIPPED_DISABLED", error: `${WHATSAPP_OFF_REASON[platform.offBy!]} when this was due` },
      });
      summary.skipped += skipped.count;
      return summary;
    }

    const events = new Map<string, EventRow | null>();
    for (let batch = 0; batch < maxBatches; batch++) {
      if (Date.now() - started > budgetMs) break;
      const rows = await claimDue(batchSize, nowOf(opts));
      if (rows.length === 0) break;
      summary.claimed += rows.length;
      const fanoutsBefore = summary.fanouts;

      let next = 0;
      const worker = async () => {
        while (next < rows.length) {
          const row = rows[next++];
          await processRow(row, summary, events, opts);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
      // A short batch normally means nothing else is due — unless a fan-out in it just wrote a row
      // per booking, which are due now and belong in this run, not tomorrow's tick.
      if (rows.length < batchSize && summary.fanouts === fanoutsBefore) break;
    }
  } catch (err) {
    console.error("[whatsapp] dispatch failed", errorName(err));
  }
  return summary;
}

async function claimDue(limit: number, now: Date): Promise<ClaimedRow[]> {
  return prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
    WITH due AS (
      SELECT "id" FROM "NotificationLog"
      WHERE "status" = 'QUEUED' AND "channel" = 'WHATSAPP' AND "scheduledFor" <= ${now}
      ORDER BY "scheduledFor" ASC, "id" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "NotificationLog" AS n
    SET "status" = 'PENDING', "attempts" = n."attempts" + 1, "updatedAt" = now()
    FROM due
    WHERE n."id" = due."id"
    RETURNING n."id", n."orgId", n."type"::text AS "type", n."recipientRole"::text AS "recipientRole",
              n."toPhone", n."orderId", n."ticketId", n."eventId", n."payload", n."attempts"
  `);
}

/**
 * A row PENDING for longer than any send can take was claimed by a dispatcher that died.
 *
 * A **message** row becomes FAILED, not QUEUED: Omnly takes no idempotency key, so a request that
 * may have reached it cannot be repeated without risking a second copy on somebody's phone. A
 * **fan-out job** goes back to QUEUED — expanding it again only finds the rows it already wrote.
 */
async function recoverStaleClaims(deps: OutboxDeps): Promise<number> {
  const cutoff = new Date(nowOf(deps).getTime() - OUTBOX_STALE_CLAIM_MS);
  const jobs = await prisma.notificationLog.updateMany({
    where: { channel: "WHATSAPP", status: "PENDING", idempotencyKey: { endsWith: ":fanout" }, updatedAt: { lt: cutoff } },
    data: { status: "QUEUED", scheduledFor: nowOf(deps) },
  });
  const messages = await prisma.notificationLog.updateMany({
    where: {
      channel: "WHATSAPP",
      status: "PENDING",
      idempotencyKey: { not: null },
      NOT: { idempotencyKey: { endsWith: ":fanout" } },
      updatedAt: { lt: cutoff },
    },
    data: {
      status: "FAILED",
      error: "Interrupted mid-send; the outcome is unknown, so it was not retried (a retry could send it twice)",
    },
  });
  return jobs.count + messages.count;
}

/** Finish a claimed row — only while it is still ours (PENDING), so nothing else's write is lost. */
async function finish(id: string, data: Prisma.NotificationLogUpdateManyMutationInput): Promise<void> {
  await prisma.notificationLog.updateMany({ where: { id, status: "PENDING" }, data });
}

async function loadEvent(id: string, cache: Map<string, EventRow | null>): Promise<EventRow | null> {
  if (!cache.has(id)) cache.set(id, await prisma.event.findUnique({ where: { id }, select: EVENT_SELECT }));
  return cache.get(id) ?? null;
}

async function processRow(
  row: ClaimedRow,
  summary: DispatchSummary,
  events: Map<string, EventRow | null>,
  deps: DispatchOptions
): Promise<void> {
  try {
    // The organization's own gates (operator block, organizer switch), re-read at send time like
    // consent: a reminder queued at checkout may come due after the organizer switched WhatsApp
    // off. Covers fan-out jobs too, so a switched-off org's event change expands into nothing.
    const gate = await loadWhatsAppSwitch(row.orgId, switchDeps(deps));
    if (!gate.enabled) {
      await finish(row.id, { status: "SKIPPED_DISABLED", error: `${WHATSAPP_OFF_REASON[gate.offBy!]} when this was due` });
      summary.skipped++;
      return;
    }

    const parsed = payloadSchema.safeParse(row.payload);
    if (!parsed.success) {
      await finish(row.id, { status: "FAILED", error: "Stored payload is unreadable" });
      summary.failed++;
      return;
    }
    if (parsed.data.kind === "FANOUT") {
      await expandFanout(row, parsed.data, summary, events, deps);
      return;
    }

    const refusal = await refuseStale(row, parsed.data, events, deps);
    if (refusal) {
      await finish(row.id, { status: refusal.status, error: refusal.error });
      if (refusal.status === "CANCELLED") summary.cancelled++;
      else summary.skipped++;
      return;
    }

    const type = row.type as OmnlyNotificationType;
    const wid = type in OMNLY_WID_ENV ? getOmnlyTemplateWid(type, deps.env) : null;
    if (!wid) {
      await finish(row.id, {
        status: "FAILED",
        error: `No Omnly template id configured for ${row.type} (${OMNLY_WID_ENV[type as OmnlyNotificationType] ?? "unknown type"})`,
      });
      summary.failed++;
      return;
    }

    const result = await sendTemplate(
      {
        to: row.toPhone!,
        wid,
        type: "text",
        bodyValues: parsed.data.bodyValues,
        ...(parsed.data.buttonParamValue ? { buttonParamValue: parsed.data.buttonParamValue } : {}),
      },
      deps.omnly
    );

    // `raw` and `error` arrive redacted from the client.
    const providerResponse = (result.raw ?? Prisma.JsonNull) as Prisma.InputJsonValue;
    if (result.ok) {
      await finish(row.id, {
        status: "SENT",
        sentAt: nowOf(deps),
        templateWid: wid,
        providerMessageId: result.providerLogId ?? null,
        providerResponse,
        error: null,
      });
      summary.sent++;
      // A receipt can beat this write (it lands after Omnly's HTTP response); apply any that did.
      if (result.providerLogId) await adoptOrphanReceipts({ providerMessageId: result.providerLogId });
      return;
    }
    if (result.retryable && row.attempts < OUTBOX_MAX_ATTEMPTS) {
      await finish(row.id, {
        status: "QUEUED",
        scheduledFor: new Date(nowOf(deps).getTime() + retryDelayMs(row.attempts, deps.random ?? Math.random)),
        templateWid: wid,
        providerResponse,
        error: `${result.reason}: ${result.error}`.slice(0, 1000),
      });
      summary.retried++;
      return;
    }
    await finish(row.id, {
      status: "FAILED",
      templateWid: wid,
      providerResponse,
      error: `${result.reason}: ${result.error}`.slice(0, 1000),
    });
    summary.failed++;
  } catch (err) {
    console.error(`[whatsapp] could not process notification ${row.id}`, errorName(err));
    // Left PENDING on purpose: `recoverStaleClaims()` decides, once nobody can still be sending it.
  }
}

/** 1 min, 2, 4, 8 … capped at 6 h, with up to 20% jitter so a provider outage does not resync. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (1 + 0.2 * random()));
}

type Refusal = { status: "CANCELLED" | "SKIPPED_NO_CONSENT"; error: string };

/**
 * The world at send time, which may not be the world at enqueue: the event moved or was cancelled,
 * the ticket was transferred, the buyer replied STOP, the organiser changed their number.
 */
async function refuseStale(
  row: ClaimedRow,
  payload: MessagePayload,
  events: Map<string, EventRow | null>,
  deps: OutboxDeps
): Promise<Refusal | null> {
  if (!row.toPhone) return { status: "CANCELLED", error: "No recipient number on the row" };
  const now = nowOf(deps);

  const event = row.eventId ? await loadEvent(row.eventId, events) : null;
  if (row.eventId && !event) return { status: "CANCELLED", error: "The event no longer exists" };

  if (event && row.type === "EVENT_CANCELLED" && event.status !== "CANCELLED") {
    return { status: "CANCELLED", error: "The event is no longer cancelled" };
  }
  if (event && row.type !== "EVENT_CANCELLED") {
    if (event.status === "CANCELLED") return { status: "CANCELLED", error: "The event was cancelled" };
    if (row.recipientRole === "ATTENDEE" && event.endsAt <= now) {
      return { status: "CANCELLED", error: "The event is already over" };
    }
  }
  if (event && (row.type === "EVENT_REMINDER_24H" || row.type === "EVENT_REMINDER_2H")) {
    if (event.startsAt <= now) return { status: "CANCELLED", error: "The event had already started when the reminder was due" };
    if (payload.scheduleVersion !== event.scheduleVersion) {
      return { status: "CANCELLED", error: "Superseded: the event's date, time or venue changed" };
    }
  }
  if (event && row.type === "EVENT_UPDATED" && payload.scheduleVersion !== event.scheduleVersion) {
    return { status: "CANCELLED", error: "Superseded by a later change to the event" };
  }

  if (row.type === "TICKET_ISSUED" && row.ticketId) {
    const ticket = await prisma.ticket.findUnique({
      where: { id: row.ticketId },
      select: { status: true, token: true, transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } } },
    });
    if (!ticket || ticket.status !== "ISSUED") return { status: "CANCELLED", error: "The ticket is no longer valid" };
    if (ticket.transfers.length > 0 || ticket.token !== payload.buttonParamValue) {
      return { status: "CANCELLED", error: "The ticket was transferred before this was sent" };
    }
  }

  if (row.recipientRole === "ORGANIZER") {
    const org = await prisma.organization.findUnique({ where: { id: row.orgId }, select: { notificationPhone: true } });
    if (org?.notificationPhone !== row.toPhone) {
      return { status: "CANCELLED", error: "The organiser's notification number has changed" };
    }
    if (await organiserOptedOut(row.toPhone)) {
      return { status: "SKIPPED_NO_CONSENT", error: "The organiser's number replied STOP" };
    }
    return null;
  }

  if (!(await attendeeConsents(row.toPhone))) {
    return { status: "SKIPPED_NO_CONSENT", error: "Consent was withdrawn before this was sent" };
  }
  return null;
}

/**
 * Turn one fan-out job into a message per booking. Bookings are paid orders that still hold an
 * issued ticket and gave a phone; each is enqueued under its own key, so a re-run writes nothing new.
 * An update also re-schedules the bookings' reminders under the new `scheduleVersion`.
 */
async function expandFanout(
  row: ClaimedRow,
  job: FanoutPayload,
  summary: DispatchSummary,
  events: Map<string, EventRow | null>,
  deps: DispatchOptions
): Promise<void> {
  const event = row.eventId ? await loadEvent(row.eventId, events) : null;
  if (!event) {
    await finish(row.id, { status: "CANCELLED", error: "The event no longer exists" });
    summary.cancelled++;
    return;
  }
  const isUpdate = row.type === "EVENT_UPDATED";
  if (isUpdate && (event.status === "CANCELLED" || job.scheduleVersion !== event.scheduleVersion)) {
    await finish(row.id, {
      status: "CANCELLED",
      error: event.status === "CANCELLED" ? "The event was cancelled" : "Superseded by a later change to the event",
    });
    summary.cancelled++;
    return;
  }
  if (!isUpdate && event.status !== "CANCELLED") {
    await finish(row.id, { status: "CANCELLED", error: "The event is no longer cancelled" });
    summary.cancelled++;
    return;
  }

  const now = nowOf(deps);
  let written = 0;
  let cursor: string | undefined;
  for (;;) {
    const orders = await prisma.order.findMany({
      where: {
        eventId: event.id,
        status: { in: ["PAID", "PARTIALLY_REFUNDED"] },
        buyerPhone: { not: null },
        // Only bookings that ticked the WhatsApp box. Recording a skip per unticked booking on
        // every change to a large event would be noise, not a record.
        whatsappOptIn: true,
        tickets: { some: { status: "ISSUED" } },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: "asc" },
      take: 500,
      select: { id: true, orgId: true, reference: true, buyerName: true, buyerPhone: true, totalPaise: true },
    });
    if (orders.length === 0) break;
    cursor = orders[orders.length - 1].id;

    for (const order of orders) {
      const phone = order.buyerPhone!;
      const result = isUpdate
        ? await enqueueNotification(
            {
              orgId: order.orgId,
              type: "EVENT_UPDATED",
              recipientRole: "ATTENDEE",
              bookingConsent: true,
              toPhone: phone,
              idempotencyKey: outboxKey.eventUpdated(order.id, event.scheduleVersion, phone),
              scheduledFor: now,
              orderId: order.id,
              eventId: event.id,
              payload: messagePayload(
                eventUpdatedTemplate({
                  buyerName: order.buyerName,
                  event: templateEvent(event),
                  reference: order.reference,
                  change: job.change ?? { time: true, venue: false },
                }),
                event.scheduleVersion
              ),
            },
            deps
          )
        : await enqueueNotification(
            {
              orgId: order.orgId,
              type: "EVENT_CANCELLED",
              recipientRole: "ATTENDEE",
              bookingConsent: true,
              toPhone: phone,
              idempotencyKey: outboxKey.eventCancelled(order.id, (event.cancelledAt ?? now).getTime(), phone),
              scheduledFor: now,
              orderId: order.id,
              eventId: event.id,
              payload: messagePayload(
                eventCancelledTemplate({
                  buyerName: order.buyerName,
                  event: templateEvent(event),
                  reference: order.reference,
                  totalPaise: order.totalPaise,
                })
              ),
            },
            deps
          );
      if (result.ok && result.created) written++;
      if (isUpdate) {
        const reminders = await enqueueReminders(
          { id: order.id, orgId: order.orgId, reference: order.reference, buyerName: order.buyerName, buyerPhone: phone },
          event,
          deps
        );
        written += reminders.filter((r) => r.ok && r.created).length;
      }
    }
    if (orders.length < 500) break;
  }

  await finish(row.id, { status: "SENT", sentAt: now, body: `Fan-out complete: ${written} notification(s) written` });
  summary.fanouts++;
  summary.fannedOut += written;
}

// ── The daily catch-up ───────────────────────────────────────────────────────────────────────────

/**
 * Orders paid in the last 48 hours, re-offered to `enqueueOrderWhatsApp()`. The after-response
 * enqueue runs once the buyer's response has gone out; if the function was torn down first, this
 * is what writes those rows. Idempotent by key, so an order already enqueued costs one lookup per row.
 */
export async function catchUpRecentOrders(deps: OutboxDeps = {}, limit = 500): Promise<number> {
  try {
    const since = new Date(nowOf(deps).getTime() - OUTBOX_CATCH_UP_WINDOW_MS);
    const orders = await prisma.order.findMany({
      // Only orders with somebody to message: a buyer number, or an organiser who set one.
      where: {
        status: "PAID",
        paidAt: { gte: since },
        OR: [{ buyerPhone: { not: null } }, { org: { notificationPhone: { not: null } } }],
      },
      orderBy: { paidAt: "asc" },
      take: limit,
      select: { id: true },
    });
    let created = 0;
    for (const order of orders) {
      const summary = await enqueueOrderWhatsApp(order.id, deps);
      created += summary.results.filter((r) => r.ok && r.created).length;
    }
    return created;
  } catch (err) {
    console.error("[whatsapp] catch-up failed", errorName(err));
    return 0;
  }
}

export type WhatsAppSweepSummary = {
  caughtUp: number;
  dispatch: DispatchSummary;
  /** Delivery receipts that arrived before their row had a Log ID, applied now. */
  receiptsAdopted: number;
};

/**
 * The daily tick's WhatsApp step: catch up missed enqueues, send everything due, then apply any
 * delivery receipt still waiting for its row (`adoptOrphanReceipts()` — the race it closes is in
 * its comment).
 */
export async function sweepWhatsApp(opts: DispatchOptions = {}): Promise<WhatsAppSweepSummary> {
  const caughtUp = await catchUpRecentOrders(opts);
  const dispatch = await dispatchDueNotifications({ budgetMs: 45_000, ...opts });
  const receiptsAdopted = await adoptOrphanReceipts({ now: opts.now?.() });
  return { caughtUp, dispatch, receiptsAdopted };
}

// ── After the response ───────────────────────────────────────────────────────────────────────────

/**
 * Run `task` once the response has been sent — `after()` inside a request, so a payment webhook or
 * an organizer's save never waits on it. Outside a request (a script, a test) `after()` throws, and
 * the task is started detached instead. Never throws, and neither does the task's failure.
 */
export function runAfterResponse(label: string, task: () => Promise<unknown>): void {
  const safe = async () => {
    try {
      await task();
    } catch (err) {
      console.error(`[whatsapp] ${label} failed`, errorName(err));
    }
  };
  try {
    after(safe);
  } catch {
    void safe();
  }
}

/** The one call the ticket-delivery path makes: enqueue this order's messages, then send what is due. */
export function scheduleOrderWhatsApp(orderId: string): void {
  runAfterResponse(`order ${orderId}`, async () => {
    await enqueueOrderWhatsApp(orderId);
    await dispatchDueNotifications({ maxBatches: 1, budgetMs: 20_000 });
  });
}

/** After an event edit: dispatch, which expands the fan-out job the edit wrote. */
export function scheduleWhatsAppDispatch(label: string): void {
  runAfterResponse(label, () => dispatchDueNotifications({ budgetMs: 60_000 }));
}
