import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";
import { GATEWAY_LABELS, HOLD_TTL_MINUTES } from "@/lib/constants";

/**
 * The IntelliForge gateway (`PaymentMode.GATEWAY`) is a live, first-class rail on every plan.
 *
 * History, because the file name changed: it was retired for every NEW choice on 2026-12-04
 * (a 409 refusal and a disabled "retired" option) and re-opened on 2026-12-06 — so this file
 * replaced `gateway-retired.spec.ts` and pins the opposite behaviour. The retirement refusal
 * code no longer exists anywhere; a test below asserts a paid cart never says it.
 *
 * What only this layer can decide:
 *
 *   - **Every way onto the rail is open** — the composer option, `POST /api/events` (explicit,
 *     and by omission from an org default of GATEWAY), `PATCH` onto it, and `PUT /api/org`.
 *   - **No VPA and no connection is required** to publish a GATEWAY event — those are the
 *     UPI_VPA and RAZORPAY_CONNECT requirements and must not leak onto this rail.
 *   - **Checkout still fails closed** when Razorpay is unconfigured (this suite withholds keys),
 *     with the ordinary `NOT_CONFIGURED` 503.
 *   - **The platform fee is not organizer-editable.** `PUT /api/org` with a fee field is 403
 *     `FEE_OPERATOR_ONLY` and writes nothing. (The operator path, `POST /api/admin/fees`, needs
 *     `ADMIN_SECRET` on the dev server, which this suite does not provide, so it is covered by
 *     `tests/unit/platform-fees.test.ts` instead.)
 */

const TAG = `gwrail-${Date.now().toString(36)}`;

/** Org S: NO collection VPA, default UPI_VPA — proves GATEWAY needs none. */
let sOrgId = "";
let sOwner = "";
let editEventId = "";
let sellEventId = "";
let sellTierId = "";
let upiDraftId = "";
let gwDraftId = "";

/** Org T: for the org-default switch and the fee refusal. */
let tOrgId = "";
let tOwner = "";

/** Org whose stored `defaultPaymentMode` is already GATEWAY. */
let defOrgId = "";
let defOwner = "";

const PAID = { name: "General", pricePaise: 49_900, quantityTotal: 20 };

