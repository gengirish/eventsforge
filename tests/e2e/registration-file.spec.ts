import { randomBytes } from "node:crypto";
import { expect, request as playwrightRequest, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";

/**
 * Registration `FILE` answers, over the transport.
 *
 * ── Why this spec exists ──────────────────────────────────────────────────────
 *
 * `scanner.spec.ts` is the precedent: a truncated-HMAC bug passed every unit test it had,
 * because the fixture used the same string on both sides while production compared a 24-char
 * manifest key against a 43-char QR digest — and refused every genuine ticket at a real door.
 *
 * The FILE feature has the same shape of risk. Its unit tests all mock `@vercel/blob`, and until
 * this file nothing crossed a page boundary. The interesting parts are precisely the seams:
 *
 *   - a deployment that *cannot* collect a file has to say so at checkout rather than render a
 *     picker whose submit can only fail;
 *   - `POST /api/checkout/upload` is public, anonymous and multipart — the only endpoint here
 *     that gets no CORS preflight — so its `Origin` refusal is the whole of that control;
 *   - `GET /api/orders/[id]/files/[fieldId]` is the authorization boundary on somebody's medical
 *     form or ID scan, and a role floor, a tenant scope and an id-walking refusal are only
 *     really proved over HTTP;
 *   - `FieldInput` holds a chosen file as `{ pending: File }`, a shape that must **never** be
 *     serialised — `JSON.stringify(new File(…))` is `{}`, and that shipped once. Only a real
 *     browser submit can prove the guard holds.
 *
 * ── The Blob-token decision, stated deliberately ──────────────────────────────
 *
 * **This spec runs with `BLOB_READ_WRITE_TOKEN` blanked, and does not fake one.**
 *
 * `playwright.config.ts` withholds the token from the dev server for the same reason it
 * withholds live Razorpay and AgentMail credentials, and the comment there is the argument:
 * there is no test-mode token for Blob, a live one writes real billed objects, and **nothing in
 * this codebase ever deletes a blob** — so an accidental upload from a CI run persists for ever.
 * `uploads.spec.ts` already took this position for the branding routes and says in as many words
 * "do not add a spec asserting a successful upload".
 *
 * A *fake* token is worse than none: `isBlobConfigured()` would read true, `put()` would attempt
 * a real call to Vercel's API and fail, and the route would answer `502 WRITE_FAILED`. A spec
 * that looks like it tests uploading while actually exercising an error path is exactly the
 * "green test that tested the mock" failure this file exists to avoid.
 *
 * So the honest surface is what is reachable without storage, and it is most of the feature:
 *
 *   1. **the unconfigured degradation itself** — a real, user-visible behaviour with a real
 *      regression risk (tests 1–2);
 *   2. **the upload route's gate ordering** — `Origin` is checked before configuration, and
 *      configuration before any database lookup (tests 3–5);
 *   3. **the download route's authorization** — the highest-value part of the file, because it
 *      is the boundary on an attendee's PII and none of it needs Blob (tests 6–12);
 *   4. **the `FILE` renderer and the client pipeline** — reachable in full, because the transfer
 *      claim page renders registration questions with **no** `hasUnavailableFileField()` gate
 *      (tests 13–15). Test 15 is the one place a network stub appears; it is scoped to the
 *      third-party storage call alone and its limits are spelled out at the test itself.
 *
 * Plus the two ends that bracket the flow: `/api/checkout/hold` refusing an answer that never
 * uploaded (test 16), and the dashboard rendering a stored answer as a link through the signed
 * route rather than as a raw blob URL (test 17).
 *
 * ── What is therefore NOT covered here, and where it would have to live ───────
 *
 *   - a successful `POST /api/checkout/upload` (magic-byte sniffing, re-encoding, the stored
 *     pathname). `tests/unit/blob.test.ts` and `tests/unit/registration-uploads.test.ts` cover
 *     the logic; the storage round trip needs a live token and is a manual check, exactly like
 *     the camera scan and the real UPI payment CLAUDE.md records.
 *   - the upload route's 5/min rate limit and its event/field gate. Both sit **behind** the
 *     configuration check, so with no token no request ever reaches them. That ordering is
 *     itself asserted (test 5), which is the most this environment can honestly say.
 */

const TAG = `regfile-${Date.now()}`;

/**
 * Its own rate-limit bucket, for the reason `checkout-ui.spec.ts` documents: every browser test
 * in the suite otherwise arrives from the same loopback address, and `/api/checkout/hold` allows
 * 6 per IP per minute. In production the platform header wins and this cannot be used to escape
 * the limit (src/lib/rate-limit.ts).
 */
const BUCKET_IP = "198.51.100.31";
test.use({ extraHTTPHeaders: { "x-forwarded-for": BUCKET_IP } });

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

let org: Awaited<ReturnType<typeof seedOrg>>;
let otherOrg: Awaited<ReturnType<typeof seedOrg>>;
let managerId: string;
let scannerId: string;

let fileEventId: string;
let fileEventSlug: string;
let plainEventSlug: string;
let tierId: string;

/** PER_ORDER, required — the "medical declaration" case the download route exists for. */
let orderFileFieldId: string;
/** PER_TICKET, required — travels with the attendee, and is re-asked on a transfer claim. */
let ticketFileFieldId: string;
/** Not a FILE field. The download route must never treat its value as a blob pathname. */
let textFieldId: string;

/**
 * A blob URL shaped exactly like one `uploadRegistrationFile()` produces.
 *
 * `registrationPathnameFromUrl()` requires https, a `*.blob.vercel-storage.com` host and the
 * `event/` prefix, so a lazier fixture would be refused for the wrong reason and a test could
 * pass without exercising what it names.
 */
function blobUrl(eventId: string, fieldId: string, ext = "pdf"): string {
  return `https://e2efixture.blob.vercel-storage.com/event/${eventId}/reg/${fieldId}.${ext}`;
}

/** Genuine PDF bytes — a header a magic-byte sniffer accepts, so nothing passes for the wrong
 *  reason should this ever be pointed at a configured deployment. */
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "utf8");

