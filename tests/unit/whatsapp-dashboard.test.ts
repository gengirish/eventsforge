import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationStatus } from "@prisma/client";
import {
  WHATSAPP_BADGE_LABEL,
  WHATSAPP_FILTER_STATES,
  aggregateBookingWhatsApp,
  badgeStateOf,
  statusesForBadge,
} from "@/lib/whatsapp-status";
import { notificationListQuerySchema } from "@/lib/validations";
import { formatDateTime12, formatTime12 } from "@/components/format";

/**
 * Phase 5 — the WhatsApp dashboard surfaces, without a database.
 *
 *   1. The badge vocabulary (`src/lib/whatsapp-status.ts`) — pure.
 *   2. The list's query schema — a malformed filter narrows nothing, `pageSize` stays bounded.
 *   3. `hh:mm A IST` on the dashboard, from the same function the templates use.
 *   4. Three routes with their collaborators mocked: the admin listing's auth, the Resend route's
 *      status mapping, and the hold route's consent write (ticked + phone only).
 *
 * The database-decided behaviour (cooldown, dedupe, per-booking consent) is in
 * `whatsapp-outbox.test.ts`, against real Postgres.
 */

const h = vi.hoisted(() => ({
  loadNotificationList: vi.fn(),
  resend: vi.fn(),
  scheduleDispatch: vi.fn(),
  createPendingOrder: vi.fn(),
  recordConsent: vi.fn(),
  recordMarketing: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({
      adminId: "a1",
      orgId: "org_A",
      role: "MANAGER",
      email: "m@x.test",
      clerkUserId: "u1",
    }),
  };
});
vi.mock("@/lib/whatsapp-dashboard", () => ({ loadNotificationList: h.loadNotificationList }));
vi.mock("@/lib/whatsapp-outbox", () => ({
  resendOrderTicketsWhatsApp: h.resend,
  scheduleWhatsAppDispatch: h.scheduleDispatch,
}));
vi.mock("@/lib/checkout", () => ({
  createPendingOrder: h.createPendingOrder,
  attachRazorpayOrder: vi.fn(),
  getUpiPaymentInstruction: vi.fn(),
}));
vi.mock("@/lib/whatsapp-consent", () => ({ recordCheckoutWhatsAppConsent: h.recordConsent }));
vi.mock("@/lib/notifications", () => ({ recordMarketingConsent: h.recordMarketing }));
vi.mock("@/lib/rate-limit", () => ({ rateLimitAsync: async () => true, getClientIp: () => "203.0.113.9" }));

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.clearAllMocks();
});

// ── 1. Badge vocabulary ─────────────────────────────────────────────────────────────────────────

describe("badgeStateOf / statusesForBadge", () => {
  const ALL: NotificationStatus[] = [
    "QUEUED",
    "PENDING",
    "SENT",
    "DELIVERED",
    "READ",
    "FAILED",
    "BOUNCED",
    "CANCELLED",
    "SKIPPED_DISABLED",
    "SKIPPED_NO_CONSENT",
  ];

  it("maps every status to a badge, and every badge filter back to exactly the statuses that show it", () => {
    for (const status of ALL) {
      const state = badgeStateOf(status);
      expect(WHATSAPP_BADGE_LABEL[state]).toBeTruthy();
      expect(statusesForBadge(state)).toContain(status);
    }
    for (const state of WHATSAPP_FILTER_STATES) {
      for (const status of statusesForBadge(state)) expect(badgeStateOf(status)).toBe(state);
    }
  });

  it("a message being sent this second reads Queued, and a bounce reads Failed", () => {
    expect(badgeStateOf("PENDING")).toBe("QUEUED");
    expect(badgeStateOf("BOUNCED")).toBe("FAILED");
    expect(badgeStateOf("SKIPPED_NO_CONSENT")).toBe("NO_CONSENT");
  });
});

describe("aggregateBookingWhatsApp", () => {
  it("is null for a booking with no messages", () => {
    expect(aggregateBookingWhatsApp([])).toBeNull();
  });

  it("a failure outranks everything, and says how many tickets it covers", () => {
    expect(aggregateBookingWhatsApp(["READ", "FAILED", "DELIVERED"])).toEqual({ state: "FAILED", inState: 1, total: 3 });
  });

  it("among finished messages the least far along wins, so Read means every ticket was read", () => {
    expect(aggregateBookingWhatsApp(["READ", "DELIVERED"])).toEqual({ state: "DELIVERED", inState: 1, total: 2 });
    expect(aggregateBookingWhatsApp(["READ", "READ"])).toEqual({ state: "READ", inState: 2, total: 2 });
  });

  it("still-waiting outranks done", () => {
    expect(aggregateBookingWhatsApp(["DELIVERED", "QUEUED"])?.state).toBe("QUEUED");
  });
});

