import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";
import { HOLD_TTL_MINUTES } from "@/lib/constants";

/**
 * The IntelliForge gateway (`PaymentMode.GATEWAY`) is retired for every NEW choice — owner
 * decision of 2026-12-04. Organizers sell on Direct UPI or their own Razorpay account.
 *
 * What only this layer can decide, and why each is worth a test:
 *
 *   - **No new choice can land on it** — not through the composer (the option is gone), not
 *     through `POST /api/events` (409 `GATEWAY_RETIRED`), not through a stale org default, not
 *     through `PUT /api/org`, and not by switching an event back onto it.
 *   - **A straggler keeps working.** The migration deliberately leaves a live published GATEWAY
 *     event alone when its org has no usable collection VPA, because moving it would manufacture
 *     a public page that refuses every buyer. So such an event must (a) stay editable — the edit
 *     form sends `paymentMode: "GATEWAY"` back unchanged with every save, and that echo must be
 *     accepted — and (b) still reach the gateway at checkout. A retirement guard that leaked into
 *     either path would take a live event off sale, which is the outage the migration avoided.
 *   - **The settings screen stops offering a fee.** The fee inputs are gone and the no-fee
 *     sentence is what an OWNER reads instead.
 *
 * The gateway itself is unconfigured in e2e (`playwright.config.ts` withholds Razorpay keys), so
 * a straggler's paid cart fails closed with the existing `NOT_CONFIGURED` 503 — exactly the
 * branch `checkout.spec.ts` "a paid cart fails closed when the gateway is unconfigured" asserts.
 * What this file adds is that the refusal is THAT one, and never `GATEWAY_RETIRED`.
 */

const TAG = `gwret-${Date.now().toString(36)}`;

/** Org S: no collection VPA, default UPI_VPA (what the migration leaves). Holds the stragglers. */
let sOrgId = "";
let sOwner = "";
let editEventId = "";
let sellEventId = "";
let sellTierId = "";
let unpubEventId = "";
let noVpaSwitchEventId = "";

/** Org T: no collection VPA until the switch test gives it one. */
let tOwner = "";
let switchEventId = "";

/** Org with a stale `defaultPaymentMode: GATEWAY` — the state the composer/API guard defensively. */
let staleOrgId = "";
let staleOwner = "";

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
    orgName: `Retired Gateway Org ${TAG}`,
    defaultPaymentMode: "UPI_VPA",
    // Every event here is a straggler: PUBLISHED, live, on GATEWAY, in an org with no VPA —
    // precisely the rows the 2026-12-04 migration leaves where they are.
    events: [
      { slug: "edit", title: `Straggler Edit ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
      { slug: "sell", title: `Straggler Sell ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
      { slug: "unpub", title: `Straggler Unpub ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
      { slug: "novpa", title: `Straggler NoVpa ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] },
    ],
  });
  sOrgId = s.orgId;
  sOwner = s.clerkUserId;
  editEventId = s.eventIds.edit;
  sellEventId = s.eventIds.sell;
  unpubEventId = s.eventIds.unpub;
  noVpaSwitchEventId = s.eventIds.novpa;
  sellTierId = (await db().ticketType.findFirstOrThrow({ where: { eventId: sellEventId }, select: { id: true } })).id;

  const t = await seedOrg({
    tag: `${TAG}-t`,
    orgName: `Switching Org ${TAG}`,
    defaultPaymentMode: "UPI_VPA",
    events: [{ slug: "switch", title: `Straggler Switch ${TAG}`, paymentMode: "GATEWAY", tiers: [PAID] }],
  });
  tOwner = t.clerkUserId;
  switchEventId = t.eventIds.switch;

  const stale = await seedOrg({
    tag: `${TAG}-stale`,
    orgName: `Stale Default Org ${TAG}`,
    collectionVpa: "stale.e2e@okhdfcbank",
    collectionVpaName: "Stale Default Org",
    defaultPaymentMode: "GATEWAY",
  });
  staleOrgId = stale.orgId;
  staleOwner = stale.clerkUserId;

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  // All three slugs start with TAG.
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
// No new choice lands on the gateway
// ─────────────────────────────────────────────────────────────────────────────

