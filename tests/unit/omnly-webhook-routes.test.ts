import type { PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The two Omnly webhook routes, called as handlers — `/api/webhooks/omnly/status` and `/inbound`.
 *
 * Authentication runs with no database (it must refuse before touching one). Everything else runs
 * against a REAL Postgres, because the property that matters — a status only moves forward — is the
 * WHERE clause of an UPDATE, and two receipts racing is only decidable there. Never `.env.local`
 * (production):
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/ef_whatsapp DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/omnly-webhook-routes.test.ts --hookTimeout=120000 --testTimeout=60000
 *
 * **This file writes no QUEUED row.** Vitest runs files in parallel against one database, and a
 * dispatcher in `whatsapp-outbox.test.ts` would claim and send a queued row from here. Fixtures are
 * written SENT directly; the dispatcher-side halves (an early receipt adopted after a send, a STOP
 * honoured at send time) live in that file, which runs its own dispatcher serially.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `wa-hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const TOKEN = `hook_${"x".repeat(16)}_${Math.random().toString(36).slice(2, 12)}_${"y".repeat(12)}`;
const AUTH_KEY = "omnly-hook-test-key-7Hq2";
const BASE = "https://www.eventsforge.app";

type Handler = (req: NextRequest) => Promise<Response>;

function request(
  path: "status" | "inbound",
  opts: { method?: "GET" | "POST"; token?: string | null; body?: string; contentType?: string; query?: Record<string, string> } = {}
): NextRequest {
  const url = new URL(`${BASE}/api/webhooks/omnly/${path}`);
  if (opts.token !== null) url.searchParams.set("token", opts.token ?? TOKEN);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  return new Request(url, {
    method: opts.method ?? "POST",
    headers: opts.body !== undefined ? { "content-type": opts.contentType ?? "application/json" } : {},
    body: opts.method === "GET" ? undefined : opts.body,
  }) as unknown as NextRequest;
}

async function json(res: Response) {
  return (await res.json()) as { success: boolean; data?: Record<string, unknown>; error?: string };
}

let statusRoute: { GET: Handler; POST: Handler };
let inboundRoute: { POST: Handler };

describe("Omnly webhooks — authentication (no database)", () => {
  beforeAll(async () => {
    statusRoute = await import("@/app/api/webhooks/omnly/status/route");
    inboundRoute = await import("@/app/api/webhooks/omnly/inbound/route");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("refuses everything with 503 while OMNLY_WEBHOOK_TOKEN is unset or too short", async () => {
    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", "");
    expect((await statusRoute.POST(request("status", { body: "{}" }))).status).toBe(503);
    expect((await inboundRoute.POST(request("inbound", { body: "{}" }))).status).toBe(503);

    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", "short-token");
    expect((await statusRoute.POST(request("status", { token: "short-token", body: "{}" }))).status).toBe(503);
  });

  it("401 for a missing, wrong, or wrong-length token — on GET, POST and the inbound route", async () => {
    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", TOKEN);
    const body = JSON.stringify({ "Log ID": "1", Status: "delivered" });
    for (const token of [null, "", `${TOKEN.slice(0, -1)}Z`, TOKEN.slice(0, 20), `${TOKEN}0`]) {
      const res = await statusRoute.POST(request("status", { token, body }));
      expect(res.status).toBe(401);
      expect(await json(res)).toEqual({ success: false, error: "Unauthorized" });
      expect((await statusRoute.GET(request("status", { method: "GET", token, query: { Status: "read" } }))).status).toBe(401);
      expect((await inboundRoute.POST(request("inbound", { token, body }))).status).toBe(401);
    }
  });

  it("413 for an oversized body, but only once authenticated", async () => {
    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", TOKEN);
    const big = JSON.stringify({ pad: "a".repeat(70_000) });
    expect((await statusRoute.POST(request("status", { token: "wrong", body: big }))).status).toBe(401);
    expect((await statusRoute.POST(request("status", { body: big }))).status).toBe(413);
  });

  it("inbound with the switch off is acknowledged and stores nothing", async () => {
    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", TOKEN);
    vi.stubEnv("WHATSAPP_INBOUND_ENABLED", "");
    const res = await inboundRoute.POST(request("inbound", { body: JSON.stringify({ mobile: "919876543210", message: "STOP" }) }));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { stored: false, reason: "INBOUND_DISABLED" } });
  });
});

describe.skipIf(!RAW_DATABASE_URL)("Omnly webhooks — receipts and replies (real Postgres)", () => {
  let prisma: PrismaClient;
  let receipts: typeof import("@/lib/whatsapp-receipts");
  let outbox: typeof import("@/lib/whatsapp-outbox");
  let orgId: string;
  const phones: string[] = [];
  let seq = 0;

  function newPhone(): string {
    const phone = `+918${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
    phones.push(phone);
    return phone;
  }

  /** A row the dispatcher already sent: SENT, with Omnly's Log ID. Never QUEUED — see the header. */
  async function sentRow(opts: { logId?: string; status?: "SENT" | "DELIVERED" | "READ" | "FAILED" } = {}) {
    seq += 1;
    const logId = opts.logId ?? `L-${TAG}-${seq}`;
    const row = await prisma.notificationLog.create({
      data: {
        orgId,
        channel: "WHATSAPP",
        type: "TICKET_ISSUED",
        status: opts.status ?? "SENT",
        recipientRole: "ATTENDEE",
        toPhone: newPhone(),
        providerMessageId: logId,
        templateWid: "101",
        idempotencyKey: `${TAG}:${seq}`,
        sentAt: new Date(),
      },
      select: { id: true },
    });
    return { id: row.id, logId };
  }

  function receipt(logId: string, status: string, extra: Record<string, unknown> = {}) {
    return request("status", { body: JSON.stringify({ Mobile: "919876543210", Status: status, "Log ID": logId, Time: "2026-12-06 10:15:30", ...extra }) });
  }

  async function post(req: NextRequest) {
    const res = await statusRoute.POST(req);
    return { status: res.status, body: await json(res) };
  }

  const rowOf = (id: string) => prisma.notificationLog.findUniqueOrThrow({ where: { id } });
  const eventsFor = (logId: string) =>
    prisma.notificationEvent.findMany({ where: { providerMessageId: logId }, orderBy: { receivedAt: "asc" } });

  beforeAll(async () => {
    vi.stubEnv("OMNLY_WEBHOOK_TOKEN", TOKEN);
    vi.stubEnv("OMNLY_AUTHKEY", AUTH_KEY);
    ({ prisma } = await import("@/lib/prisma"));
    receipts = await import("@/lib/whatsapp-receipts");
    outbox = await import("@/lib/whatsapp-outbox");
    statusRoute = await import("@/app/api/webhooks/omnly/status/route");
    inboundRoute = await import("@/app/api/webhooks/omnly/inbound/route");
    await prisma.$queryRaw`SELECT 1`;
    const org = await prisma.organization.create({ data: { name: TAG, slug: TAG, plan: "PRO" }, select: { id: true } });
    orgId = org.id;
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!prisma) return;
    await prisma.notificationEvent.deleteMany({
      where: { OR: [{ providerMessageId: { startsWith: `L-${TAG}` } }, { phone: { in: phones } }, { orgId }] },
    });
    // Malformed receipts carry no Log ID or phone; they are found by the marker in their body.
    await prisma.$executeRaw`DELETE FROM "NotificationEvent" WHERE "payload"::text LIKE ${`%${TAG}%`}`;
    if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.notificationPreference.deleteMany({ where: { phone: { in: phones } } });
    await prisma.$disconnect();
  }, 60_000);

  // ── Monotonic transitions ────────────────────────────────────────────────────────────────────

  it("sent → delivered → read, each stamped in UTC, and a late 'delivered' never moves READ back", async () => {
    const { id, logId } = await sentRow();
    const before = Date.now();

    expect((await post(receipt(logId, "delivered"))).body.data).toMatchObject({ received: 1, applied: 1 });
    let row = await rowOf(id);
    expect(row.status).toBe("DELIVERED");
    expect(row.deliveredAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);

    expect((await post(receipt(logId, "READ"))).body.data).toMatchObject({ applied: 1 });
    row = await rowOf(id);
    expect(row.status).toBe("READ");
    expect(row.readAt).not.toBeNull();

    // Out-of-order and replayed receipts: recorded, applied to nothing.
    const late = await post(receipt(logId, "Delivered"));
    expect(late.status).toBe(200);
    expect(late.body.data).toMatchObject({ applied: 0, unchanged: 1 });
    await post(receipt(logId, "failed"));
    await post(receipt(logId, "sent"));
    row = await rowOf(id);
    expect(row.status).toBe("READ");
    expect(row.error).toBeNull();

    // Every receipt is audited, linked to its row, with the provider's own word.
    const events = await eventsFor(logId);
    expect(events.map((e) => e.providerStatus)).toEqual(["delivered", "READ", "Delivered", "failed", "sent"]);
    expect(events.every((e) => e.notificationId === id && e.orgId === orgId && e.source === "STATUS")).toBe(true);
    expect(events[0].phone).toBe("+919876543210");
  });

  it("read may arrive without delivered; deliveredAt is then left empty rather than invented", async () => {
    const { id, logId } = await sentRow();
    await post(receipt(logId, "read"));
    const row = await rowOf(id);
    expect(row.status).toBe("READ");
    expect(row.deliveredAt).toBeNull();
  });

  it("failed is reachable from sent only — never from delivered or read — and is final", async () => {
    const fromSent = await sentRow();
    await post(receipt(fromSent.logId, "Undelivered"));
    let row = await rowOf(fromSent.id);
    expect(row.status).toBe("FAILED");
    expect(row.error).toContain("Undelivered");
    await post(receipt(fromSent.logId, "delivered"));
    await post(receipt(fromSent.logId, "read"));
    expect((await rowOf(fromSent.id)).status).toBe("FAILED");

    const fromDelivered = await sentRow({ status: "DELIVERED" });
    await post(receipt(fromDelivered.logId, "failed"));
    row = await rowOf(fromDelivered.id);
    expect(row.status).toBe("DELIVERED");
    expect(row.error).toBeNull();
  });

  it("receipts racing each other end at the furthest status, whatever order they land in", async () => {
    const { id, logId } = await sentRow();
    const words = ["delivered", "read", "delivered", "sent", "read", "delivered", "failed", "read"];
    const results = await Promise.all(words.map((w) => post(receipt(logId, w))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const row = await rowOf(id);
    // FAILED may win only if it landed while the row was still SENT; either way nothing went backwards.
    expect(["READ", "FAILED"]).toContain(row.status);
    if (row.status === "READ") expect(row.readAt).not.toBeNull();
    expect(await eventsFor(logId)).toHaveLength(words.length);
  });

  it("the guard is the UPDATE: a receipt applied against a stale read still cannot move a row back", async () => {
    const { id } = await sentRow({ status: "READ" });
    // Calls the transition directly, as a receipt that read SENT a moment ago would.
    expect(await receipts.applyReceiptStatus(id, "DELIVERED", new Date(), "delivered")).toBe("UNCHANGED");
    expect(await receipts.applyReceiptStatus(id, "FAILED", new Date(), "failed")).toBe("UNCHANGED");
    expect((await rowOf(id)).status).toBe("READ");
  });

  it("a receipt for a non-WhatsApp row with the same id is not applied", async () => {
    const logId = `L-${TAG}-email`;
    const email = await prisma.notificationLog.create({
      data: { orgId, channel: "EMAIL", type: "TICKET_ISSUED", status: "SENT", toEmail: "a@example.test", providerMessageId: logId },
      select: { id: true },
    });
    const res = await post(receipt(logId, "delivered"));
    expect(res.body.data).toMatchObject({ unknown: 1, applied: 0 });
    expect((await rowOf(email.id)).status).toBe("SENT");
  });

  // ── Unknown, unrecognised, malformed ─────────────────────────────────────────────────────────

  it("an unknown Log ID is acknowledged with 200 and kept, unlinked, for a human", async () => {
    const logId = `L-${TAG}-unknown`;
    const res = await post(receipt(logId, "delivered"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { received: 1, applied: 0, unchanged: 0, unknown: 1, ambiguous: 0, unrecognised: 0, malformed: 0, dropped: 0 },
    });
    const [event] = await eventsFor(logId);
    expect(event).toMatchObject({ notificationId: null, orgId: null, providerStatus: "delivered", source: "STATUS" });
  });

  it("an unrecognised status word is stored and changes nothing", async () => {
    const { id, logId } = await sentRow();
    const res = await post(receipt(logId, "processing"));
    expect(res.body.data).toMatchObject({ unrecognised: 1, applied: 0 });
    expect((await rowOf(id)).status).toBe("SENT");
    expect((await eventsFor(logId))[0]).toMatchObject({ providerStatus: "processing", notificationId: id });
  });

  it("two rows sharing a Log ID: recorded, applied to neither", async () => {
    const a = await sentRow();
    const b = await sentRow({ logId: a.logId });
    const res = await post(receipt(a.logId, "delivered"));
    expect(res.body.data).toMatchObject({ ambiguous: 1, applied: 0 });
    expect((await rowOf(a.id)).status).toBe("SENT");
    expect((await rowOf(b.id)).status).toBe("SENT");
  });

  it("a malformed body is 200, changes no row, and is stored so its shape can be read later", async () => {
    const { id, logId } = await sentRow();
    // Its own marker: the tag alone also appears in unlinked receipts' Log IDs elsewhere in this file.
    const marker = `malformed-${TAG}`;
    const notJson = await post(request("status", { body: `Status=delivered;LogID=${logId};marker=${marker}`, contentType: "text/plain" }));
    expect(notJson.status).toBe(200);
    expect(notJson.body.data).toMatchObject({ received: 1, malformed: 1, applied: 0 });

    const noLogId = await post(request("status", { body: JSON.stringify({ Status: "delivered", marker }) }));
    expect(noLogId.status).toBe(200);
    expect(noLogId.body.data).toMatchObject({ malformed: 1 });

    expect((await rowOf(id)).status).toBe("SENT");
    const stored = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "NotificationEvent" WHERE "source" = 'STATUS' AND "notificationId" IS NULL
        AND "payload"::text LIKE ${`%${marker}%`}`;
    expect(Number(stored[0].n)).toBe(2);
  });

  // ── Transports ───────────────────────────────────────────────────────────────────────────────

  it("GET with query parameters works the same, and the token never reaches the stored payload", async () => {
    const { id, logId } = await sentRow();
    const res = await statusRoute.GET(request("status", { method: "GET", query: { Mobile: "9876543210", Status: "Delivered", "Log ID": logId } }));
    expect(res.status).toBe(200);
    expect((await rowOf(id)).status).toBe("DELIVERED");
    const [event] = await eventsFor(logId);
    expect(JSON.stringify(event.payload)).not.toContain(TOKEN);
    expect(event.payload).toEqual({ mobile: "9876543210", status: "Delivered", logid: logId });
  });

  it("a form-encoded POST and a JSON batch are both read", async () => {
    const a = await sentRow();
    const b = await sentRow();
    await post(request("status", { body: `Status=read&Log+ID=${encodeURIComponent(a.logId)}`, contentType: "application/x-www-form-urlencoded" }));
    expect((await rowOf(a.id)).status).toBe("READ");

    const batch = await post(
      request("status", { body: JSON.stringify([{ "Log ID": b.logId, Status: "delivered" }, { "Log ID": b.logId, Status: "read" }]) })
    );
    expect(batch.body.data).toMatchObject({ received: 2, applied: 2 });
    expect((await rowOf(b.id)).status).toBe("READ");
  });

  it("the authkey and the webhook token are redacted from a stored payload, by value and by key", async () => {
    const { logId } = await sentRow();
    await post(receipt(logId, "delivered", { echo: `key=${AUTH_KEY}`, token: TOKEN, authkey: "anything", note: `t=${TOKEN}` }));
    const [event] = await eventsFor(logId);
    const text = JSON.stringify(event.payload);
    expect(text).not.toContain(AUTH_KEY);
    expect(text).not.toContain(TOKEN);
    expect(event.payload).toMatchObject({ echo: "key=[REDACTED]", token: "[REDACTED]", authkey: "[REDACTED]" });
  });

  // ── Receipts that beat their row ─────────────────────────────────────────────────────────────

  it("a receipt that arrived before its Log ID was recorded is adopted and applied in arrival order", async () => {
    const logId = `L-${TAG}-early`;
    await post(receipt(logId, "delivered"));
    await post(receipt(logId, "read"));
    expect((await eventsFor(logId)).every((e) => e.notificationId === null)).toBe(true);

    // The dispatcher's write lands afterwards.
    const { id } = await sentRow({ logId });
    await receipts.adoptOrphanReceipts({ providerMessageId: logId });

    const row = await rowOf(id);
    expect(row.status).toBe("READ");
    expect(row.deliveredAt).not.toBeNull();
    expect((await eventsFor(logId)).every((e) => e.notificationId === id && e.orgId === orgId)).toBe(true);

    // Adopting again finds nothing left to adopt.
    expect(await receipts.adoptOrphanReceipts({ providerMessageId: logId })).toBe(0);
  });

  it("the sweep's unscoped adoption also picks them up, and leaves a still-unknown Log ID alone", async () => {
    const logId = `L-${TAG}-sweep`;
    const stray = `L-${TAG}-stray`;
    await post(receipt(logId, "delivered"));
    await post(receipt(stray, "delivered"));
    const { id } = await sentRow({ logId });

    await receipts.adoptOrphanReceipts({});
    expect((await rowOf(id)).status).toBe("DELIVERED");
    expect((await eventsFor(stray))[0].notificationId).toBeNull();
  });

  // ── Inbound ──────────────────────────────────────────────────────────────────────────────────

  describe("inbound, switched on", () => {
    beforeAll(() => vi.stubEnv("WHATSAPP_INBOUND_ENABLED", "true"));
    afterAll(() => vi.stubEnv("WHATSAPP_INBOUND_ENABLED", ""));

    async function inbound(body: unknown) {
      const res = await inboundRoute.POST(request("inbound", { body: JSON.stringify(body) }));
      return { status: res.status, body: await json(res) };
    }

    it("STOP withdraws consent for a buyer who had given it, and is recorded with the keyword", async () => {
      const phone = newPhone();
      await prisma.notificationPreference.create({
        data: { phone, whatsappOptIn: true, whatsappOptInAt: new Date(Date.now() - 60_000) },
      });
      const res = await inbound({ Mobile: phone.slice(1), Message: "Stop." });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ received: 1, optedOut: 1 });

      const pref = await prisma.notificationPreference.findUniqueOrThrow({ where: { phone } });
      expect(pref.whatsappOptIn).toBe(false);
      expect(pref.whatsappOptOutAt).not.toBeNull();
      expect(pref.whatsappOptInAt).not.toBeNull(); // the record of what was once agreed stays
      expect(outbox.hasWhatsAppConsent(pref)).toBe(false);

      const [event] = await prisma.notificationEvent.findMany({ where: { phone, source: "INBOUND" } });
      expect(event).toMatchObject({ providerStatus: "STOP", notificationId: null });
      expect(event.payload).toEqual({ mobile: phone.slice(1), message: "Stop." });
    });

    it("UNSUBSCRIBE and CANCEL MESSAGES from a number we hold no row for create an opted-out row", async () => {
      for (const word of ["unsubscribe", "Cancel Messages"]) {
        const phone = newPhone();
        await inbound({ from: phone, text: word });
        const pref = await prisma.notificationPreference.findUniqueOrThrow({ where: { phone } });
        expect(pref).toMatchObject({ whatsappOptIn: false, whatsappOptInAt: null });
        expect(pref.whatsappOptOutAt).not.toBeNull();
      }
    });

    it("anything else is stored only — consent untouched, nothing sent", async () => {
      const phone = newPhone();
      await prisma.notificationPreference.create({ data: { phone, whatsappOptIn: true, whatsappOptInAt: new Date() } });
      const res = await inbound({ mobile: phone, message: "please stop sending the reminder, I already have my ticket" });
      expect(res.body.data).toMatchObject({ received: 1, optedOut: 0 });
      const pref = await prisma.notificationPreference.findUniqueOrThrow({ where: { phone } });
      expect(outbox.hasWhatsAppConsent(pref)).toBe(true);
      const [event] = await prisma.notificationEvent.findMany({ where: { phone, source: "INBOUND" } });
      expect(event.providerStatus).toBeNull();
    });

    it("a STOP from a number that is not an Indian mobile is stored and opts nobody out", async () => {
      const res = await inbound({ mobile: "+14155550123", message: "STOP", marker: TAG });
      expect(res.body.data).toMatchObject({ received: 1, optedOut: 0, unreadableSender: 1 });
    });

    it("a STOP from the organiser's own number stops their new-booking messages", async () => {
      const phone = newPhone();
      await inbound({ mobile: phone, message: "STOP" });
      const result = await outbox.enqueueNotification(
        {
          orgId,
          type: "ORGANIZER_NEW_ORDER",
          recipientRole: "ORGANIZER",
          toPhone: phone,
          idempotencyKey: `${TAG}:organiser:${phone}`,
          scheduledFor: new Date(),
          payload: { kind: "MESSAGE", bodyValues: { "1": "x" } },
        },
        // Switch off: consent is decided first, so a working opt-out reads SKIPPED_NO_CONSENT and a
        // broken one SKIPPED_DISABLED — and this file never leaves a QUEUED row (see the header).
        { env: { WHATSAPP_NOTIFICATIONS_ENABLED: "false" } }
      );
      expect(result).toMatchObject({ ok: true, status: "SKIPPED_NO_CONSENT", created: true });
    });

    it("a malformed inbound body is acknowledged and kept", async () => {
      const res = await inboundRoute.POST(request("inbound", { body: `not json ${TAG}`, contentType: "text/plain" }));
      expect(res.status).toBe(200);
      expect((await json(res)).data).toMatchObject({ received: 1, malformed: 1 });
    });
  });
});
