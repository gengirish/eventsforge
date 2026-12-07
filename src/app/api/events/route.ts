import { NextResponse, type NextRequest } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { Prisma } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  GATEWAY_RETIRED_CODE,
  GATEWAY_RETIRED_MESSAGE,
  eventCreateSchemaAt,
  eventListQuerySchema,
  firstIssueMessage,
  nullable,
  slugify,
} from "@/lib/validations";
import {
  toEventDto,
  toEventListItemDto,
  type EventDto,
  type EventListDto,
} from "@/app/api/_dto";
import { planLimitResponse } from "@/app/api/_plan";
import { paymentModeRefusal } from "@/lib/plans";

/**
 * GET  /api/events — org-scoped list. MANAGER+.
 * POST /api/events — create a DRAFT event. MANAGER+.
 *
 * Every query below carries an explicit `orgId: session.orgId` (BLUEPRINT.md §3.1). There is
 * no Prisma middleware doing it invisibly, and there is no code path where an org id arrives
 * from the request.
 */

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("MANAGER");

  const parsed = eventListQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams)
  );
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { status, q, limit, offset } = parsed.data;

  const where: Prisma.EventWhereInput = {
    orgId: session.orgId,
    ...(status ? { status } : {}),
    ...(q ? { title: { contains: q, mode: "insensitive" as const } } : {}),
  };

  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where,
      orderBy: [{ startsAt: "desc" }],
      take: limit,
      skip: offset,
      include: { _count: { select: { ticketTypes: true } } },
    }),
    prisma.event.count({ where }),
  ]);

  return apiOk<EventListDto>({
    events: events.map(toEventListItemDto),
    total,
    limit,
    offset,
  });
});

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("MANAGER");

  const raw = await req.json().catch(() => null);
  const parsed = eventCreateSchemaAt(new Date()).safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  const slug = input.slug ?? slugify(input.title);
  if (slug.length < 3) {
    return apiError("Choose a URL with at least 3 letters or numbers", 400);
  }

  // `Event.paymentMode` seeds from `Organization.defaultPaymentMode` when the request does not
  // name one — the column default (`UPI_VPA`) is the *backfill* value for rows written before
  // this setting existed, per the schema note; a live create must read the org's actual
  // preference, or an organizer who set their default to Razorpay Connect would still get UPI_VPA
  // events. GATEWAY is retired for new choices (2026-12-04): neither an explicit body value nor a
  // stale org default may create a new event on it.
  const org = await prisma.organization.findUnique({
    where: { id: session.orgId },
    select: { defaultPaymentMode: true, plan: true },
  });
  if (!org) return apiError("Organization not found", 404);

  const paymentMode = input.paymentMode ?? org.defaultPaymentMode;
  if (paymentMode === "GATEWAY") {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, code: GATEWAY_RETIRED_CODE, error: GATEWAY_RETIRED_MESSAGE },
      { status: 409 }
    );
  }
  // Plan limit: a FREE org cannot start an event on Razorpay Connect — explicitly, or through a
  // default set while it was on a larger plan. Refused rather than silently moved to UPI.
  const planRefusal = paymentModeRefusal(org.plan, paymentMode);
  if (planRefusal) return planLimitResponse(planRefusal);

  try {
    const event = await prisma.event.create({
      data: {
        // Never from the body. The one line this whole section of the blueprint is about.
        orgId: session.orgId,
        slug,
        title: input.title,
        paymentMode,
        // Absent leaves the column default (true) — every event before this field existed.
        transfersEnabled: input.transfersEnabled ?? undefined,
        attendeeGroupUrl: nullable(input.attendeeGroupUrl),
        registrationClosesAt: input.registrationClosesAt
          ? new Date(input.registrationClosesAt)
          : null,
        summary: nullable(input.summary),
        description: nullable(input.description),
        bannerUrl: nullable(input.bannerUrl),
        category: input.category ?? "OTHER",
        // Parsed from an ISO string with an explicit offset, so this is a real instant.
        // `timezone` is stored beside it and is what the venue actually runs on — no code
        // path here reads the server's zone.
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        timezone: input.timezone ?? "Asia/Kolkata",
        isOnline: input.isOnline ?? false,
        onlineUrl: nullable(input.onlineUrl),
        venueName: nullable(input.venueName),
        venueAddress: nullable(input.venueAddress),
        city: nullable(input.city),
        state: nullable(input.state),
        pincode: nullable(input.pincode),
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        // The scanner PIN is deliberately NOT settable here. Migration 0003 replaced the
        // plaintext `scannerPin` column with `scannerPinHash`, and a PIN must be hashed
        // before it is stored — so it is set through its own endpoint,
        // `PUT /api/events/[id]/scanner-pin`, not smuggled in with the rest of the event
        // body. `eventCreateSchema` no longer even declares the field (a trap it used to be:
        // it validated a PIN, and this route silently discarded it). See
        // PLAN-REFUNDS-SCANNER.md §S0/§S1.
        // status stays DRAFT. Publishing is PATCH /api/events/[id] { status: "PUBLISHED" }.
      },
      include: { ticketTypes: true },
    });

    return apiOk<EventDto>(toEventDto(event), 201);
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      // Event.slug is globally unique — it is the public /e/[slug] URL.
      return apiError("That event URL is already taken", 409);
    }
    throw err;
  }
});
