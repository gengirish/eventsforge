import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The Settlements tab of /admin, driven through the browser: an operator cuts a batch, is told the
 * truth when a second cut finds nothing, then records one bank transfer against two batches.
 *
 * `settlements.test.ts` owns the arithmetic and the D3 carry-forward against a real Postgres. What
 * only this layer can show is that the screen offers the right events, that the figures the
 * operator acts on survive to them (the toast, the running total, the "Recently paid" row), and
 * that the one-transfer-one-organizer rule is enforced in the form *and* by the server.
 *
 * Orders are written directly rather than bought: a cut cares about six columns on `Order`
 * (`status`, `paymentModeSnapshot`, `settlementId`, `paidAt`, `razorpayPaymentId`,
 * `gatewayFeePaise`), and the 48-hour hold means a bought order could not be cut inside a test run
 * anyway. Each seeded order exists to sit on one side of exactly one conjunct of the cut's step 3.
 */

/** Must equal `E2E_OPERATOR_CLERK_ID` in playwright.config.ts (see admin-console.spec.ts). */
const E2E_OPERATOR_CLERK_ID = "e2e-platform-operator";
const OPERATOR = identity(E2E_OPERATOR_CLERK_ID, "operator@e2e.test");
const TAG = `stl-${Date.now().toString(36)}`;
/** Starts with TAG, so `purge(TAG)` removes it too. */
const OTHER_TAG = `${TAG}-x`;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ORG_NAME = `Settle Org ${TAG}`;
const OTHER_ORG_NAME = `Other Settle Org ${TAG}`;
const EVENT_A = `Settle Main ${TAG}`;
const EVENT_B = `Settle Second ${TAG}`;
const EVENT_FRESH = `Settle Fresh ${TAG}`;
const EVENT_OTHER = `Settle Other ${TAG}`;

// Batch figures, from the seeded orders below. net = total − platformFee − gatewayFee − refunded.
const NET_A = 72_800 - 2_484 - 1_718; // 68_598 — order a1 only; the free order adds 0
const NET_B = 50_000 - 1_800 - 1_180; // 47_020
const NET_OTHER = 30_000 - 1_200 - 708; // 28_092

const NOTHING_TO_SETTLE =
  "Nothing to settle: no unsettled orders past the hold window, and no refunds to carry forward";

let orgId = "";
let otherOrgId = "";
const eventIds: Record<string, string> = {};
const orderIds: Record<string, string> = {};

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** The same formatter `formatPaise()` uses, so an assertion cannot drift from the screen's spelling. */
function rupees(paise: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(paise / 100);
}

async function seedOrder(opts: {
  key: string;
  orgId: string;
  eventId: string;
  paidAgoMs: number;
  totalPaise: number;
  platformFeePaise?: number;
  gatewayFeePaise?: number;
  razorpayPaymentId: string | null;
  paymentModeSnapshot?: "GATEWAY" | "UPI_VPA";
}): Promise<void> {
  const reference = `${TAG}-${opts.key}`.toUpperCase();
  const order = await db().order.create({
    data: {
      orgId: opts.orgId,
      eventId: opts.eventId,
      reference,
      status: "PAID",
      buyerName: "Fixture Buyer",
      buyerEmail: `buyer-${opts.key}@${TAG}.test`,
      subtotalPaise: opts.totalPaise - (opts.platformFeePaise ?? 0),
      totalPaise: opts.totalPaise,
      platformFeePaise: opts.platformFeePaise ?? 0,
      gatewayFeePaise: opts.gatewayFeePaise ?? 0,
      feeBearerSnapshot: "BUYER",
      // Stated, never inherited: the rail is the first thing the cut filters on.
      paymentModeSnapshot: opts.paymentModeSnapshot ?? "GATEWAY",
      razorpayPaymentId: opts.razorpayPaymentId,
      paidAt: new Date(Date.now() - opts.paidAgoMs),
    },
    select: { id: true },
  });
  orderIds[opts.key] = order.id;
}

