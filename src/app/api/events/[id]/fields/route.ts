import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { planLimitResponse } from "@/app/api/_plan";
import { fieldTypeRefusal, loadOrgLimits } from "@/lib/plans";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, nullable } from "@/lib/validations";
import {
  describeFieldEditConflict,
  fieldCreateSchema,
  fieldReorderSchema,
  fieldUpdateSchema,
  isChoiceField,
  toFormFieldDef,
  usedOptionValues,
  type FormFieldDef,
} from "@/lib/registration-forms";

/**
 * GET   /api/events/[id]/fields — the event's registration form. MANAGER+.
 * POST  /api/events/[id]/fields — add a field. MANAGER+.
 * PATCH /api/events/[id]/fields — edit one (`id` in the body) or reorder (`reorder`). MANAGER+.
 *
 * **There is deliberately no DELETE.** A hard delete cascades to `RegistrationAnswer` and
 * orphans every answer already collected — BLUEPRINT.md §4.5's first rule. Removal is
 * `PATCH { id, archived: true }`, which drops the field from the live form and keeps it in
 * exports. Next returns 405 for the unexported method, which is the correct answer.
 *
 * The response body is `FormFieldDef[]` — the *same* type `buildFieldSchema()` consumes. The
 * builder UI and the checkout renderer therefore validate against exactly the structure the
 * server validates against, rather than a DTO that has to be kept in sync with it. That is what
 * makes "client and server cannot disagree" a property of the wire format and not a convention.
 *
 * Edits that would corrupt collected answers (retyping a field, moving it between scopes,
 * removing an option somebody chose) are refused as 409s. The rule and its reasoning live in
 * `describeFieldEditConflict()`, next to the engine that depends on it.
 */

type Ctx = { params: Promise<{ id: string }> };

/**
 * `RegistrationField_one_live_semantic_per_event` is a partial unique index, so a second live
 * field claiming the same meaning arrives here as a bare P2002 — which `withApiErrors()` maps
 * to "That value is already taken". That message names nothing and is unactionable: the
 * organizer is editing *this* field and the conflict is with a different one they may not have
 * open. So it is caught and named, the same way the promo route names its duplicate code.
 */
const SEMANTIC_LABELS: Record<string, string> = {
  DATE_OF_BIRTH: "date of birth",
  TSHIRT_SIZE: "t-shirt size",
  GENDER: "gender",
  BLOOD_GROUP: "blood group",
  EMERGENCY_CONTACT_NAME: "emergency contact name",
  EMERGENCY_CONTACT_PHONE: "emergency contact phone",
};

function duplicateSemanticMessage(semantic: string | null | undefined): string {
  const label = (semantic && SEMANTIC_LABELS[semantic]) ?? "meaning";
  return `Another question on this event is already marked as the ${label}. Clear it there first.`;
}

/** True for the partial unique index above, and for nothing else this route can hit. */
function isDuplicateSemantic(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2002" &&
    JSON.stringify(err.meta ?? {}).includes("semantic")
  );
}

/** `RegistrationField` has no `orgId`; it inherits tenancy through `Event`. This is the boundary. */
async function findOwnedEvent(eventId: string, orgId: string) {
  return prisma.event.findFirst({
    where: { id: eventId, orgId },
    select: { id: true },
  });
}

/**
 * Drop caps for options that are not on the field any more.
 *
 * `undefined` leaves the stored map alone; `null` clears it. Anything else is filtered to the
 * options the field will actually have after this update — a limit for a deleted option is dead
 * weight, and worse, it would quietly come back into force if somebody re-added an option with
 * the same name months later.
 */
function reconcileOptionLimits(
  input: Record<string, number> | null | undefined,
  options: readonly string[]
): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined {
  if (input === undefined) return undefined;
  if (input === null) return Prisma.JsonNull;
  const allowed = new Set(options);
  const kept = Object.fromEntries(
    Object.entries(input).filter(([option]) => allowed.has(option))
  );
  return Object.keys(kept).length === 0 ? Prisma.JsonNull : kept;
}

