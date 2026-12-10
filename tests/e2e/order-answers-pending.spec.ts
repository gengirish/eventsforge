import { expect, request as playwrightRequest, test } from "@playwright/test";
import { db, disconnect, expectStreamed, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Registration answers on an order that has not been verified yet.
 *
 * `RegistrationAnswer` rows are written only inside `markOrderPaid()`, so a direct-UPI order
 * waiting for its host to read a bank app showed "—" for every question: the host had to
 * verify blind. Until payment the answers live only in `Order.formSnapshot.checkout`, and the
 * order page now renders them from there, grouped by seat.
 *
 * The order is seeded through Prisma in the exact shape `createPendingOrder()` +
 * `claimUpiPayment()` leave behind (PENDING, `UPI_VPA`, a claimed UTR, the envelope on the
 * snapshot). Driving a real checkout would add nothing here and spend a rate-limited
 * `/api/checkout/hold`; `upi.spec.ts` already proves that half.
 */

const TAG = `ordans-${Date.now()}`;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

let org: Awaited<ReturnType<typeof seedOrg>>;
let otherOrg: Awaited<ReturnType<typeof seedOrg>>;
let eventId: string;
let orderId: string;
let fieldSource: string;
let fieldSize: string;
let fieldFile: string;

/** Shaped like a real registration upload, so the route's pathname guard accepts it. */
function blobUrl(event: string, field: string): string {
  return `https://e2efixture.blob.vercel-storage.com/event/${event}/reg/${field}.pdf`;
}

/**
 * Sequential JSON warm-up, copied from `registration-file.spec.ts` for the reason it gives: under
 * `next dev` an uncompiled route answers a 404 in HTML, which silently satisfies an
 * authorization assertion. A JSON body proves `withApiErrors()` ran.
 */
async function warmFileRoute(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.40" },
  });
  try {
    // Compile time only, and the slowest thing in this file on a cold cache: bounded so a loaded
    // machine fails here, loudly, instead of eating the whole hook.
    await ctx
      .get("/dashboard/orders/warm-up-not-an-order", { timeout: 150_000 })
      .catch(() => null);
    let last = "no response";
    for (let attempt = 0; attempt < 240; attempt++) {
      const res = await ctx
        .get("/api/orders/warm-up/files/warm-up", { maxRedirects: 0 })
        .catch((err: unknown) => {
          last = String(err).slice(0, 200);
          return null;
        });
      if (res) last = `${res.status()} ${res.headers()["content-type"] ?? ""}`;
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`[warm-up] files route never answered as a route (last: ${last})`);
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({}, testInfo) => {
  if (!hasDatabase) return;
  testInfo.setTimeout(420_000);
  await warmFileRoute(String(testInfo.project.use.baseURL));

  org = await seedOrg({
    tag: TAG,
    collectionVpa: "host@okbank",
    collectionVpaName: "Fixture Host",
    events: [
      {
        slug: "evt",
        title: "Answers Event",
        paymentMode: "UPI_VPA",
        tiers: [{ name: "Early bird", pricePaise: 20_000, quantityTotal: 50 }],
      },
    ],
  });
  otherOrg = await seedOrg({ tag: `${TAG}-other`, events: [{ slug: "evt", title: "Other Event" }] });
  eventId = org.eventIds.evt!;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });

  const mkField = (
    label: string,
    type: "TEXT" | "SELECT" | "FILE",
    scope: "PER_ORDER" | "PER_TICKET",
    sortOrder: number,
    options: string[] = []
  ) =>
    db().registrationField.create({
      data: { eventId, label, type, scope, sortOrder, options },
      select: { id: true },
    });
  fieldSource = (await mkField("How did you hear about this event?", "TEXT", "PER_ORDER", 0)).id;
  fieldSize = (await mkField("T-shirt size", "SELECT", "PER_TICKET", 1, ["S", "M", "L"])).id;
  fieldFile = (await mkField("Photo ID", "FILE", "PER_TICKET", 2)).id;

  const snapField = (
    id: string,
    label: string,
    type: string,
    scope: string,
    sortOrder: number,
    options: string[] = []
  ) => ({
    id,
    label,
    helpText: null,
    type,
    scope,
    required: false,
    sortOrder,
    options,
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
  });

  const order = await db().order.create({
    data: {
      orgId: org.orgId,
      eventId,
      reference: `${TAG}-A1`.toUpperCase(),
      status: "PENDING",
      buyerName: "Asha Rao",
      buyerEmail: `asha@${TAG}.test`,
      subtotalPaise: 40_000,
      totalPaise: 40_000,
      paymentModeSnapshot: "UPI_VPA",
      upiUtr: "123456789012",
      paymentClaimedAt: new Date(),
      formSnapshot: {
        version: 1,
        capturedAt: new Date().toISOString(),
        ticketTypeIds: [],
        fields: [
          snapField(fieldSource, "How did you hear about this event?", "TEXT", "PER_ORDER", 0),
          snapField(fieldSize, "T-shirt size", "SELECT", "PER_TICKET", 1, ["S", "M", "L"]),
          snapField(fieldFile, "Photo ID", "FILE", "PER_TICKET", 2),
        ],
        checkout: {
          version: 1,
          plan: [{ ticketTypeId: tier.id }, { ticketTypeId: tier.id }],
          attendees: [
            { name: "Asha Rao", email: `asha@${TAG}.test`, phone: null },
            { name: "Vikram Sen", email: `vik@${TAG}.test`, phone: null },
          ],
          submission: {
            order: { [fieldSource]: "Instagram" },
            tickets: [
              { answers: { [fieldSize]: "L" } },
              {
                answers: {
                  [fieldSize]: "M",
                  [fieldFile]: {
                    url: blobUrl(eventId, fieldFile),
                    name: "vikram-id.pdf",
                    sizeBytes: 20_480,
                    contentType: "application/pdf",
                  },
                },
              },
            ],
          },
        },
      },
    },
    select: { id: true },
  });
  orderId = order.id;
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(TAG);
    await purge(`${TAG}-other`);
  }
  await disconnect();
});

