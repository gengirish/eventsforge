/**
 * The one definition of "how many seats can still be taken".
 *
 * Pure and client-safe: no Prisma, no I/O. Every surface that *displays* availability — the public
 * event page, the dashboard tier editor, `getAvailability()` — computes it here, so a hold, a sale
 * and an expired hold are all counted the same way everywhere a number is shown.
 *
 * **This is the display half of the rule, never the guard.** The authoritative check is the SQL
 * predicate in `takeHold()` (`src/lib/inventory.ts`):
 *
 *     "quantityTotal" - "quantitySold" - "quantityHeld" >= $qty
 *
 * which Postgres evaluates against the committed row, so it must stay SQL. The two are the same
 * arithmetic; `tests/unit/seats.test.ts` holds them to it against a real tier (`takeHold()` for
 * exactly `seatsAvailable()` seats succeeds, for one more is refused `SOLD_OUT`).
 *
 * Floored at 0 because the CHECK constraint forbids a negative balance but a display must never
 * render `-2 available` if a tier is ever shrunk below what is sold and held.
 *
 * `quantityHeld` here is whatever the row says. An *expired* hold still counts as held until the
 * reap returns it, which is why every read that feeds this reaps first (`getAvailability()`,
 * `loadPublicEvent()`).
 */
export function seatsAvailable(tier: {
  quantityTotal: number;
  quantityHeld: number;
  quantitySold: number;
}): number {
  return Math.max(0, tier.quantityTotal - tier.quantityHeld - tier.quantitySold);
}
