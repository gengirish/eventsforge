import type { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/orders/export` — the CSV a re-engagement campaign is built from.
 *
 * Two properties, and both of them are about somebody other than the person who clicked
 * "Export":
 *
 *   1. **Formula injection.** A buyer types their own name at checkout. A cell beginning `=`,
 *      `+`, `-` or `@` is a formula to Excel and Sheets, so a name of `=HYPERLINK(...)` is a live
 *      attack on the organizer who opens the file — not on the buyer, and not on this server.
 *      The guard has to run on *every* cell, because every cell in this file is user-supplied
 *      somewhere upstream.
 *   2. **The consent column is required, not optional.** A leads export is by definition a list
 *      of people who did not buy. Exporting it for outreach without showing who actually agreed
 *      to be contacted launders around `NotificationPreference.marketingOptIn` rather than
 *      respecting it, and the column must be read from that table rather than inferred from
 *      having placed an order.
 *
 * The route is driven for real: a real `Admin` row, real orders, the real handler, and the real
 * stream read to the end. `requireRole()` is reached through the E2E identity bypass the suite
 * already ships (`E2E_BYPASS_CLERK=1` plus an `x-e2e-clerk-user-id` header, both locks required,
 * and the `Admin` row must still exist) rather than by mocking the authorization out — a test
 * that stubs `requireRole` proves nothing about a route being guarded.
 *
 * DB-gated, per the house convention.
 */

const identity = vi.hoisted(() => ({ clerkUserId: null as string | null }));

vi.mock("next/headers", () => ({
  headers: async () => {
    const h = new Headers();
    if (identity.clerkUserId) h.set("x-e2e-clerk-user-id", identity.clerkUserId);
    return h;
  },
}));

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let route: typeof import("@/app/api/orders/export/route");

const createdOrgIds: string[] = [];

/** The route reads only `req.nextUrl.searchParams`. */
function request(type: string): NextRequest {
  return {
    nextUrl: new URL(`http://localhost:3000/api/orders/export?type=${type}`),
  } as unknown as NextRequest;
}

async function csv(type: string) {
  const res = await route.GET(request(type));
  return { status: res.status, headers: res.headers, body: await res.text() };
}

