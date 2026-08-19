import crypto from "node:crypto";

import { prisma } from "@/lib/prisma";
import {
  classifySubject,
  isSignableId,
  signSubject,
  subjectFor,
  truncateQrHmac,
  verifySignedSubject,
} from "@/lib/tickets";

/**
 * Meal coupons — one dinner per admission, on the tiers that include one.
 *
 * A coupon is a **second bearer credential on the same ticket**, and it is deliberately not the
 * ticket. Admission and dinner are separate goods: an attendee who walks in at 18:00 and eats at
 * 20:30 must not be able to eat twice by rescanning the code that let them in, and a caterer's
 * phone must not be able to check anybody into the venue. So the coupon has its own row, its own
 * one-shot redemption latch, and its own QR namespace.
 *
 * ── The QR ───────────────────────────────────────────────────────────────────
 *
 *     ticket   {keyVersion}.{ticketId}.{HMAC(keyVersion.ticketId)}
 *     meal     {keyVersion}.meal:{couponId}.{HMAC(keyVersion.meal:couponId)}
 *
 * The namespace is **inside the MAC**. That is the entire security property of this file: the
 * two credentials are signed by the same key, so if `meal:` sat outside the signed portion,
 * deleting five characters would convert a dinner into an admission and adding them would
 * convert an admission into a dinner. Because the prefix is part of the string fed to HMAC,
 * neither edit survives verification — the digest is over different bytes.
 *
 * There is exactly one signer (`signSubject()` in `tickets.ts`) and this module does not
 * contain a `createHmac` call. CLAUDE.md's list of things with exactly one definition exists
 * because the second copy is the one that drifts, and a drifted MAC is invisible until a real
 * counter starts refusing real coupons.
 *
 * The payload carries no PII, exactly like the ticket's: an opaque id and a signature. The
 * *image* carries a caption (see `qr-label`), the payload does not.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Sign / verify
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The QR payload for a meal coupon, or `null` when no signing key is configured.
 *
 * `null` rather than a throw, matching `signTicketQr()` and the `qr-label` renderers: this is
 * reached from the payment path and from a page someone is holding up at a counter, and a
 * missing secret must degrade to "no coupon QR shown" rather than a 500. The coupon's printed
 * `code` still works as the typed fallback.
 */
export function signMealCouponQr(couponId: string): string | null {
  // The same guard `signTicketQr()` applies, and shared rather than re-spelled. An id carrying
  // `.` would make a four-part payload, and `truncateQrHmac()` would then read `parts[2]` off the
  // wrong segment and ship a two-character match key — which the scanner compares as a *prefix*,
  // so it would admit roughly 1 in 4096 arbitrary digests. Degrade to null, like every other
  // signer here.
  if (!isSignableId(couponId)) return null;
  // `subjectFor` composes `meal:{couponId}`; nothing in this file writes that literal itself.
  return signSubject(subjectFor("meal", couponId));
}

export type MealQrVerifyResult =
  | { ok: true; couponId: string; keyVersion: string }
  | { ok: false; reason: "MALFORMED" | "WRONG_KEY" | "BAD_SIGNATURE" | "WRONG_TYPE" };

/**
 * Verify a scanned coupon payload and recover the coupon id.
 *
 * Four refusals, and the distinctions are the point — a counter operator reads these at speed
 * with a queue behind them:
 *
 * - `MALFORMED` — not our shape at all. Somebody scanned a parking barcode.
 * - `WRONG_KEY` — we cannot check this with the keys this server holds. Either
 *   `TICKET_SIGNING_SECRET` is unset, or the coupon was signed under a key that has since been
 *   dropped from the rotation list. Both are *our* configuration, not the attendee's fault, and
 *   both are fixed in the same place, so they are one reason rather than two.
 * - `BAD_SIGNATURE` — our shape, our key version, wrong digest. A forgery.
 * - `WRONG_TYPE` — a genuine, correctly signed **ticket** QR presented at the food counter.
 *
 * `WRONG_TYPE` must never collapse into `BAD_SIGNATURE`. The holder of a real ticket standing
 * in the meal queue has done nothing wrong; telling them their code is a forgery starts an
 * argument with a stranger over a plate of food, when the true message is "that is your entry
 * ticket — I need the coupon, the one whose code ends in -M". The mirror image lives in
 * `verifyTicketQr()`, which returns `WRONG_TYPE` for a coupon presented at the door.
 *
 * Signature first, meaning second: the namespace is only read off a subject whose MAC already
 * verified, so `WRONG_TYPE` is a statement about a credential we issued, never about bytes an
 * attacker chose.
 */
