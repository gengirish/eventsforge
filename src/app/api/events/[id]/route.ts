import type { NextRequest } from "next/server";
import { Prisma, type EventStatus, type PaymentMode } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { eventUpdateSchema, firstIssueMessage, nullable } from "@/lib/validations";
import { isValidVpa } from "@/lib/upi";
import { toEventDto, type EventDto } from "@/app/api/_dto";

/**
 * GET    /api/events/[id]  — one event with its tiers. MANAGER+.
 * PATCH  /api/events/[id]  — edit, including publish/unpublish via `status`. MANAGER+.
 * DELETE /api/events/[id]  — only while nothing has been sold. MANAGER+.
 *
 * The id is a caller-supplied value, so every query pairs it with `orgId: session.orgId`.
 * An id belonging to another organization is a 404, not a 403 — a 403 would confirm the
 * record exists, which is an enumeration oracle.
 */

type Ctx = { params: Promise<{ id: string }> };

export const GET = withApiErrors(
  async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const event = await prisma.event.findFirst({
      where: { id, orgId: session.orgId },
      include: { ticketTypes: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] } },
    });
    if (!event) return apiError("Event not found", 404);

    return apiOk<EventDto>(toEventDto(event));
  }
);

export const PATCH = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const parsed = eventUpdateSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }
    const input = parsed.data;

    const current = await prisma.event.findFirst({
      where: { id, orgId: session.orgId },
      select: {
        id: true,
        status: true,
        startsAt: true,
        endsAt: true,
        publishedAt: true,
        paymentMode: true,
        _count: { select: { ticketTypes: true } },
      },
    });
    if (!current) return apiError("Event not found", 404);

    // A PATCH that moves only one end of the window is still validated against the stored
    // other end — the schema can only compare the two fields it was given.
    const startsAt = input.startsAt ? new Date(input.startsAt) : current.startsAt;
    const endsAt = input.endsAt ? new Date(input.endsAt) : current.endsAt;
    if (endsAt <= startsAt) {
      return apiError("Event must end after it starts", 400);
    }

    const nextStatus = input.status;
    // The rail this PATCH is about to leave the event on — the field just supplied if present,
    // otherwise whatever it already was. Needed below regardless of whether `status` itself is
    // being changed, since a caller can flip `paymentMode` and `status` in the same request.
    const nextPaymentMode: PaymentMode = input.paymentMode ?? current.paymentMode;

    if (nextStatus === "PUBLISHED" && current.status !== "PUBLISHED") {
      const activeTiers = await prisma.ticketType.count({
        where: { eventId: current.id, archivedAt: null },
      });
      if (activeTiers === 0) {
        return apiError("Add at least one ticket type before publishing", 409);
      }
      // A UPI_VPA event whose organization has no usable collection VPA cannot take a single
      // rupee once it is live — every checkout on it would fail at `createPendingOrder()`'s own
      // `UPI_NOT_CONFIGURED` guard, or worse, render a payment page addressed to nobody if that
      // guard were ever bypassed. This is a cross-table check (`Event.paymentMode` and
      // `Organization.collectionVpa` live on different tables) and prisma/schema.prisma is
      // explicit that it has to live here, in application code — Postgres has no cross-row
      // CHECK short of a trigger, and a DRAFT event is allowed to have no VPA yet.
      if (nextPaymentMode === "UPI_VPA") {
        const org = await prisma.organization.findUnique({
          where: { id: session.orgId },
          select: { collectionVpa: true },
        });
        if (!isValidVpa(org?.collectionVpa ?? "")) {
          return apiError(
            "This event collects payment by direct UPI, but no collection UPI id is set. Add one under Settings before publishing.",
            409
          );
        }
      }
    }

    try {
      const event = await prisma.event.update({
        where: { id: current.id },
        data: {
          title: input.title,
          slug: input.slug,
          summary: nullable(input.summary),
          description: nullable(input.description),
          bannerUrl: nullable(input.bannerUrl),
          category: input.category,
          startsAt: input.startsAt ? startsAt : undefined,
          endsAt: input.endsAt ? endsAt : undefined,
          timezone: input.timezone,
          isOnline: input.isOnline,
          onlineUrl: nullable(input.onlineUrl),
          venueName: nullable(input.venueName),
          venueAddress: nullable(input.venueAddress),
          city: nullable(input.city),
          state: nullable(input.state),
          pincode: nullable(input.pincode),
          latitude: input.latitude,
          longitude: input.longitude,
          paymentMode: input.paymentMode,
          // Not settable here — the PIN is hashed and has its own endpoint. See the note in
          // POST /api/events and PLAN-REFUNDS-SCANNER.md §S0/§S1.
          status: nextStatus,
          ...statusTimestamps(current.status, nextStatus),
        },
        include: {
          ticketTypes: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
        },
      });

      return apiOk<EventDto>(toEventDto(event));
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        return apiError("That event URL is already taken", 409);
      }
      throw err;
    }
  }
);

export const DELETE = withApiErrors(
  async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const event = await prisma.event.findFirst({
      where: { id, orgId: session.orgId },
      select: { id: true, _count: { select: { orders: true, tickets: true } } },
    });
    if (!event) return apiError("Event not found", 404);

    // Event -> Order/Ticket is ON DELETE CASCADE, so a delete here would silently take paid
    // orders and issued tickets with it. Refuse instead; cancelling is the reversible action.
    if (event._count.orders > 0 || event._count.tickets > 0) {
      return apiError(
        "This event has orders and cannot be deleted — cancel it instead",
        409
      );
    }

    await prisma.event.delete({ where: { id: event.id } });

    return apiOk<{ id: string; deleted: true }>({ id: event.id, deleted: true });
  }
);

/**
 * `publishedAt` means "live since", not "was published once" — unpublishing clears it so a
 * DRAFT event never carries a stale live-since date into the discovery feed.
 */
function statusTimestamps(
  from: EventStatus,
  to: EventStatus | undefined
): { publishedAt?: Date | null; cancelledAt?: Date | null } {
  if (!to || to === from) return {};
  if (to === "PUBLISHED") return { publishedAt: new Date(), cancelledAt: null };
  if (to === "CANCELLED") return { cancelledAt: new Date() };
  if (to === "DRAFT") return { publishedAt: null };
  return {};
}