test("an unverified UPI order shows the order-level answer and every attendee's answers", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.setExtraHTTPHeaders(identity(org.clerkUserId));
  await page.goto(`/dashboard/orders/${orderId}`);

  await expectStreamed(page, "Registration answers");
  await expect(page.getByText("How did you hear about this event?")).toBeVisible();
  await expect(page.getByText("Instagram")).toBeVisible();

  // Both seats, labelled with the attendee and the tier they chose.
  await expect(page.getByRole("heading", { name: /Attendee 1\s*·\s*Asha Rao\s*·\s*Early bird/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Attendee 2\s*·\s*Vikram Sen\s*·\s*Early bird/ })).toBeVisible();
  await expect(page.getByText("T-shirt size")).toHaveCount(2);
  await expect(page.getByText("L", { exact: true })).toBeVisible();
  await expect(page.getByText("M", { exact: true })).toBeVisible();

  // The card says what it is looking at.
  await expect(page.getByText(/not paid yet/i)).toBeVisible();
});

test("a submitted attachment links through the signed route by seat, never as a raw blob URL", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.setExtraHTTPHeaders(identity(org.clerkUserId));
  await page.goto(`/dashboard/orders/${orderId}`);

  const link = page.getByRole("link", { name: /vikram-id\.pdf/ });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", `/api/orders/${orderId}/files/${fieldFile}?seat=2`);

  const hrefs = await page.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  expect(hrefs.some((h) => h?.includes("blob.vercel-storage.com"))).toBe(false);
});

test("the files route finds a pending order's attachment by seat, and only that seat's", async ({
  playwright,
  baseURL,
}) => {
  const ctx = await playwright.request.newContext({
    baseURL: String(baseURL),
    extraHTTPHeaders: identity(org.clerkUserId),
  });
  try {
    // Seat 2 attached a file. Blob is unconfigured under test, so reaching the signing step is the
    // proof of the lookup: 503 "could not open", not the 404 of "no such attachment".
    const found = await ctx.get(`/api/orders/${orderId}/files/${fieldFile}?seat=2`, {
      maxRedirects: 0,
    });
    expect(found.status()).toBe(503);

    // Seat 1 attached nothing; seat 9 does not exist; a malformed seat is not a lookup at all.
    for (const seat of ["1", "9", "0", "abc", "2x"]) {
      const res = await ctx.get(`/api/orders/${orderId}/files/${fieldFile}?seat=${seat}`, {
        maxRedirects: 0,
      });
      expect(res.status(), `seat=${seat}`).toBe(404);
    }
  } finally {
    await ctx.dispose();
  }
});

test("another organization's host gets nothing for this order or its attachment", async ({
  page,
  playwright,
  baseURL,
}) => {
  const ctx = await playwright.request.newContext({
    baseURL: String(baseURL),
    extraHTTPHeaders: identity(otherOrg.clerkUserId),
  });
  try {
    const res = await ctx.get(`/api/orders/${orderId}/files/${fieldFile}?seat=2`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(404);
    expect(res.headers()["content-type"] ?? "").toContain("application/json");
  } finally {
    await ctx.dispose();
  }

  test.setTimeout(240_000);
  await page.setExtraHTTPHeaders(identity(otherOrg.clerkUserId));
  // The status is not asserted: under streaming the page can answer 200 and render not-found. What
  // matters is that none of the order's content reaches the other tenant.
  await page.goto(`/dashboard/orders/${orderId}`);
  await expect(page.getByText("Answers Event")).toHaveCount(0);
  await expect(page.getByText("Instagram")).toHaveCount(0);
  await expect(page.getByText("Vikram Sen")).toHaveCount(0);
  await expect(page.getByText("Registration answers")).toHaveCount(0);
});

test("once an order has tickets, ?seat= no longer reaches the checkout envelope", async ({
  playwright,
  baseURL,
}) => {
  // The rows are the authority after mint: a transfer replaces a seat's answers, and the envelope
  // still holds the previous holder's upload. A ticket on this order with no answer row must
  // therefore read as "not found", not fall back to what was submitted at checkout. Runs last
  // because it gives the shared order a ticket.
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });
  await db().ticket.create({
    data: {
      orgId: org.orgId,
      eventId,
      orderId,
      ticketTypeId: tier.id,
      token: `${TAG}-tok-1`,
      code: `${TAG}-A1-01`.toUpperCase(),
      attendeeName: "Vikram Sen",
    },
  });
  const ctx = await playwright.request.newContext({
    baseURL: String(baseURL),
    extraHTTPHeaders: identity(org.clerkUserId),
  });
  try {
    const res = await ctx.get(`/api/orders/${orderId}/files/${fieldFile}?seat=2`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(404);
  } finally {
    await ctx.dispose();
  }
});
