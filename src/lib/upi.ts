/**
 * Direct UPI collection — the pure half. BLUEPRINT.md §4.2; CLAUDE.md "Payment — dual-path
 * idempotency".
 *
 * On the gateway rail a payment is proven by an HMAC over a payload Razorpay signed. On this
 * rail there is no gateway at all: the buyer pays the organizer's VPA from their own UPI app,
 * and the only evidence is a 12-digit UTR typed in by an untrusted party and checked by a human
 * with a bank app open. Everything in this file is therefore *composition* — building the link
 * the buyer taps and normalising the reference they type back — and none of it proves anything.
 *
 * **This module imports nothing.** No Prisma, no env, no network. It is pure so that every
 * number in it can be exercised by a unit test with no database, which matters because the one
 * function here that can lose real money — `formatUpiAmount` — is otherwise untestable at the
 * only layer that would catch it.
 *
 * ── The sharp edge ───────────────────────────────────────────────────────────
 *
 * Everything in this codebase stores money as `Int` paise (CLAUDE.md "Conventions"). UPI wants
 * decimal rupees in the `am` parameter. That conversion is the single most dangerous line in
 * the whole feature: there is no gateway to reject a mispriced request, no order amount for
 * anyone to compare against, and the buyer's UPI app will happily debit whatever the link says.
 * A factor-of-ten slip charges ₹50 for a ₹500 ticket, or ₹5,000, and the first anyone hears of
 * it is a bank statement that does not reconcile.
 *
 * So `formatUpiAmount` does exact integer arithmetic — `%` for the paise, an exactly-divisible
 * `/ 100` for the rupees — and never `toFixed()` on a divided float. `(50050 / 100).toFixed(2)`
 * happens to be right; `(1.005).toFixed(2)` is `"1.00"`, and the reason those differ is binary
 * rounding nobody should have to reason about while pricing a ticket.
 *
 * ── Encoding ─────────────────────────────────────────────────────────────────
 *
 * Every component is percent-encoded before it reaches the query string. A payee name
 * containing `&` would otherwise end the `pn` parameter early and turn the rest of the name
 * into parameters of its own — including, plausibly, a second `am`. That is the same injection
 * class `src/lib/qr-label/` avoids structurally by never putting a user string into markup;
 * here it is avoided by encoding, and the encoding is applied in exactly one place.
 */

/**
 * A well-formed UPI id, e.g. `girish@okhdfcbank`.
 *
 * The pattern is Razorpay's own and is deliberately identical to the `payoutVpa` rule in
 * `src/lib/validations.ts` — the settings form and the checkout page must agree about what an
 * organizer is allowed to save, or an org saves a VPA that is accepted on write and then
 * refused at every sale. Kept as a copy rather than an import because this module imports
 * nothing (`validations.ts` pulls in Zod and the Prisma enums); the two regexes are pinned
 * together by `tests/unit/upi.test.ts` next wave.
 *
 * It is a **shape** check and nothing more. A syntactically perfect VPA belonging to a stranger
 * passes, and UPI has no recall once a transfer completes — which is why the checkout page has
 * to show the payee name the app displays and let the buyer decide, exactly as the payout
 * screen already does.
 */
const VPA_PATTERN = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

export function isValidVpa(vpa: string): boolean {
  if (typeof vpa !== "string") return false;
  return VPA_PATTERN.test(vpa.trim());
}

/**
 * Paise → the decimal rupee string UPI's `am` parameter takes. `50000` → `"500.00"`.
 *
 * **Exact integer arithmetic, on purpose.** `amountPaise % 100` is exact for every safe
 * integer, and `(amountPaise - paise)` is then an exact multiple of 100 whose quotient by 100
 * is representable — IEEE-754 division is correctly rounded, so a representable exact quotient
 * comes back exactly. No `toFixed`, no float intermediate, no locale formatter (`en-IN` would
 * emit `5,00.00`, and a grouped amount in a payment URI is either rejected or truncated).
 *
 * Always two decimal places, because some UPI apps read `am=500` as five hundred *rupees* and
 * others have historically been reported to mis-parse a bare integer. Two places is what every
 * NPCI example shows and it is unambiguous everywhere.
 *
 * **Throws** on a non-integer, non-finite or negative amount rather than returning a string.
 * Every other refusal in this feature is returned, not thrown (CLAUDE.md), and this is the
 * deliberate exception: the alternative to throwing is emitting `"NaN.00"` or a silently wrong
 * figure into a link that debits a real bank account. Callers on the money path never see it —
 * `buildUpiIntentUri()` validates the amount first and returns `null` — so the throw is
 * reachable only from a caller that skipped the guard, which is a bug and should read like one.
 */
