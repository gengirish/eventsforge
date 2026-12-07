import { cache } from "react";
import type { TicketStatus } from "@prisma/client";

/**
 * The read behind `/t/[token]`.
 *
 * Kept separate from `data.ts` because the access model is different in a way that is easy to
 * get wrong by analogy. The public event pages are scoped by `status: "PUBLISHED"` — anyone may
 * read them. This page is scoped by a **32-byte bearer token** and shows one specific person's
 * ticket, so the question is not "may this be public" but "what may the holder of this token
 * see". Everything below is that answer, as an allowlist.
 *
 * What is deliberately absent, and would be a leak if it were not:
 *   - the buyer's email and phone (the *attendee's* name is shown; the purchaser's contact
 *     details are not the ticket holder's business when they differ)
 *   - anything about the order's money — totals, fees, promo codes, the payment id
 *   - `Event.onlineUrl` — actually shown, and the one exception, because a ticket holder for an
 *     online event is precisely who it is for. It appears nowhere else in the product.
 *   - `Event.scannerPin`, any other ticket in the same order, and the org's finance block
 *
 * Same dynamic `prisma` import as `data.ts`: this route must not construct a client while it is
 * merely being linked into a build that has no `DATABASE_URL`.
 */
async function db() {
  const { prisma } = await import("@/lib/prisma");
  return prisma;
}

/**
 * Mirrors the public loader's filter in `src/components/public/data.ts` (`status: { in:
 * ["PUBLISHED", "COMPLETED"] }`): only those statuses have a public `/e/[slug]` page.
 */
export function isEventListed(status: string): boolean {
  return status === "PUBLISHED" || status === "COMPLETED";
}

export type WalletTicket = {
  id: string;
  code: string;
  status: TicketStatus;
  attendeeName: string;
  checkedInAt: Date | null;
  tierName: string;
  event: {
    slug: string;
    title: string;
    startsAt: string;
    endsAt: string;
    timezone: string;
    isOnline: boolean;
    /** Ticket holders only. The whole reason this page needs a bearer token. */
    onlineUrl: string | null;
    venueName: string | null;
    venueAddress: string | null;
    city: string | null;
    state: string | null;
    pincode: string | null;
    /** Powers the map pin. A lat/lng beats a geocoded address string, which can resolve to the
     * wrong road of the same name — and on the day of the event that is a missed door. */
    latitude: number | null;
    longitude: number | null;
    cancelled: boolean;
    /** Whether `/e/[slug]` resolves — see `isEventListed`. False means a link there would 404. */
    listed: boolean;
    /** `Event.transfersEnabled`. False hides the hand-over offer — see `transferDisabledReason`. */
    transfersEnabled: boolean;
    /** `Event.attendeeGroupUrl`. Ticket holders only, like `onlineUrl`, and withheld the same way
     *  once the ticket is no longer `ISSUED`. */
    attendeeGroupUrl: string | null;
  };
  org: {
    name: string;
    slug: string;
    supportEmail: string | null;
    logoUrl: string | null;
    /** `#rrggbb` or null — see `src/components/brand.ts`. Never rendered without sanitising it
     * there first, even though the DB also CHECKs it. */
    brandColor: string | null;
  };
};

/**
 * `cache()`d so the page and `generateMetadata` share one query, matching `loadPublicEvent`.
 *
 * A token that matches nothing returns `null` and the page 404s. There is no rate limit on
 * guessing here and none is needed: the token is 32 random bytes (256 bits), so an attacker
 * enumerating it is not a threat model, it is a physics problem.
 */
export const loadWalletTicket = cache(async (token: string): Promise<WalletTicket | null> => {
  if (!token || token.length < 16) return null;

  const prisma = await db();
  const row = await prisma.ticket.findUnique({
    where: { token },
    select: {
      id: true,
      code: true,
      status: true,
      attendeeName: true,
      checkedInAt: true,
      ticketType: { select: { name: true } },
      event: {
        select: {
          slug: true,
          title: true,
          startsAt: true,
          endsAt: true,
          transfersEnabled: true,
          attendeeGroupUrl: true,
          timezone: true,
          isOnline: true,
          onlineUrl: true,
          venueName: true,
          venueAddress: true,
          city: true,
          state: true,
          pincode: true,
          latitude: true,
          longitude: true,
          status: true,
        },
      },
      org: {
        select: { name: true, slug: true, supportEmail: true, logoUrl: true, brandColor: true },
      },
    },
  });

  if (!row) return null;

  return {
    id: row.id,
    code: row.code,
    status: row.status,
    attendeeName: row.attendeeName,
    checkedInAt: row.checkedInAt,
    tierName: row.ticketType.name,
    event: {
      slug: row.event.slug,
      title: row.event.title,
      startsAt: row.event.startsAt.toISOString(),
      endsAt: row.event.endsAt.toISOString(),
      timezone: row.event.timezone,
      isOnline: row.event.isOnline,
      // Withheld once the ticket is no longer valid: a refunded ticket must not keep working
      // as a joining link for an online event.
      onlineUrl: row.status === "ISSUED" ? row.event.onlineUrl : null,
      venueName: row.event.venueName,
      venueAddress: row.event.venueAddress,
      city: row.event.city,
      state: row.event.state,
      pincode: row.event.pincode,
      latitude: row.event.latitude,
      longitude: row.event.longitude,
      // A cancelled event still shows the ticket — the holder needs to see what happened to
      // it, and hiding it would look like the ticket vanished.
      cancelled: row.event.status === "CANCELLED",
      listed: isEventListed(row.event.status),
      transfersEnabled: row.event.transfersEnabled,
      // Same rule as `onlineUrl` above: a refunded or voided ticket must not keep working as a
      // way into the attendees' group.
      attendeeGroupUrl: row.status === "ISSUED" ? row.event.attendeeGroupUrl : null,
    },
    org: row.org,
  };
});