test.beforeAll(async ({ request }) => {
  test.setTimeout(180_000);
  if (!hasDatabase) return;
  // Warm until JSON: an uncompiled route answers Next's HTML 404 (see registration-file.spec.ts).
  // The settle route is POST-only, so it is warmed with an empty body (a JSON 400).
  const warm = [
    () => request.get("/api/admin/settlements", { headers: OPERATOR }),
    () => request.post("/api/admin/settlements/settle", { headers: OPERATOR, data: {} }),
  ];
  for (const hit of warm) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await hit();
      if ((res.headers()["content-type"] ?? "").includes("application/json")) break;
    }
  }

  const seeded = await seedOrg({
    tag: TAG,
    orgName: ORG_NAME,
    events: [
      { slug: "a", title: EVENT_A, paymentMode: "GATEWAY", tiers: [{ name: "GA", pricePaise: 70_000, quantityTotal: 50 }] },
      { slug: "b", title: EVENT_B, paymentMode: "GATEWAY", tiers: [{ name: "GA", pricePaise: 48_000, quantityTotal: 50 }] },
      { slug: "fresh", title: EVENT_FRESH, paymentMode: "GATEWAY", tiers: [{ name: "GA", pricePaise: 10_000, quantityTotal: 50 }] },
    ],
  });
  orgId = seeded.orgId;
  Object.assign(eventIds, seeded.eventIds);

  const other = await seedOrg({
    tag: OTHER_TAG,
    orgName: OTHER_ORG_NAME,
    events: [{ slug: "o", title: EVENT_OTHER, paymentMode: "GATEWAY", tiers: [{ name: "GA", pricePaise: 28_800, quantityTotal: 50 }] }],
  });
  otherOrgId = other.orgId;
  eventIds.other = other.eventIds.o;

  // Event A: one order on each side of each conjunct of the cut.
  //   a1    claimed — past hold, fee reported
  await seedOrder({ key: "a1", orgId, eventId: eventIds.a, paidAgoMs: 3 * DAY, totalPaise: 72_800, platformFeePaise: 2_484, gatewayFeePaise: 1_718, razorpayPaymentId: `pay_${TAG}a1` });
  //   free  claimed — a ₹0 order has a NULL payment id; `IS NOT DISTINCT FROM` must not drop it
  await seedOrder({ key: "free", orgId, eventId: eventIds.a, paidAgoMs: 3 * DAY, totalPaise: 0, razorpayPaymentId: null });
  //   nofee left   — a real capture whose Razorpay fee has not landed, even past the hold
  await seedOrder({ key: "nofee", orgId, eventId: eventIds.a, paidAgoMs: 3 * DAY, totalPaise: 20_000, platformFeePaise: 900, gatewayFeePaise: 0, razorpayPaymentId: `pay_${TAG}nofee` });
  //   young left   — paid an hour ago, inside the 48h hold
  await seedOrder({ key: "young", orgId, eventId: eventIds.a, paidAgoMs: HOUR, totalPaise: 20_000, platformFeePaise: 900, gatewayFeePaise: 472, razorpayPaymentId: `pay_${TAG}young` });
  //   upi   never  — the direct-UPI rail settles itself; not even counted as unsettled
  await seedOrder({ key: "upi", orgId, eventId: eventIds.a, paidAgoMs: 3 * DAY, totalPaise: 70_000, razorpayPaymentId: `manual_${TAG}upi`, paymentModeSnapshot: "UPI_VPA" });

  await seedOrder({ key: "b1", orgId, eventId: eventIds.b, paidAgoMs: 4 * DAY, totalPaise: 50_000, platformFeePaise: 1_800, gatewayFeePaise: 1_180, razorpayPaymentId: `pay_${TAG}b1` });
  await seedOrder({ key: "fresh1", orgId, eventId: eventIds.fresh, paidAgoMs: 2 * HOUR, totalPaise: 10_000, platformFeePaise: 600, gatewayFeePaise: 236, razorpayPaymentId: `pay_${TAG}fresh1` });
  await seedOrder({ key: "o1", orgId: otherOrgId, eventId: eventIds.other, paidAgoMs: 4 * DAY, totalPaise: 30_000, platformFeePaise: 1_200, gatewayFeePaise: 708, razorpayPaymentId: `pay_${TAG}o1` });
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  // Settlements cascade with their org (Settlement.eventId is NO ACTION, not RESTRICT, for this).
  await purge(TAG);
  await db().operatorAction.deleteMany({ where: { orgSlug: { contains: TAG } } });
  await disconnect();
});

