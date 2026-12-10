import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The WhatsApp switches through the browser (src/lib/whatsapp-switch.ts): the owner's own switch
 * in Settings, the operator's block from the /admin org panel, and the one thing an owner may never
 * write — that block.
 *
 * This suite runs with `WHATSAPP_NOTIFICATIONS_ENABLED` blanked (playwright.config.ts), so the
 * deployment gate is closed throughout. That is deliberate and asserted: both screens must say so
 * rather than show a green switch over a channel that cannot send. The platform switch itself is
 * never written here — `PlatformSetting` is one row shared by every spec.
 */

/** Must equal `E2E_OPERATOR_CLERK_ID` in playwright.config.ts (see admin-console.spec.ts). */
const E2E_OPERATOR_CLERK_ID = "e2e-platform-operator";
const TAG = `wasw-${Date.now().toString(36)}`;
const OPERATOR = identity(E2E_OPERATOR_CLERK_ID, "operator@e2e.test");
const ORG_NAME = `WhatsApp Switch Org ${TAG}`;

let orgId = "";
let ownerId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ request }) => {
  test.setTimeout(180_000);
  if (!hasDatabase) return;
  const seeded = await seedOrg({ tag: TAG, orgName: ORG_NAME, whatsappEnabled: false });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  // Warm until JSON — an uncompiled route answers Next's HTML 404 (see registration-file.spec.ts).
  for (const [path, headers] of [
    ["/api/admin/whatsapp", OPERATOR],
    ["/api/org", identity(ownerId)],
  ] as const) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await request.get(path, { headers });
      if ((res.headers()["content-type"] ?? "").includes("application/json")) break;
    }
  }
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  await purge(TAG);
  await db().operatorAction.deleteMany({ where: { orgSlug: { contains: TAG } } });
  await disconnect();
});

const stored = () =>
  db().organization.findUnique({ where: { id: orgId }, select: { whatsappEnabled: true, whatsappBlocked: true } });

test("the owner switches WhatsApp on in Settings, and is told the site has it off", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto("/dashboard/settings");

  const box = page.getByRole("checkbox", { name: "Send WhatsApp messages for this organization" });
  await expect(box).toBeVisible({ timeout: 60_000 });
  await expect(box).not.toBeChecked();
  // The deployment gate is closed in this suite, so ticking the box alone cannot send.
  await expect(page.getByText(/WhatsApp is paused across EventsForge/)).toBeVisible();

  await box.click();
  await page.getByRole("button", { name: "Save organization" }).click();
  await expect.poll(async () => (await stored())?.whatsappEnabled, { timeout: 30_000 }).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("settings-whatsapp.png"), fullPage: true });
});

test("an owner cannot lift an operator block from the settings API", async ({ request }) => {
  const res = await request.put("/api/org", { headers: identity(ownerId), data: { whatsappBlocked: false } });
  expect(res.status()).toBe(403);
  expect((await res.json()).code).toBe("WHATSAPP_OPERATOR_ONLY");
});

test("the operator blocks the org from its panel; the owner's choice survives and the log names who and why", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto(`/admin?q=${TAG}`);
  await page.getByRole("button", { name: ORG_NAME }).click();
  const panel = page.locator('[aria-label="Organization"]');
  const block = panel.getByLabel("Operator block");
  await expect(block).toBeVisible({ timeout: 60_000 });

  await block.selectOption("blocked");
  await panel.getByRole("button", { name: "Block WhatsApp" }).click();
  // No reason: refused in the form, nothing written.
  await expect(panel.getByText(/Say why/)).toBeVisible();
  expect((await stored())?.whatsappBlocked).toBe(false);

  await panel.locator("#whatsapp-reason").fill("Reported template abuse, checking with the organizer");
  await panel.getByRole("button", { name: "Block WhatsApp" }).click();
  await expect.poll(async () => (await stored())?.whatsappBlocked, { timeout: 30_000 }).toBe(true);
  expect((await stored())?.whatsappEnabled).toBe(true);
  await expect(panel.getByText("WhatsApp blocked", { exact: true })).toBeVisible();

  const log = await db().operatorAction.findFirst({ where: { orgId, kind: "WHATSAPP_ORG_BLOCK_SET" } });
  expect(log).toMatchObject({
    actorId: E2E_OPERATOR_CLERK_ID,
    reason: "Reported template abuse, checking with the organizer",
    after: { blocked: true },
  });
  await page.screenshot({ path: testInfo.outputPath("admin-whatsapp-block.png"), fullPage: true });
});

test("the WhatsApp tab shows the platform switch and lists the org as blocked", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto("/admin?tab=whatsapp");
  await expect(page.getByText("Platform WhatsApp")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Off for this deployment")).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: ORG_NAME });
  await expect(row.getByText("Blocked", { exact: true })).toBeVisible();
  await expect(row.getByText("Owner: on")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("admin-whatsapp-tab.png"), fullPage: true });
});
