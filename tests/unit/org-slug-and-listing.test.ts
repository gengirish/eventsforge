import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventUpdateSchema, orgSlugUpdateSchema } from "@/lib/validations";

/**
 * QA D9 (unlisted events) and D10 (editable org slug with redirect history), 06/12/2026.
 *
 * The DB-gated half runs against real Postgres only -- the reservation rule leans on a unique
 * index and a row lock. No `DATABASE_URL` -> skipped. Never point this at `.env.local`
 * (production).
 */
const hasDatabase = Boolean(process.env.DATABASE_URL);
const DAY = 24 * 60 * 60 * 1000;

describe("schemas (pure)", () => {
  it("orgSlugUpdateSchema normalises case and refuses junk, short and extra keys", () => {
    expect(orgSlugUpdateSchema.parse({ slug: "  My-Org " }).slug).toBe("my-org");
    expect(orgSlugUpdateSchema.safeParse({ slug: "ab" }).success).toBe(false);
    expect(orgSlugUpdateSchema.safeParse({ slug: "a--b" }).success).toBe(false);
    expect(orgSlugUpdateSchema.safeParse({ slug: "a b c" }).success).toBe(false);
    expect(orgSlugUpdateSchema.safeParse({ slug: "good-one", name: "x" }).success).toBe(false);
  });

  it("eventUpdateSchema accepts hiddenFromPublic alone, as a boolean only", () => {
    expect(eventUpdateSchema.safeParse({ hiddenFromPublic: true }).success).toBe(true);
    expect(eventUpdateSchema.safeParse({ hiddenFromPublic: "yes" }).success).toBe(false);
  });
});