export function verifyMealCouponQr(payload: string): MealQrVerifyResult {
  const verified = verifySignedSubject(payload);
  if (!verified.ok) {
    if (verified.reason === "NOT_CONFIGURED" || verified.reason === "UNKNOWN_KEY_VERSION") {
      return { ok: false, reason: "WRONG_KEY" };
    }
    return { ok: false, reason: verified.reason };
  }

  const { kind, id } = classifySubject(verified.subject);
  if (kind !== "meal" || !id) return { ok: false, reason: "WRONG_TYPE" };

  return { ok: true, couponId: id, keyVersion: verified.keyVersion };
}

/**
 * The per-coupon match key carried in a counter's offline manifest — the exact counterpart of
 * `manifestHmacFor()`, sharing its truncation rather than copying it.
 *
 * **Read `manifestHmacFor()`'s comment before writing the comparison on the client.** The
 * manifest ships 24 characters and a scanned QR carries the full 43. A client that compares
 * them with `!==` refuses *every genuine credential*, and that is not a thought experiment: it
 * shipped, it refused every real ticket at a real door, and the unit test that should have
 * caught it stayed green because its fixture used the same string on both sides. The comparison
 * is a **prefix** comparison, and any test of it must assert the relationship between the two
 * lengths rather than the equality of one fixture.
 */
export function manifestHmacForMeal(couponId: string, expectedVersion: string): string {
  return truncateQrHmac(signMealCouponQr(couponId), expectedVersion);
}

// ─────────────────────────────────────────────────────────────────────────────
// Minting — pure, and called BEFORE the payment transaction opens
// ─────────────────────────────────────────────────────────────────────────────

/** Appended to the ticket's own code. Visible, typable, and obviously not an admission code. */
export const MEAL_CODE_SUFFIX = "-M";

export type MealCouponSeed = {
  ticketId: string;
  ticketTypeId: string;
  /** The ticket's `EF-XXXXXX-NN` code, which this derives the coupon code from. */
  ticketCode: string;
};

export type MealCouponRow = {
  id: string;
  orgId: string;
  eventId: string;
  ticketId: string;
  code: string;
};

/**
 * Application-side id, so coupon rows exist in full before `$transaction(` opens.
 *
 * Same construction as `newId()` in `checkout.ts` and for the same reason: `createMany` does not
 * return ids on every provider, and reading them back would be a second round trip *inside the
 * lock window*. Never `:` or `.` — `tickets.ts` refuses to sign an id containing either, since
 * both would let an id impersonate a namespace or break the payload split.
 */
function newMealCouponId(): string {
  return `c${Date.now().toString(36)}${crypto.randomBytes(9).toString("hex")}`;
}

/**
 * The rows for a freshly minted order's meal coupons.
 *
 * **Pure.** No database, no clock beyond the id, no network — everything a `createMany` needs,
 * computed before the transaction opens. The payment transaction holds the `TicketType` row
 * lock, so every buyer on those tiers is blocked for as long as it stays open (measured: a 6s
 * body stalled all of them for 6s). The coordinator therefore calls this alongside the ticket
 * rows and issues **one** bulk insert inside the body. Nothing here may become async.
 *
 * ── Tier gating is a snapshot ────────────────────────────────────────────────
 *
 * `mealTierIds` is read at mint time and never again. An organizer who unticks "includes a
 * meal" the next morning does not retract a coupon already issued, exactly as editing a tier's
 * price does not rewrite an `OrderItem`. Someone was sold dinner; they get dinner.
 *
 * ── Why the code is deterministic ────────────────────────────────────────────
 *
 * `{ticketCode}-M` is derived, unique-indexed, and reproducible — the same three properties
 * `ticketCodeFor()` relies on. `Ticket.code` is already `{orderReference}-{NN}`, so a second
 * mint for the same order collides on `MealCoupon_code_key` and is rejected by Postgres rather
 * than by a read-then-write. It is also typable: a counter with a camera that will not focus
 * reads the last characters off the printed caption, which is the same reason `Ticket.code`
 * exists at all.
 *
 * ── The duplicate filter is not tidiness ─────────────────────────────────────
 *
 * `MealCoupon_ticketId_key` allows one coupon per ticket — the single thing standing between a
 * mint bug and an event that runs out of food. A repeated `ticketId` in the input would abort
 * the `createMany` **inside the payment transaction**, rolling back a payment that has already
 * been taken. Deduplicating here means a caller's mistake costs nothing rather than costing an
 * order; the index remains the actual guarantee.
 */
