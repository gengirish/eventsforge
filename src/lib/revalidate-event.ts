import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { seatsAvailable } from "@/lib/seats";

/**
 * On-demand revalidation of the public pages that print seat counts.
 *
 * `/e/[slug]` is ISR (`revalidate = 60`), so a page generated before a hold keeps saying "100
 * available" for up to a minute — and on Vercel a page nobody revisits can sit longer. Every write
 * that moves `quantityHeld` / `quantitySold` and that a buyer would see therefore tells the page
 * to regenerate: after `takeHold()` succeeds, after a mint commits, after seats come back through
 * a cancel, a release or a refund void.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────────
 *
 * - **Never throws.** `revalidatePath` throws outside a request scope (scripts, crons, vitest), and
 *   a failed cache hint must never fail a hold or a mint that has already committed. It is a
 *   freshness optimisation: the 60 s timer is still the backstop.
 * - **Never from a render.** Next forbids `revalidatePath` while a page renders, so the public
 *   loader (which reaps expired holds inline) deliberately does not call this. That is safe: the
 *   loader *is* the regeneration, and it reaps before it reads.
 * - **Never inside `$transaction(`.** It is one SELECT plus a cache call; the payment transaction
 *   is a four-statement lock window and nothing may be added to it.
 * - It marks stale; it does not regenerate. The next visitor pays for one regeneration, however
 *   many holds landed in between.
 *
 * `/` and `/o/[orgSlug]` print no counts, only whether anything is on sale (`fromPricePaise`), so
 * they are revalidated only when that can have changed: a tier is at zero now, or seats just came
 * back (a sold-out listing may have reopened).
 */

export function revalidateEventPage(
  slug: string,
  extra: { orgSlug?: string; listings?: boolean } = {}
): void {
  const paths = [`/e/${slug}`];
  if (extra.listings) {
    paths.push("/");
    if (extra.orgSlug) paths.push(`/o/${extra.orgSlug}`);
  }
  for (const path of paths) {
    try {
      revalidatePath(path);
    } catch (err) {
      // Expected outside a request (scripts, crons, tests). Not worth more than a debug line.
      console.warn(
        `[revalidate] ${path} not revalidated:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

/**
 * Resolve the slugs from an event id (one small select, outside any transaction) and revalidate.
 * `seatsReturned` is true for cancel / release / refund-void, where a listing may have reopened.
 */
export async function revalidateEventPageForEvent(
  eventId: string,
  opts: { seatsReturned?: boolean } = {}
): Promise<void> {
  try {
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: {
        slug: true,
        org: { select: { slug: true } },
        ticketTypes: {
          where: { archivedAt: null, hidden: false, inviteOnly: false },
          select: { quantityTotal: true, quantityHeld: true, quantitySold: true },
        },
      },
    });
    if (!event) return;
    const soldOutNow = event.ticketTypes.some((t) => seatsAvailable(t) === 0);
    revalidateEventPage(event.slug, {
      orgSlug: event.org.slug,
      listings: opts.seatsReturned === true || soldOutNow,
    });
  } catch (err) {
    console.warn(
      "[revalidate] could not resolve the event page to revalidate:",
      err instanceof Error ? err.message : err
    );
  }
}

/** As above, from an order id — where only the order is in hand. */
export async function revalidateEventPageForOrder(
  orderId: string,
  opts: { seatsReturned?: boolean } = {}
): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { eventId: true },
    });
    if (order) await revalidateEventPageForEvent(order.eventId, opts);
  } catch (err) {
    console.warn(
      "[revalidate] could not resolve the order's event:",
      err instanceof Error ? err.message : err
    );
  }
}
