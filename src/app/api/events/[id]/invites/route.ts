import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { inviteAttendee, type InviteFailureReason } from "@/lib/invites";
import { rateLimitAsync } from "@/lib/rate-limit";
import { firstIssueMessage, inviteCreateSchema } from "@/lib/validations";
import type { InviteDto } from "@/app/api/_dto";

/**
 * POST /api/events/[id]/invites — issue one comp ticket. MANAGER+.
 *
 * Hosts, co-hosts, volunteers, speakers, guests. The dashboard half of what
 * `scripts/import-registrations.ts` has always been able to do from a laptop.
 *
 * MANAGER rather than OWNER, matching every other event route. It moves no money and charges
 * nobody — it consumes a seat on a ₹0 tier the organizer created for exactly this. OWNER is the
 * floor for things that change what the organization *earns* (the platform fee fields, refunds);
 * this changes who is on the door list, which is the daily work MANAGER exists for.
 *
 * **Not `requireAdminSecret()`.** That guard is for actions where the organizer is the
 * interested party and would otherwise be attesting to their own benefit — settling themselves a
 * payout. Giving away a seat on your own event is a decision that is *yours to make*; the
 * platform has no stake in it, and the cost of getting it wrong falls entirely on the organizer.
 *
 * The handler does the four permitted things: authorize, rate limit, delegate to
 * `inviteAttendee()`, shape the response. Every guard that matters — tenancy, the ₹0 tier, the
 * duplicate check, the form, the seat — is in `src/lib/invites.ts` and in the hold statement
 * underneath it, because a script and a future bulk importer must hit all of them too.
 */

type Ctx = { params: Promise<{ id: string }> };

/**
 * Keyed on the **event**, not the caller — the same reasoning `/resend` gives for keying on the
 * order. What is worth bounding is a runaway loop against one event's crew tier, and that is a
 * property of the event: two admins working the same guest list are the same load as one, while
 * an organizer legitimately inviting twenty volunteers on Friday evening is exactly the use this
 * exists for.
 *
 * 30 in five minutes: comfortably above a real crew list typed by hand, far below anything that
 * would drain a tier or a mail quota before somebody noticed. A genuine bulk import is still
 * `scripts/import-registrations.ts`, which is not behind this route.
 */
const INVITE_LIMIT = 30;
const INVITE_WINDOW_MS = 5 * 60_000;

const FAILURE_STATUS: Record<InviteFailureReason, number> = {
  // Tenancy and lookup.
  EVENT_NOT_FOUND: 404,
  TIER_NOT_FOUND: 404,
  TIER_ARCHIVED: 404,
  // The caller is an authenticated organizer looking at their own event, so — unlike public
  // checkout, which 404s both of these to avoid being an enumeration oracle — they get the real
  // answer. There is nothing to hide from somebody who can already read the event.
  EVENT_NOT_PUBLISHED: 409,
  TIER_INVITE_ONLY: 409,
  // Bad request bodies. `FORM_INVALID` carries `issues`, so the form can mark the fields.
  EMPTY_REQUEST: 400,
  INVALID_QUANTITY: 400,
  FORM_INVALID: 400,
  PROMO_INVALID: 400,
  // Well-formed, but not right now.
  TIER_NOT_FREE: 409,
  // Unreachable in practice — an invite tier is ₹0 and a free cart never needs a connection —
  // but `createPendingOrder()` can name it, and this map is exhaustive on purpose.
  GATEWAY_NOT_CONNECTED: 409,
  ALREADY_INVITED: 409,
  EVENT_ENDED: 409,
  REGISTRATION_CLOSED: 409,
  SALES_NOT_STARTED: 409,
  SALES_ENDED: 409,
  BELOW_MIN_PER_ORDER: 409,
  ABOVE_MAX_PER_ORDER: 409,
  SOLD_OUT: 409,
  DUPLICATE_ORDER: 409,
  UPI_NOT_CONFIGURED: 409,
  // Genuinely ours.
  ORDER_WRITE_FAILED: 500,
  MINT_FAILED: 500,
};

export const POST = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const parsed = inviteCreateSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }
    const input = parsed.data;

    const allowed = await rateLimitAsync(
      `invite:${eventId}`,
      INVITE_LIMIT,
      INVITE_WINDOW_MS
    );
    if (!allowed) {
      return apiError(
        "That is a lot of invites in a short time. Wait a few minutes, or use the bulk import for a whole list.",
        429
      );
    }

    const result = await inviteAttendee({
      eventId,
      orgId: session.orgId,
      adminId: session.adminId,
      ticketTypeId: input.ticketTypeId,
      name: input.name,
      email: input.email,
      phone: input.phone ?? null,
      note: input.note ?? null,
      answers: input.answers,
    });

    if (!result.ok) {
      /*
       * `apiError` carries only a message, which is not enough here for the same reason
       * `/api/checkout/hold` grew its own `failure()`: a `FORM_INVALID` refusal has to say which
       * field, or the invite form can only render one string above a set of inputs and leave the
       * organizer to guess which of them it is about. The envelope stays the `ApiResponse`
       * discriminated union; `reason` and `issues` are added alongside it.
       */
      return Response.json(
        {
          success: false,
          error: result.message,
          reason: result.reason,
          ...(result.issues ? { issues: result.issues } : {}),
        },
        { status: FAILURE_STATUS[result.reason] }
      );
    }

    /*
     * 201 with `delivered: false` is a real and common answer, not a contradiction: the ticket
     * exists and is valid at `/t/[token]` whether or not the email left the building. That is
     * `fulfillOrder()`'s standing posture — delivery is best-effort and never unwinds a mint —
     * and the UI has to say both halves, because "invite sent" over a failed send is how
     * somebody arrives at a door expecting to be on a list they were never told about.
     */
    return apiOk<InviteDto>(
      {
        orderId: result.orderId,
        reference: result.reference,
        ticketCount: result.ticketIds.length,
        delivered: result.delivered,
        deliveryError: result.deliveryError,
        recipients: result.recipients,
      },
      201
    );
  }
);
