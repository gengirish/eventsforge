import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from "@playwright/test";
import {
  db,
  disconnect,
  hasDatabase,
  identity,
  purge,
  seedAdmin,
  seedOrg,
  seedTicket,
} from "./helpers";

/**
 * The Razorpay Connect rail (PLAN-RAZORPAY-CONNECT.md, step T6), with every integration blank.
 *
 * `playwright.config.ts` empties all six Connect variables, so this deploy is "not configured":
 * no OAuth client, no encryption key, no state key. That is the surface worth pinning here,
 * because every property below is a **refusal** — and a refusal that falls open on this rail
 * means a buyer paying an organizer we cannot see, or a seat held against money nobody can take.
 *
 *   1. The Connect button is not offered when the platform cannot connect anything.
 *   2. The OAuth routes answer redirects, never JSON, and store nothing they should not.
 *   3. A connected-rail event cannot be published without a LIVE connection (revoked = none),
 *      and the composer pre-empts that rather than letting the PATCH earn its 409.
 *   4. Checkout on a connected event whose org has no live connection refuses **before** a seat
 *      is held — asserted on the ledger and the `Hold` table, not just the status code.
 *   5. A connected order's money card shows no net: that money never passed through us.
 *   6. Disconnect is refused while a published, not-ended connected event is on sale.
 *
 * Each refusal is paired with the neighbouring case that must NOT refuse, so a route that
 * refuses everything (or a fixture that silently sends every test down one branch — the failure
 * CLAUDE.md records for `SeedEvent.paymentMode`) cannot pass this file.
 *
 * Connections are seeded straight into `RazorpayConnection` with dummy `*Enc` strings. Nothing on
 * these paths decrypts them: status checks read `revokedAt` and the presence of both token
 * columns, and `disconnect()` only tries to decrypt for the best-effort revoke when the OAuth app
 * is configured, which it is not here.
 *
 * Serial and `--workers=1`: one dev server, routes compiled on first hit.
 */

const TAG = `rzpconnect-${Date.now().toString(36)}`;

/** Never connected. Default rail is the connected one, so the composer starts there. */
const TAG_NONE = `${TAG}-none`;
/** Was connected, then revoked — a row exists, but it is history, not a connection. */
const TAG_REVOKED = `${TAG}-revoked`;
/** A live connection row. */
const TAG_LIVE = `${TAG}-live`;

const LIVE_ACCOUNT_ID = `acc_e2e${Date.now().toString(36)}`;

type Fixture = {
  orgId: string;
  ownerId: string;
  adminId: string;
  eventIds: Record<string, string>;
};

let none: Fixture;
let revoked: Fixture;
let live: Fixture;
let noneManagerId = "";

/** tier ids by `${orgTag}:${eventSlug}:${tierName}` */
const tierIds = new Map<string, string>();

let connectedOrderId = "";
let gatewayOrderId = "";

