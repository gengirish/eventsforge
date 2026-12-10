import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * /admin, the platform operator console, through the browser: the allowlist decides who sees it
 * (on the server, before any client code), and a limit and a plan change made from the panel land
 * in the database and in the change log with the operator's name and reason.
 *
 * The e2e dev server's `OPERATOR_CLERK_USER_IDS` is `E2E_OPERATOR_CLERK_ID` (playwright.config.ts).
 */

/** Must equal `E2E_OPERATOR_CLERK_ID` in playwright.config.ts. Not imported: the config has side
 *  effects (it reads .env.local and refuses a remote database) that a spec worker should not rerun. */
const E2E_OPERATOR_CLERK_ID = "e2e-platform-operator";
const TAG = `adm-${Date.now().toString(36)}`;
const OPERATOR = identity(E2E_OPERATOR_CLERK_ID, "operator@e2e.test");

let orgId = "";
let ownerId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ request }) => {
  test.setTimeout(180_000);
  if (!hasDatabase) return;
  // Warm until JSON — an uncompiled route answers Next's HTML 404 (see registration-file.spec.ts).
  for (const path of ["/api/admin/orgs", "/api/admin/orgs/warm", "/api/admin/orgs/limits", "/api/admin/orgs/plan"]) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await request.get(path, { headers: OPERATOR });
      if ((res.headers()["content-type"] ?? "").includes("application/json")) break;
    }
  }
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Admin Console Org ${TAG}`,
    plan: "FREE",
    events: [{ slug: "ev", title: `Admin Event ${TAG}`, tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 60 }] }],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  await purge(TAG);
  await db().operatorAction.deleteMany({ where: { orgSlug: { contains: TAG } } });
  await disconnect();
});

test("an organizer — even an OWNER — is shown the allowlist dead end, and the API refuses them", async ({ page, request }) => {
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "This account is not an operator" })).toBeVisible();
  await expect(page.getByText(ownerId, { exact: true })).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Operator views" })).toHaveCount(0);

  expect((await request.get("/api/admin/orgs", { headers: identity(ownerId) })).status()).toBe(403);
  expect(
    (
      await request.post("/api/admin/orgs/plan", {
        headers: identity(ownerId),
        data: { orgId, plan: "PRO", reason: "Upgrading myself" },
      })
    ).status()
  ).toBe(403);
});

test("an operator finds the org, raises its seat cap and moves its plan, and both land in the log", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto(`/admin?q=${TAG}`);
  await expect(page.getByRole("heading", { name: "Operator console" })).toBeVisible();

  await page.getByRole("button", { name: `Admin Console Org ${TAG}` }).click();
  const panel = page.locator('[aria-label="Organization"]');
  await expect(panel.getByText("Live events", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("org-panel.png"), fullPage: true });

  // Seats per event: plan default (100) → 500. Saving without a reason is refused in the form.
  await panel.getByLabel("Seats per event", { exact: true }).selectOption("number");
  await panel.getByLabel("Seats per event value").fill("500");
  await panel.getByRole("button", { name: "Save limits" }).click();
  await expect(panel.getByText(/Say why/).first()).toBeVisible();
  await panel.locator("#limits-reason").fill("Marathon needs 500 seats");
  await panel.getByRole("button", { name: "Save limits" }).click();
  await expect(panel.getByText("Seats per event: plan default → 500 seats")).toBeVisible();

  // Plan: Free → Partner.
  await panel.locator("#org-plan").selectOption("PARTNER");
  await panel.locator("#plan-reason").fill("Design partner agreement");
  await panel.getByRole("button", { name: "Move to Partner" }).click();
  await expect(panel.getByText("Plan: Free → Partner")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("org-panel-after.png"), fullPage: true });

  const org = await db().organization.findUniqueOrThrow({ where: { id: orgId }, select: { plan: true, planOverrides: true } });
  expect(org).toEqual({ plan: "PARTNER", planOverrides: { maxSeatsPerEvent: 500 } });
  const log = await db().operatorAction.findMany({ where: { orgId }, orderBy: { createdAt: "asc" } });
  expect(log.map((a) => [a.kind, a.actorId, a.actorLabel, a.reason])).toEqual([
    ["LIMITS_SET", E2E_OPERATOR_CLERK_ID, "operator@e2e.test", "Marathon needs 500 seats"],
    ["PLAN_SET", E2E_OPERATOR_CLERK_ID, "operator@e2e.test", "Design partner agreement"],
  ]);

  // The list row now carries the override.
  await expect(page.getByRole("row", { name: new RegExp(TAG) }).getByText("Seats per event")).toBeVisible();
});

test("the fee, settlement and WhatsApp tabs render for an operator", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders(OPERATOR);
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Platform fee" }).click();
  await expect(page.getByRole("form", { name: "Platform rate" })).toBeVisible();
  await expect(page).toHaveURL(/tab=fees/);
  await page.screenshot({ path: testInfo.outputPath("fees.png"), fullPage: true });

  await page.getByRole("tab", { name: "Settlements" }).click();
  await expect(page.getByText("Ready to settle")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settlements.png"), fullPage: true });

  await page.getByRole("tab", { name: "WhatsApp" }).click();
  await expect(page.getByRole("columnheader", { name: "State" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("whatsapp.png"), fullPage: true });
});
