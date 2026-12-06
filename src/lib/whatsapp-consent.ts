import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The checkout box "Send my tickets and event updates on WhatsApp" — the only writer of WhatsApp
 * consent on the way IN. (STOP, on the way out, is `recordWhatsAppOptOut()` in whatsapp-receipts.)
 *
 * Two records, written together because they answer different questions:
 *
 *   - `Order.whatsappOptIn` — **this booking** asked for WhatsApp. Ticking once never opts a number
 *     into bookings it was not ticked on; an unticked booking gets no WhatsApp at all.
 *   - `NotificationPreference.whatsappOptIn` — **this number** currently agrees. A tick after an
 *     earlier STOP is explicit re-consent and supersedes it (`hasWhatsAppConsent()` compares the
 *     two timestamps); a STOP after the tick silences every booking on the number.
 *
 * Called from `POST /api/checkout/hold` after the PENDING order is written and before the response —
 * so before any payment can land and enqueue — rather than inside `createPendingOrder()`, which
 * keeps the money path's code untouched (master brief, rule 5). Nothing is written for an unticked
 * box: no consent is not the same as a withdrawal, and treating it as one would let anybody typing a
 * number at checkout switch off somebody else's earlier bookings.
 *
 * Never throws. A consent write that fails leaves the booking without WhatsApp — the cautious
 * failure — and must not turn into a failed checkout.
 */
export async function recordCheckoutWhatsAppConsent(input: {
  orderId: string;
  now?: Date;
}): Promise<{ ok: boolean; phone: string | null }> {
  const at = input.now ?? new Date();
  try {
    // The consent is for the number on THIS order — the one the buyer typed into this checkout,
    // already normalised to E.164 by `createPendingOrder()`. No number, no consent.
    const order = await prisma.order.findUnique({
      where: { id: input.orderId },
      select: { buyerPhone: true, status: true },
    });
    const phone = order?.buyerPhone ?? null;
    if (!phone || order?.status !== "PENDING") return { ok: false, phone: null };

    // Conditional, so a write racing a payment that already moved the order on changes nothing.
    const updated = await prisma.order.updateMany({
      where: { id: input.orderId, buyerPhone: phone, status: "PENDING" },
      data: { whatsappOptIn: true, whatsappOptInAt: at },
    });
    if (updated.count === 0) return { ok: false, phone: null };

    const consent = { whatsappOptIn: true, whatsappOptInAt: at };
    try {
      await prisma.notificationPreference.upsert({
        where: { phone },
        update: consent,
        create: { phone, ...consent },
      });
    } catch (err) {
      // Two checkouts on one number racing both took the create branch; the row now exists.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        await prisma.notificationPreference.update({ where: { phone }, data: consent });
      } else {
        throw err;
      }
    }
    return { ok: true, phone };
  } catch (err) {
    console.error("[whatsapp] could not record checkout consent", err instanceof Error ? err.name : "unknown");
    return { ok: false, phone: null };
  }
}
