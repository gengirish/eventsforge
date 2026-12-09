import type { OperatorActionKind, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The operator change log — the Prisma-only half of src/lib/operators.ts, split out so the
 * lib writes that record into it (`plans.ts`, `platform-fees.ts`) do not import the Clerk guard.
 * See the `OperatorAction` model for what is recorded and when.
 */

export type Operator =
  | { kind: "CLERK"; clerkUserId: string; label: string | null }
  | { kind: "ADMIN_SECRET" };

export const MAX_REASON_LENGTH = 500;

/** What a write records about who made it and why. Passed to every operator-side lib write. */
export type OperatorAudit = { operator: Operator; reason: string | null | undefined };

type Db = Pick<Prisma.TransactionClient, "operatorAction">;

export type OperatorActionInput = {
  kind: OperatorActionKind;
  org: { id: string; slug: string } | null;
  before: Prisma.InputJsonValue | null;
  after: Prisma.InputJsonValue | null;
};

/**
 * Append one row. Pass the transaction client when the change has one, so the change and its
 * record commit or roll back together.
 */
export async function recordOperatorAction(db: Db, audit: OperatorAudit, input: OperatorActionInput) {
  const reason = audit.reason?.trim() || null;
  await db.operatorAction.create({
    data: {
      kind: input.kind,
      actorKind: audit.operator.kind,
      actorId: audit.operator.kind === "CLERK" ? audit.operator.clerkUserId : null,
      actorLabel: audit.operator.kind === "CLERK" ? audit.operator.label : null,
      orgId: input.org?.id ?? null,
      orgSlug: input.org?.slug ?? null,
      reason: reason ? reason.slice(0, MAX_REASON_LENGTH) : null,
      ...(input.before === null ? {} : { before: input.before }),
      ...(input.after === null ? {} : { after: input.after }),
    },
  });
}

export type OperatorActionDto = {
  id: string;
  kind: OperatorActionKind;
  actorKind: "CLERK" | "ADMIN_SECRET";
  actorId: string | null;
  actorLabel: string | null;
  orgId: string | null;
  orgSlug: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
  createdAt: string;
};

export type OperatorActionPage = { items: OperatorActionDto[]; nextCursor: string | null };

/** Newest first, cursor-paged on `(createdAt, id)` so a burst of same-millisecond rows pages cleanly. */
export async function loadOperatorActions(
  filter: { orgId?: string; kinds?: OperatorActionKind[]; cursor?: string; take?: number } = {}
): Promise<OperatorActionPage> {
  const take = Math.min(Math.max(filter.take ?? 30, 1), 100);
  const rows = await prisma.operatorAction.findMany({
    where: {
      ...(filter.orgId ? { orgId: filter.orgId } : {}),
      ...(filter.kinds && filter.kinds.length > 0 ? { kind: { in: filter.kinds } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    ...(filter.cursor ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, take);
  return {
    items: page.map((r) => ({
      id: r.id,
      kind: r.kind,
      actorKind: r.actorKind,
      actorId: r.actorId,
      actorLabel: r.actorLabel,
      orgId: r.orgId,
      orgSlug: r.orgSlug,
      reason: r.reason,
      before: r.before,
      after: r.after,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: rows.length > take ? page[page.length - 1].id : null,
  };
}