const candidateRow = (page: import("@playwright/test").Page, title: string) =>
  page.getByRole("row").filter({ has: page.getByRole("cell", { name: title, exact: true }) });

/**
 * Cut from the console and return the batch's reference — read from the database, not the toast:
 * sonner stacks toasts, so with two cuts in a row "the last Cut toast" is not reliably the newest.
 */
async function cutFromConsole(
  page: import("@playwright/test").Page,
  title: string,
  eventId: string,
  netPaise: number,
  reason: string
): Promise<string> {
  await candidateRow(page, title).getByRole("button", { name: "Cut batch" }).click();
  const form = page.getByRole("form", { name: "Cut a settlement batch" });
  await form.locator("#cut-reason").fill(reason);
  await form.getByRole("button", { name: "Cut batch" }).click();
  await expect(page.getByText(`: ${rupees(netPaise)} net across 1 orders`)).toBeVisible();
  await expect(form).toHaveCount(0);
  return (await db().settlement.findFirstOrThrow({ where: { eventId }, select: { reference: true } })).reference;
}

test("the queue offers only what a cut could claim, and the hold disables the button", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto("/admin?tab=settlements");
  await expect(page.getByText("Ready to settle")).toBeVisible();

  // Event A: a1, free, nofee and young are unsettled gateway orders (4); the UPI order is not.
  // Past hold: a1, free and nofee (3) — an upper bound, since nofee will still be refused.
  const a = candidateRow(page, EVENT_A);
  await expect(a.getByRole("cell").nth(2)).toHaveText("4");
  await expect(a.getByRole("cell").nth(3)).toHaveText("3");
  await expect(a.getByRole("cell").nth(1)).toHaveText(ORG_NAME);
  await expect(a.getByRole("button", { name: "Cut batch" })).toBeEnabled();

  // Only an order inside the hold → offered, but not cuttable yet.
  const fresh = candidateRow(page, EVENT_FRESH);
  await expect(fresh.getByRole("cell").nth(2)).toHaveText("1");
  await expect(fresh.getByRole("cell").nth(3)).toHaveText("0");
  await expect(fresh.getByRole("button", { name: "Cut batch" })).toBeDisabled();

  await expect(candidateRow(page, EVENT_B)).toBeVisible();
  await expect(candidateRow(page, EVENT_OTHER)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settlements-queue.png"), fullPage: true });
});

