import { LOCALE } from "@/lib/constants";

/**
 * Money and date formatting for the dashboard.
 *
 * This would normally live in `src/lib/`, but BUILD-PLAN.md §1 gives `ef-ui` `src/components/**`
 * and nothing under `src/lib/`, so it lives here. It is a leaf module with no server imports,
 * safe in both server and client components.
 *
 * Two rules it exists to enforce:
 *
 *   1. **The API speaks paise; humans type rupees.** `rupeesToPaise` is the only place that
 *      conversion happens. It returns a discriminated result rather than a number, because the
 *      failure cases — "12.345", "₹1,200", "" — must reach the user as a field error, and a
 *      silently rounded float reaching a money column is the bug this whole convention exists
 *      to prevent.
 *   2. **Event times render in the event's own timezone.** Everything below takes the IANA zone
 *      explicitly. There is no function here that falls back to the viewer's clock, so a
 *      Bengaluru event shows Bengaluru time to a viewer in Dubai.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Money
// ─────────────────────────────────────────────────────────────────────────────

const rupeeFormatter = new Intl.NumberFormat(LOCALE, {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Paise → "₹1,499.00". Display only — never feed the result back into arithmetic. */
export function formatPaise(paise: number): string {
  return rupeeFormatter.format(paise / 100);
}

/** Paise → "1499.00", the value for a rupee-denominated `<input>`. */
export function paiseToRupeeInput(paise: number): string {
  return (paise / 100).toFixed(2);
}

export type RupeeParse =
  | { ok: true; paise: number }
  | { ok: false; error: string };

/** Accepts "1499", "1499.5", "1,499.50", "₹1499". Rejects anything with sub-paise precision. */
export function rupeesToPaise(input: string): RupeeParse {
  const cleaned = input.trim().replace(/^₹\s*/, "").replace(/,/g, "");
  if (cleaned === "") return { ok: false, error: "Enter a price" };
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return /^\d+\.\d{3,}$/.test(cleaned)
      ? { ok: false, error: "Price cannot be finer than paise — use at most 2 decimals" }
      : { ok: false, error: "Enter an amount in rupees, e.g. 1499 or 1499.50" };
  }
  const rupees = Number(cleaned);
  if (!Number.isFinite(rupees)) return { ok: false, error: "Enter a valid amount" };
  // The regex has already ruled out a third decimal, so this rounds away float
  // representation error (14.99 * 100 === 1498.9999999999998) and nothing else.
  return { ok: true, paise: Math.round(rupees * 100) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dates — always in an explicit IANA zone
// ─────────────────────────────────────────────────────────────────────────────

type Parts = Record<string, string>;

function partsIn(date: Date, timeZone: string): Parts {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Parts = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

/** How far `timeZone` is ahead of UTC at that instant, in ms. Handles DST by construction. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const p = partsIn(date, timeZone);
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second)
  );
  return asUtc - date.getTime();
}

/** "DD/MM/YYYY" in the event's zone. */
export function formatDate(iso: string, timeZone: string): string {
  const p = partsIn(new Date(iso), timeZone);
  return `${p.day}/${p.month}/${p.year}`;
}

/** "DD/MM/YYYY, HH:mm" in the event's zone. */
export function formatDateTime(iso: string, timeZone: string): string {
  const p = partsIn(new Date(iso), timeZone);
  return `${p.day}/${p.month}/${p.year}, ${p.hour}:${p.minute}`;
}

/**
 * The three lines of the date block on an event card — `{ day: "12", month: "AUG",
 * weekday: "SAT" }`.
 *
 * Rendered from `Intl` in the **event's** zone, like everything else here, so a Bengaluru
 * event that starts at 00:30 IST never shows the previous day to a reader in London. The
 * whole reason this is a separate helper rather than a slice of `formatDate` is that the
 * card sets each line at a different size and weight.
 */
export function formatDayBlock(
  iso: string,
  timeZone: string
): { day: string; month: string; weekday: string } {
  const date = new Date(iso);
  const p = partsIn(date, timeZone);
  const named = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    month: "short",
    weekday: "short",
  }).formatToParts(date);

  return {
    day: p.day,
    month: (named.find((x) => x.type === "month")?.value ?? "").toUpperCase(),
    weekday: (named.find((x) => x.type === "weekday")?.value ?? "").toUpperCase(),
  };
}

/** The short zone name a venue would recognise — "IST", "GMT+4". */
export function zoneLabel(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    timeZoneName: "short",
  }).formatToParts(new Date(iso));
  return parts.find((p) => p.type === "timeZoneName")?.value ?? timeZone;
}

/** "05/09/2026, 09:30 – 17:00 IST", collapsing the date when the event ends the same day. */
export function formatEventWindow(
  startIso: string,
  endIso: string,
  timeZone: string
): string {
  const start = partsIn(new Date(startIso), timeZone);
  const end = partsIn(new Date(endIso), timeZone);
  const sameDay =
    start.day === end.day && start.month === end.month && start.year === end.year;
  const zone = zoneLabel(startIso, timeZone);
  return sameDay
    ? `${start.day}/${start.month}/${start.year}, ${start.hour}:${start.minute} – ${end.hour}:${end.minute} ${zone}`
    : `${start.day}/${start.month}/${start.year}, ${start.hour}:${start.minute} – ${end.day}/${end.month}/${end.year}, ${end.hour}:${end.minute} ${zone}`;
}

/**
 * ISO instant → the `YYYY-MM-DDTHH:mm` a `<input type="datetime-local">` wants, expressed in
 * the event's zone. The input itself is zone-blind, so the zone has to be applied here.
 */
export function isoToZonedInput(iso: string, timeZone: string): string {
  const p = partsIn(new Date(iso), timeZone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * The inverse: a wall-clock `YYYY-MM-DDTHH:mm` read as a time *in* `timeZone`, returned as a
 * UTC ISO string for the API.
 *
 * Solved by iteration rather than a table: treat the wall clock as UTC, subtract the zone's
 * offset at that guess, then correct once more. The second pass is what makes a timestamp
 * within an hour of a DST boundary land on the right side of it.
 */
export function zonedInputToIso(value: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const wallClock = Date.parse(`${value}:00Z`);
  if (Number.isNaN(wallClock)) return null;
  let guess = wallClock - zoneOffsetMs(new Date(wallClock), timeZone);
  guess = wallClock - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess).toISOString();
}
