/**
 * What each ticket actually cost its buyer — the price **paid**, not the tier's list price.
 *
 * Pure and client-safe: every input is a snapshot column on the order (`OrderItem.unitPricePaise`,
 * `Order.discountPaise`), never a live promo code or organization setting, so a promo edited
 * after the sale cannot rewrite history. Platform / gateway fees are deliberately excluded: this
 * is the ticket price after discount, and the column says so.
 *
 * An order-level discount is split across its tickets in proportion to their list price, in
 * integer paise, and the rounding remainder goes to the first ticket (by code) that still has
 * room. The per-ticket amounts therefore sum **exactly** to `subtotal - discount`.
 */

export type PriceItem = { ticketTypeId: string; unitPricePaise: number; quantity: number };
export type PriceTicket = { id: string; code: string; ticketTypeId: string };

/**
 * `ticketId → paise paid`, or `null` when the order's own snapshots do not add up (a comp or an
 * import with no matching items) — unknown is reported as unknown rather than guessed.
 */
export function allocatePaidPerTicket(
  order: { subtotalPaise: number; discountPaise: number },
  items: PriceItem[],
  tickets: PriceTicket[]
): Map<string, number> | null {
  const sorted = [...tickets].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

  // Expand items into a queue of unit prices per tier, then hand them out in code order.
  const queues = new Map<string, number[]>();
  for (const item of items) {
    const q = queues.get(item.ticketTypeId) ?? [];
    for (let i = 0; i < item.quantity; i++) q.push(item.unitPricePaise);
    queues.set(item.ticketTypeId, q);
  }
  const list: number[] = [];
  for (const t of sorted) {
    const price = queues.get(t.ticketTypeId)?.shift();
    if (price === undefined) return null;
    list.push(price);
  }

  const listTotal = list.reduce((a, b) => a + b, 0);
  const discount = order.discountPaise;
  if (listTotal !== order.subtotalPaise || discount < 0 || discount > listTotal) return null;

  const shares = list.map((p) => (listTotal === 0 ? 0 : Math.floor((discount * p) / listTotal)));
  let remainder = discount - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; i < shares.length && remainder > 0; i++) {
    const room = list[i] - shares[i];
    const take = Math.min(room, remainder);
    shares[i] += take;
    remainder -= take;
  }

  return new Map(sorted.map((t, i) => [t.id, list[i] - shares[i]]));
}