export function buildMealCouponRows(input: {
  orgId: string;
  eventId: string;
  tickets: readonly MealCouponSeed[];
  mealTierIds: ReadonlySet<string> | readonly string[];
}): MealCouponRow[] {
  const mealTiers =
    input.mealTierIds instanceof Set
      ? (input.mealTierIds as ReadonlySet<string>)
      : new Set(input.mealTierIds as readonly string[]);

  if (mealTiers.size === 0) return [];

  const rows: MealCouponRow[] = [];
  const seen = new Set<string>();

  for (const ticket of input.tickets ?? []) {
    if (!ticket?.ticketId || !ticket.ticketCode) continue;
    if (!mealTiers.has(ticket.ticketTypeId)) continue;
    if (seen.has(ticket.ticketId)) continue;
    seen.add(ticket.ticketId);

    rows.push({
      id: newMealCouponId(),
      orgId: input.orgId,
      eventId: input.eventId,
      ticketId: ticket.ticketId,
      code: `${ticket.ticketCode}${MEAL_CODE_SUFFIX}`,
    });
  }

  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// Redemption — the one-shot latch
// ─────────────────────────────────────────────────────────────────────────────

/** `"scanner"` for a camera, `"manual"` for a typed code, `"pin:<label>"` for a PIN counter. */
export type MealRedeemSource = string;

export type MealCouponSummary = {
  couponId: string;
  code: string;
  ticketId: string;
  eventId: string;
  /** The *current* holder's name — kept live by `claimTransfer()`, like the door manifest. */
  attendeeName: string;
  tierName: string;
  ticketCode: string;
};

export type RedeemMealCouponResult =
  /**
   * Success carries no `by`. The caller *is* the who, and resolving their name would cost a
   * second query on the one path that runs with a queue waiting. Attribution matters on the
   * refusal, where the operator does not already know it.
   */
  | { ok: true; coupon: MealCouponSummary; redeemedAt: Date; source: string }
  | { ok: false; reason: "NOT_FOUND" }
  | { ok: false; reason: "WRONG_EVENT"; coupon: MealCouponSummary }
  | { ok: false; reason: "TICKET_NOT_VALID"; coupon: MealCouponSummary }
  | {
      ok: false;
      reason: "ALREADY_REDEEMED";
      coupon: MealCouponSummary;
      /** When the first redemption happened. Never null on this branch. */
      redeemedAt: Date;
      /** Who took it — a name, not an id. */
      by: string;
      source: string | null;
    };

const COUPON_SELECT = {
  id: true,
  code: true,
  orgId: true,
  eventId: true,
  ticketId: true,
  redeemedAt: true,
  redeemedById: true,
  redeemSource: true,
  redeemedBy: { select: { name: true, email: true } },
  ticket: {
    select: {
      id: true,
      code: true,
      status: true,
      attendeeName: true,
      ticketType: { select: { name: true } },
    },
  },
} as const;

/**
 * Read the coupon, its current holder and whoever already took the meal, in one query.
 *
 * The row type is *inferred* from this function rather than hand-written and cast onto the
 * result. A hand-written mirror of a `select` is a second definition of the same shape, and the
 * failure mode is silent: widen the select and the cast quietly lies about what is present.
 */
function fetchCoupon(orgId: string, couponId: string) {
  return prisma.mealCoupon.findFirst({
    where: { id: couponId, orgId },
    select: COUPON_SELECT,
  });
}

type CouponRow = NonNullable<Awaited<ReturnType<typeof fetchCoupon>>>;

function summarize(row: CouponRow): MealCouponSummary {
  return {
    couponId: row.id,
    code: row.code,
    ticketId: row.ticketId,
    eventId: row.eventId,
    attendeeName: row.ticket.attendeeName,
    tierName: row.ticket.ticketType.name,
    ticketCode: row.ticket.code,
  };
}

/**
 * Who redeemed this coupon. Resolved from the `Admin` relation when there is one; a PIN counter
 * has no `Admin` row, so it falls back to the label embedded in `redeemSource` — the same
 * attribution scheme, and the same fallback, as `resolveCheckedInBy()` at the door.
 *
 * "Already collected" with no *who* is precisely the generic error this whole result type
 * exists to prevent.
 */
function resolveRedeemedBy(row: {
  redeemedBy: { name: string | null; email: string } | null;
  redeemSource: string | null;
}): string {
  if (row.redeemedBy) return row.redeemedBy.name || row.redeemedBy.email;
  if (row.redeemSource?.startsWith("pin:")) {
    return row.redeemSource.slice("pin:".length) || "a meal counter";
  }
  if (row.redeemSource === "admin") return "an admin";
  return "a meal counter";
}

/**
 * Hand out one meal against one coupon.
 *
 * ── The latch ────────────────────────────────────────────────────────────────
 *
 *     UPDATE "MealCoupon" SET "redeemedAt" = now(), "redeemedById" = $admin, "redeemSource" = $src
 *     WHERE id = $1 AND "orgId" = $2 AND "redeemedAt" IS NULL
 *
 * One statement, exactly like check-in. Postgres re-evaluates the `WHERE` against the committed
 * row version, so two counters scanning the same coupon in the same second cannot both win:
 * exactly one gets `count === 1` and exactly one plate leaves the counter. There is no read
 * before the write that decides anything, because a read-then-write is how the queue at a
 * buffet becomes two dinners for one wristband.
 *
 * ── Zero rows is not an error, it is an answer ───────────────────────────────
 *
 * `count === 0` means somebody already collected this meal, and the result carries **when and by
 * whom**, re-read from the now-current row. That distinction is the entire replay defence: a
 * forwarded screenshot of a genuine coupon has to read as "collected at 20:14 by Priya", not as
 * a generic red screen — the first is a conversation, the second is an argument. It is also how
 * an operator tells a duplicate from their own double-tap.
 *
 * ── What is checked before the latch, and why that is not a race ─────────────
 *
 * The event and the ticket's status are read first. Neither is a concurrency guard and neither
 * pretends to be:
 *
 * - **Event scoping is a hard refusal.** A coupon minted for event A must be refused at event
 *   B's counter even inside the same organization — two events on one weekend share staff,
 *   share phones, and would otherwise share a dinner. `eventId` is optional only because a
 *   back-office tool may legitimately not have one; a counter must always pass it.
 * - **A refunded or voided ticket eats nothing.** Folding that into the `WHERE` would make the
 *   zero-row case ambiguous — "already collected" and "this ticket was refunded" are different
 *   sentences and a counter needs the right one — so it is a pre-check that fails closed. The
 *   race it loses (a refund landing between the read and the write) hands out one meal against
 *   a ticket refunded a millisecond ago, which is a rounding error against telling a paying
 *   attendee they are a duplicate.
 */
export async function redeemMealCoupon(input: {
  orgId: string;
  couponId: string;
  /** The event whose counter is scanning. Omit only where no event context exists at all. */
  eventId?: string;
  /** `null` for a PIN counter, which has no `Admin` row — identity then lives in `source`. */
  adminId?: string | null;
  source: MealRedeemSource;
}): Promise<RedeemMealCouponResult> {
  if (!input.couponId || !input.orgId) return { ok: false, reason: "NOT_FOUND" };

  // `MealCoupon_redeem_complete` asserts `(redeemedAt IS NULL) = (redeemSource IS NULL)`, so an
  // empty source would be a row claiming it was redeemed by nothing. Normalised rather than
  // thrown on: a counter mid-service is the worst possible place to surface a 500.
  const source = (input.source ?? "").trim() || "manual";

  const existing = await fetchCoupon(input.orgId, input.couponId);
  if (!existing) return { ok: false, reason: "NOT_FOUND" };

  const coupon = summarize(existing);

  if (input.eventId && existing.eventId !== input.eventId) {
    return { ok: false, reason: "WRONG_EVENT", coupon };
  }
  if (existing.ticket.status !== "ISSUED") {
    return { ok: false, reason: "TICKET_NOT_VALID", coupon };
  }
  if (existing.redeemedAt) {
    return {
      ok: false,
      reason: "ALREADY_REDEEMED",
      coupon,
      redeemedAt: existing.redeemedAt,
      by: resolveRedeemedBy(existing),
      source: existing.redeemSource,
    };
  }

  const redeemedAt = new Date();
  const redeemedById = input.adminId ?? null;

  // The latch. `orgId` rides in the predicate rather than being trusted from the read above, so
  // a cross-tenant id cannot be redeemed even if this function is ever called with a coupon
  // fetched somewhere else.
  const attempt = await prisma.mealCoupon.updateMany({
    where: { id: input.couponId, orgId: input.orgId, redeemedAt: null },
    data: { redeemedAt, redeemedById, redeemSource: source },
  });

  if (attempt.count === 0) {
    // Lost a race to a concurrent scan between the read and the write. Re-read so the amber
    // screen names the actual winner and the actual first timestamp, not a generic "try again".
    const latest = await fetchCoupon(input.orgId, input.couponId);

    if (!latest?.redeemedAt) {
      // Should not happen — either the winner of the race above committed, or this call lost it
      // — but fail closed rather than report a meal that was never recorded.
      return { ok: false, reason: "NOT_FOUND" };
    }

    return {
      ok: false,
      reason: "ALREADY_REDEEMED",
      coupon: summarize(latest),
      redeemedAt: latest.redeemedAt,
      by: resolveRedeemedBy(latest),
      source: latest.redeemSource,
    };
  }

  return { ok: true, coupon, redeemedAt, source };
}

/** Re-exported so a counter surface never re-types the namespace literal. */
export { MEAL_SUBJECT_PREFIX } from "@/lib/tickets";