describe.skipIf(!RAW_DATABASE_URL)("GET /api/orders/export (real Postgres)", () => {
  let orgId: string;
  let eventId: string;
  let managerClerkId: string;
  let scannerClerkId: string;

  /** Buyer names chosen to be exactly the four spreadsheet formula leaders, plus CSV syntax. */
  const HOSTILE = {
    equals: '=HYPERLINK("http://evil.example","Click me")',
    plus: "+1234567890",
    /** Both a formula leader and CSV syntax, so the two guards have to compose. */
    minus: '-2+3+cmd|\' /C calc\'!A0, "boom"',
    at: "@SUM(1+9)*cmd",
    csv: 'Sharma, Priya "P"',
    newline: "Line one\r\nLine two",
  };

  beforeAll(async () => {
    process.env.E2E_BYPASS_CLERK = "1";
    ({ prisma } = await import("@/lib/prisma"));
    route = await import("@/app/api/orders/export/route");
    await prisma.$queryRaw`SELECT 1`;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
    createdOrgIds.push(orgId);

    managerClerkId = `clerk_mgr_${TAG}`;
    scannerClerkId = `clerk_scn_${TAG}`;
    await prisma.admin.createMany({
      data: [
        {
          orgId,
          clerkUserId: managerClerkId,
          email: `manager@${TAG}.test`,
          name: "Manager",
          role: "MANAGER",
        },
        {
          orgId,
          clerkUserId: scannerClerkId,
          email: `scanner@${TAG}.test`,
          name: "Scanner",
          role: "SCANNER",
        },
      ],
    });

    const event = await prisma.event.create({
      data: {
        orgId,
        slug: TAG,
        title: "Export fixture, with a comma",
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });
    eventId = event.id;

    const order = (over: {
      ref: string;
      status: "PENDING" | "PAID" | "PARTIALLY_REFUNDED" | "CANCELLED";
      buyerName: string;
      buyerEmail: string;
      buyerPhone?: string | null;
      totalPaise?: number;
    }) => ({
      orgId,
      eventId,
      reference: over.ref,
      status: over.status,
      buyerName: over.buyerName,
      buyerEmail: over.buyerEmail,
      buyerPhone: over.buyerPhone ?? null,
      subtotalPaise: over.totalPaise ?? 150_000,
      totalPaise: over.totalPaise ?? 150_000,
      paidAt: over.status === "PENDING" || over.status === "CANCELLED" ? null : new Date(),
    });

    await prisma.order.createMany({
      data: [
        order({
          ref: `EF-LEAD01`,
          status: "PENDING",
          buyerName: HOSTILE.equals,
          buyerEmail: `lead1-${TAG}@example.test`,
        }),
        order({
          ref: `EF-LEAD02`,
          status: "PENDING",
          buyerName: HOSTILE.plus,
          buyerEmail: `lead2-${TAG}@example.test`,
          buyerPhone: "+919876500002",
        }),
        order({
          ref: `EF-LEAD03`,
          status: "PENDING",
          buyerName: HOSTILE.minus,
          buyerEmail: `lead3-${TAG}@example.test`,
        }),
        order({
          ref: `EF-LEAD04`,
          status: "PENDING",
          buyerName: HOSTILE.at,
          buyerEmail: `lead4-${TAG}@example.test`,
        }),
        order({
          ref: `EF-LEAD05`,
          status: "PENDING",
          buyerName: HOSTILE.csv,
          buyerEmail: `lead5-${TAG}@example.test`,
        }),
        order({
          ref: `EF-LEAD06`,
          status: "PENDING",
          buyerName: HOSTILE.newline,
          buyerEmail: `lead6-${TAG}@example.test`,
        }),
        order({
          ref: `EF-PAID01`,
          status: "PAID",
          buyerName: "Paid Buyer",
          buyerEmail: `paid1-${TAG}@example.test`,
          totalPaise: 250_050,
        }),
        order({
          ref: `EF-PART01`,
          status: "PARTIALLY_REFUNDED",
          buyerName: "Partly Refunded",
          buyerEmail: `paid2-${TAG}@example.test`,
        }),
        order({
          ref: `EF-CANC01`,
          status: "CANCELLED",
          buyerName: "Cancelled",
          buyerEmail: `canc-${TAG}@example.test`,
        }),
      ],
    });

    // Consent, recorded against the contact rather than the order. Lead 1 said yes by email,
    // lead 2 said yes by phone, lead 3 exists in the table and said no.
    await prisma.notificationPreference.createMany({
      data: [
        {
          email: `lead1-${TAG}@example.test`,
          marketingOptIn: true,
          marketingOptInAt: new Date(),
        },
        { phone: "+919876500002", marketingOptIn: true, marketingOptInAt: new Date() },
        { email: `lead3-${TAG}@example.test`, marketingOptIn: false },
      ],
    });

    identity.clerkUserId = managerClerkId;
  }, 120_000);

  afterAll(async () => {
    await prisma.notificationPreference.deleteMany({ where: { email: { contains: TAG } } });
    await prisma.notificationPreference.deleteMany({ where: { phone: "+919876500002" } });
    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    delete process.env.E2E_BYPASS_CLERK;
    await prisma?.$disconnect();
  }, 120_000);

  function rowFor(body: string, reference: string): string {
    // Rows are CRLF-separated; a quoted cell may itself contain a newline, so match on the
    // reference prefix rather than splitting blindly.
    const line = body.split("\r\n").find((l) => l.startsWith(reference));
    if (!line) throw new Error(`no row for ${reference} in:\n${body}`);
    return line;
  }

  /** Splits one record into cells, honouring quotes: a buyer name may contain commas. */
  function cells(line: string): string[] {
    return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) =>
      m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2]
    );
  }

  /**
   * The consent cell, found by its header rather than by position. It used to be read as "the last
   * cell", which broke when the attribution columns were appended after it.
   */
  function consentFor(body: string, reference: string): string {
    const header = cells(body.split("\r\n")[0]);
    const row = cells(rowFor(body, reference));
    expect(row).toHaveLength(header.length);
    const column = header.indexOf("Marketing opt-in");
    expect(column).toBeGreaterThanOrEqual(0);
    return row[column];
  }

  // -------------------------------------------------------------------------
  // Shape
  // -------------------------------------------------------------------------

  it("streams CSV with the consent column present", async () => {
    const { status, headers, body } = await csv("leads");
    expect(status).toBe(200);
    expect(headers.get("Content-Type")).toContain("text/csv");
    expect(headers.get("Content-Disposition")).toContain("orders-leads.csv");

    const header = body.split("\r\n")[0];
    expect(header.split(",")).toEqual([
      "Reference",
      "Buyer name",
      "Buyer email",
      "Buyer phone",
      "Status",
      "Event",
      "Created (ISO)",
      "Amount (INR)",
      "Marketing opt-in",
      "UTM source",
      "UTM medium",
      "UTM campaign",
      "UTM content",
      "UTM term",
      "Referrer",
    ]);
    // Named explicitly: an export of people who did not buy, with no consent column, is the
    // thing this header exists to make impossible to ship by accident.
    expect(header).toContain("Marketing opt-in");
    expect(body.endsWith("\r\n")).toBe(true);
  }, 60_000);

  it("exports leads and paid orders as different sets", async () => {
    const leads = (await csv("leads")).body;
    const paid = (await csv("paid")).body;

    expect(leads).toContain("EF-LEAD01");
    expect(leads).not.toContain("EF-PAID01");
    expect(leads).not.toContain("EF-CANC01");

    // "Paid" means anything that took money, matching what the stats endpoint calls paid.
    expect(paid).toContain("EF-PAID01");
    expect(paid).toContain("EF-PART01");
    expect(paid).not.toContain("EF-LEAD01");
    expect(paid).not.toContain("EF-CANC01");
  }, 60_000);

  it("renders paise as rupees with two decimals", async () => {
    const row = rowFor((await csv("paid")).body, "EF-PAID01");
    // 250_050 paise is ₹2500.50 — never a float in the database, always two decimals out.
    expect(row).toContain("2500.50");
  }, 60_000);

  // -------------------------------------------------------------------------
  // Formula injection
  // -------------------------------------------------------------------------

  it("neutralises a leading = + - or @ in a buyer-supplied cell", async () => {
    const body = (await csv("leads")).body;

    // Each is prefixed with an apostrophe, which is what stops a spreadsheet evaluating it.
    expect(rowFor(body, "EF-LEAD01")).toContain(`'=HYPERLINK`);
    expect(rowFor(body, "EF-LEAD02")).toContain(`'+1234567890`);
    expect(rowFor(body, "EF-LEAD04")).toContain(`'@SUM`);

    // And no cell anywhere in the file opens with a formula character — including the phone
    // column, where a perfectly ordinary E.164 number starts with `+`.
    expect(rowFor(body, "EF-LEAD02")).toContain(`,'+919876500002,`);
    for (const marker of [",=", ",+", ",@", ",-"]) {
      expect(body.includes(marker), `an unguarded cell starting "${marker[1]}"`).toBe(false);
    }
  }, 60_000);

  it("guards a value that is BOTH a formula and CSV syntax, in that order", async () => {
    const body = (await csv("leads")).body;
    const row = rowFor(body, "EF-LEAD03");

    // The apostrophe must sit INSIDE the quoting, not outside it. The other order produces
    // `'"-2…"`, which a parser reads as an unquoted cell beginning with an apostrophe and a
    // stray quote — the escape and the quoting each undoing the other.
    expect(row).toContain(`"'-2+3+cmd|' /C calc'!A0, ""boom"""`);
    expect(row).not.toContain(`'"-2+3`);
  }, 60_000);

  it("quotes a cell containing a comma and doubles its internal quotes", async () => {
    const row = rowFor((await csv("leads")).body, "EF-LEAD05");
    expect(row).toContain('"Sharma, Priya ""P"""');
  }, 60_000);

  it("keeps a newline inside a quoted cell rather than breaking the row", async () => {
    const body = (await csv("leads")).body;
    // The cell is quoted, so the embedded CRLF cannot be mistaken for a record separator.
    expect(body).toContain('"Line one\r\nLine two"');
    // And the row still parses: the reference that follows it is on its own record.
    expect(body).toContain("EF-LEAD06,");
  }, 60_000);

  // -------------------------------------------------------------------------
  // Consent
  // -------------------------------------------------------------------------

  it("reads consent from NotificationPreference, never from having ordered", async () => {
    const body = (await csv("leads")).body;

    // Consent by email.
    expect(consentFor(body, "EF-LEAD01")).toBe("yes");
    // Consent by phone, for an order whose email has no row at all.
    expect(consentFor(body, "EF-LEAD02")).toBe("yes");
    // A row that exists and says no.
    expect(consentFor(body, "EF-LEAD03")).toBe("no");
    // No row at all — placing an order is not consent to be marketed to.
    expect(consentFor(body, "EF-LEAD04")).toBe("no");
    expect(consentFor(body, "EF-LEAD05")).toBe("no");
  }, 60_000);

  it("does not grant consent to a buyer who merely shares an event with somebody who gave it", async () => {
    const body = (await csv("paid")).body;
    expect(consentFor(body, "EF-PAID01")).toBe("no");
  }, 60_000);

  // -------------------------------------------------------------------------
  // Scoping and authorization
  // -------------------------------------------------------------------------

  it("never exports another organization's orders", async () => {
    const other = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });
    createdOrgIds.push(other.id);
    const otherEvent = await prisma.event.create({
      data: {
        orgId: other.id,
        slug: `${TAG}-other`,
        title: "Someone else's event",
        status: "PUBLISHED",
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 2 * 86_400_000),
      },
      select: { id: true },
    });
    await prisma.order.create({
      data: {
        orgId: other.id,
        eventId: otherEvent.id,
        reference: "EF-OTHER1",
        status: "PENDING",
        buyerName: "Not Yours",
        buyerEmail: `other-${TAG}@example.test`,
        subtotalPaise: 100,
        totalPaise: 100,
      },
    });

    const body = (await csv("leads")).body;
    expect(body).not.toContain("EF-OTHER1");
    expect(body).not.toContain("Not Yours");
  }, 60_000);

  it("rejects a query that names no export type", async () => {
    const res = await route.GET(request("everything"));
    expect(res.status).toBe(400);
  }, 60_000);

  it("refuses a signed-out caller", async () => {
    identity.clerkUserId = null;
    try {
      const res = await route.GET(request("leads"));
      expect(res.status).toBe(401);
    } finally {
      identity.clerkUserId = managerClerkId;
    }
  }, 60_000);

  it("refuses a SCANNER — this is a list of people, not a door", async () => {
    identity.clerkUserId = scannerClerkId;
    try {
      const res = await route.GET(request("leads"));
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("EF-LEAD01");
    } finally {
      identity.clerkUserId = managerClerkId;
    }
  }, 60_000);
});