function pdfPart(name = "declaration.pdf") {
  return { name, mimeType: "application/pdf", buffer: PDF_BYTES };
}

/**
 * Compile every route this file touches, before a single assertion depends on one.
 *
 * `next dev` builds a route on its first hit, and on a cold Turbopack cache that is tens of
 * seconds — a property of the harness, not of the product. Unwarmed it surfaces as two different
 * lies, both of which cost real time while this file was being written:
 *
 *   - a page navigation that exceeds the test timeout, and
 *   - **`/api/orders/[id]/files/[fieldId]` answering `404` instead of `401`**, with Next's own
 *     HTML not-found page as the body — i.e. the route had not been produced yet, so no route
 *     matched. An authorization assertion that can be satisfied by "the route did not exist" is
 *     worth nothing, and this one is the boundary on an attendee's medical form.
 *
 * **Sequential, and each API route is warmed until it answers as a route.** One hit is not
 * enough and neither is `Promise.all`: the warm-up request is itself served the HTML not-found
 * while the entry is still being produced, so a spec that merely *fired* a warm-up request still
 * failed roughly one run in four. `apiIsRouted` is the discriminator — every handler here goes
 * through `withApiErrors`, so a real answer is `application/json` whatever its status, while a
 * route that has not been produced yet returns Next's `text/html` not-found page. A legitimate
 * JSON 404 is therefore "warm" and an HTML 404 is "not yet", which is exactly the distinction the
 * assertions downstream cannot make for themselves.
 *
 * Bogus ids and a throwaway client address throughout: this must compile routes and change
 * nothing. `/api/checkout/hold` is rate limited per IP, so warming it on the spec's own address
 * would silently spend a request the last test needs.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.30" },
  });

  /** Retry until the path answers with a JSON envelope — i.e. the route handler actually ran. */
  async function apiIsRouted(
    label: string,
    send: () => Promise<{ headers(): Record<string, string> }>
  ): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // Loud and specific. A silent give-up here would resurface as an authorization assertion
    // failing against a 404, which reads as a product bug and is not one.
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }

  try {
    // Pages: compile time only. A 404 from these is expected and says nothing.
    await ctx.get(`/e/${plainEventSlug}`).catch(() => null);
    await ctx.get("/transfer/warm-up-not-a-token").catch(() => null);
    await ctx.get("/dashboard/orders/warm-up-not-an-order").catch(() => null);

    await apiIsRouted("GET /api/orders/[id]/files/[fieldId]", () =>
      ctx.get("/api/orders/warm-up/files/warm-up", { maxRedirects: 0 })
    );
    await apiIsRouted("POST /api/checkout/upload", () =>
      ctx.post("/api/checkout/upload", {
        multipart: { file: pdfPart(), eventId: "warm-up", fieldId: "warm-up" },
      })
    );
    await apiIsRouted("POST /api/checkout/hold", () =>
      ctx.post("/api/checkout/hold", { data: {} })
    );
    await apiIsRouted("POST /api/transfers/claim", () =>
      ctx.post("/api/transfers/claim", { data: {} })
    );
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async () => {
  // The hook runs even when every test in the file is skipped, and constructing a PrismaClient
  // without DATABASE_URL throws. Same guard as api-guards.spec.ts.
  if (!hasDatabase) return;

  org = await seedOrg({
    tag: TAG,
    orgName: `Registration File Org ${TAG}`,
    events: [
      {
        slug: "file",
        title: `Attachment Event ${TAG}`,
        tiers: [{ name: "Entry", pricePaise: 0, quantityTotal: 50 }],
      },
      {
        slug: "plain",
        title: `Ordinary Event ${TAG}`,
        tiers: [{ name: "Entry", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });

  managerId = await seedAdmin({ tag: TAG, orgId: org.orgId, role: "MANAGER" });
  scannerId = await seedAdmin({ tag: TAG, orgId: org.orgId, role: "SCANNER" });

  fileEventId = org.eventIds.file;
  fileEventSlug = `${TAG}-file`;
  plainEventSlug = `${TAG}-plain`;
  tierId = (
    await db().ticketType.findFirstOrThrow({
      where: { eventId: fileEventId },
      select: { id: true },
    })
  ).id;

  orderFileFieldId = (
    await db().registrationField.create({
      data: {
        eventId: fileEventId,
        label: "Medical declaration",
        type: "FILE",
        scope: "PER_ORDER",
        required: true,
        sortOrder: 0,
      },
      select: { id: true },
    })
  ).id;

  ticketFileFieldId = (
    await db().registrationField.create({
      data: {
        eventId: fileEventId,
        label: "Photo ID",
        type: "FILE",
        scope: "PER_TICKET",
        required: true,
        sortOrder: 1,
      },
      select: { id: true },
    })
  ).id;

  textFieldId = (
    await db().registrationField.create({
      data: {
        eventId: fileEventId,
        label: "T-shirt size",
        type: "TEXT",
        scope: "PER_ORDER",
        required: false,
        sortOrder: 2,
      },
      select: { id: true },
    })
  ).id;

  // The control event asks an ordinary question, so "checkout is refused" can be shown to be
  // scoped to the FILE field rather than to every form on an unconfigured deployment.
  await db().registrationField.create({
    data: {
      eventId: org.eventIds.plain,
      label: "Company",
      type: "TEXT",
      scope: "PER_ORDER",
      required: false,
      sortOrder: 0,
    },
  });

  // A second tenant, for the cross-org refusal. Its own tag, so `purge` removes it too.
  otherOrg = await seedOrg({
    tag: `${TAG}-other`,
    orgName: `Other Org ${TAG}`,
    events: [
      {
        slug: "file",
        title: `Other Event ${TAG}`,
        tiers: [{ name: "Entry", pricePaise: 0, quantityTotal: 5 }],
      },
    ],
  });
});

test.afterAll(async () => {
  if (hasDatabase) {
    // The ORGANIZATION, never just the orders: `Hold.orderId` is ON DELETE SET NULL, so an
    // order-only cleanup leaves a CONSUMED orphan hold propping up `quantitySold` on a tier
    // whose order no longer exists — a permanently oversold event.
    await purge(TAG);
    await purge(`${TAG}-other`);
  }
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. The unconfigured degradation, at checkout
// ─────────────────────────────────────────────────────────────────────────────

test("an event that asks for a file refuses checkout with a reason, instead of a picker whose submit can only fail", async ({
  page,
}) => {
  // A browser test on a dev server: generous, like checkout-ui.spec.ts's own page tests.
  test.setTimeout(120_000);

  await page.goto(`/e/${fileEventSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  // The buyer is told what is wrong and what to do about it — not shown a form, and not shown a
  // generic error after filling one in.
  await expect(page.getByText("Online checkout is unavailable")).toBeVisible();
  await expect(page.getByText(/file uploads are not\s+enabled/i)).toBeVisible();
  await expect(page.getByText(/Contact the organizer/i)).toBeVisible();

  // The form is not merely hidden behind the notice: there is no file input and no pay button
  // anywhere on the page, so nothing can be submitted by keyboard or by script either.
  await expect(page.getByRole("form", { name: "Checkout" })).toBeHidden();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: /confirm and pay/i })).toHaveCount(0);

  // And no seat was touched on the way to that message.
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: tierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier.quantityHeld).toBe(0);
  expect(tier.quantitySold).toBe(0);
});

test("the refusal is scoped to the file question — an ordinary form on the same deployment still opens", async ({
  page,
}) => {
  // Without this, a regression that refused *every* registration form on a deployment with no
  // Blob token would sail through the test above.
  test.setTimeout(120_000);

  await page.goto(`/e/${plainEventSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();
  await expect(form.getByLabel("Company", { exact: false })).toBeVisible();
  await expect(page.getByText("Online checkout is unavailable")).toBeHidden();
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. POST /api/checkout/upload — the gates that fire before any storage call
// ─────────────────────────────────────────────────────────────────────────────

test("a cross-origin form POST is refused before it can learn anything about this deployment", async ({
  request,
}) => {
  // Multipart is a *simple* content type: a plain HTML form on any site can post here with no
  // preflight, and this route has no cookie behind it to fall back on. `Origin` is the whole
  // control, and it must be checked first — a 503 here would tell an attacker's page whether
  // uploads are live before refusing it.
  const res = await request.post("/api/checkout/upload", {
    headers: { origin: "https://attacker.example.test" },
    multipart: { file: pdfPart(), eventId: fileEventId, fieldId: orderFileFieldId },
  });

  expect(res.status()).toBe(403);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.error).toMatch(/cross-origin/i);
  expect(body.error).not.toMatch(/not configured/i);
});

test("a same-origin upload on a deployment with no storage token is refused with a sentence an attendee can act on", async ({
  request,
  baseURL,
}) => {
  // Counted before and after rather than asserted to be zero: the fixtures below deliberately
  // seed answers on this field, so an absolute count would be about the fixture rather than about
  // the request. The property is that the refused upload changed nothing.
  const before = await db().registrationAnswer.count({ where: { fieldId: orderFileFieldId } });

  // Sending the *correct* origin is the positive half of the control above: a future edit that
  // refused everything would pass the cross-origin test and fail here.
  const res = await request.post("/api/checkout/upload", {
    headers: { origin: baseURL! },
    multipart: { file: pdfPart(), eventId: fileEventId, fieldId: orderFileFieldId },
  });

  expect(res.status()).toBe(503);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.error).toContain("not configured");

  // A refusal must not leave a half-answer behind.
  expect(await db().registrationAnswer.count({ where: { fieldId: orderFileFieldId } })).toBe(
    before
  );
});

test("with no storage configured the route answers before it looks anything up, so it cannot be walked for events", async ({
  request,
}) => {
  // The event/field gate lives *behind* the configuration check. That ordering is what stops an
  // anonymous caller using an unconfigured deployment as an oracle for which ids exist, and it
  // is the only thing about the gate this environment can honestly assert.
  const real = await request.post("/api/checkout/upload", {
    multipart: { file: pdfPart(), eventId: fileEventId, fieldId: orderFileFieldId },
  });
  const bogus = await request.post("/api/checkout/upload", {
    multipart: { file: pdfPart(), eventId: "no-such-event", fieldId: "no-such-field" },
  });

  expect(real.status()).toBe(503);
  expect(bogus.status()).toBe(real.status());
  expect(await bogus.text()).toBe(await real.text());
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. GET /api/orders/[id]/files/[fieldId] — the boundary on somebody's PII
// ─────────────────────────────────────────────────────────────────────────────

type SeededOrder = { orderId: string; ticketId: string; reference: string };

/**
 * A PAID order carrying one ticket, a form snapshot naming all three fields, and answers on both
 * scopes. Written through Prisma: the precondition here is "an attachment exists", and pushing it
 * through a checkout this deployment deliberately refuses is not possible.
 */
async function seedAnsweredOrder(suffix: string): Promise<SeededOrder> {
  const reference = `${TAG}-${suffix}`.toUpperCase().slice(0, 40);

  const snapshotField = (
    id: string,
    label: string,
    type: "FILE" | "TEXT",
    scope: "PER_ORDER" | "PER_TICKET",
    sortOrder: number
  ) => ({
    id,
    label,
    helpText: null,
    type,
    scope,
    required: type === "FILE",
    sortOrder,
    options: [],
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
  });

  const order = await db().order.create({
    data: {
      orgId: org.orgId,
      eventId: fileEventId,
      reference,
      status: "PAID",
      buyerName: "Fixture Buyer",
      buyerEmail: `buyer-${suffix}@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
      paidAt: new Date(),
      // The dashboard renders answers through the snapshot, never the live field list — so a
      // fixture with no snapshot would render nothing and the card assertions would be vacuous.
      formSnapshot: {
        version: 1,
        capturedAt: new Date().toISOString(),
        ticketTypeIds: [],
        fields: [
          snapshotField(orderFileFieldId, "Medical declaration", "FILE", "PER_ORDER", 0),
          snapshotField(ticketFileFieldId, "Photo ID", "FILE", "PER_TICKET", 1),
          snapshotField(textFieldId, "T-shirt size", "TEXT", "PER_ORDER", 2),
        ],
      },
    },
    select: { id: true },
  });

  const ticket = await db().ticket.create({
    data: {
      orgId: org.orgId,
      eventId: fileEventId,
      orderId: order.id,
      ticketTypeId: tierId,
      token: randomBytes(32).toString("base64url"),
      code: `${reference}-01`,
      attendeeName: "Fixture Attendee",
      attendeeEmail: `attendee-${suffix}@${TAG}.test`,
      status: "ISSUED",
    },
    select: { id: true },
  });

  await db().registrationAnswer.createMany({
    data: [
      {
        fieldId: orderFileFieldId,
        orderId: order.id,
        value: blobUrl(fileEventId, orderFileFieldId),
        valueJson: { name: "declaration.pdf", sizeBytes: 20_480, contentType: "application/pdf" },
      },
      {
        fieldId: ticketFileFieldId,
        ticketId: ticket.id,
        value: blobUrl(fileEventId, ticketFileFieldId, "jpg"),
        valueJson: { name: "photo-id.jpg", sizeBytes: 51_200, contentType: "image/jpeg" },
      },
      { fieldId: textFieldId, orderId: order.id, value: "L" },
    ],
  });

  return { orderId: order.id, ticketId: ticket.id, reference };
}

function fileUrl(orderId: string, fieldId: string, ticketId?: string): string {
  const base = `/api/orders/${orderId}/files/${fieldId}`;
  return ticketId ? `${base}?ticketId=${encodeURIComponent(ticketId)}` : base;
}

let answered: SeededOrder;
let foreign: { orderId: string; ticketId: string };

test.beforeAll(async ({}, testInfo) => {
  if (!hasDatabase) return;
  testInfo.setTimeout(300_000);
  await warmRoutes(String(testInfo.project.use.baseURL));

  answered = await seedAnsweredOrder("ans");

  // A whole order in the other tenant, plus a ticket that belongs neither to the caller's org nor
  // to the order under test — the two different id-walks the route has to refuse.
  const otherEventId = otherOrg.eventIds.file;
  const otherTier = await db().ticketType.findFirstOrThrow({
    where: { eventId: otherEventId },
    select: { id: true },
  });
  const otherOrder = await db().order.create({
    data: {
      orgId: otherOrg.orgId,
      eventId: otherEventId,
      reference: `${TAG}-OTHER`.toUpperCase().slice(0, 40),
      status: "PAID",
      buyerName: "Other Buyer",
      buyerEmail: `other@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
      paidAt: new Date(),
    },
    select: { id: true },
  });
  const otherTicket = await db().ticket.create({
    data: {
      orgId: otherOrg.orgId,
      eventId: otherEventId,
      orderId: otherOrder.id,
      ticketTypeId: otherTier.id,
      token: randomBytes(32).toString("base64url"),
      code: `${TAG}-OTHER-01`.toUpperCase(),
      attendeeName: "Other Attendee",
      status: "ISSUED",
    },
    select: { id: true },
  });
  foreign = { orderId: otherOrder.id, ticketId: otherTicket.id };
});

test("an anonymous request for an attachment is refused, and no signed URL is minted", async ({
  request,
}) => {
  const res = await request.get(fileUrl(answered.orderId, orderFileFieldId), { maxRedirects: 0 });

  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ success: false, error: "Sign in to continue" });
  // The redirect *is* the credential. Its absence is the assertion, not the status code alone.
  expect(res.headers()["location"]).toBeUndefined();
});

test("a SCANNER is below the floor — the door role cannot read an attendee's medical form", async ({
  request,
}) => {
  // `requireRole` is ranked, so this is the only role that can prove a MANAGER floor exists at
  // all: an OWNER passing says nothing, because OWNER passes everything.
  const res = await request.get(fileUrl(answered.orderId, orderFileFieldId), {
    headers: identity(scannerId),
    maxRedirects: 0,
  });

  expect(res.status()).toBe(403);
  expect(res.headers()["location"]).toBeUndefined();
});

test("a MANAGER is at the floor and gets as far as signing, where only the missing token stops them", async ({
  request,
}) => {
  const res = await request.get(fileUrl(answered.orderId, orderFileFieldId), {
    headers: identity(managerId),
    maxRedirects: 0,
  });

  // 503, not 403 and not 404: authorization passed, the answer was found, and the *signing*
  // failed. That distinction is what makes this an assertion about the floor rather than about
  // the missing token — same shape as `uploads.spec.ts`'s banner test.
  expect(res.status()).toBe(503);
  expect((await res.json()).error).toMatch(/could not open this file/i);

  // Every response carries this, success or failure — the `Location` this route mints is a
  // short-lived bearer credential for someone else's PII and nothing may cache it.
  expect(res.headers()["cache-control"]).toBe("no-store, private");

  // The raw blob URL must never travel in a body. It is the stored value, and printing it into
  // an error would put a permanent object URL where a one-click credential should be.
  expect(await res.text()).not.toContain("blob.vercel-storage.com");
});

test("a per-ticket attachment is reached with ?ticketId=, and the same field without it is not found", async ({
  request,
}) => {
  // `RegistrationAnswer` carries @@unique([fieldId, ticketId]) *and* @@unique([fieldId, orderId]).
  // The query param picks the scope; without it, a PER_TICKET field has no per-order row and must
  // say so rather than silently falling back to another answer.
  const perTicket = await request.get(
    fileUrl(answered.orderId, ticketFileFieldId, answered.ticketId),
    { headers: identity(managerId), maxRedirects: 0 }
  );
  expect(perTicket.status()).toBe(503);
  expect(perTicket.headers()["cache-control"]).toBe("no-store, private");

  const withoutScope = await request.get(fileUrl(answered.orderId, ticketFileFieldId), {
    headers: identity(managerId),
    maxRedirects: 0,
  });
  expect(withoutScope.status()).toBe(404);
  expect((await withoutScope.json()).error).toMatch(/attachment was not found/i);
});

test("an order in another organization is a 404, not a 403 — the route refuses to be an id oracle", async ({
  request,
}) => {
  const res = await request.get(fileUrl(foreign.orderId, orderFileFieldId), {
    headers: identity(org.clerkUserId),
    maxRedirects: 0,
  });

  // 404 and not 403: distinguishing "not yours" from "does not exist" tells a caller walking ids
  // which orders are real in other tenants.
  expect(res.status()).toBe(404);
  expect(res.headers()["location"]).toBeUndefined();

  const missing = await request.get(fileUrl("no-such-order", orderFileFieldId), {
    headers: identity(org.clerkUserId),
    maxRedirects: 0,
  });
  expect(missing.status()).toBe(404);
  // Identical answers, which is the whole point of the assertion above.
  expect(await missing.text()).toBe(await res.text());
});

test("a ticketId from another order cannot be walked onto an order the caller can already see", async ({
  request,
}) => {
  // The dangerous case: a MANAGER legitimately holds `answered.orderId`. Without scoping the
  // ticket by `orderId`, they could pair it with any ticket id in the world and read that
  // attendee's attachment.
  const res = await request.get(fileUrl(answered.orderId, ticketFileFieldId, foreign.ticketId), {
    headers: identity(managerId),
    maxRedirects: 0,
  });

  expect(res.status()).toBe(404);
  expect(res.headers()["location"]).toBeUndefined();
  expect(await res.text()).not.toContain("blob.vercel-storage.com");
});

test("a field that is not a FILE field is never treated as a blob pathname", async ({
  request,
}) => {
  // "L" is a t-shirt size. Signing it as a store pathname is nonsense at best, and at worst is
  // organizer-influenced text reaching a token-minting call.
  const res = await request.get(fileUrl(answered.orderId, textFieldId), {
    headers: identity(managerId),
    maxRedirects: 0,
  });

  expect(res.status()).toBe(404);
  expect(res.headers()["cache-control"]).toBe("no-store, private");
});

test("a FILE field nobody answered is a not-found, distinct from an answer that cannot be signed", async ({
  request,
}) => {
  // The two must not collapse. "Nobody uploaded anything" is the organizer's problem to chase
  // with the attendee; "we cannot sign it right now" is ours, and is retryable.
  const empty = await seedAnsweredOrder("noans");
  await db().registrationAnswer.deleteMany({ where: { orderId: empty.orderId } });

  const res = await request.get(fileUrl(empty.orderId, orderFileFieldId), {
    headers: identity(managerId),
    maxRedirects: 0,
  });

  expect(res.status()).toBe(404);
  expect((await res.json()).error).toMatch(/attachment was not found/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. The FILE renderer and the client pipeline, in a real browser
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A PENDING offer on a fresh ticket, so the claim page can be opened directly.
 *
 * The claim page is the one surface that renders a `FILE` question on this deployment: it asks
 * the per-ticket questions again (an emergency contact or an ID belonging to somebody who is not
 * coming is dangerous, not merely wrong) and it has **no** `hasUnavailableFileField()` gate.
 *
 * The offer is written rather than raised through `/t/<token>`: `transfer.spec.ts` owns the
 * offer-raising hop, and duplicating it here would make a FILE assertion fail whenever an
 * unrelated transfer input was renamed.
 */
async function seedOffer(suffix: string): Promise<{ claimToken: string; ticketId: string }> {
  const seeded = await seedAnsweredOrder(suffix);
  const claimToken = randomBytes(32).toString("base64url");

  await db().ticketTransfer.create({
    data: {
      orgId: org.orgId,
      eventId: fileEventId,
      ticketId: seeded.ticketId,
      claimToken,
      status: "PENDING",
      toEmail: `incoming-${suffix}@${TAG}.test`,
      fromName: "Fixture Attendee",
      fromEmail: `attendee-${suffix}@${TAG}.test`,
      expiresAt: new Date(Date.now() + 3 * 86_400_000),
    },
  });

  return { claimToken, ticketId: seeded.ticketId };
}

test("a FILE question renders a real file picker, not a text box that would store a filename", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const offer = await seedOffer("render");
  await page.goto(`/transfer/${offer.claimToken}`);

  const picker = page.getByLabel("Photo ID", { exact: false });
  await expect(picker).toBeVisible();

  // The bug this guards against is silent: a `type="text"` input under the right label collects
  // a *filename*, the form submits, and the organizer gets a string where an ID scan should be.
  await expect(picker).toHaveAttribute("type", "file");

  // The extension allowlist reaches the OS picker. `accept` on MIME types filters unreliably,
  // and this list is the same one `isAllowedFileName()` enforces — a mismatch is an attendee who
  // cannot see their own file in the dialog.
  const accept = await picker.getAttribute("accept");
  expect(accept).toContain(".pdf");
  expect(accept).toContain(".jpg");
});

test("a file that cannot be uploaded stops the claim — nothing is posted, and the ticket stays with its holder", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const offer = await seedOffer("blocked");

  // Every POST the page makes, so the assertion can be about what did *not* happen.
  const posted: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posted.push(new URL(r.url()).pathname);
  });

  await page.goto(`/transfer/${offer.claimToken}`);
  await page.getByLabel("Your full name").fill("Incoming Holder");
  await page.getByLabel("Photo ID", { exact: false }).setInputFiles({
    name: "photo-id.pdf",
    mimeType: "application/pdf",
    buffer: PDF_BYTES,
  });
  await page.getByRole("button", { name: "Claim this ticket" }).click();

  // The refusal is the upload route's own sentence, surfaced where the person can read it —
  // beside the form they just submitted, not in a console. Scoped to the form because Next's
  // own route announcer is also `role="alert"` and would otherwise match.
  const alert = page.locator("form").getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText(/not configured/i);

  // **The guard that matters.** `FieldInput` holds a chosen file as `{ pending: File }`, and
  // `JSON.stringify(new File(…))` is `{}` — a `File` has no own enumerable properties. That
  // shipped once: an empty object reached the server and failed `FIELD_VALIDATORS.FILE`'s URL
  // check with a message pointing at the field rather than at the real cause. So when the upload
  // cannot be resolved, the claim request must not be made at all.
  expect(posted).toContain("/api/checkout/upload");
  expect(posted).not.toContain("/api/transfers/claim");

  // And the ticket did not move: the offer is still open and the original holder can still walk
  // in. A half-finished claim that voids the outgoing holder's link strands a paid seat.
  const ticket = await db().ticket.findUniqueOrThrow({
    where: { id: offer.ticketId },
    select: { attendeeName: true },
  });
  expect(ticket.attendeeName).toBe("Fixture Attendee");
  const transfer = await db().ticketTransfer.findUniqueOrThrow({
    where: { claimToken: offer.claimToken },
    select: { status: true },
  });
  expect(transfer.status).toBe("PENDING");
});

test("a resolved file answer survives the submit and lands against the new holder's ticket", async ({
  page,
}) => {
  /**
   * **The one stub in this file, and what it does and does not prove.**
   *
   * `page.route` intercepts `POST /api/checkout/upload` and returns the `FileAnswer` a configured
   * deployment would. Nothing else is faked: the browser really builds and serialises the answer
   * map, `POST /api/transfers/claim` really runs, `parseAnswers()` really validates the
   * `FileAnswer` against `FIELD_VALIDATORS.FILE`, and the `RegistrationAnswer` row is really
   * written to Postgres and read back here.
   *
   * So this proves the **client→server wire format** — the half that shipped broken — and says
   * nothing about magic-byte sniffing, re-encoding or the stored pathname. Those need a live
   * token; see the header. It is deliberately not named "uploads a file".
   */
  test.setTimeout(120_000);

  const offer = await seedOffer("claimed");
  const uploadedUrl = blobUrl(fileEventId, ticketFileFieldId, "pdf");

  await page.route("**/api/checkout/upload", async (route) => {
    // Assert on what the client actually sent, so the stub cannot paper over a broken request.
    // The parts must name this event and this field, because the real gate resolves the field
    // against the event id in the body — a client that omitted either would 404 in production
    // while this test stayed green.
    const raw = route.request().postDataBuffer()?.toString("latin1") ?? "";
    expect(raw).toContain(fileEventId);
    expect(raw).toContain(ticketFileFieldId);
    expect(raw).toContain("%PDF-1.4");

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        data: {
          url: uploadedUrl,
          name: "photo-id.pdf",
          sizeBytes: PDF_BYTES.byteLength,
          contentType: "application/pdf",
        },
      }),
    });
  });

  await page.goto(`/transfer/${offer.claimToken}`);
  await page.getByLabel("Your full name").fill("Bhavna Rao");
  await page.getByLabel("Photo ID", { exact: false }).setInputFiles({
    name: "photo-id.pdf",
    mimeType: "application/pdf",
    buffer: PDF_BYTES,
  });
  await page.getByRole("button", { name: "Claim this ticket" }).click();

  // The claim completes and the browser lands on the new holder's wallet page.
  await page.waitForURL(/\/t\//, { timeout: 30_000 });
  await expect(page.getByText("Bhavna Rao").first()).toBeVisible();

  // The answer reached Postgres in the shape the download route expects: the URL in `value` and
  // the metadata in `valueJson`. An `{}` on the wire would have failed validation long before.
  const answer = await db().registrationAnswer.findFirstOrThrow({
    where: { ticketId: offer.ticketId, fieldId: ticketFileFieldId },
    select: { value: true, valueJson: true },
  });
  expect(answer.value).toBe(uploadedUrl);
  expect(answer.valueJson).toMatchObject({
    name: "photo-id.pdf",
    sizeBytes: PDF_BYTES.byteLength,
    contentType: "application/pdf",
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. The two ends: what the hold route refuses, and what the dashboard renders
// ─────────────────────────────────────────────────────────────────────────────

test("an attachment that never uploaded never becomes an order", async ({ request }) => {
  const buyerEmail = `hold-${TAG}@fixture.test`;
  const cart = (answers: Record<string, unknown>) => ({
    eventId: fileEventId,
    ticketTypeId: tierId,
    quantity: 1,
    buyerName: "Would Be Buyer",
    buyerEmail,
    answers,
    tickets: [{ attendeeName: "Would Be Attendee", answers: {} }],
  });

  // 1. The required FILE question left blank.
  const blank = await request.post("/api/checkout/hold", { data: cart({}) });
  expect(blank.ok()).toBe(false);

  // 2. The exact wire-format hazard, hand-rolled: `JSON.stringify(new File(…))` is `{}`, so this
  //    is byte-for-byte what a pending file would have sent before `resolvePendingFiles()`
  //    existed. It must be refused, never stored as an answer.
  const empty = await request.post("/api/checkout/hold", {
    data: cart({ [orderFileFieldId]: {} }),
  });
  expect(empty.ok()).toBe(false);

  // The behaviour that matters is the same in both cases and does not depend on which layer
  // refuses: no order, no held seat, no answer row.
  expect(await db().order.count({ where: { buyerEmail } })).toBe(0);
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: tierId },
    select: { quantityHeld: true },
  });
  expect(tier.quantityHeld).toBe(0);
});

test("the order page links an attachment through the signed route and never prints the blob URL", async ({
  page,
}) => {
  test.setTimeout(120_000);

  await page.setExtraHTTPHeaders({ ...identity(managerId), "x-forwarded-for": BUCKET_IP });
  await page.goto(`/dashboard/orders/${answered.orderId}`);

  // `getByText`, not `getByRole("heading")`: every card on this page titles itself with
  // `CardTitle`, which renders a `<div>` — so a role-based locator here asserts a fact about
  // shadcn's markup rather than about the card being on the page.
  await expect(page.getByText("Registration answers")).toBeVisible();

  // The order-level attachment: a link the organizer can click, named with the attendee's own
  // filename rather than an opaque id.
  const orderLink = page.getByRole("link", { name: /declaration\.pdf/ });
  await expect(orderLink).toBeVisible();
  await expect(orderLink).toHaveAttribute(
    "href",
    `/api/orders/${answered.orderId}/files/${orderFileFieldId}`
  );

  // The per-ticket attachment carries the scope in the query string, so the route reads the
  // ticket's answer and not the order's.
  const ticketLink = page.getByRole("link", { name: /photo-id\.jpg/ });
  await expect(ticketLink).toBeVisible();
  await expect(ticketLink).toHaveAttribute(
    "href",
    `/api/orders/${answered.orderId}/files/${ticketFileFieldId}?ticketId=${answered.ticketId}`
  );

  /**
   * **The rule this test exists for.** The stored value is a private object URL, and the card's
   * own comment forbids rendering it: printing it would put a credential-shaped string into a
   * page every manager opens, whether or not anyone downloads the file — the same argument that
   * keeps `Ticket.token` out of `OrderTicketRow`.
   *
   * Asserted over **every anchor and the visible text**, not over `page.content()`. That was the
   * first shape of this assertion and it fails against `next dev` for a reason worth recording,
   * because the next person will reach for it too: the dev server's RSC flight payload carries
   * React's server-component *debug* records — `"props": {…}` next to
   * `.next/dev/server/chunks/…js` source locations — so the whole `RenderedAnswer`, `url`
   * included, is in the HTML of any dev render. Those records are a development artifact and are
   * not emitted by a production build, so a `page.content()` assertion here would not be testing
   * the product. What *is* the product, in both modes, is that nothing links to or displays the
   * stored URL.
   */
  const hrefs = await page
    .locator("a[href]")
    .evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
  expect(hrefs.filter((h) => h.includes("blob.vercel-storage.com"))).toEqual([]);
  expect(await page.locator("body").innerText()).not.toContain("blob.vercel-storage.com");

  // Non-file answers on the same card are unaffected — the FILE branch must not swallow them.
  await expect(page.getByText("T-shirt size")).toBeVisible();
});