test.describe.configure({ mode: "serial", timeout: 120_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

/** The hold route is rate limited per IP (6/min). A fresh documentation-range address per call. */
let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${10 + (ipCounter % 200)}` };
}

let buyerCounter = 0;
function buyer() {
  buyerCounter += 1;
  return {
    name: `Connect Buyer ${buyerCounter}`,
    email: `buyer-${buyerCounter}@${TAG}.test`,
    phone: `+9197${String(10_000_000 + buyerCounter)}`,
  };
}

/**
 * A `RazorpayConnection` row, written directly. The CHECKs it has to satisfy (migration
 * `20261204090100_razorpay_connect`): a live row (`revokedAt` NULL) has both token columns,
 * `mode` is `test` | `live`, and `lastIssue` / `lastIssueAt` are set together.
 */
async function seedConnection(opts: {
  orgId: string;
  adminId: string;
  accountId: string;
  revoked: boolean;
}): Promise<void> {
  const now = new Date();
  await db().razorpayConnection.create({
    data: {
      orgId: opts.orgId,
      accountId: opts.accountId,
      mode: "test",
      publicToken: "rzp_test_oauth_e2eFixtureToken",
      accessTokenEnc: opts.revoked ? null : "v1:e2e:not-decryptable:access",
      refreshTokenEnc: opts.revoked ? null : "v1:e2e:not-decryptable:refresh",
      accessExpiresAt: new Date(now.getTime() + 86_400_000),
      refreshExpiresAt: new Date(now.getTime() + 150 * 86_400_000),
      connectedByAdminId: opts.adminId,
      revokedAt: opts.revoked ? now : null,
    },
  });
}

async function seedOne(
  tag: string,
  connection: "none" | "revoked" | "live",
  events: Parameters<typeof seedOrg>[0]["events"]
): Promise<Fixture> {
  const seeded = await seedOrg({
    tag,
    orgName: `Connect Org ${tag}`,
    // The composer reads this to pick its starting rail. Stated for every org, not inherited.
    defaultPaymentMode: "RAZORPAY_CONNECT",
    events,
  });
  if (connection !== "none") {
    await seedConnection({
      orgId: seeded.orgId,
      adminId: seeded.adminId,
      accountId: connection === "live" ? LIVE_ACCOUNT_ID : `acc_e2erevoked${Date.now().toString(36)}`,
      revoked: connection === "revoked",
    });
  }
  const tiers = await db().ticketType.findMany({
    where: { event: { orgId: seeded.orgId } },
    select: { id: true, name: true, event: { select: { slug: true } } },
  });
  for (const t of tiers) {
    tierIds.set(`${tag}:${t.event.slug.slice(tag.length + 1)}:${t.name}`, t.id);
  }
  return {
    orgId: seeded.orgId,
    ownerId: seeded.clerkUserId,
    adminId: seeded.adminId,
    eventIds: seeded.eventIds,
  };
}

function tier(tag: string, event: string, name: string): string {
  const id = tierIds.get(`${tag}:${event}:${name}`);
  if (!id) throw new Error(`fixture tier ${tag}:${event}:${name} was not seeded`);
  return id;
}

const PAID = { name: "General", pricePaise: 49_900, quantityTotal: 50 };
const FREE = { name: "Community", pricePaise: 0, quantityTotal: 50 };

/**
 * Compile every route and page this file touches before any assertion depends on one.
 *
 * Same discipline as `registration-file.spec.ts`, which carries the full diagnosis: under
 * `next dev` a route not yet produced answers Next's own **HTML** 404, and a 404-shaped or
 * redirect-shaped assertion can pass against "the route did not exist". So each route is retried,
 * sequentially, until it answers *as itself*:
 *
 *   - JSON routes (`withApiErrors`) — until the body is `application/json`.
 *   - The two OAuth routes (`withRedirectErrors`) — until the answer is a 303 to
 *     `/dashboard/settings?razorpay=…`. An anonymous request is turned into `owner_only` by the
 *     wrapper, so the redirect is proof the handler and its wrapper both ran.
 *
 * Every warm-up request is anonymous or aimed at a bogus id: it compiles and changes nothing.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.250" },
  });

  async function until(label: string, send: () => Promise<APIResponse>, ok: (r: APIResponse) => boolean) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await send().catch(() => null);
      if (res && ok(res)) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }
  const isJson = (r: APIResponse) => (r.headers()["content-type"] ?? "").includes("application/json");
  const isSettingsRedirect = (r: APIResponse) =>
    r.status() === 303 && (r.headers()["location"] ?? "").includes("/dashboard/settings?razorpay=");

  try {
    // Pages: compile only. Owner identity so the dashboard layout renders its real tree.
    const pageCtx = await playwrightRequest.newContext({
      baseURL,
      extraHTTPHeaders: identity(none.ownerId),
    });
    try {
      for (const path of [
        "/dashboard/settings",
        "/dashboard/events/new",
        "/dashboard/orders/warm-up-not-an-order",
      ]) {
        for (let attempt = 0; attempt < 12; attempt++) {
          const res = await pageCtx.get(path, { timeout: 60_000 }).catch(() => null);
          if (res && res.status() < 500) break;
        }
      }
    } finally {
      await pageCtx.dispose();
    }

    await until("PATCH /api/events/[id]", () => ctx.patch("/api/events/warm-up", { data: {} }), isJson);
    await until("POST /api/checkout/hold", () => ctx.post("/api/checkout/hold", { data: {} }), isJson);
    await until("DELETE /api/org/razorpay", () => ctx.delete("/api/org/razorpay"), isJson);
    await until(
      "GET /api/org/razorpay/connect",
      () => ctx.get("/api/org/razorpay/connect", { maxRedirects: 0 }),
      isSettingsRedirect
    );
    await until(
      "GET /api/org/razorpay/callback",
      () => ctx.get("/api/org/razorpay/callback", { maxRedirects: 0 }),
      isSettingsRedirect
    );
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  if (!hasDatabase) return;
  test.setTimeout(600_000);

  none = await seedOne(TAG_NONE, "none", [
    // A DRAFT on the connected rail: allowed — the organizer may name the rail before connecting.
    { slug: "draft", title: "Connect Draft", status: "DRAFT", paymentMode: "RAZORPAY_CONNECT", tiers: [PAID] },
    // PUBLISHED on the connected rail with no connection. The route forbids reaching this state,
    // but a host can revoke from Razorpay's side mid-sale, which is exactly how it is reached.
    {
      slug: "onsale",
      title: "Connect On Sale",
      status: "PUBLISHED",
      paymentMode: "RAZORPAY_CONNECT",
      tiers: [PAID, FREE],
    },
    // A live GATEWAY event, for "moving a published event ONTO the connected rail".
    { slug: "gateway", title: "Gateway Live", status: "PUBLISHED", paymentMode: "GATEWAY", tiers: [PAID] },
  ]);
  noneManagerId = await seedAdmin({ tag: TAG_NONE, orgId: none.orgId, role: "MANAGER" });

  revoked = await seedOne(TAG_REVOKED, "revoked", [
    { slug: "draft", title: "Revoked Draft", status: "DRAFT", paymentMode: "RAZORPAY_CONNECT", tiers: [PAID] },
    {
      slug: "onsale",
      title: "Revoked On Sale",
      status: "PUBLISHED",
      paymentMode: "RAZORPAY_CONNECT",
      tiers: [PAID],
    },
  ]);

  live = await seedOne(TAG_LIVE, "live", [
    { slug: "draft", title: "Live Draft", status: "DRAFT", paymentMode: "RAZORPAY_CONNECT", tiers: [PAID] },
    { slug: "gateway", title: "Live Gateway", status: "PUBLISHED", paymentMode: "GATEWAY", tiers: [PAID] },
  ]);

  // A PAID connected order exactly as one that went through Checkout would look: a gateway order
  // id AND the host account that holds the money (the `Order_connect_account` CHECK pairs them),
  // and no platform fee, because this rail cannot collect one.
  connectedOrderId = (
    await seedTicket({
      tag: TAG_LIVE,
      orgId: live.orgId,
      eventId: live.eventIds.draft,
      ticketTypeId: tier(TAG_LIVE, "draft", PAID.name),
      attendeeName: "Connected Attendee",
      suffix: "conn",
      totalPaise: PAID.pricePaise,
      paymentModeSnapshot: "RAZORPAY_CONNECT",
      razorpayOrderId: "order_e2eConnected01",
      razorpayAccountId: LIVE_ACCOUNT_ID,
      razorpayPaymentId: "pay_e2eConnected01",
    })
  ).orderId;
  // The control: a PAID gateway order in the same org, which DOES have a net owed.
  gatewayOrderId = (
    await seedTicket({
      tag: TAG_LIVE,
      orgId: live.orgId,
      eventId: live.eventIds.gateway,
      ticketTypeId: tier(TAG_LIVE, "gateway", PAID.name),
      attendeeName: "Gateway Attendee",
      suffix: "gw",
      totalPaise: PAID.pricePaise,
      paymentModeSnapshot: "GATEWAY",
      razorpayOrderId: "order_e2eGateway01",
      razorpayPaymentId: "pay_e2eGateway01",
    })
  ).orderId;

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  // Deleting the organization is the whole tree (and `RazorpayConnection` cascades with it).
  await purge(TAG);
  await disconnect();
});

/** `/dashboard/settings?razorpay=<outcome>` → `<outcome>`, whatever origin `siteUrl()` resolves to. */
function outcomeOf(res: APIResponse): string | null {
  expect(res.status(), `expected a 303 redirect, got ${res.status()}`).toBe(303);
  const location = res.headers()["location"] ?? "";
  const url = new URL(location, "http://placeholder.invalid");
  expect(url.pathname).toBe("/dashboard/settings");
  return url.searchParams.get("razorpay");
}

async function connectionCount(orgId: string): Promise<number> {
  return db().razorpayConnection.count({ where: { orgId } });
}

async function publish(request: APIRequestContext, eventId: string, who: string, extra = {}) {
  return request.patch(`/api/events/${eventId}`, {
    headers: identity(who),
    data: { status: "PUBLISHED", ...extra },
  });
}

async function openAs(page: Page, who: string, path: string) {
  await page.setExtraHTTPHeaders(identity(who));
  await page.goto(path);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Settings card
// ─────────────────────────────────────────────────────────────────────────────

test("settings: with the platform unconfigured, the Connect button is not offered", async ({ page }) => {
  await openAs(page, none.ownerId, "/dashboard/settings");

  await expect(page.getByText("Payments — Razorpay", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Connecting your own Razorpay account is not available on this platform yet.")
  ).toBeVisible();
  // Not hidden, not disabled — absent. A link to the connect route on an unconfigured deploy is a
  // button that bounces the organizer straight back with an error.
  await expect(page.getByRole("link", { name: "Connect Razorpay" })).toHaveCount(0);
  await expect(page.locator('a[href="/api/org/razorpay/connect"]')).toHaveCount(0);
});

test("settings: a live connection still renders as connected, account and all, while unconfigured", async ({
  page,
}) => {
  // The other side of the card's branch: "not configured" must not hide an EXISTING connection —
  // its events are still selling, and Disconnect is how the owner stops that.
  await openAs(page, live.ownerId, "/dashboard/settings");

  await expect(page.getByText("Payments — Razorpay", { exact: true })).toBeVisible();
  await expect(page.getByText(LIVE_ACCOUNT_ID)).toBeVisible();
  await expect(
    page.getByText("Connecting your own Razorpay account is not available on this platform yet.")
  ).toHaveCount(0);
});

test("settings: the ?razorpay= outcome toasts once and is stripped from the URL", async ({ page }) => {
  // This is where `/connect` sends an owner on an unconfigured deploy (asserted at the API below).
  await openAs(page, none.ownerId, "/dashboard/settings?razorpay=not_configured");
  await expect(page.getByText("Connecting a Razorpay account is not available on this platform yet.")).toBeVisible();
  // Stripped so a refresh does not replay the toast.
  await expect(page).toHaveURL((url) => url.pathname === "/dashboard/settings" && !url.searchParams.has("razorpay"));
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The OAuth routes — redirects, never JSON, nothing stored
// ─────────────────────────────────────────────────────────────────────────────

test("connect: an owner on an unconfigured deploy is sent back with not_configured", async ({ request }) => {
  const res = await request.get("/api/org/razorpay/connect", {
    headers: identity(none.ownerId),
    maxRedirects: 0,
  });
  expect(outcomeOf(res)).toBe("not_configured");
  expect(await connectionCount(none.orgId)).toBe(0);
});

test("connect: a manager is refused as owner_only before configuration is even consulted", async ({
  request,
}) => {
  // Connecting decides where buyers' money lands — payout-class authority. `requireRole("OWNER")`
  // is the first statement, so a MANAGER is refused for who they are, not for what the platform
  // lacks; reporting `not_configured` here would tell them the wrong thing to fix.
  const res = await request.get("/api/org/razorpay/connect", {
    headers: identity(noneManagerId),
    maxRedirects: 0,
  });
  expect(outcomeOf(res)).toBe("owner_only");
});

test("callback: a manager finishing a flow is owner_only and nothing is stored", async ({ request }) => {
  const res = await request.get(
    "/api/org/razorpay/callback?code=e2e-code&state=e2e.state",
    { headers: identity(noneManagerId), maxRedirects: 0 }
  );
  expect(outcomeOf(res)).toBe("owner_only");
  expect(await connectionCount(none.orgId)).toBe(0);
});

test("callback: a state naming ANOTHER org is refused and nothing is stored", async ({ request }) => {
  /*
   * What the plan asks for is `owner_only` — an owner of org A completing a flow whose (validly
   * signed) state names org B. That branch is unreachable in this suite, deliberately:
   *
   *   - `verifyState()` runs BEFORE the org comparison and returns null whenever no state key is
   *     configured (`oauthStateKey()` needs `RAZORPAY_OAUTH_STATE_SECRET` or
   *     `PAYMENT_KEYS_ENCRYPTION_KEY`). `playwright.config.ts` blanks both, and the dev server's
   *     environment is fixed by the config process before any spec runs — a spec cannot hand the
   *     server a key, so it cannot mint a state the server would accept.
   *   - Un-blanking a key for e2e would weaken the "every integration blank" posture the whole
   *     suite (and a fresh clone staying green) depends on.
   *
   * So this asserts what the server really does with such a request here — `invalid_state`,
   * nothing stored — which is also the stricter answer: a state it cannot verify is refused before
   * the session's org is even compared. The `owner_only` cross-org branch itself is pinned by
   * `tests/unit/razorpay-connect-routes.test.ts` ("another org's state -> owner_only,
   * saveConnection not called"), with a real state key and a real `verifyState()`.
   *
   * The forged state is shaped exactly like a real one (base64url JSON `{o, n, e}` + "." + an
   * HMAC) and its nonce matches the cookie we send, so the only thing wrong with it is the key.
   */
  const nonce = "e2e-nonce-0123456789abcdef";
  const body = Buffer.from(
    JSON.stringify({ o: live.orgId, n: nonce, e: Date.now() + 600_000 }),
    "utf8"
  ).toString("base64url");
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", "a-key-the-server-does-not-hold").update(body, "utf8").digest("base64url");

  const res = await request.get(
    `/api/org/razorpay/callback?code=e2e-code&state=${encodeURIComponent(`${body}.${mac}`)}`,
    {
      headers: {
        ...identity(none.ownerId),
        // The nonce cookie is scoped to /api/org/razorpay; sending it explicitly is what a browser
        // that started the flow would do.
        cookie: `ef_rzp_oauth=${nonce}`, // OAUTH_STATE_COOKIE
      },
      maxRedirects: 0,
    }
  );
  expect(outcomeOf(res)).toBe("invalid_state");
  // Nothing stored on either org: not the finisher's, and not the one the state named (whose
  // single pre-existing live row must be untouched).
  expect(await connectionCount(none.orgId)).toBe(0);
  const liveRow = await db().razorpayConnection.findUniqueOrThrow({ where: { orgId: live.orgId } });
  expect(liveRow.accountId).toBe(LIVE_ACCOUNT_ID);
  expect(liveRow.revokedAt).toBeNull();
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Publishing — the cross-table invariant, in the route and pre-empted in the composer
// ─────────────────────────────────────────────────────────────────────────────

test("publish: a connected-rail event cannot go live when the org never connected", async ({ request }) => {
  const res = await publish(request, none.eventIds.draft, none.ownerId);
  expect(res.status(), await res.text()).toBe(409);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.code).toBe("GATEWAY_NOT_CONNECTED");

  const event = await db().event.findUniqueOrThrow({ where: { id: none.eventIds.draft } });
  expect(event.status).toBe("DRAFT");
  expect(event.publishedAt).toBeNull();
});

test("publish: a revoked connection counts as no connection", async ({ request }) => {
  // The row exists — it is history, with both tokens nulled. A check that asked "is there a row?"
  // instead of "is there a LIVE row?" would publish this event into a rail that cannot sell.
  expect(await connectionCount(revoked.orgId)).toBe(1);

  const res = await publish(request, revoked.eventIds.draft, revoked.ownerId);
  expect(res.status(), await res.text()).toBe(409);
  expect((await res.json()).code).toBe("GATEWAY_NOT_CONNECTED");
  const event = await db().event.findUniqueOrThrow({ where: { id: revoked.eventIds.draft } });
  expect(event.status).toBe("DRAFT");
});

test("publish: moving an already-live gateway event onto the connected rail is refused too", async ({
  request,
}) => {
  // Not only the DRAFT → PUBLISHED transition: an event that is ALREADY live, switched onto this
  // rail, becomes just as unsellable. Both fields must be left as they were.
  const res = await request.patch(`/api/events/${none.eventIds.gateway}`, {
    headers: identity(none.ownerId),
    data: { paymentMode: "RAZORPAY_CONNECT" },
  });
  expect(res.status(), await res.text()).toBe(409);
  expect((await res.json()).code).toBe("GATEWAY_NOT_CONNECTED");

  const event = await db().event.findUniqueOrThrow({ where: { id: none.eventIds.gateway } });
  expect(event.paymentMode).toBe("GATEWAY");
  expect(event.status).toBe("PUBLISHED");
});

test("publish: with a live connection the same request succeeds", async ({ request }) => {
  // The control. Without it, a route that 409s every connected event would pass the three above.
  const res = await publish(request, live.eventIds.draft, live.ownerId);
  expect(res.status(), await res.text()).toBe(200);

  const event = await db().event.findUniqueOrThrow({ where: { id: live.eventIds.draft } });
  expect(event.status).toBe("PUBLISHED");
  expect(event.paymentMode).toBe("RAZORPAY_CONNECT");
});

test("composer: on the connected rail with no connection, 'Publish now' is disabled and says why", async ({
  page,
}) => {
  await openAs(page, none.ownerId, "/dashboard/events/new");
  const form = page.getByRole("form", { name: "New event" });

  const paymentMode = form.getByLabel("How buyers pay", { exact: true });
  const visibility = form.getByLabel("Visibility", { exact: true });
  const connectOption = paymentMode.locator('option[value="RAZORPAY_CONNECT"]');
  const publishOption = visibility.locator('option[value="PUBLISHED"]');
  const hint = page.locator("#event-visibility-hint");

  // The org's default seeds the starting rail. Unconfigured, the option is still selectable here
  // ONLY because it is the starting value — otherwise the select would show a value it refuses.
  await expect(paymentMode).toHaveValue("RAZORPAY_CONNECT");
  await expect(connectOption).toHaveText("Your Razorpay account");
  await expect(connectOption).toBeEnabled();

  await expect(publishOption).toBeDisabled();
  await expect(visibility).toHaveValue("DRAFT");
  await expect(hint).toHaveText(
    "Connect your Razorpay account in Settings to publish on this rail (owners only)."
  );
  // The submit button follows the effective visibility, not the stored wish.
  await expect(form.getByRole("button", { name: "Create event", exact: true })).toBeVisible();

  // Move off the rail: the Connect block lifts, and — the platform being unconfigured — the
  // connected option now refuses to be chosen again and says so.
  //
  // This used to move to "GATEWAY" and assert Publish now became enabled. The gateway is retired
  // for new choices (2026-12-04) and is no longer offered, and the only remaining rail, Direct
  // UPI, is itself blocked on this org because it has no collection VPA. So the lift is asserted
  // as the reason changing: the hint stops naming the Razorpay connection and names the VPA.
  await expect(paymentMode.locator('option[value="GATEWAY"]')).toHaveCount(0);
  await paymentMode.selectOption("UPI_VPA");
  await expect(hint).toHaveText("Add a collection UPI id in Settings to publish on the direct-UPI rail.");
  await expect(connectOption).toBeDisabled();
  await expect(connectOption).toHaveText("Your Razorpay account (not available yet)");
});

test("composer: with a live connection, 'Publish now' is available on the connected rail", async ({ page }) => {
  // The control for the test above: the block is about the connection, not about the rail.
  await openAs(page, live.ownerId, "/dashboard/events/new");
  const form = page.getByRole("form", { name: "New event" });

  await expect(form.getByLabel("How buyers pay", { exact: true })).toHaveValue("RAZORPAY_CONNECT");
  await expect(
    form.getByLabel("Visibility", { exact: true }).locator('option[value="PUBLISHED"]')
  ).toBeEnabled();
  await expect(page.locator("#event-visibility-hint")).toHaveCount(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Checkout refuses before a seat is held
// ─────────────────────────────────────────────────────────────────────────────

/** The tier's counters plus every row that could carry a seat: hold lines and order lines. */
async function ledger(ticketTypeId: string) {
  const [tt, holdItems, orderItems] = await Promise.all([
    db().ticketType.findUniqueOrThrow({
      where: { id: ticketTypeId },
      select: { quantityHeld: true, quantitySold: true },
    }),
    db().holdItem.count({ where: { ticketTypeId } }),
    db().orderItem.count({ where: { ticketTypeId } }),
  ]);
  return { held: tt.quantityHeld, sold: tt.quantitySold, holdItems, orderItems };
}

for (const which of ["never connected", "revoked"] as const) {
  test(`checkout: a paid cart on a connected event (${which}) is refused before any seat is held`, async ({
    request,
  }) => {
    const fx = which === "revoked" ? revoked : none;
    const tag = which === "revoked" ? TAG_REVOKED : TAG_NONE;
    const tierId = tier(tag, "onsale", PAID.name);
    const before = await ledger(tierId);
    expect(before).toEqual({ held: 0, sold: 0, holdItems: 0, orderItems: 0 });

    const res = await request.post("/api/checkout/hold", {
      headers: fromIp(),
      data: {
        eventId: fx.eventIds.onsale,
        buyer: buyer(),
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      },
    });
    expect(res.status(), await res.text()).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.reason).toBe("GATEWAY_NOT_CONNECTED");

    // The ledger is the assertion. A refusal reported AFTER takeHold() would leave seats held for
    // ten minutes against an order nobody can pay — on a sold-out-adjacent tier, buyers turned
    // away by a cart that was never going to complete.
    expect(await ledger(tierId)).toEqual(before);
    expect(await db().order.count({ where: { eventId: fx.eventIds.onsale } })).toBe(0);
    expect(await db().hold.count({ where: { eventId: fx.eventIds.onsale } })).toBe(0);
  });
}

test("checkout: a ₹0 cart on the same unconnected event is not refused — there is nothing to collect", async ({
  request,
}) => {
  // The guard is gated on money to collect. Without this control, refusing every cart on the
  // event (paid or not) would pass the two tests above.
  const tierId = tier(TAG_NONE, "onsale", FREE.name);
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId: none.eventIds.onsale,
      buyer: buyer(),
      items: [{ ticketTypeId: tierId, quantity: 1 }],
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  expect(body.data.requiresPayment).toBe(false);
  expect(body.data.razorpay).toBeNull();
  expect((await ledger(tierId)).held).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Money card
// ─────────────────────────────────────────────────────────────────────────────

test("money card: a connected order shows no net, a gateway order in the same org does", async ({ page }) => {
  await openAs(page, live.ownerId, `/dashboard/orders/${connectedOrderId}`);
  await expect(page.getByText("Paid directly to your Razorpay account.", { exact: false })).toBeVisible();
  await expect(page.getByText("Your net", { exact: true })).toHaveCount(0);

  // The control: same org, same tier price, the gateway rail. If this failed too, the absence
  // above would be proving only that the card did not render.
  await page.goto(`/dashboard/orders/${gatewayOrderId}`);
  await expect(page.getByText("Your net", { exact: true })).toBeVisible();
  await expect(page.getByText("Paid directly to your Razorpay account.", { exact: false })).toHaveCount(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Disconnect
// ─────────────────────────────────────────────────────────────────────────────

test("disconnect: refused while a published, not-ended connected event is on sale", async ({ request }) => {
  // `live.eventIds.draft` was published on the connected rail above.
  const event = await db().event.findUniqueOrThrow({ where: { id: live.eventIds.draft } });
  expect(event.status).toBe("PUBLISHED");
  expect(event.endsAt.getTime()).toBeGreaterThan(Date.now());

  const res = await request.delete("/api/org/razorpay", { headers: identity(live.ownerId) });
  expect(res.status(), await res.text()).toBe(409);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.code).toBe("CONNECTED_EVENTS_LIVE");

  const row = await db().razorpayConnection.findUniqueOrThrow({ where: { orgId: live.orgId } });
  expect(row.revokedAt).toBeNull();
  expect(row.accessTokenEnc).not.toBeNull();
  expect(row.refreshTokenEnc).not.toBeNull();
});

test("disconnect: once that event has ended, the same request disconnects and keeps the row as history", async ({
  request,
}) => {
  // The control, and the "not ended" half of the predicate: a past event does not block it.
  const past = new Date(Date.now() - 86_400_000);
  await db().event.update({
    where: { id: live.eventIds.draft },
    data: { startsAt: new Date(past.getTime() - 3_600_000), endsAt: past },
  });

  const res = await request.delete("/api/org/razorpay", { headers: identity(live.ownerId) });
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).data).toEqual({ disconnected: true, wasConnected: true });

  const row = await db().razorpayConnection.findUniqueOrThrow({ where: { orgId: live.orgId } });
  expect(row.revokedAt).not.toBeNull();
  expect(row.accessTokenEnc).toBeNull();
  expect(row.refreshTokenEnc).toBeNull();
  expect(row.accountId).toBe(LIVE_ACCOUNT_ID);
});
