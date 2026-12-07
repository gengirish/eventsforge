import { NextResponse, type NextRequest } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { Prisma, type EventStatus, type PaymentMode } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  GATEWAY_RETIRED_CODE,
  GATEWAY_RETIRED_MESSAGE,
  GATEWAY_RETIRED_PUBLISH_MESSAGE,
  UNPUBLISH_HAS_TICKETS_CODE,
  unpublishHasTicketsMessage,
  eventUpdateSchema,
  firstIssueMessage,
  nullable,
} from "@/lib/validations";
import { isValidVpa } from "@/lib/upi";
import { getConnectionStatus } from "@/lib/razorpay-connect";
import { isTestModeRefusedHere } from "@/lib/razorpay-oauth";
import { toEventDto, type EventDto } from "@/app/api/_dto";
import { planLimitResponse } from "@/app/api/_plan";
import { checkPublish, loadOrgPlan, paymentModeRefusal } from "@/lib/plans";
import { TIER_ORDER_BY } from "@/lib/tier-order";
import { describeScheduleEdit } from "@/lib/notification-templates";
import {
  onEventCancelled,
  onEventScheduleChanged,
  scheduleWhatsAppDispatch,
} from "@/lib/whatsapp-outbox";
import { revalidatePublicPaths } from "@/lib/revalidate-public";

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

/**
 * DELETE /api/events/[id]. Named so the dashboard's delete card and this handler share one
 * definition of the response, the way `ScannerPinDto` and its card already do.
 */
export type EventDeleteDto = { id: string; deleted: true };

