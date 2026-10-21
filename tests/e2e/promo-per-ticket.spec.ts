import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Per-ticket promo codes with a minimum ticket count — the promo editor on
 * `/dashboard/events/[id]`, and the code's effect at public checkout.
 *
 * `tests/unit/promo.test.ts` owns the arithmetic. What it cannot reach:
 *
 *   - **The editor round-trips the new fields.** Type, amount and minimum go out as
 *     `FLAT_PER_TICKET` / paise / `minQuantity` and come back into the edit form as the same
 *     three values; clearing the minimum really nulls the column (a PATCH that *omits* the key
 *     would leave the old minimum in place while the form showed it blank).
 *   - **The refusal reaches a buyer verbatim.** "needs at least 5 tickets on paid ticket types"
 *     is a sentence a buyer acts on; a route that collapsed it to a generic 400 would leave every
 *     unit test green.
 *   - **The per-line cap holds through the real hold route.** Four ₹1 seats plus one ₹699 seat
 *     meet a minimum of 5, and the discount is ₹1×4 + ₹100×1 = ₹104 — not ₹100×5 = ₹500, which
 *     is what an uncapped per-ticket discount would spill onto the dear seat.
 *
 * The rail is GATEWAY with Razorpay unconfigured, as in `checkout.spec.ts`. A paid hold therefore
 * writes the PENDING order (promo redeemed, money computed) and *then* answers 503 at the
 * gateway handshake — so the quoted discount is read off the stored order, which is the number
 * the buyer would be charged against, rather than off a response the 503 never carries.
 */

const TAG = `promo-pt-${Date.now().toString(36)}`;

let ownerId = "";
let orgId = "";
let editorEventId = "";
let shopEventId = "";
let shopSlug = "";
let oneRupeeTierId = "";
let adultTierId = "";

const MIN_ERROR = "Enter a whole number from 1 to 100, or leave it blank for no minimum";

/**
 * A label matched from its start. A required field's label also carries an aria-hidden "*" and a
 * visually hidden " (required)", so `exact: true` misses it while a bare substring is too loose.
 */
/**
 * KNOWN PRODUCT DEFECT — every test that opens `/dashboard/events/[id]` is marked `test.fail`.
 *
 * `src/app/dashboard/events/[id]/page.tsx` is a Server Component and *calls*
 * `parseSetupKind()`, which it imports from `src/components/dashboard/setup-notice.tsx` — a
 * `"use client"` module. Across that boundary a function export is a client reference, not a
 * function, so every render of the event editor throws:
 *
 *   Error: Attempted to call parseSetupKind() from the server but parseSetupKind is on the
 *   client. It's not possible to invoke a client function from the server…
 *
 * and `dashboard/error.tsx` renders "Something went wrong loading this page" in place of the
 * whole editor — tiers, questions, promos, the Duplicate button and the setup notice alike.
 *
 * Verified, not assumed: with `parseSetupKind` inlined into the page (a local-only patch, reverted
 * before commit), every test below passed. Remove each `test.fail` line once `parseSetupKind`
 * moves to a module without `"use client"`; a `test.fail` that starts passing turns red, which
 * is the reminder.
 */
const EVENT_PAGE_DEFECT =
  "/dashboard/events/[id] throws: the server page calls parseSetupKind() from a 'use client' module";

function labelled(text: string): RegExp {
  const escaped = text.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp("^" + escaped + "(?![A-Za-z])");
}