describe.skipIf(!hasDatabase)("org slug history and unlisted events (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let slugs: typeof import("@/lib/org-slug");
  let data: typeof import("@/components/public/data");
  const TAG = `slugqa-${Date.now()}`;
  const orgIds: string[] = [];

  async function makeOrg(suffix: string) {
    const org = await prisma.organization.create({
      data: { name: `${TAG} ${suffix}`, slug: `${TAG}-${suffix}`, plan: "PRO" },
      select: { id: true, slug: true },
    });
    orgIds.push(org.id);
    return org;
  }

  async function makeEvent(orgId: string, suffix: string, hiddenFromPublic: boolean) {
    const start = Date.now() + 5 * DAY;
    return prisma.event.create({
      data: {
        orgId,
        title: `${TAG} ${suffix}`,
        slug: `${TAG}-${suffix}`,
        status: "PUBLISHED",
        paymentMode: "UPI_VPA",
        hiddenFromPublic,
        startsAt: new Date(start),
        endsAt: new Date(start + 3 * 60 * 60 * 1000),
      },
      select: { id: true, slug: true },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    slugs = await import("@/lib/org-slug");
    data = await import("@/components/public/data");
  }, 120_000);

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it("a rename records the old slug and the old slug resolves to the new one", async () => {
    const a = await makeOrg("a");
    const r = await slugs.changeOrgSlug({ orgId: a.id, slug: `${TAG}-a2` });
    expect(r).toEqual({ ok: true, slug: `${TAG}-a2`, previousSlug: a.slug, changed: true });
    expect(await slugs.currentSlugForRetired(a.slug)).toBe(`${TAG}-a2`);
  });

  it("a chain of renames resolves every old slug straight to the current one", async () => {
    const b = await makeOrg("b");
    await slugs.changeOrgSlug({ orgId: b.id, slug: `${TAG}-b2` });
    await slugs.changeOrgSlug({ orgId: b.id, slug: `${TAG}-b3` });
    expect(await slugs.currentSlugForRetired(b.slug)).toBe(`${TAG}-b3`);
    expect(await slugs.currentSlugForRetired(`${TAG}-b2`)).toBe(`${TAG}-b3`);
  });

  it("the same slug is a no-op and writes no history", async () => {
    const c = await makeOrg("c");
    const r = await slugs.changeOrgSlug({ orgId: c.id, slug: c.slug });
    expect(r).toMatchObject({ ok: true, changed: false });
    expect(await prisma.orgSlugHistory.count({ where: { orgId: c.id } })).toBe(0);
  });

  it("another org's current slug is SLUG_TAKEN and nothing changes", async () => {
    const d = await makeOrg("d");
    const e = await makeOrg("e");
    const r = await slugs.changeOrgSlug({ orgId: d.id, slug: e.slug });
    expect(r).toMatchObject({ ok: false, code: "SLUG_TAKEN" });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: d.id } })).slug).toBe(d.slug);
    expect(await prisma.orgSlugHistory.count({ where: { orgId: d.id } })).toBe(0);
  });

  it("another org's retired slug is SLUG_RESERVED, so its old links cannot be captured", async () => {
    const f = await makeOrg("f");
    const g = await makeOrg("g");
    await slugs.changeOrgSlug({ orgId: f.id, slug: `${TAG}-f2` });
    const r = await slugs.changeOrgSlug({ orgId: g.id, slug: f.slug });
    expect(r).toMatchObject({ ok: false, code: "SLUG_RESERVED" });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: g.id } })).slug).toBe(g.slug);
    expect(await slugs.currentSlugForRetired(f.slug)).toBe(`${TAG}-f2`);
  });

  it("an org cannot switch back to its own retired slug (a cached 308 back to it would loop)", async () => {
    const h = await makeOrg("h");
    await slugs.changeOrgSlug({ orgId: h.id, slug: `${TAG}-h2` });
    const r = await slugs.changeOrgSlug({ orgId: h.id, slug: h.slug });
    expect(r).toMatchObject({ ok: false, code: "SLUG_RESERVED", message: slugs.SLUG_OWN_RETIRED_MESSAGE });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: h.id } })).slug).toBe(`${TAG}-h2`);
    expect(await slugs.currentSlugForRetired(h.slug)).toBe(`${TAG}-h2`);
  });

  it("a brand-new org cannot be bootstrapped onto a retired slug (review H1)", async () => {
    const { bootstrapOrganization } = await import("@/lib/auth");
    const p = await makeOrg("p");
    await slugs.changeOrgSlug({ orgId: p.id, slug: `${TAG}-p2` });
    const clerkUserId = `${TAG}-clerk-p`;
    const r = await bootstrapOrganization({
      clerkUserId,
      email: "squatter@example.com",
      name: "Squatter",
      orgName: "Squatter",
      slug: p.slug,
    });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(await prisma.organization.count({ where: { slug: p.slug } })).toBe(0);
    expect(await prisma.admin.count({ where: { clerkUserId } })).toBe(0);
    expect(await slugs.currentSlugForRetired(p.slug)).toBe(`${TAG}-p2`);
  });

  it("two orgs racing for one slug: exactly one wins", async () => {
    const i = await makeOrg("i");
    const j = await makeOrg("j");
    const target = `${TAG}-contested`;
    const [ri, rj] = await Promise.all([
      slugs.changeOrgSlug({ orgId: i.id, slug: target }),
      slugs.changeOrgSlug({ orgId: j.id, slug: target }),
    ]);
    expect([ri.ok, rj.ok].filter(Boolean)).toHaveLength(1);
    expect(await prisma.organization.count({ where: { slug: target } })).toBe(1);
  });

  it("deleting an org cascades its slug history", async () => {
    const k = await makeOrg("k");
    await slugs.changeOrgSlug({ orgId: k.id, slug: `${TAG}-k2` });
    await prisma.organization.delete({ where: { id: k.id } });
    expect(await prisma.orgSlugHistory.count({ where: { orgId: k.id } })).toBe(0);
  });

  it("an unlisted event is off the landing page and the org page, but its own page still loads as unlisted", async () => {
    const m = await makeOrg("m");
    const shown = await makeEvent(m.id, "shown", false);
    const hidden = await makeEvent(m.id, "hidden", true);

    const upcoming = await data.loadUpcomingEvents(500);
    const upSlugs = upcoming.map((e) => e.slug);
    expect(upSlugs).toContain(shown.slug);
    expect(upSlugs).not.toContain(hidden.slug);

    const profile = await data.loadOrgProfile(m.slug);
    const profileSlugs = [...(profile?.upcoming ?? []), ...(profile?.past ?? [])].map((e) => e.slug);
    expect(profileSlugs).toEqual([shown.slug]);

    const page = await data.loadPublicEvent(hidden.slug);
    expect(page?.unlisted).toBe(true);
    expect((await data.loadPublicEvent(shown.slug))?.unlisted).toBe(false);
  });
});
