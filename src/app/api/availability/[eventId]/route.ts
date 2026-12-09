import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { getAvailability } from "@/lib/inventory";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import type { LiveAvailabilityDto } from "@/components/public/live-availability";

/**
 * GET /api/availability/[eventId] — live seat counts for the public event page.
 *
 * `/e/[slug]` is ISR (`revalidate = 60`, and a cache hit can be older still), so a buyer who
 * places an order and reloads sees the pre-order count. The page stays static for SEO and the
 * database; the tier picker asks here once on mount and overwrites the numbers.
 *
 * Deliberately NOT under `/api/events/*`: middleware requires a Clerk session for that prefix.
 *
 * Reads through `getAvailability()`, so expired holds are reaped first and the numbers are the
 * authoritative ones. Exposes per-tier `{ id, quantityAvailable, onSale }` and nothing else — no
 * held/sold split, no totals. Only a PUBLISHED event answers; a hidden-from-public (unlisted)
 * event is still PUBLISHED and still sells by link, so it must answer too. Any other state is
 * 404, the same single answer for "missing" and "draft" (the route is anonymous).
 */
const LIMIT = 40;
const WINDOW_MS = 60_000;

export const GET = withApiErrors(
  async (req: NextRequest, ctx: { params: Promise<{ eventId: string }> }): Promise<Response> => {
    if (!(await rateLimitAsync(`avail:${getClientIp(req)}`, LIMIT, WINDOW_MS))) {
      return apiError("Too many requests. Try again in a minute.", 429);
    }

    const { eventId } = await ctx.params;
    const result = await getAvailability({ eventId });
    if (!result || result.eventStatus !== "PUBLISHED") return apiError("Not found", 404);

    const body: LiveAvailabilityDto = {
      tiers: result.tiers
        // Only tiers the public page itself lists. A `hidden` tier is buyable by anyone holding
        // its id and an `inviteOnly` tier's id is deliberately unenumerable (TIER_INVITE_ONLY is a
        // 404), so returning every non-archived tier would publish both (review, 2026-12-09).
        .filter((t) => t.listed)
        .map((t) => ({
          id: t.ticketTypeId,
          quantityAvailable: t.quantityAvailable,
          onSale: t.onSale,
        })),
    };
    const res = apiOk(body);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
);