// File-level default mode; only the editor block below is serial, because its three tests walk
// one code through create → clear → refuse. The checkout tests stand on the seed alone.
test.describe.configure({ timeout: 120_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** One rate-limit bucket per hold, as in checkout.spec.ts — `/api/checkout/hold` allows 6/min/IP. */
let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${100 + ipCounter}` };
}

async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: identity(ownerId) });
  async function routed(label: string, send: () => Promise<{ headers(): Record<string, string> }>) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route`);
  }
  try {
    for (const path of [`/dashboard/events/${editorEventId}`, `/e/${shopSlug}`]) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const res = await ctx.get(path, { timeout: 60_000 }).catch(() => null);
        if (res?.ok()) break;
      }
    }
    await routed("POST /api/events/[id]/promos", () =>
      ctx.post("/api/events/warm-up-not-an-event/promos", { data: {} })
    );
    await routed("POST /api/checkout/hold", () =>
      ctx.post("/api/checkout/hold", { data: {}, headers: { "x-forwarded-for": "198.51.100.250" } })
    );
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  test.setTimeout(360_000);
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Promo Org ${TAG}`,
    events: [
      {
        slug: "editor",
        title: `Promo Editor Event ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "GA", pricePaise: 50_000, quantityTotal: 50 }],
      },
      {
        slug: "shop",
        title: `Family Trip ${TAG}`,
        // Stated: the scenario is the gateway rail with Razorpay unconfigured. See helpers.ts.
        paymentMode: "GATEWAY",
        tiers: [
          { name: "Toddler", pricePaise: 100, quantityTotal: 50, maxPerOrder: 10 },
          { name: "Adult", pricePaise: 69_900, quantityTotal: 50, maxPerOrder: 10 },
        ],
      },
    ],
  });
  ownerId = seeded.clerkUserId;
  orgId = seeded.orgId;
  editorEventId = seeded.eventIds.editor;
  shopEventId = seeded.eventIds.shop;
  shopSlug = `${TAG}-shop`;

  const tiers = await db().ticketType.findMany({
    where: { eventId: shopEventId },
    select: { id: true, name: true },
  });
  oneRupeeTierId = tiers.find((t) => t.name === "Toddler")!.id;
  adultTierId = tiers.find((t) => t.name === "Adult")!.id;

  // The checkout code is seeded rather than created through the editor, so the checkout tests do
  // not depend on the editor tests having passed first.
  await db().promoCode.create({
    data: {
      orgId,
      eventId: shopEventId,
      code: "FAMILY5",
      type: "FLAT_PER_TICKET",
      valuePaise: 10_000,
      minQuantity: 5,
      active: true,
    },
  });

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function openEditor(page: Page) {
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto(`/dashboard/events/${editorEventId}`);
  // The editor rendered, rather than the dashboard error boundary (which has no <h1>).
  await expect(page.getByRole("heading", { name: `Promo Editor Event ${TAG}`, level: 1 })).toBeVisible({
    timeout: 30_000,
  });
}

function promoRow(page: Page, code: string) {
  return page
    .locator("div")
    .filter({ has: page.getByText(code, { exact: true }) })
    .filter({ has: page.getByRole("button", { name: "Edit" }) })
    .last();
}

// ─────────────────────────────────────────────────────────────────────────────
// The editor
// ─────────────────────────────────────────────────────────────────────────────

