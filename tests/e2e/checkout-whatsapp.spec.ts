import { expect, test } from "@playwright/test";
import { disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * The confirmation screen hands over the ticket, and offers to put it in the buyer's own chat.
 *
 * Before this, the screen said only "we have emailed you a link" — and `delivered` on the confirm
 * response is best-effort by design. Mail bounces, lands in spam, or is slow, and the panel's own
 * "no email after a few minutes?" line was the whole of a paid buyer's recourse. The ticket link
 * is now on the screen at the moment of purchase, with a one-tap forward to WhatsApp.
 *
 * What this spec is really pinning is the seam: the link the confirmation renders has to be the
 * *same* credential the wallet page accepts. A unit test can prove `/api/checkout/confirm`
 * returns a string; only a navigation proves the string opens the ticket.
 */

const TAG = `cowa-${Date.now()}`;

let eventSlug: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async () => {
  if (!hasDatabase) return;
  await seedOrg({
    tag: TAG,
    orgName: `Confirm Org ${TAG}`,
    events: [
      {
        slug: "confirm",
        title: `Confirm Event ${TAG}`,
        venueName: "Fixture Hall",
        city: "hyderabad",
        // Free: the paid rail needs Razorpay, which playwright.config.ts deliberately withholds.
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });
  eventSlug = `${TAG}-confirm`;
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

test("gives the buyer their ticket link and a WhatsApp forward, not just a promise of email", async ({
  page,
}) => {
  // A real purchase in dev compiles /hold and /confirm on first hit; checkout-ui.spec.ts uses the
  // same budget for the same reason. Nothing here is slow in production.
  test.setTimeout(180_000);

  await page.goto(`/e/${eventSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  // Scoped to the form, and the same selectors checkout-ui.spec.ts already uses — a second
  // spelling of "how do I fill this form" is a second thing to fix when a label changes.
  const form = page.getByRole("form", { name: "Checkout" });
  await form.getByLabel("Full name", { exact: false }).fill("Asha Menon");
  await form.getByLabel("Email", { exact: false }).fill(`asha-${TAG}@fixture.test`);
  await form.getByRole("button", { name: /confirm and pay/i }).click();

  await expect(page.getByText(/You.{0,3}re going/)).toBeVisible({ timeout: 60_000 });

  // 1. The ticket is reachable from this screen at all.
  const openTicket = page.getByRole("link", { name: "Open your ticket" });
  await expect(openTicket).toBeVisible();

  // 2. The forward exists and is addressed to WhatsApp's click-to-chat endpoint — never a
  //    custom `whatsapp://` scheme, which dead-ends on a desktop with no client installed.
  const forward = page.getByRole("link", { name: /Forward your ticket .* to WhatsApp/i });
  await expect(forward).toBeVisible();
  const href = await forward.getAttribute("href");
  expect(href).toContain("https://wa.me/");

  // 3. The message carries what the email carries: the event, the date, the place, and the link.
  //    Percent-decoded, because the whole body is encoded to stop an event title containing `&`
  //    from truncating the tail — which is exactly where the ticket link lives.
  const text = decodeURIComponent(new URL(href!).searchParams.get("text") ?? "");
  expect(text).toContain(`Confirm Event ${TAG}`);
  expect(text).toContain("Fixture Hall");
  expect(text).toContain("Asha Menon");
  expect(text).toMatch(/\/t\/[A-Za-z0-9_-]{20,}/);

  // 4. THE SEAM. The link the confirmation rendered must be the credential the wallet accepts.
  const ticketPath = await openTicket.getAttribute("href");
  const opened = await page.goto(ticketPath!);
  expect(opened?.status()).toBe(200);
  await expect(page.getByText("Asha Menon").first()).toBeVisible();

  // And the link in the WhatsApp message is that same ticket, not a second one.
  expect(text).toContain(ticketPath!);
});

test("says nothing about a ticket it cannot produce", async ({ page }) => {
  // A confirmation that promises a link it does not have is worse than one that promises email:
  // the buyer taps, gets nothing, and now distrusts the part that did work. The panel renders the
  // ticket block only when the confirm response actually carried tickets.
  //
  // This assertion is a negative, and the test above is what stops it being vacuous: that one
  // proves the same locators DO appear once an order exists. Together they say the block is
  // conditional rather than absent.
  await page.goto(`/e/${eventSlug}`);
  // Before any purchase on THIS page load there is no confirmation panel at all.
  await expect(page.getByRole("link", { name: "Open your ticket" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /to WhatsApp/i })).toHaveCount(0);
});