test("the composer offers no Razorpay gateway option and starts on Direct UPI", async ({ page }) => {
  await openAs(page, sOwner, "/dashboard/events/new");
  const rail = page.getByRole("form", { name: "New event" }).getByLabel("How buyers pay", { exact: true });
  await expect(rail).toBeVisible({ timeout: 30_000 });

  await expect(rail.locator('option[value="GATEWAY"]')).toHaveCount(0);
  await expect(rail.locator("option", { hasText: /Razorpay gateway/i })).toHaveCount(0);
  await expect(rail).toHaveValue("UPI_VPA");
});

test("a stale org default of GATEWAY still starts the composer on Direct UPI", async ({ page }) => {
  // The migration moves every org default off GATEWAY, so this row should not exist — but if one
  // does, the composer must not preselect a rail it no longer offers (a select showing a value it
  // has no option for submits that value).
  await openAs(page, staleOwner, "/dashboard/events/new");
  const rail = page.getByRole("form", { name: "New event" }).getByLabel("How buyers pay", { exact: true });
  await expect(rail).toBeVisible({ timeout: 30_000 });
  await expect(rail).toHaveValue("UPI_VPA");
  await expect(rail.locator('option[value="GATEWAY"]')).toHaveCount(0);
});

test("POST /api/events on GATEWAY is 409 GATEWAY_RETIRED and writes nothing", async ({ request }) => {
  const before = await db().event.count({ where: { orgId: sOrgId } });

  const res = await request.post("/api/events", {
    headers: identity(sOwner),
    data: { title: `Retired Create ${TAG}`, ...windowFromNow(30), paymentMode: "GATEWAY" },
  });
  expect(res.headers()["content-type"]).toContain("application/json");
  expect(res.status(), await res.text()).toBe(409);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.code).toBe("GATEWAY_RETIRED");

  expect(await db().event.count({ where: { orgId: sOrgId } })).toBe(before);
});

test("a stale GATEWAY org default cannot create an event by omission; naming a live rail can", async ({
  request,
}) => {
  // No `paymentMode` in the body → the route falls back to the org default, which here is the
  // retired rail. That must be refused, not silently written.
  const omitted = await request.post("/api/events", {
    headers: identity(staleOwner),
    data: { title: `Stale Omitted ${TAG}`, ...windowFromNow(30) },
  });
  expect(omitted.status(), await omitted.text()).toBe(409);
  expect((await omitted.json()).code).toBe("GATEWAY_RETIRED");
  expect(await db().event.count({ where: { orgId: staleOrgId } })).toBe(0);

  // The control: the same org naming Direct UPI creates normally, so the refusal above is about
  // the rail and not about this org.
  const named = await request.post("/api/events", {
    headers: identity(staleOwner),
    data: { title: `Stale Named ${TAG}`, ...windowFromNow(30), paymentMode: "UPI_VPA" },
  });
  expect(named.status(), await named.text()).toBe(201);
  const created = await db().event.findFirstOrThrow({
    where: { orgId: staleOrgId, title: `Stale Named ${TAG}` },
    select: { paymentMode: true },
  });
  expect(created.paymentMode).toBe("UPI_VPA");
});

test("PUT /api/org refuses a GATEWAY default and leaves the stored default alone", async ({ request }) => {
  const res = await request.put("/api/org", {
    headers: identity(sOwner),
    data: { defaultPaymentMode: "GATEWAY" },
  });
  expect(res.status(), await res.text()).toBe(409);
  expect((await res.json()).code).toBe("GATEWAY_RETIRED");

  const org = await db().organization.findUniqueOrThrow({
    where: { id: sOrgId },
    select: { defaultPaymentMode: true },
  });
  expect(org.defaultPaymentMode).toBe("UPI_VPA");
});

