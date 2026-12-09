import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The /admin operator console's server half: who may call `/api/admin/*` (`requireOperator`),
 * the reason rule, and the change log every write records. The guard tests mock only Clerk; the
 * console tests run the real routes against real Postgres (skipped without `DATABASE_URL` —
 * never point it at `.env.local`, which is production).
 */

const h = vi.hoisted(() => ({ clerkUserId: vi.fn(), identity: vi.fn() }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getClerkUserId: h.clerkUserId,
  getClerkIdentityWithEmail: h.identity,
}));

import { reasonRefusal, requireOperator } from "@/lib/operators";

vi.setConfig({ testTimeout: 30_000 });

const SECRET = "operator-test-secret-0123456789";
const OPERATOR = "user_operator_1";
const saved = { secret: process.env.ADMIN_SECRET, ids: process.env.OPERATOR_CLERK_USER_IDS };

beforeEach(() => {
  h.clerkUserId.mockReset();
  h.identity.mockReset();
  process.env.ADMIN_SECRET = SECRET;
  process.env.OPERATOR_CLERK_USER_IDS = ` user_other , ${OPERATOR} `;
  h.identity.mockResolvedValue({ clerkUserId: OPERATOR, email: "ops@example.test", name: "Ops" });
});
afterAll(() => {
  process.env.ADMIN_SECRET = saved.secret;
  process.env.OPERATOR_CLERK_USER_IDS = saved.ids;
});

const req = (method: string, path = "/api/admin/x", body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", host: "localhost", ...headers },
  });

async function status(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as { status: number }).status;
  }
}

describe("requireOperator", () => {
  it("admits the shared secret as an anonymous operator", async () => {
    await expect(requireOperator(req("POST", undefined, {}, { authorization: `Bearer ${SECRET}` }))).resolves.toEqual({
      kind: "ADMIN_SECRET",
    });
    expect(h.clerkUserId).not.toHaveBeenCalled();
  });

  it("judges a request that sends the header on the header alone — a wrong secret never falls through to the cookie", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    expect(await status(requireOperator(req("GET", undefined, undefined, { authorization: "Bearer nope" })))).toBe(401);
  });

  it("refuses a signed-out request with 401 and a signed-in non-operator with 403", async () => {
    h.clerkUserId.mockResolvedValue(null);
    expect(await status(requireOperator(req("GET")))).toBe(401);
    h.clerkUserId.mockResolvedValue("user_organizer_owner");
    expect(await status(requireOperator(req("GET")))).toBe(403);
  });

  it("refuses everyone when the allowlist is empty or unset", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    for (const value of ["", " , ", undefined]) {
      if (value === undefined) delete process.env.OPERATOR_CLERK_USER_IDS;
      else process.env.OPERATOR_CLERK_USER_IDS = value;
      expect(await status(requireOperator(req("GET")))).toBe(403);
    }
  });

  it("admits an allowlisted read without a Clerk round trip, and labels a write with the operator's email", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    await expect(requireOperator(req("GET"))).resolves.toEqual({ kind: "CLERK", clerkUserId: OPERATOR, label: null });
    expect(h.identity).not.toHaveBeenCalled();
    await expect(requireOperator(req("POST", undefined, {}, { origin: "http://localhost" }))).resolves.toEqual({
      kind: "CLERK",
      clerkUserId: OPERATOR,
      label: "ops@example.test",
    });
  });

  it("refuses a cookie-authenticated write from another origin", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    expect(await status(requireOperator(req("POST", undefined, {}, { origin: "https://evil.example" })))).toBe(403);
    // A read is not a CSRF target, so the same origin on a GET is not refused.
    expect(await status(requireOperator(req("GET", undefined, undefined, { origin: "https://evil.example" })))).toBe("ok");
  });
});

