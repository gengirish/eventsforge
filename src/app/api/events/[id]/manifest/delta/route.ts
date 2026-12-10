import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { apiError, apiOk, requireScannerAccess, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getSigningKeys, manifestHmacFor } from "@/lib/tickets";
import { manifestHmacForMeal } from "@/lib/meal-coupons";
import { checkedInByLabel } from "@/lib/checkin";
import { MANIFEST_DELTA_LIMIT } from "@/lib/constants";
import { firstIssueMessage, manifestDeltaQuerySchema } from "@/lib/validations";
import type {
  EventManifestDeltaDto,
  ManifestMealDto,
  ManifestRevocationDto,
  ManifestTicketDto,
} from "@/app/api/_dto";

/**
 * GET /api/events/[id]/manifest/delta?since=<parent manifest's issuedAt> — additions, revocations and renames.
 * PLAN-REFUNDS-SCANNER.md §S3.
 *
 * The stale-manifest problem stated honestly: a ticket refunded *after* a scanner downloaded
 * `GET /api/events/[id]/manifest` still verifies offline and shows green there — unavoidable in
 * an offline-first design. This is what shortens that window to seconds whenever the scanner
 * has any connectivity: it pulls this on every reconnect and drops anything it names from its
 * local cache. It does not close the window by itself — the check-in endpoint's server-side
 * conditional update (`POST /api/tickets/[id]/checkin`) is the actual backstop that rejects an
 * offline-queued check-in against an already-refunded ticket at flush time; this only makes
 * the *scanner's own display* catch up sooner.
 *
 * Same authorization and the same middleware caveat as the parent manifest route — see that
 * file's header.
 */

type Ctx = { params: Promise<{ id: string }> };

/** Bounds one response; a `since` far enough in the past to exceed this returns a partial
 * list rather than an unbounded payload. `since` is normally "the last delta, minus an overlap",
 * i.e. recent, so this is a defensive cap, not the expected path. The scanner treats a list of
 * exactly this length as truncated and re-fetches the full manifest instead of paging a delta. */
const DELTA_LIMIT = MANIFEST_DELTA_LIMIT;

const REVOKED_STATUSES = ["REFUNDED", "VOIDED"] as const;

/** What a full `ManifestTicketDto` needs, shared by `renamed` and `added`. */
const DELTA_TICKET_SELECT = {
  id: true,
  code: true,
  attendeeName: true,
  ticketType: { select: { name: true } },
  mealCoupons: { select: { id: true, code: true, redeemedAt: true } },
  checkedInAt: true,
  checkInSource: true,
  checkedInBy: { select: { name: true, email: true } },
} as const;