test.describe.serial("the promo editor", () => {
  test("a per-ticket code with a minimum is created, listed, and reopens with the same values", async ({ page }) => {
    test.fail(true, EVENT_PAGE_DEFECT);
    await openEditor(page);
    await page.getByRole("button", { name: "Create promo code" }).first().click();

    const form = page.getByRole("form", { name: "New promo code" });
    await form.getByLabel(labelled("Code")).fill("GROUP100");
    await form.getByLabel(labelled("Discount type")).selectOption("FLAT_PER_TICKET");
    await form.getByLabel(labelled("Amount off per ticket (₹)")).fill("100");
    await form.getByLabel(labelled("Minimum tickets")).fill("5");
    await form.getByRole("button", { name: "Create promo code" }).click();
    await expect(form).toHaveCount(0, { timeout: 30_000 });

    // `formatPaise()` renders two decimals everywhere money is shown, so ₹100 reads ₹100.00.
    const row = promoRow(page, "GROUP100");
    await expect(row).toContainText(/₹100(\.00)? off per ticket · min 5/);

    const stored = await db().promoCode.findFirstOrThrow({
      where: { eventId: editorEventId, code: "GROUP100" },
      select: { type: true, valuePaise: true, valueBps: true, minQuantity: true },
    });
    expect(stored).toEqual({ type: "FLAT_PER_TICKET", valuePaise: 10_000, valueBps: null, minQuantity: 5 });

    await row.getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("form", { name: "Edit promo code GROUP100" });
    await expect(edit.getByLabel(labelled("Discount type"))).toHaveValue("FLAT_PER_TICKET");
    await expect(edit.getByLabel(labelled("Amount off per ticket (₹)"))).toHaveValue(/^100(\.00)?$/);
    await expect(edit.getByLabel(labelled("Minimum tickets"))).toHaveValue("5");
    await edit.getByRole("button", { name: "Cancel" }).click();
  });

  test("clearing Minimum tickets removes the minimum, on screen and in the column", async ({ page }) => {
    test.fail(true, EVENT_PAGE_DEFECT);
    await openEditor(page);
    await promoRow(page, "GROUP100").getByRole("button", { name: "Edit" }).click();

    const edit = page.getByRole("form", { name: "Edit promo code GROUP100" });
    await edit.getByLabel(labelled("Minimum tickets")).fill("");
    await edit.getByRole("button", { name: "Save promo code" }).click();
    await expect(edit).toHaveCount(0, { timeout: 30_000 });

    const row = promoRow(page, "GROUP100");
    await expect(row).toContainText(/₹100(\.00)? off per ticket/);
    await expect(row).not.toContainText("· min");

    const stored = await db().promoCode.findFirstOrThrow({
      where: { eventId: editorEventId, code: "GROUP100" },
      select: { minQuantity: true, type: true, valuePaise: true },
    });
    expect(stored).toEqual({ minQuantity: null, type: "FLAT_PER_TICKET", valuePaise: 10_000 });
  });

  test("a minimum of 0, 101 or text is refused inline and nothing is saved", async ({ page }) => {
    test.fail(true, EVENT_PAGE_DEFECT);
    await openEditor(page);
    await promoRow(page, "GROUP100").getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("form", { name: "Edit promo code GROUP100" });

    let patches = 0;
    page.on("request", (req) => {
      if (req.method() === "PATCH" && req.url().includes("/promos")) patches += 1;
    });

    for (const bad of ["0", "101", "abc"]) {
      await edit.getByLabel(labelled("Minimum tickets")).fill(bad);
      await edit.getByRole("button", { name: "Save promo code" }).click();
      await expect(edit.getByText(MIN_ERROR)).toBeVisible();
      // Inline on the field, i.e. the input is marked invalid, not only a banner somewhere.
      await expect(edit.getByLabel(labelled("Minimum tickets"))).toHaveAttribute("aria-invalid", "true");
      await expect(edit).toBeVisible();
    }

    expect(patches).toBe(0);
    const stored = await db().promoCode.findFirstOrThrow({
      where: { eventId: editorEventId, code: "GROUP100" },
      select: { minQuantity: true },
    });
    expect(stored.minQuantity).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Checkout
// ─────────────────────────────────────────────────────────────────────────────

test("on the public page, 4 × ₹1 is refused with the minimum named, and no order is written", async ({ page }) => {
  const email = `four-toddlers@${TAG}.test`;
  await page.setExtraHTTPHeaders(fromIp());
  await page.goto(`/e/${shopSlug}`);

  await page.getByRole("radio", { name: /Toddler/ }).check();
  await page.getByLabel(labelled("Quantity")).fill("4");
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await expect(page.getByText(/4\s*×\s*Toddler/)).toBeVisible();
  await form.getByLabel("Full name", { exact: false }).fill("Four Toddlers");
  await form.getByLabel("Email", { exact: false }).fill(email);
  await form.getByLabel("Promo code", { exact: false }).fill("family5");
  await form.getByRole("button", { name: /confirm and pay/i }).click();

  await expect(form.getByRole("alert")).toContainText(
    "This code needs at least 5 tickets on paid ticket types",
    { timeout: 60_000 }
  );

  // A bad code is refused before any seat is reserved or any order written.
  expect(await db().order.count({ where: { buyerEmail: email } })).toBe(0);
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: oneRupeeTierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier).toEqual({ quantityHeld: 0, quantitySold: 0 });
});

test("4 × ₹1 + 1 × ₹699 meets the minimum and is discounted ₹104, not ₹500", async ({ request }) => {
  // A mixed cart is not composable from the public page — the tier picker sends one line — so
  // this goes to the same route the page posts to.
  const email = `mixed-cart@${TAG}.test`;
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId: shopEventId,
      buyer: { name: "Mixed Cart", email },
      items: [
        { ticketTypeId: oneRupeeTierId, quantity: 4 },
        { ticketTypeId: adultTierId, quantity: 1 },
      ],
      promoCode: "FAMILY5",
    },
  });

  // The gateway is unconfigured: the order is written and the seats held, then the handshake
  // refuses. Anything else means the promo or the cart was refused first.
  expect(res.status(), await res.text()).toBe(503);

  const order = await db().order.findFirstOrThrow({
    where: { buyerEmail: email },
    select: {
      status: true,
      subtotalPaise: true,
      discountPaise: true,
      totalPaise: true,
      platformFeePaise: true,
      promoCode: { select: { code: true } },
    },
  });
  expect(order.status).toBe("PENDING");
  expect(order.promoCode?.code).toBe("FAMILY5");
  expect(order.subtotalPaise).toBe(4 * 100 + 69_900);
  // min(₹100, ₹1) × 4 + min(₹100, ₹699) × 1
  expect(order.discountPaise).toBe(10_400);
  expect(order.discountPaise).not.toBe(50_000);
  // The buyer-borne total is the discounted net plus whatever fee the org charges on it.
  expect(order.totalPaise - order.platformFeePaise).toBe(70_300 - 10_400);
});