test("an operator cuts a batch; a second cut on the same event is told there is nothing to settle", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto("/admin?tab=settlements");

  // A cut without a reason is refused in the form, before any request.
  await candidateRow(page, EVENT_A).getByRole("button", { name: "Cut batch" }).click();
  const form = page.getByRole("form", { name: "Cut a settlement batch" });
  await expect(form).toContainText(EVENT_A);
  await form.getByRole("button", { name: "Cut batch" }).click();
  await expect(form.getByText(/Say why/)).toBeVisible();
  expect(await db().settlement.count({ where: { orgId } })).toBe(0);

  await form.locator("#cut-reason").fill("Weekly gateway payout");
  await form.getByRole("button", { name: "Cut batch" }).click();
  await expect(page.getByText(new RegExp(`^Cut ST-[A-Z0-9]+: ${rupees(NET_A).replace(/[.]/g, "\\.")} net across 2 orders$`))).toBeVisible();
  await expect(form).toHaveCount(0);

  // The database agrees with the toast: a1 and the free order claimed; nofee, young and upi not.
  const batch = await db().settlement.findFirstOrThrow({ where: { eventId: eventIds.a } });
  expect(batch).toMatchObject({
    status: "PENDING",
    grossPaise: 72_800,
    platformFeePaise: 2_484,
    gatewayFeePaise: 1_718,
    refundedPaise: 0,
    netPaise: NET_A,
  });
  const claimed = await db().order.findMany({ where: { eventId: eventIds.a }, select: { id: true, settlementId: true } });
  const byId = new Map(claimed.map((o) => [o.id, o.settlementId]));
  expect(byId.get(orderIds.a1)).toBe(batch.id);
  expect(byId.get(orderIds.free)).toBe(batch.id);
  expect(byId.get(orderIds.nofee)).toBeNull();
  expect(byId.get(orderIds.young)).toBeNull();
  expect(byId.get(orderIds.upi)).toBeNull();

  const cutLog = await db().operatorAction.findMany({ where: { orgId, kind: "SETTLEMENT_CUT" } });
  expect(cutLog.map((a) => [a.actorId, a.actorLabel, a.reason])).toEqual([
    [E2E_OPERATOR_CLERK_ID, "operator@e2e.test", "Weekly gateway payout"],
  ]);

  // The queue reloads: the batch is awaiting payment, and event A is still offered (nofee is past
  // the hold), so the button is live — and the cut's answer is the truth.
  const pendingRow = page.getByRole("row").filter({ hasText: batch.reference });
  await expect(pendingRow).toContainText(`${ORG_NAME} · ${EVENT_A}`);
  await expect(pendingRow).toContainText(rupees(NET_A));
  const a = candidateRow(page, EVENT_A);
  await expect(a.getByRole("cell").nth(2)).toHaveText("2");
  await expect(a.getByRole("cell").nth(3)).toHaveText("1");

  await a.getByRole("button", { name: "Cut batch" }).click();
  await form.locator("#cut-reason").fill("Trying the leftover order");
  await form.getByRole("button", { name: "Cut batch" }).click();
  await expect(form.getByText(NOTHING_TO_SETTLE)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settlements-nothing-to-settle.png"), fullPage: true });
  await form.getByRole("button", { name: "Cancel" }).click();

  // A refused cut writes nothing: no empty batch, no log row.
  expect(await db().settlement.count({ where: { eventId: eventIds.a } })).toBe(1);
  expect(await db().operatorAction.count({ where: { orgId, kind: "SETTLEMENT_CUT" } })).toBe(1);
});