// ── 2. Query schema ─────────────────────────────────────────────────────────────────────────────

describe("notificationListQuerySchema", () => {
  it("narrows nothing on a malformed value rather than erroring", () => {
    expect(notificationListQuerySchema.parse({ state: "EXPLODED", type: "SPAM", page: "x", pageSize: "lots" })).toEqual({
      state: undefined,
      type: undefined,
      eventId: undefined,
      orgSlug: undefined,
      page: 1,
      pageSize: 50,
    });
  });

  it("bounds pageSize, because it becomes a take", () => {
    expect(notificationListQuerySchema.parse({ pageSize: "100000" }).pageSize).toBe(50);
    expect(notificationListQuerySchema.parse({ pageSize: "200" }).pageSize).toBe(200);
  });

  it("accepts every filter state the UI offers", () => {
    for (const state of WHATSAPP_FILTER_STATES) {
      expect(notificationListQuerySchema.parse({ state }).state).toBe(state);
    }
  });
});

// ── 3. Time format ──────────────────────────────────────────────────────────────────────────────

describe("formatDateTime12", () => {
  it("prints DD/MM/YYYY, hh:mm A IST in Asia/Kolkata", () => {
    expect(formatDateTime12("2026-12-06T10:00:00.000Z", "Asia/Kolkata")).toBe("06/12/2026, 03:30 PM IST");
    // Across the UTC date line: 20:00Z on the 6th is 01:30 on the 7th in India.
    expect(formatDateTime12("2026-12-06T20:00:00.000Z", "Asia/Kolkata")).toBe("07/12/2026, 01:30 AM IST");
    expect(formatTime12("2026-12-06T06:30:00.000Z", "Asia/Kolkata")).toBe("12:00 PM IST");
  });
});

// ── 4. Routes ───────────────────────────────────────────────────────────────────────────────────

