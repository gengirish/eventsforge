import { randomBytes } from "node:crypto";
import { expect, request as playwrightRequest, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The attendee manifest and its CSV export — `/dashboard/events/[id]/attendees` and
 * `GET /api/events/[id]/attendees/export`.
 *
 * **The headline test is the whole walk.** `walkAttendees()` cursors on the primary key in
 * batches of 500, and a non-total ordering under a cursor returns a row twice while silently
 * skipping another — with every *batch* the right size throughout, so nothing looks wrong. That
 * is precisely the failure `tests/unit/orders-pagination.test.ts` was written for on a different
 * query, and its lesson was that only a whole-walk assertion catches it. Unit tests cannot reach
 * this one at all: it needs real rows, in real batches, past a real cursor boundary.
 *
 * So `TOTAL` is deliberately larger than `EXPORT_BATCH_SIZE` (500) — the bug is invisible in a
 * single batch, and a fixture of 50 would prove nothing about the code path that matters.
 *
 * The other three properties here are equally unreachable from a unit test:
 *
 *   - **the export follows the screen's filters**, because both go through one `attendeeWhere()`
 *     over one query string. An organizer who narrows to 412 people and exports 419 has no way
 *     to tell which number is wrong;
 *   - **a FILE answer exports as this API's own path**, never the raw Blob URL. That
 *     substitution is what stops a spreadsheet mailed round the office from being a permanent
 *     unauthenticated handle on somebody's medical form;
 *   - **an attendee's name cannot become a spreadsheet formula.** `csvCell()` is unit-tested,
 *     but only here is it proven to actually be on the path between a database row and the
 *     bytes a browser downloads.
 */

const TAG = `attend-${Date.now()}`;

/** Past the 500-row export batch, so the walk crosses at least one cursor boundary. */
const TOTAL = 620;

/** How many of those are on the second tier — the population the tier filter must isolate. */
const VIP_COUNT = 60;

/** How many are checked in. Chosen so it differs from every other count in the file. */
const CHECKED_IN_COUNT = 37;

let orgId: string;
let eventId: string;
let sizeFieldId: string;
let noteFieldId: string;
let fileFieldId: string;
let vipTierId: string;
let orderId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");
test.use({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });

/**
 * Compile the routes this file asserts on before anything depends on their status codes.
 *
 * `registration-file.spec.ts` carries the full diagnosis; the short version is that under
 * `next dev` an uncompiled route answers Next's own **HTML** 404, so an assertion that an
 * anonymous request is *refused* passes without the handler ever running. Every handler goes
 * through `withApiErrors()`, so `application/json` is proof the route was produced and its
 * wrapper ran. Copied rather than shared because that file's helper is scoped to its own paths.
 */
async function warmRoutes(baseURL: string, eventIdToWarm: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.44" },
  });
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await ctx
        .get(`/api/events/${eventIdToWarm}/attendees/export`, { maxRedirects: 0 })
        .catch(() => null);
      const type = res?.headers()["content-type"] ?? "";
      // A CSV body means it routed *and* authorized; a JSON body means it routed and refused.
      // Either proves the handler ran. Only Next's HTML not-found means "not produced yet".
      if (type.includes("application/json") || type.includes("text/csv")) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("[warm-up] the attendee export never answered as a route");
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Manifest Org ${TAG}`,
    events: [
      {
        slug: "manifest",
        title: `Manifest Event ${TAG}`,
        venueName: "Fixture Hall",
        paymentMode: "GATEWAY",
        tiers: [
          { name: "General", pricePaise: 0, quantityTotal: 2000, sortOrder: 0 },
          { name: "VIP", pricePaise: 100_00, quantityTotal: 500, sortOrder: 1 },
        ],
      },
    ],
  });
  orgId = seeded.orgId;
  eventId = seeded.eventIds.manifest;

  const prisma = db();
  const tiers = await prisma.ticketType.findMany({
    where: { eventId },
    orderBy: { sortOrder: "asc" },
    select: { id: true, name: true },
  });
  const generalTierId = tiers[0]!.id;
  vipTierId = tiers[1]!.id;

  // Three questions, one of each shape the export has to treat differently: a choice (columns
  // and counts), free text (the formula-injection surface), and a file (the substitution).
  const size = await prisma.registrationField.create({
    data: {
      eventId,
      label: "T-shirt size",
      type: "SELECT",
      scope: "PER_TICKET",
      required: true,
      sortOrder: 0,
      options: ["S", "M", "L"],
    },
    select: { id: true },
  });
  const note = await prisma.registrationField.create({
    data: {
      eventId,
      label: "Medical notes",
      type: "TEXT",
      scope: "PER_TICKET",
      sortOrder: 1,
    },
    select: { id: true },
  });
  const file = await prisma.registrationField.create({
    data: {
      eventId,
      label: "Photo ID",
      type: "FILE",
      scope: "PER_TICKET",
      sortOrder: 2,
    },
    select: { id: true },
  });
  sizeFieldId = size.id;
  noteFieldId = note.id;
  fileFieldId = file.id;

  /*
   * One order holding every ticket. That is not how a real event looks, but it is the shape that
   * makes this fixture cheap, and nothing under test is per-order: `walkAttendees()` cursors on
   * `Ticket.id`, and the answers are all `PER_TICKET`.
   */
  const snapshot = {
    version: 1,
    capturedAt: new Date("2026-07-01T00:00:00.000Z").toISOString(),
    ticketTypeIds: [generalTierId, vipTierId],
    fields: [
      {
        id: sizeFieldId,
        label: "T-shirt size",
        helpText: null,
        type: "SELECT",
        scope: "PER_TICKET",
        required: true,
        sortOrder: 0,
        options: ["S", "M", "L"],
        maxLength: null,
        ticketTypeIds: [],
        archivedAt: null,
      },
      {
        id: noteFieldId,
        label: "Medical notes",
        helpText: null,
        type: "TEXT",
        scope: "PER_TICKET",
        required: false,
        sortOrder: 1,
        options: [],
        maxLength: null,
        ticketTypeIds: [],
        archivedAt: null,
      },
      {
        id: fileFieldId,
        label: "Photo ID",
        helpText: null,
        type: "FILE",
        scope: "PER_TICKET",
        required: false,
        sortOrder: 2,
        options: [],
        maxLength: null,
        ticketTypeIds: [],
        archivedAt: null,
      },
    ],
  };

  const order = await prisma.order.create({
    data: {
      orgId,
      eventId,
      reference: `${TAG}-MANIFEST`.toUpperCase(),
      status: "PAID",
      buyerName: "Fixture Buyer",
      buyerEmail: `buyer@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
      paidAt: new Date(),
      razorpayPaymentId: `pay_${TAG}`,
      formSnapshot: snapshot,
    },
    select: { id: true },
  });
  orderId = order.id;

  const SIZES = ["S", "M", "L"];
  await prisma.ticket.createMany({
    data: Array.from({ length: TOTAL }, (_, i) => ({
      orgId,
      eventId,
      orderId: order.id,
      ticketTypeId: i < VIP_COUNT ? vipTierId : generalTierId,
      token: randomBytes(32).toString("base64url"),
      // Zero-padded so a lexicographic sort is also a numeric one — which is what lets the
      // whole-walk assertion below compare sets without caring about order.
      code: `${TAG}-T${String(i).padStart(4, "0")}`.toUpperCase(),
      attendeeName:
        // Row 0 carries a formula payload as its name. This is the one row that proves
        // `csvCell()` is actually on the path from a database row to the downloaded bytes.
        i === 0 ? "=HYPERLINK(\"http://evil\",\"click\")" : `Runner ${i}`,
      attendeeEmail: `runner${i}@${TAG}.test`,
      status: "ISSUED" as const,
      checkedInAt: i < CHECKED_IN_COUNT ? new Date("2026-09-27T05:12:00.000Z") : null,
    })),
  });

  const tickets = await prisma.ticket.findMany({
    where: { eventId },
    select: { id: true, code: true },
    orderBy: { code: "asc" },
  });

  await prisma.registrationAnswer.createMany({
    data: tickets.flatMap((t, i) => [
      { fieldId: sizeFieldId, ticketId: t.id, value: SIZES[i % SIZES.length]! },
      {
        fieldId: noteFieldId,
        ticketId: t.id,
        // A comma and a quote, so the CSV quoting rule is exercised on real data rather than
        // only in the unit test.
        value: i === 1 ? 'Asthma, uses an "inhaler"' : "",
      },
    ]),
  });

  // One FILE answer only — the substitution is per-value, and 620 blob URLs prove nothing extra.
  await prisma.registrationAnswer.create({
    data: {
      fieldId: fileFieldId,
      ticketId: tickets[2]!.id,
      value: `https://fixture.public.blob.vercel-storage.com/registrations/${eventId}/id-card.pdf`,
      valueJson: { name: "id-card.pdf", sizeBytes: 1024, contentType: "application/pdf" },
    },
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/** Split a CSV into records, honouring quoted fields that contain commas and newlines. */
function parseCsv(body: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      // swallow; the \n that follows terminates the record
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

test.describe("the attendee export", () => {
  test("walks every row exactly once, across a cursor boundary", async ({ request, baseURL }) => {
    await warmRoutes(baseURL!, eventId);

    const res = await request.get(`/api/events/${eventId}/attendees/export`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    // Attendee PII including medical answers. Nothing in between may keep a copy.
    expect(res.headers()["cache-control"]).toContain("no-store");

    const rows = parseCsv(await res.text());
    const header = rows[0]!;
    const data = rows.slice(1);

    /*
     * The assertion the whole file exists for. A non-total ordering under a keyset cursor
     * duplicates a row and drops another while keeping the *count* plausible, so the count and
     * the uniqueness are both checked — and so is the set itself, because 620 unique codes of
     * which one is wrong would satisfy both of the first two.
     */
    expect(data.length).toBe(TOTAL);

    const codes = data.map((r) => r[0]!);
    expect(new Set(codes).size).toBe(TOTAL);

    const expected = new Set(
      Array.from({ length: TOTAL }, (_, i) => `${TAG}-T${String(i).padStart(4, "0")}`.toUpperCase())
    );
    expect(new Set(codes)).toEqual(expected);

    // One column per question, in form order, after the fixed columns.
    expect(header.slice(-3)).toEqual(["T-shirt size", "Medical notes", "Photo ID"]);
  });

  test("neutralises a formula in an attendee's name", async ({ request }) => {
    const res = await request.get(`/api/events/${eventId}/attendees/export`);
    const body = await res.text();

    /*
     * The payload must survive as text, prefixed, and must never begin a cell bare. Asserting on
     * the raw body rather than the parsed cell on purpose: the parser strips the quoting, and the
     * quoting is half of what is being tested.
     */
    expect(body).toContain(`"'=HYPERLINK(""http://evil"",""click"")"`);
    expect(body).not.toContain(`,=HYPERLINK(`);
  });

  test("exports a file answer as an authorized path, never the blob URL", async ({ request }) => {
    const res = await request.get(`/api/events/${eventId}/attendees/export`);
    const body = await res.text();

    // The substitution. A spreadsheet that leaves the building must not carry a permanent
    // unauthenticated handle on an uploaded document.
    expect(body).toContain(`/api/orders/${orderId}/files/${fileFieldId}`);
    expect(body).not.toContain("blob.vercel-storage.com");
  });

  test("quotes an answer containing a comma and a quote", async ({ request }) => {
    const res = await request.get(`/api/events/${eventId}/attendees/export`);
    const rows = parseCsv(await res.text());
    const noteColumn = rows[0]!.indexOf("Medical notes");

    const withNote = rows.slice(1).filter((r) => r[noteColumn] !== "");
    expect(withNote).toHaveLength(1);
    // Round-tripped through the writer and back through a parser: the value survives intact.
    expect(withNote[0]![noteColumn]).toBe('Asthma, uses an "inhaler"');
  });

  test("applies the same filters the screen does", async ({ request }) => {
    const byTier = await request.get(
      `/api/events/${eventId}/attendees/export?tierId=${vipTierId}`
    );
    expect(parseCsv(await byTier.text()).length - 1).toBe(VIP_COUNT);

    const checkedIn = await request.get(
      `/api/events/${eventId}/attendees/export?checkedIn=yes`
    );
    expect(parseCsv(await checkedIn.text()).length - 1).toBe(CHECKED_IN_COUNT);

    // Free text runs over the ticket code as well as the name, because an organizer is as
    // likely to be holding a printout as a phone.
    const bySearch = await request.get(
      `/api/events/${eventId}/attendees/export?q=${TAG}-T0000`
    );
    expect(parseCsv(await bySearch.text()).length - 1).toBe(1);
  });

  test("ignores paging — an export is the whole result set, not the page on screen", async ({
    request,
  }) => {
    // A stale `?page=` in a copied URL must not truncate the file to fifty rows.
    const res = await request.get(`/api/events/${eventId}/attendees/export?page=3&pageSize=50`);
    expect(parseCsv(await res.text()).length - 1).toBe(TOTAL);
  });

  test("refuses a caller from another organization", async ({ playwright, baseURL }) => {
    const other = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: identity(`${TAG}-outsider`, `outsider@${TAG}.test`),
    });
    try {
      const res = await other.get(`/api/events/${eventId}/attendees/export`);
      // Not 403: confirming the event exists to somebody outside the org is itself a leak, so
      // the event simply does not match their `orgId` — the posture every event route takes.
      expect([401, 403, 404]).toContain(res.status());
      expect(res.headers()["content-type"]).not.toContain("text/csv");
    } finally {
      await other.dispose();
    }
  });
});

test.describe("the attendee screen", () => {
  /*
   * Every test above this point drives the API through `request`, so this block holds the first
   * *navigation* to `/dashboard/events/[id]/attendees` — and under `next dev` that route compiles
   * on first hit. At the config's 30s default the first `page.goto` here times out; at 120s the
   * whole block passes. Same allowance, and the same reason, as `smoke.spec.ts`'s cold-start
   * override.
   *
   * Set on the describe rather than on one test so it does not depend on which test happens to run
   * first — a `-g` filter or a reorder would otherwise move the compile cost onto a test with no
   * allowance for it.
   */
  test.describe.configure({ timeout: 120_000 });

  test("pages in the database, and the second page holds different people", async ({ page }) => {
    await page.goto(`/dashboard/events/${eventId}/attendees`);

    await expect(page.getByRole("status")).toContainText(`of ${TOTAL}`);

    const firstPageCodes = await page.getByText(new RegExp(`${TAG}-T\\d{4}`, "i")).allInnerTexts();
    expect(firstPageCodes.length).toBeGreaterThan(0);

    await page.goto(`/dashboard/events/${eventId}/attendees?page=2`);
    const secondPageCodes = await page.getByText(new RegExp(`${TAG}-T\\d{4}`, "i")).allInnerTexts();

    // The one assertion proving `skip` reached Postgres rather than the browser slicing rows it
    // already had.
    expect(secondPageCodes).not.toEqual(firstPageCodes);
    for (const code of secondPageCodes) expect(firstPageCodes).not.toContain(code);
  });

  test("clamps a stale page number instead of rendering an empty table", async ({ page }) => {
    // A bookmark from when the event had far more attendees, or a hand-edited URL.
    await page.goto(`/dashboard/events/${eventId}/attendees?page=9999`);

    // The last page of what exists, not "no attendees match" under a "620 attendees" heading.
    await expect(page.getByText(new RegExp(`${TAG}-T\\d{4}`, "i")).first()).toBeVisible();
    await expect(page.getByRole("status")).toContainText(`of ${TOTAL}`);
  });

  test("renders a question as a column and a file answer as a link", async ({ page }) => {
    await page.goto(`/dashboard/events/${eventId}/attendees`);

    await expect(page.getByRole("columnheader", { name: "T-shirt size" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Photo ID" })).toBeVisible();

    const fileLink = page.getByRole("link", { name: "View file" }).first();
    await expect(fileLink).toHaveAttribute(
      "href",
      `/api/orders/${orderId}/files/${fileFieldId}`
    );
  });

  test("a filter change drops the page number", async ({ page }) => {
    await page.goto(`/dashboard/events/${eventId}/attendees?page=4`);
    await page.getByLabel("Filter by ticket type").click();
    await page.getByRole("option", { name: "VIP" }).click();

    // Without the explicit `delete("page")` in `setParam()`, `page=4` survives the filter and an
    // organizer is shown an empty table for a population that fits on one page.
    await expect(page).not.toHaveURL(/page=4/);
    await expect(page.getByRole("status")).toContainText(`${VIP_COUNT}`);
  });
});