/** Tier ids must belong to this event, or a field could be scoped to another org's tier. */
async function rejectForeignTiers(
  eventId: string,
  ticketTypeIds: string[] | undefined
): Promise<string | null> {
  if (!ticketTypeIds || ticketTypeIds.length === 0) return null;
  const found = await prisma.ticketType.count({
    where: { eventId, id: { in: ticketTypeIds } },
  });
  return found === new Set(ticketTypeIds).size
    ? null
    : "One or more ticket types do not belong to this event";
}

export const GET = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const event = await findOwnedEvent(eventId, session.orgId);
    if (!event) return apiError("Event not found", 404);

    // Archived fields are excluded by default — they are off the live form. Exports and the
    // order detail view render from `Order.formSnapshot` instead, but an admin screen that
    // wants to show or unarchive one asks for them explicitly.
    const includeArchived = req.nextUrl.searchParams.get("includeArchived") === "1";

    const rows = await prisma.registrationField.findMany({
      where: { eventId: event.id, ...(includeArchived ? {} : { archivedAt: null }) },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });

    return apiOk<{ fields: FormFieldDef[] }>({ fields: rows.map(toFormFieldDef) });
  }
);

export const POST = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const parsed = fieldCreateSchema.safeParse(raw);
    if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
    const input = parsed.data;

    const event = await findOwnedEvent(eventId, session.orgId);
    if (!event) return apiError("Event not found", 404);

    const tierError = await rejectForeignTiers(event.id, input.ticketTypeIds);
    if (tierError) return apiError(tierError, 400);

    // Plan limit: FILE questions (they spend Blob storage on attendee uploads).
    const planRefusal = fieldTypeRefusal(await loadOrgLimits(session.orgId), input.type);
    if (planRefusal) return planLimitResponse(planRefusal);

    // Appended to the end unless the caller places it. Two fields sharing a `sortOrder` is not
    // an error — `sortFields()` breaks the tie by id so the order stays total either way.
    let sortOrder = input.sortOrder;
    if (sortOrder === undefined) {
      const last = await prisma.registrationField.aggregate({
        where: { eventId: event.id },
        _max: { sortOrder: true },
      });
      sortOrder = (last._max.sortOrder ?? -1) + 1;
    }

    let field;
    try {
      field = await prisma.registrationField.create({
        data: {
          eventId: event.id,
          label: input.label,
          helpText: nullable(input.helpText) ?? null,
          type: input.type,
          scope: input.scope ?? "PER_TICKET",
          required: input.required ?? false,
          sortOrder,
          options: isChoiceField(input.type) ? (input.options ?? []) : undefined,
          maxLength: nullable(input.maxLength) ?? null,
          ticketTypeIds: input.ticketTypeIds ?? [],
          semantic: nullable(input.semantic) ?? null,
          optionLimits: nullable(input.optionLimits) ?? undefined,
        },
      });
    } catch (err) {
      if (isDuplicateSemantic(err)) {
        return apiError(duplicateSemanticMessage(input.semantic), 409);
      }
      throw err;
    }

    return apiOk<FormFieldDef>(toFormFieldDef(field), 201);
  }
);

export const PATCH = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const isReorder =
      typeof raw === "object" && raw !== null && "reorder" in (raw as Record<string, unknown>);

    const event = await findOwnedEvent(eventId, session.orgId);
    if (!event) return apiError("Event not found", 404);

    return isReorder
      ? reorderFields(raw, event.id)
      : updateField(raw, event.id, session.orgId);
  }
);

/**
 * Reordering is a whole-list operation, not N single-field PATCHes: two organizers dragging
 * rows at the same time would otherwise interleave into an order neither of them chose. The ids
 * are scoped to the event first, so a reorder cannot touch another event's fields.
 */