// ─────────────────────────────────────────────────────────────────────────────
// A straggler keeps working
// ─────────────────────────────────────────────────────────────────────────────

test("a published straggler shows the retired alert, and an unrelated edit saves without moving it", async ({
  page,
}) => {
  await openAs(page, sOwner, `/dashboard/events/${editEventId}`);
  const form = page.getByRole("form", { name: "Event details" });
  await expect(form).toBeVisible({ timeout: 30_000 });

  // The organizer is told, where the choice is made.
  await expect(
    page.getByRole("alert").filter({ hasText: /^The Razorpay gateway is retired\./ })
  ).toBeVisible();

  // The stored rail is shown — as a disabled option, so it cannot be re-chosen once left.
  const rail = form.getByLabel("How buyers pay", { exact: true });
  await expect(rail).toHaveValue("GATEWAY");
  const retired = rail.locator('option[value="GATEWAY"]');
  await expect(retired).toBeDisabled();
  await expect(retired).toHaveText("Razorpay gateway (retired — choose another rail)");

  // An unrelated edit, through the real form — which sends its whole field set, including
  // `paymentMode: "GATEWAY"` unchanged. That echo must be accepted, or every straggler becomes
  // uneditable.
  const newTitle = `Straggler Edited ${TAG}`;
  await form.getByLabel(/^Title/).fill(newTitle);
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Event saved")).toBeVisible({ timeout: 30_000 });

  await expect.poll(async () => (await railOf(editEventId)).title, { timeout: 15_000 }).toBe(newTitle);
  const after = await railOf(editEventId);
  expect(after.paymentMode).toBe("GATEWAY");
  expect(after.status).toBe("PUBLISHED");
});

test("a straggler's paid cart reaches the gateway step — never refused GATEWAY_RETIRED — and holds nothing for good", async ({
  request,
}) => {
  const buyer = { name: "Straggler Buyer", email: `buyer@${TAG}.test`, phone: "+919876543210" };
  const hold = () =>
    request.post("/api/checkout/hold", {
      headers: fromIp(),
      data: { eventId: sellEventId, buyer, items: [{ ticketTypeId: sellTierId, quantity: 1 }] },
    });

  const res = await hold();
  const body = await res.json();
  // Not the retirement guard: a live straggler must keep selling. With Razorpay withheld from
  // this run, the refusal is the existing "gateway unconfigured" one — the same 503
  // `checkout.spec.ts` asserts — which proves the request got past every rail check to the
  // gateway handshake itself.
  expect(body.code).not.toBe("GATEWAY_RETIRED");
  expect(res.status(), JSON.stringify(body)).toBe(503);
  expect(body.success).toBe(false);
  expect(body.reason).toBe("NOT_CONFIGURED");

  // Nothing was sold: no PAID order, no ticket.
  expect(await db().order.count({ where: { eventId: sellEventId, status: "PAID" } })).toBe(0);
  expect(await db().ticket.count({ where: { eventId: sellEventId } })).toBe(0);

  // The order that was opened is on the gateway rail — the straggler's rail, not a rewritten one.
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

test("a straggler that is unpublished cannot be republished on the gateway", async ({ request }) => {
  const down = await patchEvent(request, sOwner, unpubEventId, { status: "DRAFT" });
  expect(down.status(), await down.text()).toBe(200);

  const up = await patchEvent(request, sOwner, unpubEventId, { status: "PUBLISHED" });
  expect(up.status(), await up.text()).toBe(409);
  const body = await up.json();
  expect(body.code).toBe("GATEWAY_RETIRED");
  // The refusal names the real cause, not a tier or VPA problem.
  expect(body.error).toMatch(/retired/i);

  const after = await railOf(unpubEventId);
  expect(after.status).toBe("DRAFT");
  expect(after.paymentMode).toBe("GATEWAY");
});

test("once a straggler switches to Direct UPI it cannot switch back onto the gateway", async ({
  request,
  page,
}) => {
  // The path the retired alert describes: add a UPI id in Settings, then switch.
  const vpa = await request.put("/api/org", {
    headers: identity(tOwner),
    data: { collectionVpa: "switching.e2e@okhdfcbank", collectionVpaName: "Switching Org" },
  });
  expect(vpa.status(), await vpa.text()).toBe(200);

  const away = await patchEvent(request, tOwner, switchEventId, { paymentMode: "UPI_VPA" });
  expect(away.status(), await away.text()).toBe(200);
  expect(await railOf(switchEventId)).toMatchObject({ paymentMode: "UPI_VPA", status: "PUBLISHED" });

  const back = await patchEvent(request, tOwner, switchEventId, { paymentMode: "GATEWAY" });
  expect(back.status(), await back.text()).toBe(409);
  expect((await back.json()).code).toBe("GATEWAY_RETIRED");
  // Neither field moved: still live, still on Direct UPI.
  expect(await railOf(switchEventId)).toMatchObject({ paymentMode: "UPI_VPA", status: "PUBLISHED" });

  // And the edit form no longer offers it, nor shows the retired alert.
  await openAs(page, tOwner, `/dashboard/events/${switchEventId}`);
  const rail = page.getByRole("form", { name: "Event details" }).getByLabel("How buyers pay", { exact: true });
  await expect(rail).toHaveValue("UPI_VPA", { timeout: 30_000 });
  await expect(rail.locator('option[value="GATEWAY"]')).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: /The Razorpay gateway is retired/ })).toHaveCount(0);
});