test.describe.configure({ timeout: 120_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

let ipCounter = 0;
/** `/api/checkout/hold` is rate-limited per IP; each call gets its own bucket. */
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${(ipCounter % 250) + 1}` };
}

/**
 * Sequential JSON warm-up, the shape `registration-file.spec.ts` established: an uncompiled route
 * under `next dev` answers Next's own HTML 404, which would satisfy a status assertion without the
 * handler ever having run. Every body sent here is one the handler refuses (400/404), so the
 * warm-up writes nothing.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: identity(sOwner) });
  async function routed(label: string, send: () => Promise<{ headers(): Record<string, string> }>) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }
  try {
    for (const path of ["/dashboard/events/new", `/dashboard/events/${editEventId}`, "/dashboard/settings"]) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const res = await ctx.get(path, { timeout: 60_000 }).catch(() => null);
        if (res?.ok()) break;
      }
    }
    await routed("POST /api/events", () => ctx.post("/api/events", { data: {} }));
    await routed("PATCH /api/events/[id]", () => ctx.patch("/api/events/warm-up-not-an-event", { data: {} }));
    // `name: 1` fails the schema → 400. An empty `{}` would be a VALID update and must not be sent.
    await routed("PUT /api/org", () => ctx.put("/api/org", { data: { name: 1 } }));
    await routed("POST /api/checkout/hold", () =>
      ctx.post("/api/checkout/hold", { headers: fromIp(), data: {} })
    );
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  test.setTimeout(360_000);
  if (!hasDatabase) return;

  const s = await seedOrg({
    tag: TAG,
    orgName: `Gateway Org ${TAG}`,
    defaultPaymentMode: "UPI_VPA",
    events: [
      { slug: "edit", title: `Gateway Edit ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
      { slug: "sell", title: `Gateway Sell ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
      { slug: "upidraft", title: `Upi Draft ${TAG}`, status: "DRAFT", paymentMode: "UPI_VPA", tiers: [PAID] },
      { slug: "gwdraft", title: `Gateway Draft ${TAG}`, status: "DRAFT", paymentMode: "GATEWAY", tiers: [PAID] },
    ],
  });
  sOrgId = s.orgId;
  sOwner = s.clerkUserId;
  editEventId = s.eventIds.edit;
  sellEventId = s.eventIds.sell;
  upiDraftId = s.eventIds.upidraft;
  gwDraftId = s.eventIds.gwdraft;
  sellTierId = (await db().ticketType.findFirstOrThrow({ where: { eventId: sellEventId }, select: { id: true } })).id;

  const t = await seedOrg({ tag: `${TAG}-t`, orgName: `Fee Org ${TAG}`, defaultPaymentMode: "UPI_VPA" });
  tOrgId = t.orgId;
  tOwner = t.clerkUserId;

  const def = await seedOrg({
    tag: `${TAG}-def`,
    orgName: `Default Gateway Org ${TAG}`,
    defaultPaymentMode: "GATEWAY",
  });
  defOrgId = def.orgId;
  defOwner = def.clerkUserId;

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  // All slugs start with TAG.
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function openAs(page: Page, who: string, path: string) {
  await page.setExtraHTTPHeaders(identity(who));
  await page.goto(path);
}

function windowFromNow(days: number) {
  const startsAt = new Date(Date.now() + days * 86_400_000);
  return {
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 4 * 3_600_000).toISOString(),
  };
}

async function patchEvent(request: APIRequestContext, who: string, eventId: string, data: object) {
  return request.patch(`/api/events/${eventId}`, { headers: identity(who), data });
}

async function railOf(eventId: string) {
  return db().event.findUniqueOrThrow({
    where: { id: eventId },
    select: { paymentMode: true, status: true, title: true },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Every way onto the rail is open
// ─────────────────────────────────────────────────────────────────────────────

test("the composer offers IntelliForge Razorpay, enabled, and its hint appears when chosen", async ({ page }) => {
  await openAs(page, sOwner, "/dashboard/events/new");
  const rail = page.getByRole("form", { name: "New event" }).getByLabel("How buyers pay", { exact: true });
  await expect(rail).toBeVisible({ timeout: 30_000 });

  const option = rail.locator('option[value="GATEWAY"]');
  await expect(option).toHaveText(GATEWAY_LABELS.short);
  await expect(option).toBeEnabled();
  // The default is unchanged: the org's own default rail.
  await expect(rail).toHaveValue("UPI_VPA");

  await rail.selectOption("GATEWAY");
  await expect(page.getByText(GATEWAY_LABELS.hint)).toBeVisible();
});

test("POST /api/events on GATEWAY succeeds, as a draft, with no collection VPA", async ({ request }) => {
  const res = await request.post("/api/events", {
    headers: identity(sOwner),
    data: { title: `Gateway Create ${TAG}`, ...windowFromNow(30), paymentMode: "GATEWAY" },
  });
  expect(res.status(), await res.text()).toBe(201);
  const created = await db().event.findFirstOrThrow({
    where: { orgId: sOrgId, title: `Gateway Create ${TAG}` },
    select: { paymentMode: true, status: true },
  });
  expect(created).toEqual({ paymentMode: "GATEWAY", status: "DRAFT" });
});

test("an org default of GATEWAY creates a GATEWAY event by omission", async ({ request }) => {
  const res = await request.post("/api/events", {
    headers: identity(defOwner),
    data: { title: `Gateway Omitted ${TAG}`, ...windowFromNow(30) },
  });
  expect(res.status(), await res.text()).toBe(201);
  const created = await db().event.findFirstOrThrow({
    where: { orgId: defOrgId, title: `Gateway Omitted ${TAG}` },
    select: { paymentMode: true },
  });
  expect(created.paymentMode).toBe("GATEWAY");
});

test("PUT /api/org accepts a GATEWAY default and stores it", async ({ request }) => {
  const res = await request.put("/api/org", {
    headers: identity(tOwner),
    data: { defaultPaymentMode: "GATEWAY" },
  });
  expect(res.status(), await res.text()).toBe(200);
  const org = await db().organization.findUniqueOrThrow({
    where: { id: tOrgId },
    select: { defaultPaymentMode: true },
  });
  expect(org.defaultPaymentMode).toBe("GATEWAY");
});

test("a UPI draft can be switched onto GATEWAY", async ({ request }) => {
  const res = await patchEvent(request, sOwner, upiDraftId, { paymentMode: "GATEWAY" });
  expect(res.status(), await res.text()).toBe(200);
  expect(await railOf(upiDraftId)).toMatchObject({ paymentMode: "GATEWAY", status: "DRAFT" });
});

test("a GATEWAY draft publishes in an org with no collection VPA", async ({ request }) => {
  const org = await db().organization.findUniqueOrThrow({
    where: { id: sOrgId },
    select: { collectionVpa: true },
  });
  expect(org.collectionVpa).toBeNull();

  const res = await patchEvent(request, sOwner, gwDraftId, { status: "PUBLISHED" });
  expect(res.status(), await res.text()).toBe(200);
  expect(await railOf(gwDraftId)).toMatchObject({ paymentMode: "GATEWAY", status: "PUBLISHED" });
});

// ─────────────────────────────────────────────────────────────────────────────
// The edit form and checkout
// ─────────────────────────────────────────────────────────────────────────────

test("the edit form offers an enabled GATEWAY option, shows no retired alert, and saves without moving the rail", async ({
  page,
}) => {
  await openAs(page, sOwner, `/dashboard/events/${editEventId}`);
  const form = page.getByRole("form", { name: "Event details" });
  await expect(form).toBeVisible({ timeout: 30_000 });

  await expect(page.getByRole("alert").filter({ hasText: /gateway is retired/i })).toHaveCount(0);

  const rail = form.getByLabel("How buyers pay", { exact: true });
  await expect(rail).toHaveValue("GATEWAY");
  const option = rail.locator('option[value="GATEWAY"]');
  await expect(option).toBeEnabled();
  await expect(option).toHaveText(GATEWAY_LABELS.long);
  await expect(rail.locator("option", { hasText: /retired/i })).toHaveCount(0);

  const newTitle = `Gateway Edited ${TAG}`;
  await form.getByLabel(/^Title/).fill(newTitle);
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Event saved")).toBeVisible({ timeout: 30_000 });

  await expect.poll(async () => (await railOf(editEventId)).title, { timeout: 15_000 }).toBe(newTitle);
  expect(await railOf(editEventId)).toMatchObject({ paymentMode: "GATEWAY", status: "PUBLISHED" });
});

test("a GATEWAY paid cart fails closed at the gateway step with Razorpay withheld, and holds nothing for good", async ({
  request,
}) => {
  const buyer = { name: "Gateway Buyer", email: `buyer@${TAG}.test`, phone: "+919876543210" };
  const hold = () =>
    request.post("/api/checkout/hold", {
      headers: fromIp(),
      data: { eventId: sellEventId, buyer, items: [{ ticketTypeId: sellTierId, quantity: 1 }] },
    });

  const res = await hold();
  const body = await res.json();
  // With Razorpay withheld from this run, the refusal is the ordinary "gateway unconfigured"
  // one — the same 503 `checkout.spec.ts` asserts — which proves the request got past every
  // rail check to the gateway handshake itself. The old retirement code no longer exists.
  expect(body.code).not.toBe("GATEWAY_RETIRED");
  expect(res.status(), JSON.stringify(body)).toBe(503);
  expect(body.success).toBe(false);
  expect(body.reason).toBe("NOT_CONFIGURED");

  // Nothing was sold: no PAID order, no ticket.
  expect(await db().order.count({ where: { eventId: sellEventId, status: "PAID" } })).toBe(0);
  expect(await db().ticket.count({ where: { eventId: sellEventId } })).toBe(0);

  // The order that was opened is on the gateway rail.
  const order = await db().order.findFirstOrThrow({
    where: { eventId: sellEventId, buyerEmail: buyer.email },
    select: { id: true, status: true, paymentModeSnapshot: true },
  });
  expect(order.status).toBe("PENDING");
  expect(order.paymentModeSnapshot).toBe("GATEWAY");

  // **The seat is held, by design, but only for the gateway TTL.** `/api/checkout/hold` does not
  // unwind on a failed handshake (a retry gets the same gateway order back); the hold expires on
  // its own. So "holds nothing for good" is: bounded by HOLD_TTL_MINUTES, and reaped once lapsed.
  const first = await db().hold.findUniqueOrThrow({
    where: { orderId: order.id },
    select: { id: true, status: true, expiresAt: true },
  });
  expect(first.status).toBe("ACTIVE");
  expect(first.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + (HOLD_TTL_MINUTES + 1) * 60_000);
  let tier = await db().ticketType.findUniqueOrThrow({
    where: { id: sellTierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier).toEqual({ quantityHeld: 1, quantitySold: 0 });

  // Lapse it, then let the next cart's inline reap find it. If the abandoned gateway hold were
  // never returned, the counter would ratchet to 2 here.
  await db().hold.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  const again = await hold();
  expect(again.status()).toBe(503);

  tier = await db().ticketType.findUniqueOrThrow({
    where: { id: sellTierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier).toEqual({ quantityHeld: 1, quantitySold: 0 });
  const reaped = await db().hold.findUniqueOrThrow({ where: { id: first.id }, select: { status: true } });
  expect(reaped.status).toBe("EXPIRED");
});

// ─────────────────────────────────────────────────────────────────────────────
// Fees are operator-only; settings show, never edit
// ─────────────────────────────────────────────────────────────────────────────

test("PUT /api/org with a fee field is 403 FEE_OPERATOR_ONLY and writes nothing", async ({ request }) => {
  const pick = { platformFeeBps: true, platformFeeFlatPaise: true, name: true } as const;
  const before = await db().organization.findUniqueOrThrow({ where: { id: tOrgId }, select: pick });

  for (const data of [{ platformFeeBps: 0 }, { platformFeeFlatPaise: 0 }]) {
    const res = await request.put("/api/org", {
      headers: identity(tOwner),
      data: { name: `Renamed ${TAG}`, ...data },
    });
    expect(res.status(), await res.text()).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("FEE_OPERATOR_ONLY");
  }

  // Nothing was written — not the fee, and not the rename that rode along with it.
  const after = await db().organization.findUniqueOrThrow({ where: { id: tOrgId }, select: pick });
  expect(after).toEqual(before);
});

test("org settings offer GATEWAY as a default rail and no fee inputs", async ({ page }) => {
  await openAs(page, sOwner, "/dashboard/settings");
  const form = page.getByRole("form", { name: "Organization settings" });
  await expect(form).toBeVisible({ timeout: 30_000 });

  for (const label of [/Percentage fee/i, /Flat fee per paid ticket/i]) {
    await expect(form.getByLabel(label)).toHaveCount(0);
  }

  const option = form
    .getByLabel(/^Default payment rail for new events/)
    .locator('option[value="GATEWAY"]');
  await expect(option).toBeEnabled();
  await expect(option).toHaveText(GATEWAY_LABELS.long);
});
