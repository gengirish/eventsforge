import { expect, test } from "@playwright/test";
import { cronSecret, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The authorization boundary, exercised over HTTP.
 *
 * `requireRole()` has unit coverage for its own logic, but the property that matters is not
 * "the function returns 403" — it is "this URL, from this caller, over the network, does not
 * return data". That is only provable at the transport, which is why these live in e2e
 * despite never opening a page.
 *
 * The isolation cases are the ones to read carefully. CLAUDE.md's rule is that every read is
 * scoped by an explicit `where: { orgId: session.orgId }`, and that a record belonging to
 * another organization is answered with **404, not 403** — a 403 confirms the id exists and
 * turns the endpoint into an enumeration oracle. Both halves are asserted: the status code
 * *and* the absence of the other tenant's data in the body.
 *
 * Two organizations are seeded. Neither can see the other, and that is the whole test.
 */

const TAG_A = `guard-a-${Date.now()}`;
const TAG_B = `guard-b-${Date.now()}`;

let orgA: Awaited<ReturnType<typeof seedOrg>>;
let orgB: Awaited<ReturnType<typeof seedOrg>>;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async () => {
  // See the note in public-pages.spec.ts — the hook can be entered even when every test in
  // the file is skipped, and constructing a PrismaClient without DATABASE_URL throws.
  if (!hasDatabase) return;

  orgA = await seedOrg({
    tag: TAG_A,
    orgName: `Tenant A ${TAG_A}`,
    events: [
      {
        slug: "a-event",
        title: `Tenant A Private Event ${TAG_A}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 100000, quantityTotal: 50 }],
      },
    ],
  });

  orgB = await seedOrg({
    tag: TAG_B,
    orgName: `Tenant B ${TAG_B}`,
    events: [
      {
        slug: "b-event",
        title: `Tenant B Private Event ${TAG_B}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 200000, quantityTotal: 60 }],
      },
    ],
  });
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(TAG_A);
    await purge(TAG_B);
  }
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// Anonymous and unprovisioned callers
// ─────────────────────────────────────────────────────────────────────────────

test("an anonymous caller gets a 401 with the standard JSON envelope, not an HTML error", async ({
  request,
}) => {
  test.setTimeout(120_000);

  const res = await request.get("/api/events");
  expect(res.status()).toBe(401);

  // The shape matters as much as the code: a fetch() in the console must never have to parse
  // an HTML error page to find out it was signed out. ApiResponse<T> discriminates on
  // `success`, so that field has to be present and false.
  const body = await res.json();
  expect(body).toEqual({ success: false, error: "Sign in to continue" });
});

test("a signed-in user with no organization gets 403, distinct from 401", async ({ request }) => {
  // The distinction is not cosmetic — the dashboard routes a 403/NO_ADMIN to the bootstrap
  // form, and a 401 back to sign-in. Collapsing them into one code strands a new user in a
  // sign-in loop they are already through.
  const res = await request.get("/api/events", {
    headers: identity(`${TAG_A}-stranger`),
  });

  expect(res.status()).toBe(403);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.error).toBe("No organization is linked to this account");
});

// ─────────────────────────────────────────────────────────────────────────────
// Tenant isolation
// ─────────────────────────────────────────────────────────────────────────────

test("an org's event list contains only its own events", async ({ request }) => {
  const res = await request.get("/api/events", {
    headers: identity(orgA.clerkUserId),
  });
  expect(res.status()).toBe(200);

  const raw = await res.text();
  expect(raw).toContain(`Tenant A Private Event ${TAG_A}`);
  // Asserted against the raw body rather than a parsed field: whatever shape the DTO takes,
  // the other tenant's title must not be anywhere in the response.
  expect(raw).not.toContain(`Tenant B Private Event ${TAG_B}`);
});

test("reading another org's event by id is a 404, not a 403", async ({ request }) => {
  const foreignId = orgB.eventIds["b-event"];

  const res = await request.get(`/api/events/${foreignId}`, {
    headers: identity(orgA.clerkUserId),
  });

  // 403 would confirm the id exists. 404 is indistinguishable from a typo, which is the
  // property that stops an attacker walking the id space.
  expect(res.status()).toBe(404);
  const raw = await res.text();
  expect(raw).not.toContain(`Tenant B Private Event ${TAG_B}`);

  // And the record is untouched — a 404 that had already read or mutated the row would be
  // a leak with good manners.
  const res2 = await request.get(`/api/events/${foreignId}`, {
    headers: identity(orgB.clerkUserId),
  });
  expect(res2.status()).toBe(200);
  expect(await res2.text()).toContain(`Tenant B Private Event ${TAG_B}`);
});

test("writing to another org's event is refused and changes nothing", async ({ request }) => {
  const foreignId = orgB.eventIds["b-event"];

  const res = await request.patch(`/api/events/${foreignId}`, {
    headers: identity(orgA.clerkUserId),
    data: { title: "Owned by Tenant A now" },
  });
  expect(res.status()).toBe(404);

  // The refusal has to be real, not merely reported. Read the row back as its actual owner.
  const check = await request.get(`/api/events/${foreignId}`, {
    headers: identity(orgB.clerkUserId),
  });
  const body = await check.json();
  expect(body.data.title).toBe(`Tenant B Private Event ${TAG_B}`);
});

test("deleting another org's event is refused and the event survives", async ({ request }) => {
  const foreignId = orgB.eventIds["b-event"];

  const res = await request.delete(`/api/events/${foreignId}`, {
    headers: identity(orgA.clerkUserId),
  });
  expect(res.status()).toBe(404);

  const check = await request.get(`/api/events/${foreignId}`, {
    headers: identity(orgB.clerkUserId),
  });
  expect(check.status()).toBe(200);
});