test("one transfer is recorded against two batches of one organizer, never across organizers", async ({ page, request }, testInfo) => {
  test.setTimeout(150_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto("/admin?tab=settlements");

  const refB = await cutFromConsole(page, EVENT_B, eventIds.b, NET_B, "Weekly gateway payout");
  const refOther = await cutFromConsole(page, EVENT_OTHER, eventIds.other, NET_OTHER, "Weekly gateway payout");
  const refA = (await db().settlement.findFirstOrThrow({ where: { eventId: eventIds.a } })).reference;

  // Picking A disables the other organizer's batch, not this organizer's second one.
  await page.getByRole("checkbox", { name: `Pick ${refA}` }).click();
  await expect(page.getByRole("checkbox", { name: `Pick ${refOther}` })).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: `Pick ${refB}` })).toBeEnabled();
  await page.getByRole("checkbox", { name: `Pick ${refB}` }).click();

  const payout = page.getByRole("form", { name: "Record a payout" });
  await expect(payout).toContainText("2 batches");
  await expect(payout).toContainText(rupees(NET_A + NET_B));

  // No reference, no record.
  await payout.locator("#settle-reason").fill("Paid by NEFT today");
  await payout.getByRole("button", { name: "Mark paid" }).click();
  await expect(payout.getByText("Enter the reference your bank gave you")).toBeVisible();

  const utr = `NEFT${TAG}`.toUpperCase();
  await payout.getByLabel(/Bank reference/).fill(utr);
  await payout.getByLabel("Notes (optional)").fill("Covers both events");
  await payout.getByRole("button", { name: "Mark paid" }).click();
  await expect(page.getByText("Marked 2 batches paid")).toBeVisible();
  await expect(payout).toHaveCount(0);

  // Both land in "Recently paid" under the one reference; the other org's batch still waits.
  for (const [ref, net] of [[refA, NET_A], [refB, NET_B]] as const) {
    const row = page.getByRole("row").filter({ hasText: ref });
    await expect(row).toContainText(utr);
    await expect(row).toContainText(rupees(net));
    await expect(row.getByRole("checkbox")).toHaveCount(0);
  }
  await expect(page.getByRole("checkbox", { name: `Pick ${refOther}` })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("settlements-paid.png"), fullPage: true });

  const rows = await db().settlement.findMany({
    where: { reference: { in: [refA, refB, refOther] } },
    select: { id: true, reference: true, status: true, utrReference: true, notes: true, settledAt: true, netPaise: true },
  });
  const byRef = new Map(rows.map((r) => [r.reference, r]));
  for (const [ref, net] of [[refA, NET_A], [refB, NET_B]] as const) {
    expect(byRef.get(ref)).toMatchObject({ status: "SETTLED", utrReference: utr, notes: "Covers both events", netPaise: net });
    expect(byRef.get(ref)!.settledAt).not.toBeNull();
  }
  expect(byRef.get(refOther)).toMatchObject({ status: "PENDING", utrReference: null, netPaise: NET_OTHER });

  const paidLog = await db().operatorAction.findMany({ where: { orgId, kind: "SETTLEMENT_PAID" } });
  expect(paidLog).toHaveLength(1);
  expect(paidLog[0].reason).toBe("Paid by NEFT today");
  expect(paidLog[0].after).toMatchObject({ utrReference: utr });
  expect([...((paidLog[0].after as { settlementIds: string[] }).settlementIds)].sort()).toEqual(
    [byRef.get(refA)!.id, byRef.get(refB)!.id].sort()
  );

  // The server enforces what the form does: a mixed list is refused outright and writes nothing.
  const idA = byRef.get(refA)!.id;
  const idB = byRef.get(refB)!.id;
  const idOther = byRef.get(refOther)!.id;
  const mixed = await request.post("/api/admin/settlements/settle", {
    headers: OPERATOR,
    data: { ids: [idOther, idA], utrReference: "MIXED-1", reason: "Testing a mixed transfer" },
  });
  expect(mixed.status()).toBe(400);
  expect((await mixed.json()).error).toBe("Those settlements belong to different organizations");
  expect((await db().settlement.findUniqueOrThrow({ where: { id: idOther } })).status).toBe("PENDING");

  // A replay is a double-click: reported, not applied — the first reference stands and no log row.
  const replay = await request.post("/api/admin/settlements/settle", {
    headers: OPERATOR,
    data: { ids: [idA, idB], utrReference: "SOME-OTHER-UTR", reason: "Replaying the transfer" },
  });
  expect(replay.status()).toBe(200);
  const body = (await replay.json()) as { success: true; data: { settled: string[]; alreadySettled: string[] } };
  expect(body.data.settled).toEqual([]);
  expect([...body.data.alreadySettled].sort()).toEqual([idA, idB].sort());
  const after = await db().settlement.findMany({ where: { id: { in: [idA, idB] } }, select: { utrReference: true, netPaise: true } });
  expect(after.map((r) => r.utrReference)).toEqual([utr, utr]);
  expect(after.map((r) => r.netPaise).sort((x, y) => x - y)).toEqual([NET_B, NET_A].sort((x, y) => x - y));
  expect(await db().operatorAction.count({ where: { orgId, kind: "SETTLEMENT_PAID" } })).toBe(1);
});