export function formatUpiAmount(amountPaise: number): string {
  if (!Number.isInteger(amountPaise) || amountPaise < 0) {
    throw new RangeError(
      `formatUpiAmount needs a non-negative whole number of paise, got ${amountPaise}`
    );
  }
  const paise = amountPaise % 100;
  const rupees = (amountPaise - paise) / 100;
  return `${rupees}.${String(paise).padStart(2, "0")}`;
}

/**
 * The buyer's typed-in reference, normalised, or `null` if it is not a UTR.
 *
 * A UTR (RRN) is 12 digits. Buyers copy it out of a UPI app, a bank SMS or a screenshot, so it
 * arrives with leading and trailing spaces, spaces *inside* it, and — when copied from a web
 * page — zero-width characters that are invisible in every input box and would otherwise cause
 * a refusal the buyer cannot see the cause of.
 *
 * Whitespace and zero-width joiners are stripped. Nothing else is: hyphens, `UTR:` prefixes and
 * letters all fail. This is the string that goes into `Order_org_utr_unique` and that a human
 * will compare against a bank statement character by character, so guessing at what the buyer
 * meant would put a reference in the ledger that matches nothing.
 *
 * `\d` in JavaScript is ASCII-only, which is what we want — a Devanagari digit is not the
 * character the bank printed and must not be silently accepted as one.
 */
export function normalizeUtr(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const stripped = stripUtrSeparators(raw);
  return /^\d{12}$/.test(stripped) ? stripped : null;
}

/**
 * Escaped rather than literal: zero-width spaces, joiners and the BOM are invisible in a source
 * file too, and a character class nobody can see is one nobody can review.
 */
function stripUtrSeparators(raw: string): string {
  return raw.replace(/[\s\u200B-\u200D\uFEFF]/g, "");
}

export const UTR_LENGTH = 12;

/**
 * Why `normalizeUtr()` would refuse what the buyer has typed so far, as a sentence for them — or
 * `null` when it would accept it. Checkout keeps the submit button disabled until the reference
 * is valid, and a disabled button with no reason beside it reads as a broken page (QA P3-7).
 *
 * It asks `normalizeUtr()` first and strips with the same helper, so the hint can never call
 * something fine that the validator refuses, or the reverse. `tests/unit/upi-utr-hint.test.ts`
 * holds them to that.
 */
export function describeUtrInput(raw: string): string | null {
  if (normalizeUtr(raw) !== null) return null;
  const stripped = typeof raw === "string" ? stripUtrSeparators(raw) : "";
  if (stripped.length === 0) {
    return `Enter the ${UTR_LENGTH}-digit UTR to continue.`;
  }
  if (/\D/.test(stripped)) {
    return `A UTR is numbers only: ${UTR_LENGTH} digits, no letters, dashes or symbols.`;
  }
  if (stripped.length < UTR_LENGTH) {
    const left = UTR_LENGTH - stripped.length;
    return `${stripped.length} of ${UTR_LENGTH} digits. ${left} more to go.`;
  }
  return `That is ${stripped.length} digits. A UTR is exactly ${UTR_LENGTH}, so check for an extra one.`;
}

export type UpiIntentInput = {
  /** The organizer's collection VPA. `Organization.collectionVpa`, never the payout one. */
  vpa: string;
  /** Advisory. The bank shows the name registered against the VPA, not this one. */
  payeeName: string;
  amountPaise: number;
  /** `Order.reference`. Becomes `tr`, so the payment is identifiable in the host's statement. */
  reference: string;
  /** Becomes `tn`, what the buyer sees in their UPI app's note field. */
  note?: string;
};

