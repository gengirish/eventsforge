import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { apiError, apiOk, requireScannerAccess, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getSigningKeys, signTicketQr } from "@/lib/tickets";
import { firstIssueMessage, manifestQuerySchema } from "@/lib/validations";
import type { EventManifestDto, ManifestTicketDto } from "@/app/api/_dto";

/**
 * GET /api/events/[id]/manifest — the scanner's offline verification set.
 * PLAN-REFUNDS-SCANNER.md §S3.
 *
 * `ISSUED` tickets only — a refunded or voided ticket must not appear at all, which is the
 * whole reason `Ticket.status` is filtered here rather than left for the client to interpret.
 *
 * Authorized by `requireScannerAccess(eventId)` (src/lib/auth.ts), which accepts either a
 * Clerk SCANNER+ session scoped to this event's org, or the event-scoped PIN token minted by
 * `POST /api/scan/[eventId]/auth`. **`src/middleware.ts` currently routes every
 * `/api/events(.*)` path through the Clerk-required matcher** — see this handoff's BLOCKED
 * section: a PIN-only door volunteer cannot reach this route at all until that file adds
 * `/api/events/(.*)/manifest(.*)` to `isSelfVerifyingRoute`, the same fix S1 already made for
 * `/api/tickets/(.*)/checkin`. `src/middleware.ts` is outside this change's file list.
 *
 * The manifest is itself HMAC-signed (`signature`, over the rest of the object) so a tampered
 * IndexedDB cache is detectable without a network round trip — a browser cache is not a trust
 * boundary. Each ticket also carries its own truncated QR HMAC (`hmac`, from `signTicketQr()`)
 * so the scanner can verify a *scanned* code against the cached manifest by string comparison
 * alone, never needing the signing secret itself.
 *
 * Keyset-paginated ascending by id, `limit` capped at 10,000 (`manifestQuerySchema`) — see
 * that schema's doc comment for the size reasoning. A typical event fits in one page
 * (`nextCursor: null`); the scanner loops on `nextCursor` for anything bigger.
 */

type Ctx = { params: Promise<{ id: string }> };

/** Matches the PIN token TTL (`src/lib/auth.ts`) — both are reasonable "before you need
 * connectivity again" windows for the same offline-first door device. */
const MANIFEST_TTL_SECONDS = 12 * 60 * 60;

/** ~144 bits of the full base64url SHA-256 digest — enough to make a forged entry infeasible
 * while keeping the per-ticket payload small (PLAN-REFUNDS-SCANNER.md §S3's size note). */
const HMAC_TRUNC_CHARS = 24;

const MANIFEST_TICKET_SELECT = {
  id: true,
  code: true,
  attendeeName: true,
  ticketType: { select: { name: true } },
} as const;

export const GET = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const { id: eventId } = await ctx.params;
  // Throws (401/403) on a bad or missing credential — see the file header on why the
  // middleware boundary this depends on is not yet in place for the PIN branch.
  await requireScannerAccess(eventId);

  const keys = getSigningKeys();
  const signingKey = keys[0];
  if (!signingKey) {
    // Mirrors `signTicketQr()`'s degrade-not-throw posture, but there is nothing useful to
    // serve without a key — every entry's `hmac` would be unverifiable — so this is the one
    // place that surfaces it as a client-facing error rather than an empty/null field.
    return apiError("Ticket signing is not configured", 503);
  }

  const parsed = manifestQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams)
  );
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { cursor, limit } = parsed.data;

  const rows = await prisma.ticket.findMany({
    where: { eventId, status: "ISSUED" },
    select: MANIFEST_TICKET_SELECT,
    orderBy: { id: "asc" },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (page[page.length - 1]?.id ?? null) : null;

  const tickets: ManifestTicketDto[] = page.map((ticket) => ({
    id: ticket.id,
    hmac: qrHmacFor(ticket.id, signingKey.version),
    code: ticket.code,
    name: ticket.attendeeName,
    tierName: ticket.ticketType.name,
  }));

  const issuedAt = new Date().toISOString();
  const unsigned = {
    eventId,
    keyVersion: signingKey.version,
    issuedAt,
    ttlSeconds: MANIFEST_TTL_SECONDS,
    tickets,
    nextCursor,
  };

  return apiOk<EventManifestDto>({
    ...unsigned,
    signature: signManifest(signingKey.secret, unsigned),
  });
});

/**
 * `signTicketQr()` returns the full `{version}.{ticketId}.{hmac}` payload, keyed by whichever
 * key currently signs (the first configured one) — the same key this route names as
 * `keyVersion`, so the two never disagree. Truncated for size; the manifest signature below is
 * what actually protects the list from tampering, this is only the per-ticket match key.
 */
function qrHmacFor(ticketId: string, expectedVersion: string): string {
  const signed = signTicketQr(ticketId);
  // Unreachable in practice — a key was just confirmed present above — but fail loudly rather
  // than ship a ticket entry with a blank hmac if that invariant is ever broken.
  if (!signed) throw new Error("Ticket signing key vanished mid-request");
  const parts = signed.split(".");
  const hmac = parts[2];
  if (parts[0] !== expectedVersion || !hmac) {
    throw new Error("Ticket signing produced an unexpected payload shape");
  }
  return hmac.slice(0, HMAC_TRUNC_CHARS);
}

/** Deterministic JSON (the object literal's key order is fixed at every call site in this
 * file), so the same manifest content always signs to the same value. */
function signManifest(secret: string, payload: unknown): string {
  return crypto.createHmac("sha256", secret).update(JSON.stringify(payload), "utf8").digest("base64url");
}
