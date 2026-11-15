import { expect, request as playwrightRequest, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The registration form builder — `field-editor.tsx` and `/api/events/[id]/fields`.
 *
 * `tests/unit/registration-forms.test.ts` covers `describeFieldEditConflict()` thoroughly as a
 * pure function. What it cannot cover is the thing that actually matters to an organizer:
 * **that its message survives to them intact.** The `OPTION_IN_USE` refusal names the option
 * attendees have already chosen, and that string is the entire value of the response — a route
 * that mapped it to a generic 409, or a component that replaced it with "Could not save", would
 * leave every one of those unit tests green while making the feature useless.
 *
 * That is an API-boundary fact and a UI fact, so both are asserted here.
 *
 * The three locked edits each protect stored data in a way that is **silent** when it goes
 * wrong: retyping a field leaves the rows in place and unreadable, moving its scope strands them
 * on the wrong parent, and removing a chosen option drops those answers out of every count.
 * Nothing looks broken until somebody opens an export, which is why the guards exist at all and
 * why they are worth a spec.
 */

const TAG = `fieldb-${Date.now()}`;

let eventId: string;
let orgId: string;
let generalTierId: string;
let vipTierId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");
test.use({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });

/** See `attendees.spec.ts` — an uncompiled route answers an HTML 404 and satisfies a status
 *  assertion without the handler ever running. JSON is proof `withApiErrors()` ran. */
async function warmRoutes(baseURL: string, id: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.45" },
  });
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await ctx.get(`/api/events/${id}/fields`).catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("[warm-up] /api/events/[id]/fields never answered as a route");
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async () => {
  if (!hasDatabase) return;
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Builder Org ${TAG}`,
    events: [
      {
        slug: "builder",
        title: `Builder Event ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [
          { name: "General", pricePaise: 0, quantityTotal: 100, sortOrder: 0 },
          { name: "VIP", pricePaise: 500_00, quantityTotal: 20, sortOrder: 1 },
        ],
      },
    ],
  });
  orgId = seeded.orgId;
  eventId = seeded.eventIds.builder;

  const tiers = await db().ticketType.findMany({
    where: { eventId },
    orderBy: { sortOrder: "asc" },
    select: { id: true },
  });
  generalTierId = tiers[0]!.id;
  vipTierId = tiers[1]!.id;
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/** A field with one answer against it — the precondition for every locked edit below. */
async function seedAnsweredField(opts: {
  label: string;
  type: "SELECT" | "TEXT";
  options?: string[];
  chosen: string;
}): Promise<string> {
  const prisma = db();
  const field = await prisma.registrationField.create({
    data: {
      eventId,
      label: opts.label,
      type: opts.type,
      scope: "PER_TICKET",
      sortOrder: 0,
      options: opts.options ?? [],
    },
    select: { id: true },
  });

  const order = await prisma.order.create({
    data: {
      orgId,
      eventId,
      reference: `${TAG}-${opts.label}`.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 40),
      status: "PAID",
      buyerName: "Fixture Buyer",
      buyerEmail: `buyer@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
      paidAt: new Date(),
    },
    select: { id: true },
  });

  const ticket = await prisma.ticket.create({
    data: {
      orgId,
      eventId,
      orderId: order.id,
      ticketTypeId: generalTierId,
      token: `${TAG}-${opts.label}-token`.slice(0, 60),
      code: `${TAG}-${opts.label}-01`.toUpperCase().slice(0, 60),
      attendeeName: "Fixture Attendee",
      status: "ISSUED",
    },
    select: { id: true },
  });

  await prisma.registrationAnswer.create({
    data: { fieldId: field.id, ticketId: ticket.id, value: opts.chosen },
  });

  return field.id;
}

test.describe("creating a question", () => {
  test("adds a field the checkout engine can render", async ({ request, baseURL }) => {
    await warmRoutes(baseURL!, eventId);

    const res = await request.post(`/api/events/${eventId}/fields`, {
      data: {
        label: "Blood group",
        type: "SELECT",
        scope: "PER_TICKET",
        required: true,
        options: ["A+", "O-"],
        ticketTypeIds: [],
      },
    });
    expect(res.status()).toBe(201);

    // POST answers with the created field itself; only `reorder` answers with a list.
    const created = (await res.json()).data;
    expect(created.label).toBe("Blood group");
    expect(created.options).toEqual(["A+", "O-"]);
    // The response is `FormFieldDef[]` — the same type `buildFieldSchema()` consumes, which is
    // what makes "client and server cannot disagree" a property of the wire format.
    expect(created.scope).toBe("PER_TICKET");
  });

  test("refuses a choice field with no options", async ({ request }) => {
    // A required choice field with nothing to choose deadlocks checkout with an error nobody
    // can act on.
    const res = await request.post(`/api/events/${eventId}/fields`, {
      data: { label: "Empty choice", type: "SELECT", scope: "PER_TICKET", options: [] },
    });
    expect(res.status()).toBe(400);
  });

  test("refuses a tier from another event", async ({ request }) => {
    const other = await seedOrg({
      tag: `${TAG}-x`,
      orgName: `Other Org ${TAG}`,
      events: [
        {
          slug: "other",
          title: `Other ${TAG}`,
          paymentMode: "GATEWAY",
          tiers: [{ name: "Theirs", pricePaise: 0, quantityTotal: 10 }],
        },
      ],
    });
    const foreignTier = await db().ticketType.findFirstOrThrow({
      where: { eventId: other.eventIds.other },
      select: { id: true },
    });

    const res = await request.post(`/api/events/${eventId}/fields`, {
      data: {
        label: "Scoped wrong",
        type: "TEXT",
        scope: "PER_TICKET",
        ticketTypeIds: [foreignTier.id],
      },
    });
    // Without this check a field could be scoped to another organization's tier, which is a
    // cross-tenant reference in a column nothing else validates.
    expect(res.status()).toBe(400);
    await purge(`${TAG}-x`);
  });
});

test.describe("edits that are locked once answers exist", () => {
  test("refuses a type change, and says why", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "RetypeMe",
      type: "TEXT",
      chosen: "some text",
    });

    const res = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, type: "NUMBER" },
    });
    expect(res.status()).toBe(409);

    const body = await res.json();
    // The message has to carry the count and the way out. "Conflict" is not an instruction.
    expect(body.error).toContain("1 answer");
    expect(body.error).toContain("Archive it");

    // And nothing moved.
    const after = await db().registrationField.findUniqueOrThrow({
      where: { id: fieldId },
      select: { type: true },
    });
    expect(after.type).toBe("TEXT");
  });

  test("refuses a scope change", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "RescopeMe",
      type: "TEXT",
      chosen: "some text",
    });

    const res = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, scope: "PER_ORDER" },
    });
    expect(res.status()).toBe(409);

    // Flipping the scope does not move the answer rows; it strands them on a parent the new
    // scope's render path never looks at.
    const after = await db().registrationField.findUniqueOrThrow({
      where: { id: fieldId },
      select: { scope: true },
    });
    expect(after.scope).toBe("PER_TICKET");
  });

  test("refuses removing an option somebody chose, and names it", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "SizeInUse",
      type: "SELECT",
      options: ["S", "M", "L"],
      chosen: "M",
    });

    const res = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, options: ["S", "L"] },
    });
    expect(res.status()).toBe(409);

    const body = await res.json();
    /*
     * **The assertion this whole file is for.** The organizer has to be told *which* option is
     * in use — with three sizes that is guessable, with twenty race categories it is not. A
     * generic 409 leaves them removing options one at a time to find out.
     */
    expect(body.error).toContain('"M"');

    const after = await db().registrationField.findUniqueOrThrow({
      where: { id: fieldId },
      select: { options: true },
    });
    expect(after.options).toEqual(["S", "M", "L"]);
  });

  test("allows adding an option, and removing one nobody chose", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "SizeGrowable",
      type: "SELECT",
      options: ["S", "M", "L"],
      chosen: "M",
    });

    // Growing the list is always safe — no stored answer can fall outside a superset.
    const grow = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, options: ["S", "M", "L", "XL"] },
    });
    expect(grow.status()).toBe(200);

    // And dropping an unused one is safe too. A guard that refused every option edit would push
    // organizers into archiving a field over a typo.
    const shrink = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, options: ["S", "M", "XL"] },
    });
    expect(shrink.status()).toBe(200);
  });

  test("allows rewording, requiring, and re-scoping to tiers at any time", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "Rewordable",
      type: "TEXT",
      chosen: "answered",
    });

    const res = await request.patch(`/api/events/${eventId}/fields`, {
      data: {
        id: fieldId,
        label: "Reworded question",
        helpText: "Now with help",
        required: true,
        ticketTypeIds: [vipTierId],
      },
    });
    expect(res.status()).toBe(200);
  });
});

test.describe("archiving", () => {
  test("archives instead of deleting, and keeps the answers", async ({ request }) => {
    const fieldId = await seedAnsweredField({
      label: "Archivable",
      type: "TEXT",
      chosen: "kept",
    });

    // There is no DELETE on this route, deliberately: a hard delete cascades to
    // `RegistrationAnswer`. Next answers 405 for an unexported method, which is the right answer.
    const deleted = await request.delete(`/api/events/${eventId}/fields`, {
      data: { id: fieldId },
    });
    expect(deleted.status()).toBe(405);

    const archived = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, archived: true },
    });
    expect(archived.status()).toBe(200);

    // Off the live form...
    const live = await request.get(`/api/events/${eventId}/fields`);
    const liveIds = (await live.json()).data.fields.map((f: { id: string }) => f.id);
    expect(liveIds).not.toContain(fieldId);

    // ...but the row and its answer are both still there.
    const answers = await db().registrationAnswer.count({ where: { fieldId } });
    expect(answers).toBe(1);

    const restored = await request.patch(`/api/events/${eventId}/fields`, {
      data: { id: fieldId, archived: false },
    });
    expect(restored.status()).toBe(200);
  });
});

test.describe("the builder screen", () => {
  test("adds a question through the form and shows it on the list", async ({ page }) => {
    await page.goto(`/dashboard/events/${eventId}`);

    await page.getByRole("button", { name: /Add question/i }).first().click();

    const form = page.getByRole("form", { name: "New question" });
    /*
     * "Question (required)", not "Question". `Field` renders the asterisk `aria-hidden` and
     * appends an `sr-only` " (required)", so that suffix *is* the accessible name — which is the
     * point of the pattern (form-parts.tsx). This asked for `"Question"` with `exact: true` and
     * therefore could never match; the spec had never been executed, so nothing said so until
     * 2026-08-31. The exactness is kept rather than dropped, because a loose match here would
     * pass against a form that had lost its required marking entirely.
     *
     * By role and accessible name, not `getByLabel`: Playwright's label text keeps the
     * `aria-hidden` asterisk ("Question* (required)"), so `getByLabel` with `exact` never
     * matched. The accessible name drops it, which is what a screen reader announces.
     */
    await form
      .getByRole("textbox", { name: "Question (required)", exact: true })
      .fill("Emergency contact");
    await form.getByLabel("Answer type").selectOption("PHONE");
    await form.getByLabel("Ask this").selectOption("PER_TICKET");
    await form.getByRole("button", { name: "Add question" }).click();

    // The row on the question list, by its own Edit button. A page-wide text match is two
    // elements since the comp-invite panel started rendering every live question as a field.
    await expect(page.getByRole("button", { name: "Edit Emergency contact" })).toBeVisible();
    // Every control is reachable by its label — the same property `event-composer.spec.ts`
    // asserts, and the thing standing between this form and one nobody can fill in with a
    // keyboard. Reaching them by `getByLabel` above is that assertion.
  });

  test("locks type and scope on a question that has answers", async ({ page }) => {
    const fieldId = await seedAnsweredField({
      label: "LockedInUi",
      type: "TEXT",
      chosen: "answered",
    });

    await page.goto(`/dashboard/events/${eventId}`);
    // Each row's Edit button is named after its own question, so this needs no row arithmetic
    // and does not break when the row layout changes.
    await page.getByRole("button", { name: "Edit LockedInUi" }).click();

    const form = page.getByRole("form", { name: "Edit question LockedInUi" });
    await expect(form.getByLabel("Answer type")).toBeDisabled();
    await expect(form.getByLabel("Ask this")).toBeDisabled();
    // The hint has to explain the disabled control, or it reads as a broken form.
    await expect(form.getByText(/already has answers/i)).toBeVisible();

    await db().registrationField.update({
      where: { id: fieldId },
      data: { archivedAt: new Date() },
    });
  });

  test("shows the server's option-in-use message verbatim", async ({ page }) => {
    const fieldId = await seedAnsweredField({
      label: "UiOptionInUse",
      type: "SELECT",
      options: ["Small", "Medium"],
      chosen: "Medium",
    });

    await page.goto(`/dashboard/events/${eventId}`);
    await page.getByRole("button", { name: "Edit UiOptionInUse" }).click();

    const form = page.getByRole("form", { name: "Edit question UiOptionInUse" });
    await form.getByRole("button", { name: "Remove option Medium" }).click();
    await form.getByRole("button", { name: "Save question" }).click();

    // Verbatim: it names the option. Replacing this with "Could not save" is the regression
    // this test exists to catch.
    await expect(form.getByText(/"Medium"/)).toBeVisible();

    await db().registrationField.update({
      where: { id: fieldId },
      data: { archivedAt: new Date() },
    });
  });
});
