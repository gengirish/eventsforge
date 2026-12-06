import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Changing an organization's public slug (`/o/<slug>`) without breaking its old links
 * (QA D10, 2026-12-06). OWNER only, at `PUT /api/org/slug`.
 *
 * The old slug is written to `OrgSlugHistory`, and `/o/<old>` answers a permanent redirect to
 * whatever the org's slug is *now*: lookup is by org id, so a chain of renames is one hop rather
 * than a walk through every intermediate slug.
 *
 * **A retired slug stays reserved for the org that retired it.** Letting another org take it
 * would hand that org every old link, search result and printed poster that still points at it.
 * The retiring org may take it back, which deletes its history row (a slug is never both current
 * and retired).
 *
 * The one statement that cannot race is `Organization.slug`'s own unique index: two orgs can
 * never hold the same current slug, and a collision there is `SLUG_TAKEN`. The reservation check
 * runs **after** the write, inside the same transaction: if org B claims "foo" while org A is
 * retiring "foo", B's UPDATE waits on A's index entry until A commits, and B's re-read then sees
 * A's new history row and rolls back. A check before the write would have read nothing and let B
 * through.
 */

export type ChangeOrgSlugResult =
  | { ok: true; slug: string; previousSlug: string; changed: boolean }
  | { ok: false; code: "SLUG_TAKEN" | "SLUG_RESERVED" | "ORG_NOT_FOUND"; message: string };

export const SLUG_TAKEN_MESSAGE = "That address is already used by another organizer. Pick another.";
export const SLUG_RESERVED_MESSAGE =
  "That address used to belong to another organizer and still redirects to them. Pick another.";

class SlugReserved extends Error {}

export async function changeOrgSlug(input: {
  orgId: string;
  slug: string;
}): Promise<ChangeOrgSlugResult> {
  const { orgId, slug } = input;
  try {
    return await prisma.$transaction(async (tx) => {
      // Serialise renames of one org, so two concurrent saves cannot both record the same
      // "previous" slug.
      const rows = await tx.$queryRaw<{ slug: string }[]>`
        SELECT "slug" FROM "Organization" WHERE "id" = ${orgId} FOR UPDATE`;
      const current = rows[0]?.slug;
      if (current === undefined) {
        return { ok: false as const, code: "ORG_NOT_FOUND" as const, message: "Organization not found" };
      }
      if (current === slug) {
        return { ok: true as const, slug, previousSlug: current, changed: false };
      }

      // Taking back one of our own retired slugs: it stops being history.
      await tx.orgSlugHistory.deleteMany({ where: { orgId, slug } });

      await tx.organization.update({ where: { id: orgId }, data: { slug } });

      // After the write, not before -- see the header.
      const reserved = await tx.orgSlugHistory.findFirst({
        where: { slug, orgId: { not: orgId } },
        select: { id: true },
      });
      if (reserved) throw new SlugReserved();

      await tx.orgSlugHistory.create({ data: { orgId, slug: current } });

      return { ok: true as const, slug, previousSlug: current, changed: true };
    });
  } catch (err) {
    if (err instanceof SlugReserved) {
      return { ok: false, code: "SLUG_RESERVED", message: SLUG_RESERVED_MESSAGE };
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      // Either Organization.slug (another org's current slug) or OrgSlugHistory.slug (another
      // org's retired slug, inserted between our check and our insert). Both mean "not yours".
      const target = String((err.meta as { modelName?: string } | undefined)?.modelName ?? "");
      return target === "OrgSlugHistory"
        ? { ok: false, code: "SLUG_RESERVED", message: SLUG_RESERVED_MESSAGE }
        : { ok: false, code: "SLUG_TAKEN", message: SLUG_TAKEN_MESSAGE };
    }
    throw err;
  }
}

/**
 * The current slug of whichever org once used `oldSlug`, or `null`. Used by `/o/[orgSlug]` only
 * after the current-slug lookup has missed, so a slug somebody holds now always wins.
 */
export async function currentSlugForRetired(oldSlug: string): Promise<string | null> {
  const row = await prisma.orgSlugHistory.findUnique({
    where: { slug: oldSlug },
    select: { org: { select: { slug: true } } },
  });
  return row?.org.slug ?? null;
}