async function reorderFields(raw: unknown, eventId: string): Promise<Response> {
  const parsed = fieldReorderSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const ids = parsed.data.reorder;

  if (new Set(ids).size !== ids.length) {
    return apiError("Field ids must not repeat", 400);
  }

  const owned = await prisma.registrationField.findMany({
    where: { eventId, id: { in: ids } },
    select: { id: true },
  });
  if (owned.length !== ids.length) {
    return apiError("One or more fields do not belong to this event", 400);
  }

  for (const [index, id] of ids.entries()) {
    await prisma.registrationField.update({ where: { id }, data: { sortOrder: index } });
  }

  const rows = await prisma.registrationField.findMany({
    where: { eventId, archivedAt: null },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
  });
  return apiOk<{ fields: FormFieldDef[] }>({ fields: rows.map(toFormFieldDef) });
}

async function updateField(raw: unknown, eventId: string, orgId: string): Promise<Response> {
  const parsed = fieldUpdateSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;

  const existing = await prisma.registrationField.findFirst({
    where: { id: input.id, eventId },
  });
  if (!existing) return apiError("Field not found", 404);

  const tierError = await rejectForeignTiers(eventId, input.ticketTypeIds);
  if (tierError) return apiError(tierError, 400);

  const current = toFormFieldDef(existing);

  // Plan limit: turning a question INTO a file upload. An existing FILE question stays editable.
  if (input.type !== undefined && input.type !== current.type) {
    const planRefusal = fieldTypeRefusal(await loadOrgLimits(orgId), input.type);
    if (planRefusal) return planLimitResponse(planRefusal);
  }

  // The guards only matter once answers exist, so the count is the cheap first question. A
  // form still being built is fully editable.
  const answerCount = await prisma.registrationAnswer.count({
    where: { fieldId: existing.id },
  });

  if (answerCount > 0) {
    // Only choice fields need the values read back, and only when the options are changing.
    const needsValues = input.options !== undefined && isChoiceField(current.type);
    const answers = needsValues
      ? await prisma.registrationAnswer.findMany({
          where: { fieldId: existing.id },
          select: { fieldId: true, value: true, valueJson: true },
        })
      : [];

    const conflict = describeFieldEditConflict({
      current,
      next: { type: input.type, scope: input.scope, options: input.options },
      answerCount,
      usedOptionValues: usedOptionValues(current.type, answers),
    });
    if (conflict) return apiError(conflict.message, 409);
  }

  // A type change is only ever allowed while the field has no answers, and it invalidates the
  // old option list — so options follow the effective type, not the stored one.
  const effectiveType = input.type ?? current.type;
  const options =
    input.options === undefined
      ? input.type !== undefined && !isChoiceField(effectiveType)
        ? []
        : undefined
      : isChoiceField(effectiveType)
        ? input.options
        : [];

  let field;
  try {
    field = await prisma.registrationField.update({
      where: { id: existing.id },
      data: {
        label: input.label,
        helpText: nullable(input.helpText),
        type: input.type,
        scope: input.scope,
        required: input.required,
        sortOrder: input.sortOrder,
        options,
        maxLength: nullable(input.maxLength),
        ticketTypeIds: input.ticketTypeIds,
        // `null` clears a semantic, which has to be possible: only one live field per event may
      // hold each one, so an organizer who marked the wrong field as the date of birth cannot
      // mark the right one until they take it off the first.
        semantic: nullable(input.semantic),
        /*
         * Reconciled against the option list this update leaves behind: a cap for an option that
         * no longer exists is dropped rather than kept, so a stale limit cannot reappear if the
         * option is later re-added under the same name.
         */
        optionLimits: reconcileOptionLimits(input.optionLimits, options ?? current.options),
        archivedAt:
          input.archived === undefined ? undefined : input.archived ? new Date() : null,
      },
    });
  } catch (err) {
    if (isDuplicateSemantic(err)) {
      return apiError(duplicateSemanticMessage(input.semantic), 409);
    }
    throw err;
  }

  return apiOk<FormFieldDef>(toFormFieldDef(field));
}