/*
 * FIXME — PRODUCT BUG, observed 2026-12-04: the PATCH answers 200 and the event ends PUBLISHED on
 * UPI_VPA in an org with no collection VPA — a live page whose every paid cart is refused
 * `UPI_NOT_CONFIGURED`. `src/app/api/events/[id]/route.ts:149` checks the collection VPA only
 * inside the DRAFT→PUBLISHED branch (line 135); the Connect rail has the equivalent check for an
 * already-published event (`enteringConnectRail`, line 169) and UPI_VPA does not. Before the
 * retirement this was a corner; now every straggler is exactly this org shape and the retired
 * alert invites the switch. Un-fixme when the route refuses it.
 */
test.fixme("a published straggler cannot be switched onto Direct UPI while its org has no collection VPA", async ({
  request,
}) => {
  // The migration leaves exactly these events on GATEWAY because moving them onto UPI_VPA with no
  // usable VPA "would manufacture exactly the state the route forbids: a live public page that
  // refuses every buyer". The retired alert tells the organizer to add a UPI id first. So the
  // route must refuse the switch itself while the event is live, as it already does for Razorpay
  // Connect (`enteringConnectRail`).
  const res = await patchEvent(request, sOwner, noVpaSwitchEventId, { paymentMode: "UPI_VPA" });
  expect(res.status(), await res.text()).toBe(409);
  expect(await railOf(noVpaSwitchEventId)).toMatchObject({ paymentMode: "GATEWAY", status: "PUBLISHED" });
});

// ─────────────────────────────────────────────────────────────────────────────
// Settings no longer offer a fee
// ─────────────────────────────────────────────────────────────────────────────

test("org settings say no platform fee is charged and offer no fee inputs or gateway default", async ({
  page,
}) => {
  await openAs(page, sOwner, "/dashboard/settings");
  const form = page.getByRole("form", { name: "Organization settings" });
  await expect(form).toBeVisible({ timeout: 30_000 });

  await expect(
    form.getByText(
      "No platform fee is charged on Direct UPI or Your Razorpay account events, so there is nothing to configure here. Rates already applied to older orders are unchanged."
    )
  ).toBeVisible();

  for (const label of [/Platform fee is paid by/i, /Percentage fee/i, /Flat fee per paid ticket/i]) {
    await expect(form.getByLabel(label)).toHaveCount(0);
  }

  const defaultRail = form.getByLabel(/^Default payment rail for new events/);
  await expect(defaultRail).toHaveValue("UPI_VPA");
  await expect(defaultRail.locator('option[value="GATEWAY"]')).toHaveCount(0);
});