/**
 * `tn` is a human-readable note in somebody's payment app, and UPI apps differ on how much of
 * it they show. Kept short so the part that identifies the order is never the part that gets
 * cut off.
 */
const NOTE_MAX_LENGTH = 50;

/**
 * Build the `upi://pay?…` intent URI, or `null` if it cannot be built safely.
 *
 * ```
 * upi://pay?pa=<vpa>&pn=<payee>&am=<rupees.paise>&cu=INR&tn=<note>&tr=<reference>
 * ```
 *
 * `tr` carries `Order.reference` because that is the only thing that makes an incoming credit
 * identifiable in the organizer's statement — without it, a bank line reading "UPI/CR/₹500" has
 * to be matched to an order by amount and timing, which is exactly the guesswork the whole
 * verification screen exists to avoid. Some banks propagate `tr` into the statement narration
 * and some do not; it costs nothing when they do not.
 *
 * **Returns `null`, never throws**, matching `signTicketQr()` and the `qr-label` renderers: a
 * checkout page that renders the VPA and the amount as text with no tappable link is degraded,
 * and one that 500s because an organizer typed their VPA wrong is broken.
 *
 * Refused: a VPA that fails `isValidVpa`, and an amount that is not a positive integer. A ₹0
 * order never reaches this rail at all (BLUEPRINT.md §4.7 — a zero total skips payment
 * entirely), so a zero here is a caller bug, not a free ticket.
 *
 * `encodeURIComponent` rather than `URLSearchParams`, because the latter encodes a space as
 * `+`. `+` is correct for `application/x-www-form-urlencoded` and is *not* reliably decoded
 * back to a space by UPI apps parsing a URI query — a payee name would reach the buyer's screen
 * as `Acme+Events`. `%20` is unambiguous to every parser.
 */
export function buildUpiIntentUri(input: UpiIntentInput): string | null {
  const vpa = typeof input.vpa === "string" ? input.vpa.trim() : "";
  if (!isValidVpa(vpa)) return null;

  const amountPaise = input.amountPaise;
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) return null;

  const reference = typeof input.reference === "string" ? input.reference.trim() : "";
  if (!reference) return null;

  // A blank payee name falls back to the VPA's local part rather than refusing. `pn` is
  // advisory — the buyer's app overrides it with the name the bank has registered against the
  // handle — so an imperfect one is cosmetic, while a missing link is fatal, and some UPI apps
  // reject an intent with an empty `pn` outright.
  const payeeName = collapse(input.payeeName) || vpa.slice(0, vpa.indexOf("@"));

  const note = collapse(input.note ?? "").slice(0, NOTE_MAX_LENGTH) || reference;

  const params = [
    ["pa", vpa],
    ["pn", payeeName],
    ["am", formatUpiAmount(amountPaise)],
    ["cu", "INR"],
    ["tn", note],
    ["tr", reference],
  ] as const;

  return `upi://pay?${params
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&")}`;
}

/**
 * The intent URI for the tappable "Open in UPI app" link: `intentUri` without `tr`.
 *
 * The QR keeps the full URI — the only real-money proof of this rail (2026-08-18) scanned it with
 * `tr` in place. A *link* opened from a browser goes through a different, stricter check: UPI apps
 * decline many intent links to personal (non-merchant) VPAs "for security reasons", and NPCI's
 * linking spec defines `tr` as a merchant transaction reference, so its presence makes the app
 * treat a P2P payment as an unverified merchant one. The order reference still travels in `tn`.
 *
 * This lowers the refusal rate; it cannot remove it. Some apps refuse every web-initiated P2P
 * intent whatever it carries, which is why the panel also offers the QR as a saved image to scan
 * from the phone's gallery.
 */
export function upiTapLink(intentUri: string): string {
  const q = intentUri.indexOf("?");
  if (q < 0) return intentUri;
  const kept = intentUri
    .slice(q + 1)
    .split("&")
    .filter((pair) => pair.split("=", 1)[0] !== "tr");
  return `${intentUri.slice(0, q)}?${kept.join("&")}`;
}

/** Trim and collapse internal runs of whitespace. Newlines in a query parameter are noise. */
function collapse(value: string): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}