describe("reasonRefusal", () => {
  const clerk = { kind: "CLERK" as const, clerkUserId: OPERATOR, label: null };
  const secret = { kind: "ADMIN_SECRET" as const };

  it("requires a reason from the console and not from curl", () => {
    expect(reasonRefusal(clerk, undefined)).toMatch(/Say why/);
    expect(reasonRefusal(clerk, "  ok  ")).toMatch(/at least 5/);
    expect(reasonRefusal(clerk, "Agreed on a call")).toBeNull();
    expect(reasonRefusal(secret, undefined)).toBeNull();
  });

  it("bounds the reason for both", () => {
    expect(reasonRefusal(secret, "x".repeat(501))).toMatch(/under 500/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Against Postgres
// ─────────────────────────────────────────────────────────────────────────────

const hasDatabase = Boolean(process.env.DATABASE_URL);
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!hasDatabase)("the operator console (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  const TAG = `opconsole-${Date.now()}`;
  const orgIds: string[] = [];
  let freeOrg: string;
  let proOrg: string;

  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const json = async (res: Response) => ({ status: res.status, body: await res.json() });

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    for (const plan of ["FREE", "PRO"] as const) {
      const o = await prisma.organization.create({
        data: {
          name: `${TAG} ${plan}`,
          slug: `${TAG}-${plan.toLowerCase()}`,
          plan,
          admins: {
            create: { clerkUserId: `${TAG}-${plan}-owner`, email: `owner-${plan.toLowerCase()}@${TAG}.test`, role: "OWNER" },
          },
        },
        select: { id: true },
      });
      orgIds.push(o.id);
    }
    [freeOrg, proOrg] = orgIds;
    const endsAt = new Date(Date.now() + 5 * DAY);
    await prisma.event.create({
      data: {
        orgId: freeOrg,
        title: `${TAG} live`,
        slug: `${TAG}-live`,
        status: "PUBLISHED",
        paymentMode: "UPI_VPA",
        startsAt: new Date(endsAt.getTime() - 3 * 60 * 60 * 1000),
        endsAt,
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
        ticketTypes: { create: [{ name: "GA", pricePaise: 0, quantityTotal: 80 }] },
      },
    });
  }, 120_000);

  afterEach(() => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.operatorAction.deleteMany({ where: { orgSlug: { startsWith: TAG } } });
  });

  it("refuses a console write with no reason, and writes and logs nothing", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const { POST } = await import("@/app/api/admin/orgs/plan/route");
    const res = await json(await POST(req("POST", "/api/admin/orgs/plan", { orgId: freeOrg, plan: "PARTNER" })));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Say why/);
    const org = await prisma.organization.findUnique({ where: { id: freeOrg }, select: { plan: true } });
    expect(org?.plan).toBe("FREE");
    expect(await prisma.operatorAction.count({ where: { orgId: freeOrg } })).toBe(0);
  });

  it("logs a console plan change with who and why, and a repeat as nothing", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const { POST } = await import("@/app/api/admin/orgs/plan/route");
    const body = { orgId: freeOrg, plan: "PARTNER", reason: "Design partner, agreed 09/12" };
    expect((await POST(req("POST", "/api/admin/orgs/plan", body))).status).toBe(200);
    expect((await POST(req("POST", "/api/admin/orgs/plan", body))).status).toBe(200);

    const log = await prisma.operatorAction.findMany({ where: { orgId: freeOrg } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      kind: "PLAN_SET",
      actorKind: "CLERK",
      actorId: OPERATOR,
      actorLabel: "ops@example.test",
      orgSlug: `${TAG}-free`,
      reason: "Design partner, agreed 09/12",
      before: { plan: "FREE" },
      after: { plan: "PARTNER" },
    });

    // Back to FREE over curl: no reason needed, and the log says it was the shared secret.
    const res = await POST(
      req("POST", "/api/admin/orgs/plan", { orgId: freeOrg, plan: "FREE" }, { authorization: `Bearer ${SECRET}` })
    );
    expect(res.status).toBe(200);
    const last = await prisma.operatorAction.findFirst({ where: { orgId: freeOrg }, orderBy: { createdAt: "desc" } });
    expect(last).toMatchObject({ actorKind: "ADMIN_SECRET", actorId: null, actorLabel: null, reason: null });
  });

  it("blocks one org's WhatsApp with who and why, never touching the owner's switch; a repeat logs nothing", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const { POST } = await import("@/app/api/admin/whatsapp/route");
    await prisma.organization.update({ where: { id: proOrg }, data: { whatsappEnabled: true } });

    const noReason = await json(await POST(req("POST", "/api/admin/whatsapp", { scope: "ORG", orgId: proOrg, blocked: true })));
    expect(noReason.status).toBe(400);

    const body = { scope: "ORG", orgId: proOrg, blocked: true, reason: "Template abuse reported, 09/12" };
    const res = await json(await POST(req("POST", "/api/admin/whatsapp", body)));
    expect(res.status).toBe(200);
    expect(res.body.data.org).toMatchObject({ orgBlocked: true, orgEnabled: true, enabled: false });
    expect((await POST(req("POST", "/api/admin/whatsapp", body))).status).toBe(200);

    const org = await prisma.organization.findUnique({ where: { id: proOrg }, select: { whatsappEnabled: true, whatsappBlocked: true } });
    expect(org).toEqual({ whatsappEnabled: true, whatsappBlocked: true });
    const log = await prisma.operatorAction.findMany({ where: { orgId: proOrg, kind: "WHATSAPP_ORG_BLOCK_SET" } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorId: OPERATOR, reason: "Template abuse reported, 09/12", before: { blocked: false }, after: { blocked: true } });

    // Lifting it returns the org to the owner's choice (still on), not to "off".
    await POST(req("POST", "/api/admin/whatsapp", { ...body, blocked: false }));
    expect(await prisma.organization.findUnique({ where: { id: proOrg }, select: { whatsappEnabled: true, whatsappBlocked: true } })).toEqual({
      whatsappEnabled: true,
      whatsappBlocked: false,
    });

    // The org list shows the owner's switch and the block.
    const { GET } = await import("@/app/api/admin/whatsapp/route");
    const list = await json(await GET(req("GET", "/api/admin/whatsapp")));
    expect(list.body.data.orgs.find((o: { orgId: string }) => o.orgId === proOrg)).toMatchObject({ enabled: true, blocked: false });
  });

  it("refuses the platform WhatsApp switch without a reason, or from a non-operator, and changes nothing", async () => {
    const { POST, GET } = await import("@/app/api/admin/whatsapp/route");
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const before = (await json(await GET(req("GET", "/api/admin/whatsapp")))).body.data.platform;

    const noReason = await POST(req("POST", "/api/admin/whatsapp", { scope: "PLATFORM", enabled: !before.enabled }));
    expect(noReason.status).toBe(400);
    h.clerkUserId.mockResolvedValue("user_not_an_operator");
    const outsider = await POST(req("POST", "/api/admin/whatsapp", { scope: "PLATFORM", enabled: !before.enabled, reason: "Trying my luck" }));
    expect(outsider.status).toBe(403);

    h.clerkUserId.mockResolvedValue(OPERATOR);
    const after = (await json(await GET(req("GET", "/api/admin/whatsapp")))).body.data.platform;
    expect(after.enabled).toBe(before.enabled);
  });

  it("shows one org's plan, usage, limits, fee and history in one read", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const limits = await import("@/app/api/admin/orgs/limits/route");
    const fees = await import("@/app/api/admin/fees/route");
    expect(
      (
        await limits.POST(
          req("POST", "/api/admin/orgs/limits", {
            orgId: freeOrg,
            limits: { maxSeatsPerEvent: 500, fileQuestions: true },
            reason: "Marathon needs 500",
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await fees.POST(
          req("POST", "/api/admin/fees", { scope: "ORG", orgId: freeOrg, bps: 150, flatPaise: 0, reason: "Launch discount" })
        )
      ).status
    ).toBe(200);

    const { GET } = await import("@/app/api/admin/orgs/[id]/route");
    const res = await json(await GET(req("GET", `/api/admin/orgs/${freeOrg}`), ctx(freeOrg)));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.org).toMatchObject({ slug: `${TAG}-free`, plan: "FREE", owner: { email: `owner-free@${TAG}.test` }, eventCount: 1 });
    expect(d.usage).toMatchObject({ liveEvents: 1, largestLiveEventSeats: 80 });
    expect(d.limits.effective).toMatchObject({ maxSeatsPerEvent: 500, fileQuestions: true, maxLiveEvents: 1 });
    expect(d.fee).toMatchObject({ bps: 150, flatPaise: 0, source: "ORG", override: { bps: 150, flatPaise: 0 } });
    expect(d.history.map((a: { kind: string }) => a.kind)).toEqual(["ORG_FEE_SET", "LIMITS_SET", "PLAN_SET", "PLAN_SET"]);

    expect((await GET(req("GET", "/api/admin/orgs/nope"), ctx("nope"))).status).toBe(404);
  });

  it("lists organizations with live events, overrides and owner, searchable by owner email", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const { GET } = await import("@/app/api/admin/orgs/route");
    const all = await json(await GET(req("GET", `/api/admin/orgs?q=${TAG}`)));
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBe(2);
    const free = all.body.data.items.find((o: { id: string }) => o.id === freeOrg);
    expect(free).toMatchObject({
      plan: "FREE",
      liveEvents: 1,
      ownerEmail: `owner-free@${TAG}.test`,
      overriddenLimits: ["maxSeatsPerEvent", "fileQuestions"],
      feeOverride: { bps: 150, flatPaise: 0 },
    });
    expect(all.body.data.totals.orgs).toBeGreaterThanOrEqual(2);

    const byEmail = await json(await GET(req("GET", `/api/admin/orgs?q=owner-pro@${TAG}`)));
    expect(byEmail.body.data.items.map((o: { id: string }) => o.id)).toEqual([proOrg]);

    const custom = await json(await GET(req("GET", `/api/admin/orgs?q=${TAG}&custom=limits`)));
    expect(custom.body.data.items.map((o: { id: string }) => o.id)).toEqual([freeOrg]);

    // A stale page clamps to the last one rather than answering an empty table.
    const stale = await json(await GET(req("GET", `/api/admin/orgs?q=${TAG}&page=9`)));
    expect(stale.body.data.page).toBe(1);
    expect(stale.body.data.items).toHaveLength(2);
  });

  it("filters the change log by org and kind", async () => {
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const { GET } = await import("@/app/api/admin/actions/route");
    const res = await json(await GET(req("GET", `/api/admin/actions?orgId=${freeOrg}&kind=PLAN_SET`)));
    expect(res.body.data.items.map((a: { kind: string }) => a.kind)).toEqual(["PLAN_SET", "PLAN_SET"]);
    const page = await json(await GET(req("GET", `/api/admin/actions?orgId=${freeOrg}&take=1`)));
    expect(page.body.data.items).toHaveLength(1);
    expect(page.body.data.nextCursor).toBe(page.body.data.items[0].id);
  });

  it("answers the settlement queue to an operator and refuses everyone else", async () => {
    const { GET } = await import("@/app/api/admin/settlements/route");
    h.clerkUserId.mockResolvedValue(OPERATOR);
    const res = await json(await GET(req("GET", "/api/admin/settlements")));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ holdHours: 48 });
    expect(Array.isArray(res.body.data.candidates)).toBe(true);
    h.clerkUserId.mockResolvedValue(`${TAG}-FREE-owner`);
    expect((await GET(req("GET", "/api/admin/settlements"))).status).toBe(403);
  });

  it("keeps an org's history, by slug, after the org is deleted", async () => {
    const before = await prisma.operatorAction.count({ where: { orgId: freeOrg } });
    expect(before).toBeGreaterThan(0);
    await prisma.organization.delete({ where: { id: freeOrg } });
    orgIds.splice(orgIds.indexOf(freeOrg), 1);
    expect(await prisma.operatorAction.count({ where: { orgId: null, orgSlug: `${TAG}-free` } })).toBe(before);
  });

  it("refuses a Clerk actor with no id at the database", async () => {
    await expect(
      prisma.operatorAction.create({ data: { kind: "PLAN_SET", actorKind: "CLERK", orgSlug: `${TAG}-check` } })
    ).rejects.toThrow();
    await expect(
      prisma.operatorAction.create({
        data: { kind: "PLAN_SET", actorKind: "ADMIN_SECRET", actorId: "someone", orgSlug: `${TAG}-check` },
      })
    ).rejects.toThrow();
  });
});
