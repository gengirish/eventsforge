import { LOCALE, UNLIMITED_CAPACITY_FLOOR } from "@/lib/constants";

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
  // A minus (or a Unicode minus/en dash) gets its own sentence: "enter an amount in rupees"
  // reads as if "-50" were a format problem rather than a refused value.
  if (/^[-−–]/.test(cleaned)) return { ok: false, error: "Price can't be negative" };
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
 * "hh:mm AM IST" — twelve-hour, zero-padded, with the zone's short name. The WhatsApp templates and
 * the WhatsApp dashboard screens both print times this way (`hh:mm A IST`), so it is one function.
 */
export function formatTime12(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour").padStart(2, "0");
  const minute = get("minute").padStart(2, "0");
  const period = get("dayPeriod").toUpperCase();
  return `${hour}:${minute} ${period} ${zoneLabel(iso, timeZone)}`;
}

/** "DD/MM/YYYY, hh:mm AM IST" — `formatDate()` plus `formatTime12()`. */
export function formatDateTime12(iso: string, timeZone: string): string {
  return `${formatDate(iso, timeZone)}, ${formatTime12(iso, timeZone)}`;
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

/**
 * Locales tried in order for `zoneLabel`. CLDR's per-locale zone-abbreviation tables have
 * different coverage — `en-IN` knows "IST" and "GST" but not "BST" or "EDT"; `en-GB` knows
 * Western European abbreviations but not "IST"; `en-US` knows North American ones — so no
 * single locale is right for every IANA zone an event can be created in. The first locale
 * that *names* the zone wins; see `zoneLabel`.
 */
const ZONE_LABEL_LOCALES = ["en-IN", "en-GB", "en-US"] as const;

/**
 * A bare numeric UTC offset — "GMT+5:30", "GMT-4" — is what a locale emits when it has no
 * name for the zone. A bare "GMT" (Europe/London in winter) and named abbreviations like
 * "UTC" or "BST" must NOT match this: they are already the correct label and the cascade
 * below stops on them.
 */
const NUMERIC_OFFSET = /^GMT[+-]/;

/**
 * One `Intl.DateTimeFormat` per candidate locale, cached per IANA zone. Constructing a
 * formatter is the expensive part, not calling `formatToParts` on it, and `zoneLabel` is
 * called several times per render for the same zone (a QR caption and an event page each
 * call it, often for the same `startsAt`) — so this is built once per zone rather than three
 * times on every call, the way `rupeeFormatter` above is built once for money.
 */
const zoneLabelFormatterCache = new Map<string, Intl.DateTimeFormat[]>();

function zoneLabelFormatters(timeZone: string): Intl.DateTimeFormat[] {
  let formatters = zoneLabelFormatterCache.get(timeZone);
  if (!formatters) {
    formatters = ZONE_LABEL_LOCALES.map(
      (locale) => new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" })
    );
    zoneLabelFormatterCache.set(timeZone, formatters);
  }
  return formatters;
}

/** Resolved `(timeZone, iso)` → label, so a page that calls `zoneLabel` more than once for
 *  the same instant (an event page renders its own window and its "Times shown in" line off
 *  the same `startsAt`) does not re-run the cascade. */
const zoneLabelCache = new Map<string, string>();

/**
 * The short zone name a venue would recognise — "IST", "BST", "GMT". Tries `ZONE_LABEL_LOCALES`
 * in order and keeps the first result that names the zone rather than falling back to a bare
 * numeric offset (see `NUMERIC_OFFSET`); if none of them name it, returns the first locale's
 * offset anyway — a numeric offset is still a correct label, just a less specific one.
 */
export function zoneLabel(iso: string, timeZone: string): string {
  const cacheKey = `${timeZone}|${iso}`;
  const cached = zoneLabelCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const date = new Date(iso);
  const formatters = zoneLabelFormatters(timeZone);
  let fallback = timeZone;
  let resolved = fallback;
  for (let i = 0; i < formatters.length; i++) {
    const value = formatters[i]
      .formatToParts(date)
      .find((p) => p.type === "timeZoneName")?.value;
    if (value === undefined) continue;
    if (i === 0) fallback = value;
    if (!NUMERIC_OFFSET.test(value)) {
      resolved = value;
      zoneLabelCache.set(cacheKey, resolved);
      return resolved;
    }
  }
  resolved = fallback;
  zoneLabelCache.set(cacheKey, resolved);
  return resolved;
}

/**
 * The QR caption line — "SAT 05 SEPT · 09:30 IST" (CLDR's short month, which is four letters
 * for September — pinned by a test, because the previous transcribed fixture said "SEP" and
 * nothing compared it to the real output). Built from `formatDayBlock`'s day/month/
 * weekday plus the clock and `zoneLabel`, so the ticket QR caption (rendered on both the
 * wallet page and the ticket email) is not a fourth `Intl` configuration alongside
 * `formatDate`, `formatEventWindow`, and `src/lib/ticket-delivery.ts`.
 */
export function formatStampLine(iso: string, timeZone: string): string {
  const { day, month, weekday } = formatDayBlock(iso, timeZone);
  const { hour, minute } = partsIn(new Date(iso), timeZone);
  const zone = zoneLabel(iso, timeZone);
  return `${weekday} ${day} ${month} · ${hour}:${minute} ${zone}`;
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

// ─────────────────────────────────────────────────────────────────────────────
// Capacity
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether a capacity or availability count should read as "Unlimited".
 *
 * One predicate, used by every surface that renders a seat count — the tier editor, the event
 * page's status card, the dashboard list, and the public tier picker. A second copy is how the
 * dashboard ends up saying "Unlimited" while `/e/[slug]` says "999,993 available" about the
 * same tier. See `UNLIMITED_CAPACITY` for why this is a floor and not an equality test.
 */
export function isUnlimitedCapacity(n: number): boolean {
  return n >= UNLIMITED_CAPACITY_FLOOR;
}

/** A capacity for display — "Unlimited", or "1,00,000" in `en-IN`. Never feed this back in. */
export function formatCapacity(n: number): string {
  return isUnlimitedCapacity(n) ? "Unlimited" : capacityFormatter.format(n);
}

const capacityFormatter = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });

// ─────────────────────────────────────────────────────────────────────────────
// Date echo — what a native date input's value means, in the app's own format
// ─────────────────────────────────────────────────────────────────────────────

const ECHO_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * `"2026-12-05"` (or `"2026-12-05T18:30"`) → `"Sat, 05/12/2026"` (or `"Sat, 05/12/2026, 18:30"`).
 *
 * A native date input renders in the *browser's* locale — MM/DD/YYYY in en-US Chrome — while the
 * app is DD/MM/YYYY throughout, so `12/05/2026` is 5 December to one and 12 May to the other.
 * This is the echo shown beside such an input so a misread is visible.
 *
 * Pure calendar arithmetic: the weekday comes from `Date.UTC`, which has no zone, so the day
 * can never shift the way `new Date("2026-12-05")` read back in local time can. Returns `null`
 * for empty or impossible input (month 13, 31 Feb) — callers render nothing.
 */
export function formatDateEcho(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  // Date.UTC rolls 31 Feb into March; a round trip that does not match means it was impossible.
  if (
    y < 1000 ||
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== mo - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59)) return null;
  const base = `${ECHO_WEEKDAYS[probe.getUTCDay()]}, ${m[3]}/${m[2]}/${m[1]}`;
  return m[4] !== undefined ? `${base}, ${m[4]}:${m[5]}` : base;
}
