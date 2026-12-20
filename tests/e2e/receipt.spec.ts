import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg, seedTicket } from "./helpers";

/**
 * `/receipt/[token]` — the buyer's payment receipt.
 *
 * What only a browser can show: the itemised page renders from its own token, a *ticket* token does
 * not open it, and it prints as dark ink on white when the screen is on the dark theme.
 */

const TAG = `receipt-${Date.now()}`;
const PAYMENT_ID = `pay_${TAG.replace(/\W/g, "")}`;
const receiptToken = randomBytes(32).toString("base64url");
let ticketToken: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async () => {
  const org = await seedOrg({
    tag: TAG,
    orgName: "Receipt Org",
    events: [
      {
        slug: "paid",
        title: "Receipt Night",
        tiers: [{ name: "General", pricePaise: 50_000, quantityTotal: 10, quantitySold: 2 }],
      },
    ],
  });
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId: org.eventIds.paid } });
  const seeded = await seedTicket({
    tag: TAG,
    orgId: org.orgId,
    eventId: org.eventIds.paid,
    ticketTypeId: tier.id,
    attendeeName: "Asha Menon",
    suffix: "paid",
    totalPaise: 100_000,
    razorpayPaymentId: PAYMENT_ID,
    paymentModeSnapshot: "GATEWAY",
  });
  ticketToken = seeded.token;

  // 2 × ₹500 − ₹100 = ₹900; ₹30 fee + 18% GST on it; 18% GST on the tickets.
  await db().order.update({
    where: { id: seeded.orderId },
    data: {
      receiptToken,
      discountPaise: 10_000,
      platformFeePaise: 3_000,
      feeGstPaise: 540,
      feeGstBpsSnapshot: 1800,
      ticketGstPaise: 16_200,
      ticketGstBpsSnapshot: 1800,
      totalPaise: 109_740,
      feeBearerSnapshot: "BUYER",
      paymentMethod: "upi",
      items: {
        create: { ticketTypeId: tier.id, quantity: 2, unitPricePaise: 50_000, tierNameSnapshot: "General" },
      },
    },
  });
});

test.afterAll(async () => {
  await purge(TAG);
  await disconnect();
});

test("itemises the payment, and keeps contact details and tickets off the page", async ({ page }) => {
  const response = await page.goto(`/receipt/${receiptToken}`);
  expect(response?.status()).toBe(200);

  await expect(page.getByRole("heading", { name: "Payment receipt" })).toBeVisible();
  const amounts = page.getByTestId("receipt-amounts");
  for (const text of [
    "2 × General",
    "₹1,000.00",
    "− ₹100.00",
    "Booking fee",
    "₹30.00",
    "GST on booking fee (18%)",
    "₹5.40",
    "GST on tickets (18%)",
    "₹162.00",
    "Total paid",
    "₹1,097.40",
  ]) {
    await expect(amounts).toContainText(text);
  }
  await expect(page.getByText(PAYMENT_ID)).toBeVisible();
  await expect(page.getByText("not a GST tax invoice")).toBeVisible();

  const html = await page.content();
  expect(html).not.toContain(`buyer-paid@${TAG}.test`);
  expect(html).not.toContain(ticketToken);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
});

test("a ticket link does not open the receipt, and neither does a made-up one", async ({ page }) => {
  for (const token of [ticketToken, "z".repeat(43)]) {
    const response = await page.goto(`/receipt/${token}`);
    expect(response?.status()).toBe(404);
    await expect(page.getByTestId("receipt-amounts")).toHaveCount(0);
  }
  // And the ticket page, which a new holder may be reading, does not lead to it.
  await page.goto(`/t/${ticketToken}`);
  expect(await page.content()).not.toContain("/receipt/");
});

test("prints as dark ink on white, without the site chrome, on one page", async ({ page }) => {
  await page.goto(`/receipt/${receiptToken}`);
  const total = page.getByTestId("receipt-amounts").getByText("Total paid");
  const colour = () => total.evaluate((el) => getComputedStyle(el).color);

  // The default theme is dark, so on screen the ink is light. If this stops holding, the print
  // assertion below proves nothing.
  expect(await colour()).not.toBe("rgb(17, 24, 39)");

  await page.evaluate(() => {
    window.print = () => document.documentElement.setAttribute("data-printed", "1");
  });
  await page.getByRole("button", { name: "Print receipt" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-printed", "1");

  await page.emulateMedia({ media: "print" });
  expect(await colour()).toBe("rgb(17, 24, 39)");
  await expect(page.getByRole("button", { name: "Print receipt" })).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Footer" })).toBeHidden();

  const pdf = (await page.pdf({ format: "A4" })).toString("latin1");
  expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(1);
});

test("shows money on its way back separately from money sent", async ({ page }) => {
  const order = await db().order.findUniqueOrThrow({ where: { receiptToken } });
  await db().order.update({
    where: { id: order.id },
    data: {
      status: "PARTIALLY_REFUNDED",
      refundedPaise: 30_000,
      refunds: {
        create: [
          { orgId: order.orgId, amountPaise: 20_000, status: "PROCESSED" },
          { orgId: order.orgId, amountPaise: 10_000, status: "PENDING" },
        ],
      },
    },
  });

  await page.goto(`/receipt/${receiptToken}`);
  const amounts = page.getByTestId("receipt-amounts");
  await expect(amounts).toContainText("Refunded− ₹200.00");
  await expect(amounts).toContainText("Refund in progress− ₹100.00");
  await expect(amounts).toContainText("Total after refunds₹797.40");
});
