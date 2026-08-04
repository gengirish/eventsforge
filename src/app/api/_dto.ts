import type {
  AdminRole,
  EventCategory,
  EventStatus,
  FeeBearer,
  Organization,
  Event as PrismaEvent,
  TicketType,
} from "@prisma/client";

/**
 * The wire contract. `ef-ui` imports these types (type-only, so nothing server-side is pulled
 * into a client bundle) and builds its forms and tables against them.
 *
 * Underscore-prefixed and not named `route.ts`, so Next never routes it.
 *
 * Two rules this file exists to enforce:
 *   1. Every date crosses the wire as an ISO 8601 string. `NextResponse.json` would do that
 *      silently, but then the declared type would be `Date` and lie to the client. The mappers
 *      convert explicitly so the type is the truth.
 *   2. A DTO is an allowlist, never `...row`. `scannerPinHash`, payout details and the
 *      inventory counters only appear where they are meant to.
 */

const iso = (d: Date): string => d.toISOString();
const isoOrNull = (d: Date | null): string | null => (d ? d.toISOString() : null);

// ─────────────────────────────────────────────────────────────────────────────
// Organization
// ─────────────────────────────────────────────────────────────────────────────

/** Public-ish organization profile. Every admin, whatever their role, may read this. */
export type OrgDto = {
  id: string;
  name: string;
  slug: string;
  about: string | null;
  logoUrl: string | null;
  website: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  verified: boolean;
  createdAt: string;
  /**
   * Fee configuration and payout details. `null` for anyone below OWNER — the fields are
   * absent from the payload entirely rather than blanked, so a UI cannot render an empty
   * form and imply the values are unset.
   */
  finance: OrgFinanceDto | null;
};

export type OrgFinanceDto = {
  platformFeeBps: number;
  platformFeeFlatPaise: number;
  feeBearer: FeeBearer;
  payoutAccountName: string | null;
  payoutAccountLast4: string | null;
  payoutIfsc: string | null;
};

export function toOrgDto(org: Organization, includeFinance: boolean): OrgDto {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    about: org.about,
    logoUrl: org.logoUrl,
    website: org.website,
    supportEmail: org.supportEmail,
    supportPhone: org.supportPhone,
    verified: org.verified,
    createdAt: iso(org.createdAt),
    finance: includeFinance
      ? {
          platformFeeBps: org.platformFeeBps,
          platformFeeFlatPaise: org.platformFeeFlatPaise,
          feeBearer: org.feeBearer,
          payoutAccountName: org.payoutAccountName,
          payoutAccountLast4: org.payoutAccountLast4,
          payoutIfsc: org.payoutIfsc,
        }
      : null,
  };
}

/** POST /api/org/bootstrap */
export type OrgBootstrapDto = {
  orgId: string;
  slug: string;
  adminId: string;
  role: AdminRole;
};

// ─────────────────────────────────────────────────────────────────────────────
// TicketType
// ─────────────────────────────────────────────────────────────────────────────

export type TierDto = {
  id: string;
  eventId: string;
  name: string;
  description: string | null;
  pricePaise: number;
  sortOrder: number;
  quantityTotal: number;
  /**
   * Read-only here. Only `src/lib/inventory.ts` (phase 3) writes these — no route does.
   * Exposed because the tier editor has to show why a reduction was refused.
   */
  quantityHeld: number;
  quantitySold: number;
  quantityAvailable: number;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt: string | null;
  salesEndAt: string | null;
  hidden: boolean;
  archivedAt: string | null;
};

export function toTierDto(tier: TicketType): TierDto {
  return {
    id: tier.id,
    eventId: tier.eventId,
    name: tier.name,
    description: tier.description,
    pricePaise: tier.pricePaise,
    sortOrder: tier.sortOrder,
    quantityTotal: tier.quantityTotal,
    quantityHeld: tier.quantityHeld,
    quantitySold: tier.quantitySold,
    quantityAvailable: Math.max(
      0,
      tier.quantityTotal - tier.quantityHeld - tier.quantitySold
    ),
    minPerOrder: tier.minPerOrder,
    maxPerOrder: tier.maxPerOrder,
    salesStartAt: isoOrNull(tier.salesStartAt),
    salesEndAt: isoOrNull(tier.salesEndAt),
    hidden: tier.hidden,
    archivedAt: isoOrNull(tier.archivedAt),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Event
// ─────────────────────────────────────────────────────────────────────────────

/** Row shape for the dashboard event list. Deliberately lighter than `EventDto`. */
export type EventListItemDto = {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  bannerUrl: string | null;
  category: EventCategory;
  status: EventStatus;
  startsAt: string;
  endsAt: string;
  timezone: string;
  isOnline: boolean;
  city: string | null;
  venueName: string | null;
  publishedAt: string | null;
  tierCount: number;
  createdAt: string;
};

export type EventDto = EventListItemDto & {
  description: string | null;
  onlineUrl: string | null;
  venueAddress: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Whether a door PIN is configured. The PIN itself — and its hash — never leaves the
   * database; only this boolean and the timestamp below do. */
  hasScannerPin: boolean;
  /** When the current PIN was set, powering "PIN set DD/MM/YYYY" in the dashboard. `null`
   * when no PIN has ever been set. Written only by `setEventScannerPin()`
   * (src/lib/auth.ts) via `PUT /api/events/[id]/scanner-pin`. */
  scannerPinSetAt: string | null;
  cancelledAt: string | null;
  updatedAt: string;
  tiers: TierDto[];
};

export function toEventListItemDto(
  event: PrismaEvent & { _count?: { ticketTypes: number } }
): EventListItemDto {
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    summary: event.summary,
    bannerUrl: event.bannerUrl,
    category: event.category,
    status: event.status,
    startsAt: iso(event.startsAt),
    endsAt: iso(event.endsAt),
    timezone: event.timezone,
    isOnline: event.isOnline,
    city: event.city,
    venueName: event.venueName,
    publishedAt: isoOrNull(event.publishedAt),
    tierCount: event._count?.ticketTypes ?? 0,
    createdAt: iso(event.createdAt),
  };
}

export function toEventDto(
  event: PrismaEvent & { ticketTypes?: TicketType[] }
): EventDto {
  const tiers = event.ticketTypes ?? [];
  return {
    ...toEventListItemDto({ ...event, _count: { ticketTypes: tiers.length } }),
    description: event.description,
    onlineUrl: event.onlineUrl,
    venueAddress: event.venueAddress,
    state: event.state,
    pincode: event.pincode,
    latitude: event.latitude,
    longitude: event.longitude,
    hasScannerPin: Boolean(event.scannerPinHash),
    scannerPinSetAt: isoOrNull(event.scannerPinSetAt),
    cancelledAt: isoOrNull(event.cancelledAt),
    updatedAt: iso(event.updatedAt),
    tiers: tiers.map(toTierDto),
  };
}

/** GET /api/events */
export type EventListDto = {
  events: EventListItemDto[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * Message for a refused `quantityTotal` reduction.
 *
 * `ApiResponse` has exactly two branches and the failure branch carries a string, so the
 * numbers go in the sentence rather than in a sibling field — the union stays the one shape
 * every handler returns. The tier editor can show this verbatim, which is the difference
 * between a usable error and a support ticket.
 *
 * These are counts of the caller's own tickets, not record ids, so nothing leaks.
 */
export function tierCapacityConflictMessage(t: {
  quantityHeld: number;
  quantitySold: number;
}): string {
  const floor = t.quantitySold + t.quantityHeld;
  return `Capacity cannot go below ${floor} — ${t.quantitySold} sold and ${t.quantityHeld} currently held`;
}
