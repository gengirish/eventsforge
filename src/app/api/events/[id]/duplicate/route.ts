import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { duplicateEvent } from "@/lib/event-duplicate";
import {
  START_IN_PAST_MESSAGE,
  firstIssueMessage,
  isoDateTimeSchema,
  startIsInPast,
} from "@/lib/validations";
import { toEventDto, type EventDto } from "@/app/api/_dto";

/**
 * POST /api/events/[id]/duplicate -- copy an event's tiers, questions and promo codes into a new
 * DRAFT on new dates. MANAGER+. Org-scoped: a source in another organization is a 404.
 *
 * All the work is `duplicateEvent()` in `src/lib/event-duplicate.ts`. The body names only dates
 * and a title; the org comes from the session.
 */

type Ctx = { params: Promise<{ id: string }> };

const duplicateSchema = z
  .object({
    startsAt: isoDateTimeSchema,
    endsAt: isoDateTimeSchema.optional().nullable(),
    title: z
      .string()
      .trim()
      .min(3, "Title needs at least 3 characters")
      .max(140, "Title cannot be longer than 140 characters")
      .optional()
      .nullable(),
  })
  .refine((v) => !v.endsAt || new Date(v.endsAt) > new Date(v.startsAt), {
    message: "The event must end after it starts",
    path: ["endsAt"],
  });

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = duplicateSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  // Same rule as create (a copy is a new event), read from the clock here, not in the schema.
  if (startIsInPast(parsed.data.startsAt, new Date())) {
    return apiError(START_IN_PAST_MESSAGE, 400);
  }

  const result = await duplicateEvent({
    orgId: session.orgId,
    sourceEventId: id,
    startsAt: new Date(parsed.data.startsAt),
    endsAt: parsed.data.endsAt ? new Date(parsed.data.endsAt) : null,
    title: parsed.data.title ?? null,
  });
  if (!result.ok) {
    const status = result.code === "NOT_FOUND" ? 404 : result.code === "SLUG_EXHAUSTED" ? 409 : 400;
    return apiError(result.error, status);
  }

  const event = await prisma.event.findFirst({
    where: { id: result.eventId, orgId: session.orgId },
    include: {
      ticketTypes: { where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
    },
  });
  if (!event) return apiError("Event not found", 404);
  return apiOk<EventDto>(toEventDto(event), 201);
});
