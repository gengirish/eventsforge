import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { apiError, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readEnvelope } from "@/lib/checkout";
import { registrationPathnameFromUrl, signRegistrationFileUrl } from "@/lib/blob";

/**
 * GET /api/orders/[id]/files/[fieldId]?ticketId=… — an organizer opens one attendee-uploaded
 * registration attachment (a medical declaration, an ID scan). MANAGER+, org-scoped.
 *
 * **This route never returns the blob URL in a JSON body.** It 302s straight to a short-lived
 * signed URL, so the credential lives in a `Location` header on one response and nowhere else —
 * never sitting in a page's HTML, never re-fetchable from a cache. That is the same argument
 * CLAUDE.md makes for `OrderTicketRow` carrying no `Ticket.token`: a bearer credential embedded in
 * server-rendered dashboard HTML is exposed on every page view whether or not anyone opens the
 * file, where a route hit only on click narrows that window to the click itself. See
 * `whatsapp-forward/route.ts` for the same shape applied to `wa.me` links.
 *
 * **Two answer scopes, one query param.** `RegistrationAnswer` carries `@@unique([fieldId,
 * ticketId])` *and* `@@unique([fieldId, orderId])` — a field is PER_TICKET or PER_ORDER, never
 * both. `?ticketId=` selects the per-ticket row; its absence selects the per-order row. There is
 * no ambiguity to resolve here because the composite key picks exactly one row or none.
 *
 * **An order that has not been paid has no answer rows yet.** `RegistrationAnswer` is written by
 * `markOrderPaid()`, so a file attached to a pending UPI order lives only in
 * `Order.formSnapshot.checkout` and the card has no ticket ids to ask by. `?seat=N` (1-based)
 * names the attendee instead. The lookup is on *this order's own* submission, so the order scope
 * above is the whole of its authorization, and the stored URL still has to pass
 * `registrationPathnameFromUrl()` below like any other.
 *
 * **A cross-org or cross-order id is a 404, never a 403.** Distinguishing "not yours" from "does
 * not exist" for an organizer walking ids is an oracle this route refuses to be, matching the
 * posture the rest of `/api/orders` already takes.
 */

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; fieldId: string }> };

export const GET = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id: orderId, fieldId } = await ctx.params;

  const order = await prisma.order.findFirst({
    where: { id: orderId, orgId: session.orgId },
    select: { id: true, formSnapshot: true, _count: { select: { tickets: true } } },
  });
  if (!order) {
    return noStore(apiError("Order not found", 404));
  }

  // A ticket must belong to *this* order — otherwise a MANAGER for the same org could walk
  // another buyer's ticket ids onto an order they do have access to and reach an unrelated
  // attachment. Scoping by `orderId` here does the same job `where: { orgId }` does above.
  const ticketIdParam = req.nextUrl.searchParams.get("ticketId");
  const seatParam = req.nextUrl.searchParams.get("seat");
  let ticketId: string | null = null;
  if (ticketIdParam) {
    const ticket = await prisma.ticket.findFirst({
      where: { id: ticketIdParam, orderId: order.id },
      select: { id: true },
    });
    if (!ticket) {
      return noStore(apiError("Order not found", 404));
    }
    ticketId = ticket.id;
  }

  // The field has to actually be a FILE field before its answer's `value` is treated as a blob
  // URL — every other type stores something else in that column (a date string, a normalized
  // phone number, "true"/"false"), and signing one of those as a pathname is nonsense at best.
  const field = await prisma.registrationField.findUnique({
    where: { id: fieldId },
    select: { type: true },
  });
  if (!field || field.type !== "FILE") {
    return noStore(apiError("Not found", 404));
  }

  let answer: { value: string | null } | null = ticketId
    ? await prisma.registrationAnswer.findUnique({
        where: { fieldId_ticketId: { fieldId, ticketId } },
        select: { value: true },
      })
    : await prisma.registrationAnswer.findUnique({
        where: { fieldId_orderId: { fieldId, orderId: order.id } },
        select: { value: true },
      });
  // Only an order that has minted nothing falls back to the envelope — the same condition the
  // answers card uses. Once tickets exist, the rows are the authority: a transfer replaces the
  // per-ticket answers, and the envelope still holds the *previous* holder's upload, which must
  // not stay reachable by typing `?seat=` onto a paid order.
  if (!answer && order._count.tickets === 0) {
    answer = submittedFileAnswer(order.formSnapshot, fieldId, seatParam);
  }
  if (!answer || !answer.value) {
    return noStore(apiError("This attachment was not found", 404));
  }

  const pathname = registrationPathnameFromUrl(answer.value);
  const signedUrl = pathname ? await signRegistrationFileUrl(pathname) : null;
  if (!signedUrl) {
    // Blob unconfigured, the control API refused, or the stored value was not one of ours to
    // begin with — none of those are the organizer's mistake to fix by retrying immediately, and
    // none of them is a 404 (the answer exists; it is the signing that failed).
    return noStore(apiError("Could not open this file right now. Try again shortly.", 503));
  }

  return noStore(NextResponse.redirect(signedUrl, 302));
});

/**
 * The FILE answer an unpaid order's buyer submitted, from the checkout envelope. `seat` is the
 * 1-based attendee position; absent means the order-level answer. Anything malformed is `null`,
 * which the caller reports as a plain 404.
 */
function submittedFileAnswer(
  formSnapshot: unknown,
  fieldId: string,
  seat: string | null
): { value: string } | null {
  const envelope = readEnvelope(formSnapshot);
  if (!envelope) return null;
  let raw: unknown;
  if (seat === null) {
    raw = envelope.submission.order[fieldId];
  } else {
    if (!/^[1-9]\d{0,3}$/.test(seat)) return null;
    raw = envelope.submission.tickets[Number(seat) - 1]?.answers[fieldId];
  }
  const url = (raw as { url?: unknown } | undefined)?.url;
  return typeof url === "string" && url ? { value: url } : null;
}

/**
 * `Cache-Control: no-store, private` on every response, success or failure. The redirect target
 * is a short-lived bearer credential for someone else's PII — nothing between here and the
 * browser that asked may cache the `Location` it points to.
 */
function noStore<T extends Response>(res: T): T {
  res.headers.set("Cache-Control", "no-store, private");
  return res;
}
