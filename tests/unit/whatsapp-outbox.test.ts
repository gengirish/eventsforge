import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OmnlyConfig } from "@/lib/omnly/config";

/**
 * The WhatsApp outbox (`src/lib/whatsapp-outbox.ts`) against a REAL Postgres, with Omnly mocked at
 * `fetch`. No `DATABASE_URL` → skipped. Never `.env.local` (production):
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/ef_whatsapp DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/whatsapp-outbox.test.ts --hookTimeout=120000 --testTimeout=60000
 *
 * Real Postgres because every property here is decided by a statement, not by application code:
 * the idempotency key is a unique index, the dispatcher's claim is `FOR UPDATE SKIP LOCKED`, and
 * "cancelling an event clears its reminders" is an UPDATE's WHERE clause. A mocked client would
 * agree with whatever the fixture said.
 *
 * No real message can leave: every send goes to the `fetch` passed in `omnly.fetch`, the config
 * points at `https://omnly.test`, and `tests/setup-env.ts` blanks `OMNLY_AUTHKEY` regardless.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `wa-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const AUTH_KEY = "omnly-test-key-Zx81Qp0w";

let prisma: PrismaClient;
let outbox: typeof import("@/lib/whatsapp-outbox");
let checkout: typeof import("@/lib/checkout");
let orgId: string;
const phones: string[] = [];

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** A fresh Indian mobile per call, so runs never collide on `NotificationPreference.phone`. */
function newPhone(): string {
  const phone = `+919${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
  phones.push(phone);
  return phone;
}

const ENV_ON = {
  WHATSAPP_NOTIFICATIONS_ENABLED: "true",
  OMNLY_WID_BOOKING_CONFIRMED: "101",
  OMNLY_WID_EVENT_REMINDER: "102",
  OMNLY_WID_EVENT_UPDATED: "103",
  OMNLY_WID_EVENT_CANCELLED: "104",
  OMNLY_WID_ORGANISER_NEW_BOOKING: "105",
  WHATSAPP_REMINDER_OFFSETS_HOURS: "24",
};
const ENV_OFF = { ...ENV_ON, WHATSAPP_NOTIFICATIONS_ENABLED: "false" };

const CONFIG: OmnlyConfig = { baseUrl: "https://omnly.test", authKey: AUTH_KEY, authMode: "raw" };

type Sent = { wid: string; mobile: string; bodyValues?: Record<string, string>; button_param_value?: string };

/** An Omnly that accepts everything and hands back a Log ID — and echoes the authkey, to prove redaction. */
function omnlyOk(sent: Sent[], delayMs = 0) {
  let n = 0;
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    sent.push(JSON.parse(String(init?.body)) as Sent);
    n += 1;
    return new Response(JSON.stringify({ status: "success", logid: `L-${TAG}-${n}`, echo: AUTH_KEY }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

function deps(env: Record<string, string>, fetchImpl: ReturnType<typeof vi.fn>, now?: Date) {
  return {
    env,
    omnly: { config: CONFIG, fetch: fetchImpl as unknown as typeof fetch, sleep: async () => {}, random: () => 0 },
    ...(now ? { now: () => now } : {}),
  };
}

async function consent(phone: string, state: "IN" | "OUT" = "IN") {
  const optInAt = new Date(Date.now() - DAY);
  await prisma.notificationPreference.create({
    data: {
      phone,
      whatsappOptIn: state === "IN",
      whatsappOptInAt: optInAt,
      whatsappOptOutAt: state === "OUT" ? new Date() : null,
    },
  });
}

async function makeEvent(startsAt: Date, opts: { price?: number } = {}) {
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 9)}`;
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `WhatsApp fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      // Stated, not defaulted: the column default is UPI_VPA, and a free cart on UPI with no
      // collection VPA is refused one step before anything this file tests (CLAUDE.md, fixtures).
      paymentMode: "GATEWAY",
      startsAt,
      endsAt: new Date(startsAt.getTime() + 4 * HOUR),
      venueName: "HITEX Grounds",
      city: "hyderabad",
    },
    select: { id: true, scheduleVersion: true },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "General", pricePaise: opts.price ?? 0, quantityTotal: 100, maxPerOrder: 10 },
    select: { id: true },
  });
  return { eventId: event.id, tierId: tier.id };
}

let refSeq = 0;
/** A PAID order with `tickets` ISSUED tickets, written directly — for tests not about the money path. */
async function makePaidOrder(input: { eventId: string; tierId: string; phone: string | null; tickets?: number; totalPaise?: number }) {
  refSeq += 1;
  const reference = `EF-${TAG.slice(-6).toUpperCase()}${refSeq}`;
  const order = await prisma.order.create({
    data: {
      orgId,
      eventId: input.eventId,
      reference,
      status: "PAID",
      paidAt: new Date(),
      buyerName: "Asha",
      buyerEmail: `${reference.toLowerCase()}@example.test`,
      buyerPhone: input.phone,
      subtotalPaise: input.totalPaise ?? 0,
      discountPaise: 0,
      platformFeePaise: 0,
      feeBearerSnapshot: "BUYER",
      platformFeeBpsSnapshot: 0,
      totalPaise: input.totalPaise ?? 0,
      paymentModeSnapshot: "GATEWAY",
    },
    select: { id: true },
  });
  const ticketIds: string[] = [];
  for (let i = 0; i < (input.tickets ?? 1); i++) {
    const t = await prisma.ticket.create({
      data: {
        orgId,
        eventId: input.eventId,
        orderId: order.id,
        ticketTypeId: input.tierId,
        token: `${TAG}-tok-${refSeq}-${i}-${Math.random().toString(36).slice(2, 8)}`,
        code: `${reference}-${String(i + 1).padStart(2, "0")}`,
        attendeeName: `Attendee ${i + 1}`,
        status: "ISSUED",
      },
      select: { id: true },
    });
    ticketIds.push(t.id);
  }
  return { orderId: order.id, reference, ticketIds };
}

function rows(where: Record<string, unknown>) {
  return prisma.notificationLog.findMany({
    where: { orgId, channel: "WHATSAPP", ...where },
    orderBy: { createdAt: "asc" },
  });
}

describe.skipIf(!RAW_DATABASE_URL)("WhatsApp outbox (real Postgres, Omnly mocked)", () => {
  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    outbox = await import("@/lib/whatsapp-outbox");
    checkout = await import("@/lib/checkout");
    await prisma.$queryRaw`SELECT 1`;
    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG, plan: "PRO", notificationPhone: newPhone() },
      select: { id: true },
    });
    orgId = org.id;
  }, 120_000);

  afterEach(async () => {
    // Every test starts with nothing of ours due, so one test's dispatcher cannot send another's rows.
    await prisma.notificationLog.updateMany({
      where: { orgId, status: { in: ["QUEUED", "PENDING"] } },
      data: { status: "CANCELLED", error: "test cleanup" },
    });
    checkout.setOrderDeliveryHandler(null);
  });

  afterAll(async () => {
    if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.notificationPreference.deleteMany({ where: { phone: { in: phones } } });
    await prisma.$disconnect();
  }, 60_000);

  // ── Idempotency ──────────────────────────────────────────────────────────────────────────────

  it("a payment confirmed three times (a replayed webhook) produces one notification per ticket", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));

    // The delivery seam does what deliverOrder() does for WhatsApp, but synchronously, so the test
    // can assert on the rows rather than race a detached after-response task.
    const d = deps(ENV_ON, omnlyOk([]));
    checkout.setOrderDeliveryHandler(async (ctx) => {
      await outbox.enqueueOrderWhatsApp(ctx.orderId, d);
      return { ok: true };
    });

    const pending = await checkout.createPendingOrder({
      eventId,
      buyer: { name: "Asha", email: `${TAG}-replay@example.test`, phone },
      items: [{ ticketTypeId: tierId, quantity: 2 }],
      form: { order: {}, tickets: [{}, {}] },
    });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;

    // Three deliveries of the same confirmation, the way Razorpay retries a webhook…
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await checkout.markOrderPaid({ orderId: pending.order.id, reason: "FREE" }));
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    // …and the reconcile sweep re-running delivery on top, which does reach the enqueue again.
    await checkout.fulfillOrder(pending.order.id);
    await checkout.fulfillOrder(pending.order.id);

    const mine = await rows({ orderId: pending.order.id });
    expect(mine.filter((r) => r.type === "TICKET_ISSUED")).toHaveLength(2);
    expect(mine.filter((r) => r.type === "EVENT_REMINDER_24H")).toHaveLength(1);
    expect(mine.filter((r) => r.type === "ORGANIZER_NEW_ORDER")).toHaveLength(1);
    expect(mine).toHaveLength(4);
    expect(new Set(mine.map((r) => r.status))).toEqual(new Set(["QUEUED"]));
  });

  it("three concurrent enqueues of one order write each row once (the unique key, not a read)", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone, tickets: 3 });
    const d = deps(ENV_ON, omnlyOk([]));

    const all = await Promise.all([1, 2, 3].map(() => outbox.enqueueOrderWhatsApp(order.orderId, d)));
    const created = all.flatMap((s) => s.results).filter((r) => r.ok && r.created).length;

    const mine = await rows({ orderId: order.orderId });
    // 3 tickets + 1 reminder + 1 organiser notice, written once between the three callers.
    expect(mine).toHaveLength(5);
    expect(created).toBe(5);
    expect(all.every((s) => s.results.every((r) => r.ok))).toBe(true);
  });

  // ── Consent and the switch ──────────────────────────────────────────────────────────────────

  it("no consent, withdrawn consent and the switch off are each recorded, and nothing is sent", async () => {
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const never = newPhone();
    const stopped = newPhone();
    await consent(stopped, "OUT");
    const flagOff = newPhone();
    await consent(flagOff);

    const fetchImpl = omnlyOk([]);
    const a = await makePaidOrder({ eventId, tierId, phone: never });
    const b = await makePaidOrder({ eventId, tierId, phone: stopped });
    const c = await makePaidOrder({ eventId, tierId, phone: flagOff });
    const noPhone = await makePaidOrder({ eventId, tierId, phone: null });

    await outbox.enqueueOrderWhatsApp(a.orderId, deps(ENV_ON, fetchImpl));
    await outbox.enqueueOrderWhatsApp(b.orderId, deps(ENV_ON, fetchImpl));
    await outbox.enqueueOrderWhatsApp(c.orderId, deps(ENV_OFF, fetchImpl));
    await outbox.enqueueOrderWhatsApp(noPhone.orderId, deps(ENV_ON, fetchImpl));

    const attendee = (orderId: string) => rows({ orderId, recipientRole: "ATTENDEE" });
    expect(new Set((await attendee(a.orderId)).map((r) => r.status))).toEqual(new Set(["SKIPPED_NO_CONSENT"]));
    expect(new Set((await attendee(b.orderId)).map((r) => r.status))).toEqual(new Set(["SKIPPED_NO_CONSENT"]));
    expect(new Set((await attendee(c.orderId)).map((r) => r.status))).toEqual(new Set(["SKIPPED_DISABLED"]));
    // A buyer who gave no number has nothing to consent with: no attendee row at all.
    expect(await attendee(noPhone.orderId)).toHaveLength(0);

    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    expect(fetchImpl.mock.calls.filter(([, init]) => String(init?.body).includes(never.slice(3)))).toHaveLength(0);
    expect(fetchImpl.mock.calls.filter(([, init]) => String(init?.body).includes(stopped.slice(3)))).toHaveLength(0);
  });

  it("consent withdrawn after enqueue is honoured at send time", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const fetchImpl = omnlyOk([]);
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));

    // The STOP reply arrives before the dispatcher runs.
    await prisma.notificationPreference.update({
      where: { phone },
      data: { whatsappOptIn: false, whatsappOptOutAt: new Date() },
    });
    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));

    const [ticket] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });
    expect(ticket.status).toBe("SKIPPED_NO_CONSENT");
    expect(fetchImpl.mock.calls.filter(([, init]) => String(init?.body).includes(phone.slice(3)))).toHaveLength(0);
  });

  it("the switch turned off after enqueue: due rows are recorded as skipped, not sent and not left queued", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const fetchImpl = omnlyOk([]);
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));

    const summary = await outbox.dispatchDueNotifications(deps(ENV_OFF, fetchImpl));
    expect(summary.disabled).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const [ticket] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });
    expect(ticket.status).toBe("SKIPPED_DISABLED");
    // The reminder is not due yet, so it is not decided yet: it stays QUEUED for its own time.
    const [reminder] = await rows({ orderId: order.orderId, type: "EVENT_REMINDER_24H" });
    expect(reminder.status).toBe("QUEUED");
  });

  // ── Reminders ───────────────────────────────────────────────────────────────────────────────

  it("schedules the reminder 24h before start, rendered in IST across the UTC date boundary", async () => {
    const phone = newPhone();
    await consent(phone);
    // 20:00 UTC on 10 March = 01:30 IST on 11 March.
    const startsAt = new Date("2027-03-10T20:00:00.000Z");
    const now = new Date("2027-03-01T00:00:00.000Z");
    const { eventId, tierId } = await makeEvent(startsAt);
    const order = await makePaidOrder({ eventId, tierId, phone });

    await outbox.enqueueOrderWhatsApp(order.orderId, {
      ...deps({ ...ENV_ON, WHATSAPP_REMINDER_OFFSETS_HOURS: "24,2" }, omnlyOk([])),
      now: () => now,
    });

    const reminders = await rows({ orderId: order.orderId, type: { in: ["EVENT_REMINDER_24H", "EVENT_REMINDER_2H"] } });
    const byType = Object.fromEntries(reminders.map((r) => [r.type, r]));
    expect(byType.EVENT_REMINDER_24H.scheduledFor?.toISOString()).toBe("2027-03-09T20:00:00.000Z");
    expect(byType.EVENT_REMINDER_2H.scheduledFor?.toISOString()).toBe("2027-03-10T18:00:00.000Z");
    const values = (byType.EVENT_REMINDER_24H.payload as { bodyValues: Record<string, string> }).bodyValues;
    expect(values["3"]).toBe("11/03/2027");
    expect(values["4"]).toBe("01:30 AM IST");
  });

  it("a booking made inside the reminder window gets no reminder for a time already past", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 5 * HOUR));
    const order = await makePaidOrder({ eventId, tierId, phone });
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, omnlyOk([])));
    expect(await rows({ orderId: order.orderId, type: "EVENT_REMINDER_24H" })).toHaveLength(0);
    expect(await rows({ orderId: order.orderId, type: "TICKET_ISSUED" })).toHaveLength(1);
  });

  it("a reminder that comes due only after the event has started is cancelled, not sent", async () => {
    const phone = newPhone();
    await consent(phone);
    const startsAt = new Date(Date.now() + 30 * HOUR);
    const { eventId, tierId } = await makeEvent(startsAt);
    const order = await makePaidOrder({ eventId, tierId, phone });
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, omnlyOk([])));
    // The ticket message and the organiser's notice went out at booking time; only the reminder waits.
    await prisma.notificationLog.updateMany({
      where: { orderId: order.orderId, type: { in: ["TICKET_ISSUED", "ORGANIZER_NEW_ORDER"] } },
      data: { status: "SENT" },
    });

    // The daily tick lands after the event began.
    const fetchImpl = omnlyOk([]);
    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl, new Date(startsAt.getTime() + HOUR)));
    const [reminder] = await rows({ orderId: order.orderId, type: "EVENT_REMINDER_24H" });
    expect(reminder.status).toBe("CANCELLED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // ── Cancellation and reschedule ─────────────────────────────────────────────────────────────

  it("cancelling an event clears its reminders and tells each booking once", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone, totalPaise: 69_900 });
    const sent: Sent[] = [];
    const fetchImpl = omnlyOk(sent);
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));

    const cancelledAt = new Date();
    const event = await prisma.event.update({
      where: { id: eventId },
      data: { status: "CANCELLED", cancelledAt },
      select: { scheduleVersion: true },
    });
    const change = await outbox.onEventCancelled(
      { orgId, eventId, cancelledAt, scheduleVersion: event.scheduleVersion },
      deps(ENV_ON, fetchImpl)
    );
    // The ticket message and the reminder were both still queued; the organiser notice too.
    expect(change.cancelled).toBe(3);
    expect(change.fanout?.ok && change.fanout.status).toBe("QUEUED");
    const [reminder] = await rows({ orderId: order.orderId, type: "EVENT_REMINDER_24H" });
    expect(reminder.status).toBe("CANCELLED");

    // A second cancel call (a double-submitted form) writes no second job.
    const again = await outbox.onEventCancelled({ orgId, eventId, cancelledAt, scheduleVersion: event.scheduleVersion }, deps(ENV_ON, fetchImpl));
    expect(again.fanout?.ok && again.fanout.created).toBe(false);

    const summary = await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    expect(summary.fanouts).toBe(1);
    const [notice] = await rows({ orderId: order.orderId, type: "EVENT_CANCELLED" });
    expect(notice.status).toBe("SENT");
    expect(sent.filter((s) => s.wid === "104")).toHaveLength(1);
    expect(sent.find((s) => s.wid === "104")?.bodyValues?.["5"]).toBe(
      "The organiser will process your refund as per their policy."
    );
    // Nothing else went out for this order: no ticket message, no reminder.
    expect(sent.filter((s) => s.mobile === phone.slice(3))).toHaveLength(1);
  });

  it("a reschedule cancels the old reminder, tells the booking, and re-schedules under the new version", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const sent: Sent[] = [];
    const fetchImpl = omnlyOk(sent);
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));

    const newStart = new Date(Date.now() + 12 * DAY);
    const event = await prisma.event.update({
      where: { id: eventId },
      data: { startsAt: newStart, endsAt: new Date(newStart.getTime() + 4 * HOUR), scheduleVersion: { increment: 1 } },
      select: { scheduleVersion: true },
    });
    await outbox.onEventScheduleChanged(
      { orgId, eventId, scheduleVersion: event.scheduleVersion, change: { time: true, venue: false } },
      deps(ENV_ON, fetchImpl)
    );
    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));

    const reminders = await rows({ orderId: order.orderId, type: "EVENT_REMINDER_24H" });
    expect(reminders.map((r) => r.status).sort()).toEqual(["CANCELLED", "QUEUED"]);
    const live = reminders.find((r) => r.status === "QUEUED")!;
    expect(live.scheduledFor?.getTime()).toBe(newStart.getTime() - DAY);
    expect(live.idempotencyKey).toContain(`:v${event.scheduleVersion}:`);

    const [update] = await rows({ orderId: order.orderId, type: "EVENT_UPDATED" });
    expect(update.status).toBe("SENT");
    expect(sent.find((s) => s.wid === "103")?.bodyValues?.["4"]).toBe("The organiser has changed the date and time.");
  });

  // ── The dispatcher ──────────────────────────────────────────────────────────────────────────

  it("three dispatchers racing over 30 due rows send each exactly once (FOR UPDATE SKIP LOCKED)", async () => {
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const keys: string[] = [];
    for (let i = 0; i < 30; i++) {
      const phone = newPhone();
      await consent(phone);
      const order = await makePaidOrder({ eventId, tierId, phone });
      const r = await outbox.enqueueNotification(
        {
          orgId,
          type: "EVENT_REMINDER_24H",
          recipientRole: "ATTENDEE",
          toPhone: phone,
          idempotencyKey: `race:${TAG}:${i}`,
          scheduledFor: new Date(Date.now() - 1000),
          orderId: order.orderId,
          eventId,
          payload: { kind: "MESSAGE", bodyValues: { "1": `n${i}` }, scheduleVersion: 0 },
        },
        { env: ENV_ON }
      );
      expect(r.ok && r.status).toBe("QUEUED");
      keys.push(`race:${TAG}:${i}`);
    }

    const sent: Sent[] = [];
    const fetchImpl = omnlyOk(sent, 15);
    const summaries = await Promise.all(
      [1, 2, 3].map(() => outbox.dispatchDueNotifications({ ...deps(ENV_ON, fetchImpl), batchSize: 7, concurrency: 2 }))
    );

    const ours = await prisma.notificationLog.findMany({ where: { idempotencyKey: { in: keys } } });
    expect(ours.every((r) => r.status === "SENT")).toBe(true);
    expect(ours.every((r) => r.attempts === 1)).toBe(true);
    // Every row sent once: 30 distinct first variables, 30 calls between the three.
    const firsts = sent.map((s) => s.bodyValues?.["1"]).filter((v) => v?.startsWith("n"));
    expect(firsts).toHaveLength(30);
    expect(new Set(firsts).size).toBe(30);
    expect(summaries.reduce((n, s) => n + s.claimed, 0)).toBe(30);
    // The provider's Log ID is on the row, and the echoed authkey is not.
    expect(ours.every((r) => r.providerMessageId?.startsWith(`L-${TAG}-`))).toBe(true);
    expect(JSON.stringify(ours.map((r) => [r.providerResponse, r.error, r.body]))).not.toContain(AUTH_KEY);
  });

  it("a retryable failure goes back to the queue with backoff, and gives up after five attempts", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const fetchImpl = vi.fn(async () => new Response("upstream down", { status: 503 }));
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));
    const [first] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });

    let clock = Date.now();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl, new Date(clock)));
      const row = await prisma.notificationLog.findUniqueOrThrow({ where: { id: first.id } });
      expect(row.attempts).toBe(attempt);
      if (attempt < 5) {
        expect(row.status).toBe("QUEUED");
        expect(row.scheduledFor!.getTime()).toBeGreaterThan(clock);
        expect(row.error).toContain("SERVER_ERROR");
        clock = row.scheduledFor!.getTime() + 1;
      } else {
        expect(row.status).toBe("FAILED");
      }
    }
  });

  it("a 4xx is final at once", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: "error", message: "invalid wid" }), { status: 400 }));
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));
    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    const [ticket] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });
    expect(ticket.status).toBe("FAILED");
    expect(ticket.attempts).toBe(1);
  });

  it("a ticket transferred before its message went out is cancelled, not sent to the buyer", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    const fetchImpl = omnlyOk([]);
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, fetchImpl));
    // claimTransfer() rotates the token; that alone makes the queued button a dead credential.
    await prisma.ticket.update({ where: { id: order.ticketIds[0] }, data: { token: `${TAG}-rotated-${Date.now()}` } });

    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    const [ticket] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });
    expect(ticket.status).toBe("CANCELLED");
  });

  it("a send interrupted mid-flight is marked failed, never re-sent; an interrupted fan-out is re-run", async () => {
    const { eventId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const stuck = await prisma.notificationLog.create({
      data: {
        orgId,
        channel: "WHATSAPP",
        type: "TICKET_ISSUED",
        status: "PENDING",
        toPhone: newPhone(),
        eventId,
        idempotencyKey: `stuck:${TAG}`,
        scheduledFor: new Date(),
        payload: { kind: "MESSAGE", bodyValues: { "1": "x" } },
      },
    });
    const job = await prisma.notificationLog.create({
      data: {
        orgId,
        channel: "WHATSAPP",
        type: "EVENT_UPDATED",
        status: "PENDING",
        eventId,
        idempotencyKey: `stuck-job:${TAG}:fanout`,
        scheduledFor: new Date(),
        payload: { kind: "FANOUT", scheduleVersion: 99 },
      },
    });
    const old = new Date(Date.now() - 20 * 60_000);
    await prisma.$executeRaw`UPDATE "NotificationLog" SET "updatedAt" = ${old} WHERE "id" IN (${stuck.id}, ${job.id})`;

    const fetchImpl = omnlyOk([]);
    const summary = await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    expect(summary.recovered).toBe(2);
    expect((await prisma.notificationLog.findUniqueOrThrow({ where: { id: stuck.id } })).status).toBe("FAILED");
    // Re-queued and then picked up in the same pass: version 99 is stale, so it is cancelled.
    expect((await prisma.notificationLog.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("CANCELLED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("the daily catch-up writes the rows for a paid order whose after-response enqueue never ran", async () => {
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    expect(await rows({ orderId: order.orderId })).toHaveLength(0);
    await outbox.catchUpRecentOrders(deps(ENV_ON, omnlyOk([])));
    expect((await rows({ orderId: order.orderId, type: "TICKET_ISSUED" })).length).toBe(1);
  });

  // ── Phase 4: receipts and STOP, as the dispatcher sees them ──────────────────────────────────
  //
  // Here rather than in omnly-webhook-routes.test.ts because they run a dispatcher, and only this
  // file may — see that file's header.

  it("a delivery receipt that beat the dispatcher's write is applied as soon as the send is recorded", async () => {
    const receipts = await import("@/lib/whatsapp-receipts");
    const phone = newPhone();
    await consent(phone);
    const { eventId, tierId } = await makeEvent(new Date(Date.now() + 10 * DAY));
    const order = await makePaidOrder({ eventId, tierId, phone });
    await outbox.enqueueOrderWhatsApp(order.orderId, deps(ENV_ON, omnlyOk([])));

    // Omnly answers the send with this Log ID — but its "delivered" receipt reaches us first.
    const logId = `L-${TAG}-early-${Math.random().toString(36).slice(2, 8)}`;
    // Recorded, not asserted, in here: a throw inside fetch reads to the client as a network error.
    let earlyUnknown = -1;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Sent;
      const id = body.wid === "101" ? logId : `${logId}-${body.wid}`;
      if (body.wid === "101") {
        const early = await receipts.handleStatusWebhook({
          kind: "records",
          dropped: 0,
          records: [{ logid: logId, status: "delivered", mobile: phone.slice(1) }],
        });
        earlyUnknown = early.unknown;
      }
      return new Response(JSON.stringify({ status: "success", logid: id }), { status: 200 });
    });
    await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));
    expect(earlyUnknown).toBe(1); // it really did arrive before the row had its Log ID

    const [ticket] = await rows({ orderId: order.orderId, type: "TICKET_ISSUED" });
    expect(ticket.providerMessageId).toBe(logId);
    expect(ticket.status).toBe("DELIVERED");
    const events = await prisma.notificationEvent.findMany({ where: { providerMessageId: logId } });
    expect(events).toHaveLength(1);
    expect(events[0].notificationId).toBe(ticket.id);
  });

  it("an organiser number that replied STOP is not sent its queued new-booking message", async () => {
    const receipts = await import("@/lib/whatsapp-receipts");
    const original = await prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { notificationPhone: true } });
    const organiserPhone = newPhone();
    await prisma.organization.update({ where: { id: orgId }, data: { notificationPhone: organiserPhone } });
    try {
      const enqueued = await outbox.enqueueNotification(
        {
          orgId,
          type: "ORGANIZER_NEW_ORDER",
          recipientRole: "ORGANIZER",
          toPhone: organiserPhone,
          idempotencyKey: `${TAG}:organiser-stop`,
          scheduledFor: new Date(),
          payload: { kind: "MESSAGE", bodyValues: { "1": "x", "2": "y", "3": "z", "4": "1", "5": "w" } },
        },
        deps(ENV_ON, omnlyOk([]))
      );
      expect(enqueued).toMatchObject({ ok: true, status: "QUEUED" });

      await receipts.recordWhatsAppOptOut(organiserPhone, new Date());
      const fetchImpl = omnlyOk([]);
      await outbox.dispatchDueNotifications(deps(ENV_ON, fetchImpl));

      const row = await prisma.notificationLog.findUniqueOrThrow({ where: { idempotencyKey: `${TAG}:organiser-stop` } });
      expect(row.status).toBe("SKIPPED_NO_CONSENT");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await prisma.organization.update({ where: { id: orgId }, data: { notificationPhone: original.notificationPhone } });
    }
  });
});