export const GET = withApiErrors(
  async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id } = await ctx.params;

    const event = await prisma.event.findFirst({
      where: { id, orgId: session.orgId },
      include: { ticketTypes: { orderBy: TIER_ORDER_BY } },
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
        registrationClosesAt: true,
        venueName: true,
        venueAddress: true,
        isOnline: true,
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

    /*
     * The same split as the window check above: `eventUpdateSchema` can only compare the two
     * fields it was handed, so a PATCH that moves *only* the end date — or only the deadline —
     * is validated here against the stored other half.
     *
     * A deadline past `endsAt` is a control that does nothing: `takeHold()` refuses every cart
     * once the event ends, whatever this column says. Accepting it would leave an organizer
     * believing registration closes on a date that has no effect.
     */
    const registrationClosesAt =
      input.registrationClosesAt === undefined
        ? current.registrationClosesAt
        : input.registrationClosesAt === null
          ? null
          : new Date(input.registrationClosesAt);
    if (registrationClosesAt !== null && registrationClosesAt > endsAt) {
      return apiError("Registration must close no later than the event ends", 400);
    }

    const nextStatus = input.status;
    // The rail this PATCH is about to leave the event on — the field just supplied if present,
    // otherwise whatever it already was. Needed below regardless of whether `status` itself is
    // being changed, since a caller can flip `paymentMode` and `status` in the same request.
    const nextPaymentMode: PaymentMode = input.paymentMode ?? current.paymentMode;

    // GATEWAY is retired for new choices (2026-12-04). A straggler still on it sends
    // `paymentMode: "GATEWAY"` unchanged with every edit, which is accepted; switching ONTO it is
    // refused. An already-PUBLISHED straggler stays published and keeps selling.
    if (input.paymentMode === "GATEWAY" && current.paymentMode !== "GATEWAY") {
      return NextResponse.json<ApiResponse<never>>(
        { success: false, code: GATEWAY_RETIRED_CODE, error: GATEWAY_RETIRED_MESSAGE },
        { status: 409 }
      );
    }
    // Publishing (not already published) onto the retired rail is refused; the organizer must
    // choose a live rail first. Checked before the tier/VPA checks so the message is the real cause.
    if (
      nextStatus === "PUBLISHED" &&
      current.status !== "PUBLISHED" &&
      nextPaymentMode === "GATEWAY"
    ) {
      return NextResponse.json<ApiResponse<never>>(
        { success: false, code: GATEWAY_RETIRED_CODE, error: GATEWAY_RETIRED_PUBLISH_MESSAGE },
        { status: 409 }
      );
    }

    // Unpublishing removes /e/[slug] (the public loader serves only PUBLISHED/COMPLETED) while
    // every ticket stays valid, so an event with holders needs an explicit acknowledgement.
    // The count is a read before the write and can race a concurrent sale; the loss is an
    // unacknowledged unpublish, not money, so no lock is taken.
    // "Listed" is PUBLISHED *or* COMPLETED — the two statuses the public loader serves
    // (src/components/public/data.ts). Guarding only PUBLISHED let PUBLISHED -> COMPLETED ->
    // DRAFT remove the page in two unguarded steps (review finding, 06/12/2026).
    if (
      (current.status === "PUBLISHED" || current.status === "COMPLETED") &&
      nextStatus === "DRAFT" &&
      input.acknowledgeIssuedTickets !== true
    ) {
      const issued = await prisma.ticket.count({
        where: { eventId: current.id, orgId: session.orgId, status: "ISSUED" },
      });
      if (issued > 0) {
        return NextResponse.json<ApiResponse<never>>(
          {
            success: false,
            code: UNPUBLISH_HAS_TICKETS_CODE,
            error: unpublishHasTicketsMessage(issued),
          },
          { status: 409 }
        );
      }
    }

    if (nextStatus === "PUBLISHED" && current.status !== "PUBLISHED") {
      const activeTiers = await prisma.ticketType.count({
        where: { eventId: current.id, archivedAt: null },
      });
      if (activeTiers === 0) {
        return apiError("Add at least one ticket type before publishing", 409);
      }
    }

    // Plan limits (src/lib/plans.ts) — checked where the organizer configures, never at checkout.
    // Switching ONTO Razorpay Connect is a plan decision whatever the status; an event already on
    // it echoes the value back unchanged with every edit, and that stays accepted. Publishing
    // checks every limit at once, since it is the moment a draft becomes reachable by buyers.
    if (input.paymentMode !== undefined && input.paymentMode !== current.paymentMode) {
      const refusal = paymentModeRefusal(await loadOrgPlan(session.orgId), input.paymentMode);
      if (refusal) return planLimitResponse(refusal);
    }
    if (nextStatus === "PUBLISHED" && current.status !== "PUBLISHED") {
      const refusal = await checkPublish({
        orgId: session.orgId,
        eventId: current.id,
        paymentMode: nextPaymentMode,
        endsAt,
      });
      if (refusal) return planLimitResponse(refusal);
    }

    // A UPI_VPA event whose organization has no usable collection VPA cannot take a single
    // rupee once it is live — every checkout on it would fail at `createPendingOrder()`'s own
    // `UPI_NOT_CONFIGURED` guard, or worse, render a payment page addressed to nobody if that
    // guard were ever bypassed. This is a cross-table check (`Event.paymentMode` and
    // `Organization.collectionVpa` live on different tables) and prisma/schema.prisma is
    // explicit that it has to live here, in application code — Postgres has no cross-row
    // CHECK short of a trigger, and a DRAFT event is allowed to have no VPA yet.
    //
    // Checked whenever the event WILL BE live on UPI after this PATCH: publishing one, or moving
    // an already-PUBLISHED one onto UPI. The second case used to be unchecked, and it is exactly
    // what a gateway straggler's organizer is told to do (2026-12-04, GATEWAY_RETIRED) — so a
    // live page could be switched onto a rail that refuses every paid cart.
    const enteringUpiRail =
      nextPaymentMode === "UPI_VPA" &&
      (nextStatus ?? current.status) === "PUBLISHED" &&
      (current.status !== "PUBLISHED" || current.paymentMode !== "UPI_VPA");
    if (enteringUpiRail) {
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

    // The Razorpay Connect rail needs a live connection to take a rupee, the same cross-table
    // invariant as `collectionVpa` above (Event and RazorpayConnection are different tables, so
    // only application code can state it). It is checked whenever the event WILL BE live on that
    // rail after this PATCH: publishing one, or moving an already-PUBLISHED one onto it. A DRAFT
    // may name the rail before the organizer has connected.
    const willBePublished = (nextStatus ?? current.status) === "PUBLISHED";
    const enteringConnectRail =
      nextPaymentMode === "RAZORPAY_CONNECT" &&
      willBePublished &&
      (current.status !== "PUBLISHED" || current.paymentMode !== "RAZORPAY_CONNECT");
    if (enteringConnectRail) {
      const connection = await getConnectionStatus(session.orgId);
      if (!connection?.connected) {
        return NextResponse.json<ApiResponse<never>>(
          {
            success: false,
            code: "GATEWAY_NOT_CONNECTED",
            error:
              "This event collects payment through your own Razorpay account, but none is connected. Connect Razorpay under Settings before publishing.",
          },
          { status: 409 }
        );
      }
      // A TEST-mode connection cannot sell real tickets on a production deploy: its Checkout
      // takes fake cards, and the webhook would mint against money that never existed.
      if (isTestModeRefusedHere(connection.mode)) {
        return NextResponse.json<ApiResponse<never>>(
          {
            success: false,
            code: "GATEWAY_TEST_MODE",
            error:
              "Your Razorpay account is connected in test mode, which cannot take real payments. Reconnect it in live mode under Settings before publishing.",
          },
          { status: 409 }
        );
      }
    }

    // What attendees were told: the date, time and venue. Only a real change to one of them bumps
    // `scheduleVersion`, so fixing a typo in the description never messages anybody.
    const scheduleChange = describeScheduleEdit(current, {
      startsAt: input.startsAt ? startsAt : undefined,
      endsAt: input.endsAt ? endsAt : undefined,
      venueName: nullable(input.venueName),
      venueAddress: nullable(input.venueAddress),
      isOnline: input.isOnline,
    });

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
          transfersEnabled: input.transfersEnabled,
          hiddenFromPublic: input.hiddenFromPublic,
          attendeeGroupUrl: nullable(input.attendeeGroupUrl),
          // `null` clears the deadline; `undefined` leaves it alone. Recomputed above rather
          // than passed straight through, because the check needs the merged value.
          registrationClosesAt:
            input.registrationClosesAt === undefined ? undefined : registrationClosesAt,
          // Not settable here — the PIN is hashed and has its own endpoint. See the note in
          // POST /api/events and PLAN-REFUNDS-SCANNER.md §S0/§S1.
          status: nextStatus,
          ...statusTimestamps(current.status, nextStatus),
          ...(scheduleChange ? { scheduleVersion: { increment: 1 } } : {}),
        },
        include: {
          ticketTypes: { orderBy: TIER_ORDER_BY },
          org: { select: { slug: true } },
        },
      });

      // WhatsApp (src/lib/whatsapp-outbox.ts). Each call is one UPDATE that cancels what is still
      // queued plus, when the event has bookings, one fan-out job row — never a loop over
      // attendees. The fan-out runs after this response has gone out. Neither call throws.
      const cancelledNow = event.status === "CANCELLED" && current.status !== "CANCELLED";
      if (cancelledNow) {
        await onEventCancelled({
          orgId: session.orgId,
          eventId: event.id,
          cancelledAt: event.cancelledAt ?? new Date(),
          scheduleVersion: event.scheduleVersion,
        });
        scheduleWhatsAppDispatch(`event ${event.id} cancelled`);
      } else if (scheduleChange && event.status !== "CANCELLED") {
        await onEventScheduleChanged({
          orgId: session.orgId,
          eventId: event.id,
          scheduleVersion: event.scheduleVersion,
          change: scheduleChange,
        });
        scheduleWhatsAppDispatch(`event ${event.id} rescheduled`);
      }

      // QA D9: hiding or listing an event changes what `/` and the org page list, so refresh
      // them now rather than after their five-minute ISR window. Never throws.
      if (input.hiddenFromPublic !== undefined) {
        const orgSlug = event.org?.slug;
        revalidatePublicPaths(["/", `/e/${event.slug}`, ...(orgSlug ? [`/o/${orgSlug}`] : [])]);
      }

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

    return apiOk<EventDeleteDto>({ id: event.id, deleted: true });
  }
);

/**
 * `publishedAt` means "live since", not "was published once" — unpublishing clears it so a
 * DRAFT event never carries a stale live-since date into the discovery feed.
 *
 * `cancelledAt` is the same promise in the other direction: it means "cancelled", not "was
 * cancelled once". **Both** ways out of CANCELLED therefore clear it. The PUBLISHED branch
 * always did; the DRAFT branch did not, and that mattered the moment the dashboard grew a
 * Reopen button — `loadScannerEvents()` buckets on `cancelledAt: null`, so an event reopened to
 * DRAFT kept sorting with the finished ones on `/dashboard/scan`, which is where an organizer
 * goes to find the door PIN for an event that is back on.
 */
function statusTimestamps(
  from: EventStatus,
  to: EventStatus | undefined
): { publishedAt?: Date | null; cancelledAt?: Date | null } {
  if (!to || to === from) return {};
  if (to === "PUBLISHED") return { publishedAt: new Date(), cancelledAt: null };
  if (to === "CANCELLED") return { cancelledAt: new Date() };
  if (to === "DRAFT") return { publishedAt: null, cancelledAt: null };
  return {};
}