describe("GET /api/admin/notifications", () => {
  const SECRET = "admin-secret-for-tests";
  beforeEach(() => {
    process.env.ADMIN_SECRET = SECRET;
    h.loadNotificationList.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
  });

  const get = (query: string, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost/api/admin/notifications${query}`, { headers });

  it("refuses without the admin secret, and reads nothing", async () => {
    const { GET } = await import("@/app/api/admin/notifications/route");
    const res = await GET(get("?state=FAILED"));
    expect(res.status).toBe(401);
    expect(h.loadNotificationList).not.toHaveBeenCalled();
  });

  it("refuses a wrong secret", async () => {
    const { GET } = await import("@/app/api/admin/notifications/route");
    const res = await GET(get("", { authorization: "Bearer not-it" }));
    expect(res.status).toBe(401);
    expect(h.loadNotificationList).not.toHaveBeenCalled();
  });

  it("refuses everyone when ADMIN_SECRET is unset (fails closed)", async () => {
    delete process.env.ADMIN_SECRET;
    const { GET } = await import("@/app/api/admin/notifications/route");
    const res = await GET(get("", { authorization: "Bearer " }));
    expect(res.status).toBe(401);
    expect(h.loadNotificationList).not.toHaveBeenCalled();
  });

  it("lists across organisations with the parsed filters", async () => {
    const { GET } = await import("@/app/api/admin/notifications/route");
    const res = await GET(
      get("?state=FAILED&type=TICKET_ISSUED&orgSlug=run-club&page=2&pageSize=20", {
        authorization: `Bearer ${SECRET}`,
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { items: [], total: 0, page: 1, pageSize: 50 } });
    expect(h.loadNotificationList).toHaveBeenCalledWith({
      orgId: null,
      orgSlug: "run-club",
      state: "FAILED",
      type: "TICKET_ISSUED",
      eventId: undefined,
      page: 2,
      pageSize: 20,
    });
  });
});

describe("POST /api/orders/[id]/whatsapp (Resend ticket)", () => {
  const post = () => new NextRequest("http://localhost/api/orders/o1/whatsapp", { method: "POST", body: "{}" });
  const ctx = { params: Promise.resolve({ id: "o1" }) };

  it("queues for the caller's own org and starts a dispatch", async () => {
    h.resend.mockResolvedValue({ ok: true, queued: 2, toPhone: "+919876543210", resendNumber: 1 });
    const { POST } = await import("@/app/api/orders/[id]/whatsapp/route");
    const res = await POST(post(), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ toPhone: "+919876543210", queued: 2 });
    expect(h.resend).toHaveBeenCalledWith({ orderId: "o1", orgId: "org_A" });
    expect(h.scheduleDispatch).toHaveBeenCalledTimes(1);
  });

  it("a second press inside 10 minutes is 429 with Retry-After, and nothing is dispatched", async () => {
    h.resend.mockResolvedValue({ ok: false, reason: "TOO_SOON", message: "Already resent recently.", retryAfterSeconds: 412 });
    const { POST } = await import("@/app/api/orders/[id]/whatsapp/route");
    const res = await POST(post(), ctx);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("412");
    expect(await res.json()).toEqual({ success: false, error: "Already resent recently.", code: "TOO_SOON" });
    expect(h.scheduleDispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["NOT_FOUND", 404],
    ["NO_CONSENT", 409],
    ["NO_PHONE", 409],
    ["SWITCHED_OFF", 503],
    ["NOT_CONFIGURED", 503],
    ["LINK_UNUSABLE", 503],
  ] as const)("%s → %i", async (reason, status) => {
    h.resend.mockResolvedValue({ ok: false, reason, message: `refused: ${reason}` });
    const { POST } = await import("@/app/api/orders/[id]/whatsapp/route");
    const res = await POST(post(), ctx);
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(reason);
    expect(h.scheduleDispatch).not.toHaveBeenCalled();
  });
});

describe("POST /api/checkout/hold — the WhatsApp box", () => {
  const body = (extra: Record<string, unknown>, phone?: string) => ({
    eventId: "ev1",
    buyer: { name: "Asha", email: "asha@example.test", ...(phone ? { phone } : {}) },
    items: [{ ticketTypeId: "t1", quantity: 1 }],
    form: { order: {}, tickets: [{}] },
    ...extra,
  });
  const post = (b: unknown) =>
    new NextRequest("http://localhost/api/checkout/hold", {
      method: "POST",
      body: JSON.stringify(b),
      headers: { "content-type": "application/json" },
    });

  beforeEach(() => {
    h.createPendingOrder.mockResolvedValue({
      ok: true,
      order: {
        id: "ord_1",
        reference: "EF-1",
        paymentModeSnapshot: "UPI_VPA",
        money: { totalPaise: 0 },
        ticketCount: 1,
      },
      hold: { expiresAt: new Date("2026-12-06T10:00:00Z") },
      requiresPayment: false,
      promo: null,
    });
    h.recordConsent.mockResolvedValue({ ok: true, phone: "+919876543210" });
    h.recordMarketing.mockResolvedValue({ ok: true });
  });

  it("ticked with a phone: records consent against the new order", async () => {
    const { POST } = await import("@/app/api/checkout/hold/route");
    const res = await POST(post(body({ whatsappOptIn: true }, "9876543210")));
    expect(res.status).toBe(201);
    expect(h.recordConsent).toHaveBeenCalledWith({ orderId: "ord_1" });
  });

  it("unticked (the default): records nothing", async () => {
    const { POST } = await import("@/app/api/checkout/hold/route");
    expect((await POST(post(body({}, "9876543210")))).status).toBe(201);
    expect((await POST(post(body({ whatsappOptIn: false }, "9876543210")))).status).toBe(201);
    expect(h.recordConsent).not.toHaveBeenCalled();
  });

  it("ticked with no phone: records nothing", async () => {
    const { POST } = await import("@/app/api/checkout/hold/route");
    expect((await POST(post(body({ whatsappOptIn: true })))).status).toBe(201);
    expect(h.recordConsent).not.toHaveBeenCalled();
  });

  it("the marketing box never turns into WhatsApp consent", async () => {
    const { POST } = await import("@/app/api/checkout/hold/route");
    expect((await POST(post(body({ marketingOptIn: true }, "9876543210")))).status).toBe(201);
    expect(h.recordConsent).not.toHaveBeenCalled();
  });

  it("a refused cart records no WhatsApp consent", async () => {
    h.createPendingOrder.mockResolvedValue({ ok: false, reason: "SOLD_OUT", message: "Sold out" });
    const { POST } = await import("@/app/api/checkout/hold/route");
    expect((await POST(post(body({ whatsappOptIn: true }, "9876543210")))).status).toBe(409);
    expect(h.recordConsent).not.toHaveBeenCalled();
  });
});
