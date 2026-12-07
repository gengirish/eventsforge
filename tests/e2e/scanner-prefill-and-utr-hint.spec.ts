import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * QA 2026-12-06, Phase 3 — two small screens, each asserted where the defect was visible.
 *
 *   P2-5  The organizer's scanner link (`/scan/<eventId>`) landed a phone with no session on an
 *         EMPTY Event ID field. It now arrives at `/scan?event=<id>` with the id filled in and
 *         the cursor in the PIN box — and a saved session for a *different* event no longer
 *         bounces the volunteer back into that other event's scanner.
 *   P3-7  The UPI checkout's submit button was disabled until the UTR was valid, with nothing
 *         saying why. The line under the field now does.
 */

const TAG = `p3ui-${Date.now().toString(36)}`;
const COLLECTION_VPA = "p3host@okaxis";
const SESSION_KEY = "ef.scan.session";

let doorEventId = "";
let otherEventId = "";
let upiSlug = "";

test.describe.configure({ mode: "serial" });

/** Its own rate-limit bucket, like every spec that takes holds (see checkout.spec.ts). */
test.use({ extraHTTPHeaders: { "x-forwarded-for": "203.0.113.97" } });

test.beforeAll(async () => {
  test.skip(!hasDatabase, "needs DATABASE_URL");
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `P3 Org ${TAG}`,
    collectionVpa: COLLECTION_VPA,
    collectionVpaName: "P3 Host",
    events: [
      { slug: "door", title: "Door Event", tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 20 }] },
      { slug: "other", title: "Other Event", tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 20 }] },
      {
        slug: "upi",
        title: `UPI Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "Regular", pricePaise: 49_900, quantityTotal: 20, maxPerOrder: 4 }],
      },
    ],
  });
  doorEventId = seeded.eventIds.door!;
  otherEventId = seeded.eventIds.other!;
  const upi = await db().event.findUniqueOrThrow({
    where: { id: seeded.eventIds.upi! },
    select: { slug: true },
  });
  upiSlug = upi.slug;
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// P2-5 — the scanner link pre-fills the event
// ─────────────────────────────────────────────────────────────────────────────

test("the scanner link fills in the Event ID and puts the cursor in the PIN box", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`/scan/${doorEventId}`);

  await expect(page).toHaveURL(new RegExp(`/scan\\?event=${doorEventId}$`), { timeout: 60_000 });
  await expect(page.getByLabel("Event ID")).toHaveValue(doorEventId);
  await expect(page.getByLabel("Door PIN")).toBeFocused();
  // Still editable: a pre-fill is a convenience, not a binding.
  await expect(page.getByLabel("Event ID")).toBeEditable();
});

test("a live session for another event does not hijack a link to this one", async ({ page }) => {
  test.setTimeout(120_000);
  const future = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [SESSION_KEY, JSON.stringify({ eventId: otherEventId, token: "stale-token", expiresAt: future })]
  );

  await page.goto(`/scan/${doorEventId}`);

  // Before the fix: `/scan` with no event, which forwarded straight back to the OTHER event.
  await expect(page).toHaveURL(new RegExp(`/scan\\?event=${doorEventId}$`), { timeout: 60_000 });
  await expect(page.getByLabel("Event ID")).toHaveValue(doorEventId);
  await expect(page.getByLabel("Door PIN")).toBeFocused();
});

test("a live session for the SAME event still opens straight on the scanner", async ({ page }) => {
  test.setTimeout(120_000);
  const future = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [SESSION_KEY, JSON.stringify({ eventId: doorEventId, token: "any-token", expiresAt: future })]
  );

  await page.goto(`/scan?event=${doorEventId}`);
  await expect(page).toHaveURL(new RegExp(`/scan/${doorEventId}$`), { timeout: 60_000 });
});

test("an ?event= that is not id-shaped is dropped, never echoed into the field", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`/scan?event=${encodeURIComponent("<b>call 999</b>")}`);
  await expect(page.getByLabel("Event ID")).toHaveValue("");
  await expect(page.getByLabel("Door PIN")).not.toBeFocused();
});

// ─────────────────────────────────────────────────────────────────────────────
// P3-7 — the UTR field says why the button is disabled
// ─────────────────────────────────────────────────────────────────────────────

test("the UTR field says what is missing while the submit button is disabled", async ({ page }) => {
  test.setTimeout(240_000);

  await page.goto(`/e/${upiSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();
  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();
  await form.getByLabel("Full name", { exact: false }).fill("Hint Buyer");
  await form.getByLabel("Email", { exact: false }).fill(`hint@${TAG}.test`);
  await form.getByRole("button", { name: /confirm and pay/i }).click();

  const input = page.getByTestId("upi-utr-input");
  const hint = page.getByTestId("upi-utr-hint");
  const submit = page.getByTestId("upi-claim-submit");
  await expect(input).toBeVisible({ timeout: 60_000 });

  // Wired to the input, so a screen reader reads the reason with the field.
  const hintId = await hint.getAttribute("id");
  await expect(input).toHaveAttribute("aria-describedby", hintId!);

  await expect(hint).toHaveText("Enter the 12-digit UTR to continue.");
  await expect(submit).toBeDisabled();

  await input.fill("123456789");
  await expect(hint).toHaveText("9 of 12 digits. 3 more to go.");
  await expect(submit).toBeDisabled();

  await input.fill("UTR123456789");
  await expect(hint).toContainText("numbers only");
  await expect(submit).toBeDisabled();

  await input.fill("1234567890123");
  await expect(hint).toContainText("13 digits");
  await expect(submit).toBeDisabled();

  await input.fill("1234 5678 9012");
  await expect(hint).toHaveText("Looks right: 12 digits.");
  await expect(submit).toBeEnabled();
});