test("a client-supplied orgId cannot move a record between tenants", async ({ request }) => {
  // CLAUDE.md: "orgId is assigned at write time from the session; never trust a
  // client-supplied org id." The field is not in the update schema at all, so the correct
  // outcome is that it is ignored — a create that honoured it would be a tenant escape.
  const res = await request.post("/api/events", {
    headers: identity(orgA.clerkUserId),
    data: {
      title: `Smuggled Event ${TAG_A}`,
      orgId: orgB.orgId,
      startsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 86_400_000 + 7_200_000).toISOString(),
    },
  });

  // Either the schema rejects the unknown key or it drops it. Both are safe; landing in
  // tenant B is not, and that is what is checked.
  if (res.ok()) {
    const listB = await request.get("/api/events", {
      headers: identity(orgB.clerkUserId),
    });
    expect(await listB.text()).not.toContain(`Smuggled Event ${TAG_A}`);

    const listA = await request.get("/api/events", {
      headers: identity(orgA.clerkUserId),
    });
    expect(await listA.text()).toContain(`Smuggled Event ${TAG_A}`);
  } else {
    expect(res.status()).toBe(400);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Validation that protects an invariant, not just a field
// ─────────────────────────────────────────────────────────────────────────────

test("an event cannot end before it starts", async ({ request }) => {
  const startsAt = new Date(Date.now() + 30 * 86_400_000);
  const res = await request.post("/api/events", {
    headers: identity(orgA.clerkUserId),
    data: {
      title: `Backwards Event ${TAG_A}`,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() - 3_600_000).toISOString(),
    },
  });

  expect(res.status()).toBe(400);
  const body = await res.json();
  expect(body.success).toBe(false);
});

test("publishing without a ticket type is refused with 409 and the reason", async ({
  request,
}) => {
  // A published event with nothing to sell is a dead end for every visitor who reaches it,
  // so the refusal is a product rule rather than a schema one — hence 409, not 400.
  const bare = await request.post("/api/events", {
    headers: identity(orgA.clerkUserId),
    data: {
      title: `Tierless Event ${TAG_A}`,
      startsAt: new Date(Date.now() + 40 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 40 * 86_400_000 + 7_200_000).toISOString(),
    },
  });
  expect(bare.ok(), await bare.text()).toBeTruthy();
  const created = await bare.json();

  const res = await request.patch(`/api/events/${created.data.id}`, {
    headers: identity(orgA.clerkUserId),
    data: { status: "PUBLISHED" },
  });

  expect(res.status()).toBe(409);
  const body = await res.json();
  expect(body.error).toBe("Add at least one ticket type before publishing");
});

// ─────────────────────────────────────────────────────────────────────────────
// Self-verifying routes — public in middleware, guarded by themselves
// ─────────────────────────────────────────────────────────────────────────────

test.describe("cron/release-holds authenticates itself", () => {
  // No identity headers on any of these. Middleware waves /api/cron/* straight through, so
  // the handler is the only guard there is — if a Clerk session were what protected it, the
  // route would break the moment Vercel Cron called it.

  /**
   * **Both halves, because which one applies depends on the environment.**
   *
   * With no `CRON_SECRET` configured the route refuses *before* it looks at the header — it logs
   * "CRON_SECRET is not set; refusing to run" and answers 503. That is the correct posture (a
   * sweep that mutates inventory must not run unauthenticated because a variable is missing), and
   * it is the state CI's **bare** job is in and the state this machine was in.
   *
   * This test used to assert 401 unconditionally while its three siblings guarded on
   * `test.skip(!cronSecret)`, so on any environment without the secret it failed — reporting a
   * broken auth check where the route was in fact failing closed exactly as designed. Asserting
   * the branch that actually applies covers both, and neither is skipped.
   */
  test("an unauthenticated call never reaches the sweep", async ({ request }) => {
    const res = await request.get("/api/cron/release-holds");

    if (!cronSecret) {
      expect(res.status()).toBe(503);
      return;
    }
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Unauthorized" });
  });

  test("a wrong secret is a 401", async ({ request }) => {
    // Only meaningful once the route gets past its own configuration check — unconfigured, every
    // call is a 503 regardless of what the header says.
    test.skip(!cronSecret, "CRON_SECRET is not set");
    const res = await request.get("/api/cron/release-holds", {
      headers: { authorization: "Bearer definitely-not-the-secret" },
    });
    expect(res.status()).toBe(401);
  });

  test("a secret of the right length but wrong value is still a 401", async ({ request }) => {
    // bearerMatches() compares lengths before timingSafeEqual, which throws on a mismatch.
    // A same-length wrong secret is the input that actually reaches the constant-time
    // comparison, so it is the one that proves the comparison rejects rather than 500s.
    test.skip(!cronSecret, "CRON_SECRET is not set");
    const sameLength = "x".repeat(cronSecret!.length);
    const res = await request.get("/api/cron/release-holds", {
      headers: { authorization: `Bearer ${sameLength}` },
    });
    expect(res.status()).toBe(401);
  });

  test("the real secret is accepted and reports a sweep", async ({ request }) => {
    test.skip(!cronSecret, "CRON_SECRET is not set");
    const res = await request.get("/api/cron/release-holds", {
      headers: { authorization: `Bearer ${cronSecret}` },
    });

    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    // The counters are a contract with whoever reads the cron log. A healthy sweep reports
    // zero corruption; a non-zero value here is the alarm the route exists to raise.
    expect(body.data.tiersClamped).toBe(0);
    expect(body.data.holdsWithoutItems).toBe(0);
    expect(body.data.eventsFailed).toBe(0);
  });
});