export const GET = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const { id: eventId } = await ctx.params;
  await requireScannerAccess(eventId);

  const keys = getSigningKeys();
  const signingKey = keys[0];
  if (!signingKey) {
    return apiError("Ticket signing is not configured", 503);
  }

  const parsed = manifestDeltaQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams)
  );
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const since = new Date(parsed.data.since);
  // The cut is taken BEFORE any query. Taken after, a check-in stamped just before the reads
  // but committed just after them is in neither this response nor (being older than the cut)
  // any later one. The scanner also asks from MANIFEST_DELTA_OVERLAP_MS before this, for
  // commit latency and clock skew between instances.
  const issuedAt = new Date().toISOString();

  const rows = await prisma.ticket.findMany({
    where: {
      eventId,
      status: { in: [...REVOKED_STATUSES] },
      updatedAt: { gt: since },
    },
    select: { id: true, status: true },
    orderBy: { updatedAt: "asc" },
    take: DELTA_LIMIT,
  });

  const revoked: ManifestRevocationDto[] = rows.map((t) => ({
    id: t.id,
    status: t.status as "REFUNDED" | "VOIDED",
  }));

  /*
   * Renames — a ticket that changed hands since `since`.
   *
   * Without this, door staff running a manifest downloaded before the hand-over see the previous
   * holder's name while a different person stands in front of them. The ticket itself scans
   * fine (the QR is keyed on the ticket id and survives a transfer), so the failure is purely
   * human: staff are told to check the name, the name is wrong, and they turn away someone
   * holding a valid ticket.
   *
   * Scoped by a CLAIMED transfer rather than by `Ticket.updatedAt`: a check-in bumps updatedAt
   * too, so during an event that predicate would return most of the list on every reconnect.
   */
  const renamedRows = await prisma.ticket.findMany({
    where: {
      eventId,
      status: "ISSUED",
      transfers: { some: { status: "CLAIMED", claimedAt: { gt: since } } },
    },
    select: DELTA_TICKET_SELECT,
    orderBy: { id: "asc" },
    take: DELTA_LIMIT,
  });

  const renamed: ManifestTicketDto[] = renamedRows.map((t) => ({
    id: t.id,
    // Unchanged by a transfer — same ticket id, same signature. Recomputed from the one shared
    // helper so it cannot drift from what the parent manifest emitted for this ticket.
    hmac: manifestHmacFor(t.id, signingKey.version),
    code: t.code,
    name: t.attendeeName,
    tierName: t.ticketType.name,
    checkedInAt: t.checkedInAt?.toISOString() ?? null,
    checkedInBy: t.checkedInAt ? checkedInByLabel(t) : null,
  }));

  /*
   * Additions — tickets that became ISSUED after the cached list was cut.
   *
   * The scanner only ever full-syncs on first load or when a human presses refresh; every
   * automatic sync is a delta. So without this branch a manifest goes permanently stale the
   * moment one more ticket sells, and the door refuses every later attendee as unknown. That
   * failure is not theoretical — see PRODUCTION-HARDENING 1.9.
   */
  const addedRows = await prisma.ticket.findMany({
    where: { eventId, status: "ISSUED", createdAt: { gt: since } },
    select: DELTA_TICKET_SELECT,
    orderBy: { id: "asc" },
    take: DELTA_LIMIT,
  });

  const added: ManifestTicketDto[] = addedRows.map((t) => ({
    id: t.id,
    hmac: manifestHmacFor(t.id, signingKey.version),
    code: t.code,
    name: t.attendeeName,
    tierName: t.ticketType.name,
    checkedInAt: t.checkedInAt?.toISOString() ?? null,
    checkedInBy: t.checkedInAt ? checkedInByLabel(t) : null,
  }));

  /*
   * Meal coupons — the `MealCoupon` analogue of `added`/`renamed`/`revoked` above.
   *
   * `mealsAdded` covers both a genuinely new ticket's coupon (mirrors `added`) and a renamed
   * ticket's coupon whose `name` snapshot just went stale the same way the ticket's did (mirrors
   * `renamed`) — a single upsert-by-`couponId` list, same shape as `ManifestMealDto` on the
   * parent manifest, so the scanner's merge code needs no second case.
   */
  const mealsAdded: ManifestMealDto[] = [...addedRows, ...renamedRows].flatMap((t) =>
    t.mealCoupons.map((coupon) => ({
      couponId: coupon.id,
      code: coupon.code,
      ticketId: t.id,
      name: t.attendeeName,
      hmac: manifestHmacForMeal(coupon.id, signingKey.version),
      redeemedAt: coupon.redeemedAt?.toISOString() ?? null,
    }))
  );

  /*
   * Coupons collected since `since` — mirrors `revoked` for tickets. A coupon redeemed at one
   * food stall must show as gone at every other stall's cached manifest within seconds of
   * reconnecting, the same stale-cache problem `revoked` exists to shorten for a refunded ticket.
   */
  const redeemedRows = await prisma.mealCoupon.findMany({
    where: { eventId, redeemedAt: { gt: since } },
    select: { id: true, redeemedAt: true },
    orderBy: { redeemedAt: "asc" },
    take: DELTA_LIMIT,
  });
  // `redeemedAt: { gt: since }` guarantees every row here has a non-null `redeemedAt` — the
  // `!` documents that filter rather than working around a real possibility of null.
  const redeemed = redeemedRows.map((c) => ({
    couponId: c.id,
    redeemedAt: c.redeemedAt!.toISOString(),
  }));

  /*
   * Check-ins since `since`, from any scanner — mirrors `redeemed` above
   * (docs/scanner/PROPOSAL-progress.md §A). With it, a ticket admitted at gate 1 refuses amber at
   * gate 2 even while gate 2 is offline, instead of a provisional green the server overturns on
   * sync; and every phone's progress bar counts the whole event.
   *
   * ISSUED only: a ticket checked in and then refunded is already in `revoked`, which outranks
   * this. `@@index([eventId, checkedInAt])` makes it a range scan.
   */
  const checkedInRows = await prisma.ticket.findMany({
    where: { eventId, status: "ISSUED", checkedInAt: { gt: since } },
    select: {
      id: true,
      checkedInAt: true,
      checkInSource: true,
      checkedInBy: { select: { name: true, email: true } },
    },
    orderBy: { checkedInAt: "asc" },
    take: DELTA_LIMIT,
  });
  const checkedIn = checkedInRows.map((t) => ({
    ticketId: t.id,
    // Non-null by the `gt` filter, as with `redeemedAt` above.
    checkedInAt: t.checkedInAt!.toISOString(),
    by: checkedInByLabel(t),
  }));

  const unsigned = {
    eventId,
    keyVersion: signingKey.version,
    issuedAt,
    added,
    revoked,
    renamed,
    mealsAdded,
    redeemed,
    checkedIn,
  };

  return apiOk<EventManifestDeltaDto>({
    ...unsigned,
    signature: crypto
      .createHmac("sha256", signingKey.secret)
      .update(JSON.stringify(unsigned), "utf8")
      .digest("base64url"),
  });
});
