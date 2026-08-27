import crypto from "node:crypto";
import { Prisma, type TicketTransferStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  applicableFields,
  encodeAnswer,
  normalizeE164,
  parseAnswers,
  toFormFieldDef,
  type AnswerIssue,
  type AnswerMap,
  type FormFieldDef,
} from "@/lib/registration-forms";

/**
 * Ticket hand-over — the original holder cannot attend and passes their admission on.
 *
 * BLUEPRINT.md §1.3 put transfer out of MVP scope. It is in scope now, and the shape it takes is
 * dictated by two properties of the system it has to live inside.
 *
 * ── 1. The QR survives, so a transfer is a MUTATION, not a re-issue ────────────────────────
 *
 * The QR payload is `{keyVersion}.{ticketId}.{HMAC(keyVersion.ticketId)}` — keyed on the ticket
 * id, carrying no PII. Mutating this ticket in place therefore leaves the signature valid and an
 * already-downloaded scanner manifest still recognises it. Voiding and re-issuing would mint an
 * id the manifest has never seen, and `verifyAgainstManifest()` would refuse a legitimate
 * attendee **while offline, at the door**, which is the one failure this codebase spends the most
 * effort avoiding. So the ticket row is edited and its `token` rotated; nothing is minted and no
 * counter moves.
 *
 * What does not survive on its own is the displayed name: `ManifestTicketDto.name` is snapshotted
 * when the manifest is cut. `manifest/delta` therefore carries **renames** alongside revocations,
 * and the scanner folds them in on every reconnect. Offline with no signal since before the
 * claim, staff still see the previous holder's name — the ticket scans green either way, but the
 * name they are told to check is stale, which is the one remaining window.
 *
 * ── 2. Raising a transfer does NOT touch the ticket ────────────────────────────────────────
 *
 * The ticket moves at **claim** time, not at initiation. The tempting ordering — void now, hand
 * over later — means an ignored transfer email strands a paid seat that nobody can use and
 * nobody notices, which is precisely the shape of the refund failure recorded in
 * PRODUCTION-HARDENING §1.6: local half committed, remote half never happened, and a real person
 * left holding nothing.
 *
 * So until someone claims it, the original holder's link keeps working and they can still walk
 * in. A pending transfer is an *offer*, not a state change.
 *
 * ── The latches ────────────────────────────────────────────────────────────────────────────
 *
 * Both irreversible steps are conditional UPDATEs, the same one-shot shape as check-in:
 *
 *   claim:  UPDATE "TicketTransfer" SET status='CLAIMED' WHERE id=$1 AND status='PENDING'
 *                                                          AND "expiresAt" > now()
 *   move:   UPDATE "Ticket" SET ... WHERE id=$1 AND status='ISSUED' AND "checkedInAt" IS NULL
 *
 * Zero rows from either rolls the whole transaction back. Two people opening the same claim link
 * at once means exactly one of them gets the ticket, decided by Postgres rather than by a
 * read-then-write. The partial unique index `TicketTransfer_one_pending_per_ticket` is the third
 * guard: only one live offer can exist per ticket at all.
 *
 * ── 3. One transfer per ticket, for ever ───────────────────────────────────────────────────
 *
 * A ticket may be handed on exactly **once**: A → B is allowed, B → C is not. Hand-offs used to
 * chain without limit, so a seat could travel A → B → C → D.
 *
 * The rule is a second partial unique index, `TicketTransfer_one_claimed_per_ticket`, and the two
 * divide cleanly: the PENDING one bounds how many offers may be *live* (one), the CLAIMED one
 * bounds how many may ever *complete* (one). CANCELLED and EXPIRED rows stay unconstrained on
 * purpose — a withdrawn or lapsed offer must not burn the single transfer a holder gets, or one
 * mistyped address would strand the seat for good.
 *
 * It is enforced in three places, and only the last is the guarantee:
 *
 *   - `initiateTransfer()` counts CLAIMED rows and refuses with ALREADY_TRANSFERRED. Ergonomics:
 *     the holder gets a sentence instead of a constraint error.
 *   - latch 1 carries a `NOT EXISTS (… status='CLAIMED')` conjunct, because an offer raised
 *     *before* this rule shipped is still PENDING and still claimable, and no check at initiation
 *     can retroactively void it.
 *   - the index itself, which is what makes the other two safe to be reads.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** How long an unclaimed offer stays open, before the event-end clamp. */
export const TRANSFER_TTL_DAYS = 7;

export type InitiateFailureReason =
  | "TICKET_NOT_FOUND"
  | "NOT_TRANSFERABLE"
  | "ALREADY_CHECKED_IN"
  | "EVENT_OVER"
  | "SAME_RECIPIENT"
  | "ALREADY_PENDING"
  | "ALREADY_TRANSFERRED"
  /**
   * `Event.transfersEnabled` is false. Distinct from `NOT_TRANSFERABLE`, which is about the
   * *ticket* being refunded or voided — here the ticket is perfectly good and the organizer has
   * simply said this event's tickets do not move. The two need different next steps: one is
   * "check your ticket", the other is "ask the organizer".
   */
  | "TRANSFERS_DISABLED";

export type ClaimFailureReason =
  | "NOT_FOUND"
  | "NOT_PENDING"
  | "EXPIRED"
  | "TICKET_UNAVAILABLE"
  | "FORM_INVALID"
  /** Reachable only from an offer raised before the one-transfer rule shipped: two PENDING rows
   *  cannot coexist, but a PENDING row alongside an old CLAIMED one can. Kept distinct from
   *  TICKET_UNAVAILABLE because the ticket is fine — it is the *offer* that is void, and the
   *  incoming holder should be told to ask the buyer rather than to check their own ticket. */
  | "ALREADY_TRANSFERRED";

export type CancelFailureReason = "NOT_FOUND" | "NOT_PENDING";

export type TransferSummary = {
  id: string;
  ticketId: string;
  status: TicketTransferStatus;
  toEmail: string;
  toName: string | null;
  fromName: string;
  fromEmail: string | null;
  expiresAt: Date;
  createdAt: Date;
};

export type InitiateTransferResult =
  | {
      ok: true;
      transfer: TransferSummary;
      /**
       * Returned exactly once, at creation. It is the bearer credential for the claim page, so
       * the caller mails it to `toEmail` and nowhere else — it is never read back out of the row
       * for display, the same posture the scanner PIN takes.
       */
      claimToken: string;
      /** Everything the claim page must ask the incoming holder. */
      requiredFields: FormFieldDef[];
    }
  | { ok: false; reason: InitiateFailureReason; message: string };

export type ClaimTransferResult =
  | {
      ok: true;
      transferId: string;
      orgId: string;
      ticketId: string;
      /** The rotated bearer token. The previous holder's link is dead as of this call. */
      token: string;
      code: string;
      eventId: string;
      attendeeName: string;
      attendeeEmail: string;
      previousHolder: { name: string; email: string | null };
      /* Event details for the completion emails. Returned from here rather than re-queried by
       * the caller: this function already has the row loaded, and a second read after the
       * mutation would be reading a ticket that has just changed hands. */
      eventTitle: string;
      eventWhen: string;
      eventWhere: string;
    }
  | { ok: false; reason: ClaimFailureReason; message: string; issues?: AnswerIssue[] };

export type CancelTransferResult =
  | { ok: true; transfer: TransferSummary }
  | { ok: false; reason: CancelFailureReason; message: string };

const FAIL: Record<InitiateFailureReason | ClaimFailureReason | CancelFailureReason, string> = {
  TICKET_NOT_FOUND: "Ticket not found",
  NOT_TRANSFERABLE: "Only a live ticket can be transferred",
  ALREADY_CHECKED_IN: "This ticket has already been scanned at the door",
  EVENT_OVER: "This event has already finished",
  SAME_RECIPIENT: "That is already the address on this ticket",
  ALREADY_PENDING: "This ticket already has a transfer waiting to be claimed",
  ALREADY_TRANSFERRED: "This ticket has already been transferred once and cannot be passed on again",
  TRANSFERS_DISABLED: "The organizer has turned off ticket transfers for this event",
  NOT_FOUND: "This transfer link is not valid",
  NOT_PENDING: "This transfer has already been used or withdrawn",
  EXPIRED: "This transfer link has expired",
  TICKET_UNAVAILABLE: "This ticket is no longer available to claim",
  FORM_INVALID: "Some answers need fixing",
};

function fail<R extends keyof typeof FAIL>(reason: R): { ok: false; reason: R; message: string } {
  return { ok: false, reason, message: FAIL[reason] };
}

function newClaimToken(): string {
  // Same shape and entropy as Ticket.token — 32 random bytes, base64url.
  return crypto.randomBytes(32).toString("base64url");
}

function toSummary(row: {
  id: string;
  ticketId: string;
  status: TicketTransferStatus;
  toEmail: string;
  toName: string | null;
  fromName: string;
  fromEmail: string | null;
  expiresAt: Date;
  createdAt: Date;
}): TransferSummary {
  return {
    id: row.id,
    ticketId: row.ticketId,
    status: row.status,
    toEmail: row.toEmail,
    toName: row.toName,
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/**
 * When the offer lapses: seven days, clamped to the end of the event.
 *
 * A claim link that outlives the event is a support ticket waiting to happen — somebody claims a
 * ticket for a thing that already happened and then asks why it does not work.
 */
export function transferExpiry(now: Date, eventEndsAt: Date): Date {
  const ttl = new Date(now.getTime() + TRANSFER_TTL_DAYS * 24 * 60 * 60 * 1000);
  return ttl < eventEndsAt ? ttl : eventEndsAt;
}

/** The per-ticket questions the incoming holder has to answer for this tier. */
async function perTicketFields(
  eventId: string,
  ticketTypeId: string
): Promise<FormFieldDef[]> {
  const rows = await prisma.registrationField.findMany({
    where: { eventId, archivedAt: null },
  });
  return applicableFields(rows.map(toFormFieldDef), {
    scope: "PER_TICKET",
    ticketTypeIds: [ticketTypeId],
  });
}

/** The end of an event, falling back to its start when no end is recorded. */
function endOf(event: { startsAt: Date; endsAt: Date | null }): Date {
  return event.endsAt ?? event.startsAt;
}

// ─────────────────────────────────────────────────────────────────────────────
// Initiate
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Raise an offer. **Writes one row and changes nothing about the ticket.**
 *
 * Reachable two ways, and the difference is recorded rather than inferred: the holder from
 * `/t/[token]` (no `initiatedByAdminId`), or an organizer from the dashboard (their `Admin.id`).
 * Both funnel here so the guards cannot diverge between the two surfaces.
 */
export async function initiateTransfer(input: {
  /** Always from the session or the ticket row — never from the request body. */
  orgId: string;
  ticketId: string;
  toEmail: string;
  toName?: string | null;
  initiatedByAdminId?: string | null;
  now?: Date;
}): Promise<InitiateTransferResult> {
  const now = input.now ?? new Date();
  const toEmail = input.toEmail.trim().toLowerCase();

  const ticket = await prisma.ticket.findFirst({
    where: { id: input.ticketId, orgId: input.orgId },
    select: {
      id: true,
      eventId: true,
      ticketTypeId: true,
      status: true,
      checkedInAt: true,
      attendeeName: true,
      attendeeEmail: true,
      event: { select: { startsAt: true, endsAt: true, transfersEnabled: true } },
      // One transfer per ticket, for ever. Counted rather than fetched — the rule needs to know
      // whether a completed hand-over exists, not which one it was.
      _count: { select: { transfers: { where: { status: "CLAIMED" } } } },
    },
  });
  if (!ticket) return fail("TICKET_NOT_FOUND");

  // Order matters for the message the user sees: "already scanned" is more useful than the
  // generic "not transferable", and a scanned ticket is still ISSUED.
  if (ticket.checkedInAt) return fail("ALREADY_CHECKED_IN");
  if (ticket.status !== "ISSUED") return fail("NOT_TRANSFERABLE");

  /*
   * The event-level switch, and **it lives here rather than in either route**. There are two
   * entry points — the holder from `/t/[token]` and an organizer from the order page — and the
   * whole reason both funnel through this function is that a guard must not be able to drift
   * between them. A check added at route level reintroduces exactly that.
   *
   * Checked before the one-transfer rule and before EVENT_OVER because it is the broadest fact:
   * on an event that does not allow transfers at all, nothing about *this* ticket's history is
   * the reason.
   *
   * Note what this does NOT do: an offer already PENDING when an organizer flips the switch
   * stays claimable. `claimTransfer()` does not read this column, deliberately — silently
   * stranding a seat somebody has already been told they are getting is worse than honouring
   * the last offer, and the toggle is about new ones.
   */
  if (!ticket.event.transfersEnabled) return fail("TRANSFERS_DISABLED");

  // Checked before EVENT_OVER and SAME_RECIPIENT because it is the more specific fact: a holder
  // whose seat has already been passed on once needs to hear *that*, not that the event ended.
  // This read is ergonomics, not the guard — `TicketTransfer_one_claimed_per_ticket` is.
  if (ticket._count.transfers > 0) return fail("ALREADY_TRANSFERRED");

  const eventEnd = endOf(ticket.event);
  if (eventEnd <= now) return fail("EVENT_OVER");

  if (ticket.attendeeEmail && ticket.attendeeEmail.trim().toLowerCase() === toEmail) {
    return fail("SAME_RECIPIENT");
  }

  const requiredFields = await perTicketFields(ticket.eventId, ticket.ticketTypeId);

  try {
    const created = await prisma.ticketTransfer.create({
      data: {
        orgId: input.orgId,
        eventId: ticket.eventId,
        ticketId: ticket.id,
        claimToken: newClaimToken(),
        toEmail,
        toName: input.toName?.trim() || null,
        // Snapshotted now, because claiming overwrites these on the ticket.
        fromName: ticket.attendeeName,
        fromEmail: ticket.attendeeEmail,
        initiatedByAdminId: input.initiatedByAdminId ?? null,
        expiresAt: transferExpiry(now, eventEnd),
      },
      select: {
        id: true, ticketId: true, status: true, toEmail: true, toName: true,
        fromName: true, fromEmail: true, expiresAt: true, createdAt: true, claimToken: true,
      },
    });

    return {
      ok: true,
      transfer: toSummary(created),
      claimToken: created.claimToken,
      requiredFields,
    };
  } catch (err) {
    // `TicketTransfer_one_pending_per_ticket` — a partial unique index, so this is the *only*
    // thing a P2002 here can mean. Enforced by Postgres rather than by a read-then-insert,
    // which a double-clicked button would lose.
    //
    // Still unambiguous now that a second partial index exists: this INSERT writes the default
    // status PENDING, so it can only ever collide with the PENDING index. The CLAIMED one is
    // unreachable from here and is pre-empted above by ALREADY_TRANSFERRED.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return fail("ALREADY_PENDING");
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Claim — the only place a ticket changes hands
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Claim an offer: validate the incoming holder's answers, move the ticket, rotate its token.
 *
 * Everything that can fail on user input fails *before* the transaction opens. Inside it there
 * are only the two conditional UPDATEs and the answer writes, so the window in which a ticket is
 * half-transferred does not exist.
 *
 * The previous holder's per-ticket answers are **deleted, not merged**. They describe a person
 * who is not coming: a t-shirt size is merely wrong, an emergency contact belonging to somebody
 * who is not at the event is dangerous. The new holder supplies their own before this runs.
 */
export async function claimTransfer(input: {
  claimToken: string;
  attendeeName: string;
  attendeePhone?: string | null;
  /** Keyed by `RegistrationField.id`, exactly as the checkout form submits. */
  answers?: unknown;
  now?: Date;
}): Promise<ClaimTransferResult> {
  const now = input.now ?? new Date();

  const transfer = await prisma.ticketTransfer.findUnique({
    where: { claimToken: input.claimToken },
    select: {
      id: true,
      orgId: true,
      status: true,
      expiresAt: true,
      toEmail: true,
      toName: true,
      fromName: true,
      fromEmail: true,
      ticketId: true,
      eventId: true,
      ticket: { select: { id: true, ticketTypeId: true, status: true, checkedInAt: true, code: true } },
      event: {
        select: { title: true, startsAt: true, timezone: true, venueName: true, isOnline: true },
      },
    },
  });
  if (!transfer) return fail("NOT_FOUND");
  if (transfer.status !== "PENDING") return fail("NOT_PENDING");
  if (transfer.expiresAt <= now) return fail("EXPIRED");
  if (transfer.ticket.status !== "ISSUED" || transfer.ticket.checkedInAt) {
    return fail("TICKET_UNAVAILABLE");
  }

  const name = input.attendeeName.trim();
  if (!name) {
    return {
      ...fail("FORM_INVALID"),
      // `fieldId` is not a RegistrationField here — the attendee's name is a column on the
      // ticket, not a custom question — so the claim form matches on this literal.
      issues: [{ fieldId: "attendeeName", label: "Full name", message: "Name is required" }],
    };
  }

  const fields = await perTicketFields(transfer.eventId, transfer.ticket.ticketTypeId);
  const parsed = parseAnswers(fields, input.answers ?? {}, {
    scope: "PER_TICKET",
    ticketTypeIds: [transfer.ticket.ticketTypeId],
  });
  if (!parsed.ok) {
    return { ...fail("FORM_INVALID"), issues: parsed.issues };
  }

  const phone = input.attendeePhone?.trim()
    ? normalizeE164(input.attendeePhone.trim())
    : null;

  const rows = answerRowsFor(transfer.ticketId, fields, parsed.value);
  const token = crypto.randomBytes(32).toString("base64url");

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Latch 1 — the offer. One-shot on PENDING, so two tabs opening the same link cannot both
      // win, and a replayed link is a no-op rather than a second hand-over.
      //
      // The NOT EXISTS conjunct is the one-transfer-per-ticket rule: a seat that has already been
      // handed on once cannot be handed on again. It is here as well as in `initiateTransfer()`
      // because an offer raised before this rule shipped is still PENDING and still claimable,
      // and the pre-check at initiation cannot retroactively void it.
      const claimed = await tx.$executeRaw`
        UPDATE "TicketTransfer"
           SET "status" = 'CLAIMED', "claimedAt" = ${now}, "updatedAt" = ${now}
         WHERE "id" = ${transfer.id}
           AND "status" = 'PENDING'
           AND "expiresAt" > ${now}
           AND NOT EXISTS (
             SELECT 1 FROM "TicketTransfer" prior
              WHERE prior."ticketId" = ${transfer.ticketId}
                AND prior."status" = 'CLAIMED'
           )
      `;
      if (claimed === 0) {
        // Zero rows has two meanings and they read very differently to the person holding the
        // link, so the reason is disambiguated rather than collapsed. This read only chooses a
        // message — the transaction is rolling back either way.
        const prior = await tx.ticketTransfer.count({
          where: { ticketId: transfer.ticketId, status: "CLAIMED" },
        });
        throw new TransferRollback(prior > 0 ? "ALREADY_TRANSFERRED" : "NOT_PENDING");
      }

      // Latch 2 — the ticket. Re-checked here rather than trusted from the read above: the
      // holder can walk through the door between opening the claim page and submitting it, and
      // a scanned ticket must not then be handed to somebody else.
      const moved = await tx.$executeRaw`
        UPDATE "Ticket"
           SET "attendeeName"  = ${name},
               "attendeeEmail" = ${transfer.toEmail},
               "attendeePhone" = ${phone},
               "token"         = ${token},
               "updatedAt"     = ${now}
         WHERE "id" = ${transfer.ticketId}
           AND "status" = 'ISSUED'
           AND "checkedInAt" IS NULL
      `;
      if (moved === 0) throw new TransferRollback("TICKET_UNAVAILABLE");

      // The outgoing holder's answers describe someone who is not coming.
      await tx.registrationAnswer.deleteMany({ where: { ticketId: transfer.ticketId } });
      if (rows.length > 0) {
        await tx.registrationAnswer.createMany({ data: rows });
      }

      return { code: transfer.ticket.code };
    });

    return {
      ok: true,
      transferId: transfer.id,
      orgId: transfer.orgId,
      ticketId: transfer.ticketId,
      token,
      code: result.code,
      eventId: transfer.eventId,
      attendeeName: name,
      attendeeEmail: transfer.toEmail,
      previousHolder: { name: transfer.fromName, email: transfer.fromEmail },
      eventTitle: transfer.event.title,
      eventWhen: new Intl.DateTimeFormat("en-IN", {
        timeZone: transfer.event.timezone,
        dateStyle: "full",
        timeStyle: "short",
      }).format(transfer.event.startsAt),
      eventWhere: transfer.event.isOnline
        ? "Online"
        : (transfer.event.venueName ?? "Venue to be announced"),
    };
  } catch (err) {
    if (err instanceof TransferRollback) return fail(err.reason);
    // `TicketTransfer_one_claimed_per_ticket`. Belt and braces: with at most one PENDING row per
    // ticket, latch 1's row lock already serializes two claims of the same offer, so there is no
    // known path that reaches the index. If one ever opens up — a second writer of CLAIMED, a
    // relaxed pending index — this degrades to the right refusal instead of a 500 at the moment
    // somebody is trying to claim a seat.
    if (isOneClaimedPerTicketViolation(err)) return fail("ALREADY_TRANSFERRED");
    throw err;
  }
}

/** True for a Postgres unique violation on the one-transfer-per-ticket index, whichever way
 *  Prisma surfaces it — a raw `$executeRaw` failure is P2010 carrying the driver error, while the
 *  same constraint hit through the query builder is P2002 with `meta.target`. Matching on the
 *  index name rather than the code alone keeps a *different* future constraint from being
 *  silently reported as "already transferred". */
function isOneClaimedPerTicketViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code !== "P2002" && err.code !== "P2010") return false;
  const haystack = `${err.message} ${JSON.stringify(err.meta ?? {})}`;
  return haystack.includes("TicketTransfer_one_claimed_per_ticket");
}

class TransferRollback extends Error {
  constructor(readonly reason: ClaimFailureReason) {
    super(reason);
    this.name = "TransferRollback";
  }
}

/** `AnswerMap` → `RegistrationAnswer` rows for one ticket. The single-ticket analogue of
 * `buildAnswerRows()`, which is order-shaped and expects a whole validated submission. */
function answerRowsFor(
  ticketId: string,
  fields: readonly FormFieldDef[],
  answers: AnswerMap
): { fieldId: string; ticketId: string; value: string | null; valueJson?: Prisma.InputJsonValue }[] {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const rows: {
    fieldId: string;
    ticketId: string;
    value: string | null;
    valueJson?: Prisma.InputJsonValue;
  }[] = [];

  for (const [fieldId, value] of Object.entries(answers)) {
    if (value === undefined) continue;
    const field = byId.get(fieldId);
    if (!field) continue;
    const encoded = encodeAnswer(field.type, value);
    rows.push({
      fieldId,
      ticketId,
      value: encoded.value,
      // Omitted rather than nulled, for the reason `persistAnswers()` documents: clearing a
      // nullable Json column needs `Prisma.DbNull`, and a row that has no valueJson can never
      // need one because a field's type cannot change once it has answers.
      ...(encoded.valueJson === null || encoded.valueJson === undefined
        ? {}
        : { valueJson: encoded.valueJson as Prisma.InputJsonValue }),
    });
  }
  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// Cancel
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Withdraw an unclaimed offer. Also a one-shot conditional UPDATE, so it cannot race a claim
 * into a state where the ticket moved *and* the offer reads cancelled.
 */
export async function cancelTransfer(input: {
  orgId: string;
  transferId: string;
  note?: string | null;
  now?: Date;
}): Promise<CancelTransferResult> {
  const now = input.now ?? new Date();

  const updated = await prisma.$executeRaw`
    UPDATE "TicketTransfer"
       SET "status" = 'CANCELLED', "cancelledAt" = ${now}, "updatedAt" = ${now},
           "note" = ${input.note ?? null}
     WHERE "id" = ${input.transferId}
       AND "orgId" = ${input.orgId}
       AND "status" = 'PENDING'
  `;

  const row = await prisma.ticketTransfer.findFirst({
    where: { id: input.transferId, orgId: input.orgId },
    select: {
      id: true, ticketId: true, status: true, toEmail: true, toName: true,
      fromName: true, fromEmail: true, expiresAt: true, createdAt: true,
    },
  });
  if (!row) return fail("NOT_FOUND");
  if (updated === 0) return fail("NOT_PENDING");

  return { ok: true, transfer: toSummary(row) };
}

/**
 * Sweep lapsed offers to `EXPIRED`.
 *
 * Cosmetic rather than load-bearing — `claimTransfer()` refuses on `expiresAt` regardless, so an
 * unswept row is never claimable. This exists so the dashboard does not show a dead offer as
 * "waiting", which reads as "chase this person" when there is nothing to chase.
 */
export async function expireLapsedTransfers(now: Date = new Date()): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "TicketTransfer"
       SET "status" = 'EXPIRED', "updatedAt" = ${now}
     WHERE "status" = 'PENDING'
       AND "expiresAt" <= ${now}
  `;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reads — for the surfaces
// ─────────────────────────────────────────────────────────────────────────────

export type PendingTransferView = {
  id: string;
  toEmail: string;
  toName: string | null;
  expiresAt: Date;
  createdAt: Date;
  /** True when an organizer raised it rather than the holder. */
  byOrganizer: boolean;
};

/**
 * The live offer on a ticket, if any. Null covers "never had one" and "the last one is over".
 *
 * Read by both the holder's wallet page and the organizer's order page, so they cannot disagree
 * about whether an offer is outstanding.
 */
export async function pendingTransferForTicket(
  ticketId: string
): Promise<PendingTransferView | null> {
  const row = await prisma.ticketTransfer.findFirst({
    where: { ticketId, status: "PENDING" },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      toEmail: true,
      toName: true,
      expiresAt: true,
      createdAt: true,
      initiatedByAdminId: true,
    },
  });
  if (!row) return null;
  return {
    id: row.id,
    toEmail: row.toEmail,
    toName: row.toName,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    byOrganizer: row.initiatedByAdminId !== null,
  };
}

export type ClaimView = {
  transferId: string;
  status: TicketTransferStatus;
  /** Why the page cannot be used, or null when it can. Computed here so the page never has to
   *  re-derive the rules and get them subtly different from `claimTransfer()`. */
  unusableReason: ClaimFailureReason | null;
  toEmail: string;
  toName: string | null;
  fromName: string;
  expiresAt: Date;
  ticket: { id: string; code: string; tierName: string };
  event: {
    /** Needed by the claim form to scope a FILE-field upload to `/api/checkout/upload`, which
     *  is keyed on `eventId` + `fieldId` (see `prepareRegistrationUpload()`). */
    id: string;
    title: string;
    startsAt: Date;
    endsAt: Date | null;
    timezone: string;
    venueName: string | null;
    isOnline: boolean;
  };
  orgName: string;
  /** The per-ticket questions the incoming holder must answer before the ticket moves. */
  fields: FormFieldDef[];
};

/**
 * Everything `/transfer/[claimToken]` renders, including *why* it is unusable when it is.
 *
 * A dead claim link must explain itself — "already claimed", "withdrawn", "expired" are three
 * very different conversations for the person holding it, and collapsing them into a 404 turns
 * each one into a support message.
 */
export async function loadClaim(claimToken: string, now: Date = new Date()): Promise<ClaimView | null> {
  const row = await prisma.ticketTransfer.findUnique({
    where: { claimToken },
    select: {
      id: true,
      status: true,
      toEmail: true,
      toName: true,
      fromName: true,
      expiresAt: true,
      eventId: true,
      ticket: {
        select: {
          id: true,
          code: true,
          status: true,
          checkedInAt: true,
          ticketTypeId: true,
          ticketType: { select: { name: true } },
        },
      },
      event: {
        select: {
          id: true,
          title: true,
          startsAt: true,
          endsAt: true,
          timezone: true,
          venueName: true,
          isOnline: true,
          org: { select: { name: true } },
        },
      },
    },
  });
  if (!row) return null;

  let unusable: ClaimFailureReason | null = null;
  if (row.status !== "PENDING") unusable = "NOT_PENDING";
  else if (row.expiresAt <= now) unusable = "EXPIRED";
  else if (row.ticket.status !== "ISSUED" || row.ticket.checkedInAt) unusable = "TICKET_UNAVAILABLE";

  return {
    transferId: row.id,
    status: row.status,
    unusableReason: unusable,
    toEmail: row.toEmail,
    toName: row.toName,
    fromName: row.fromName,
    expiresAt: row.expiresAt,
    ticket: { id: row.ticket.id, code: row.ticket.code, tierName: row.ticket.ticketType.name },
    event: {
      id: row.event.id,
      title: row.event.title,
      startsAt: row.event.startsAt,
      endsAt: row.event.endsAt,
      timezone: row.event.timezone,
      venueName: row.event.venueName,
      isOnline: row.event.isOnline,
    },
    orgName: row.event.org.name,
    fields: unusable ? [] : await perTicketFields(row.eventId, row.ticket.ticketTypeId),
  };
}

/**
 * Resolve a ticket from its bearer token, for the holder-driven paths.
 *
 * The token *is* the authorization — there is no attendee session to check (BLUEPRINT §2), and
 * this is the same credential the wallet page already runs on. Returns only what the transfer
 * paths need, so a caller cannot accidentally leak more of the row into a public response.
 */
export async function ticketByToken(
  token: string
): Promise<{ id: string; orgId: string; attendeeName: string; attendeeEmail: string | null } | null> {
  if (!token.trim()) return null;
  return prisma.ticket.findUnique({
    where: { token },
    select: { id: true, orgId: true, attendeeName: true, attendeeEmail: true },
  });
}

/** Context the notifiers need, gathered once so a route handler stays a route handler. */
export async function transferMailContext(transferId: string): Promise<{
  orgId: string;
  ticketId: string;
  ticketCode: string;
  eventTitle: string;
  eventWhen: string;
  eventWhere: string;
  timezone: string;
} | null> {
  const row = await prisma.ticketTransfer.findUnique({
    where: { id: transferId },
    select: {
      orgId: true,
      ticketId: true,
      ticket: { select: { code: true } },
      event: {
        select: { title: true, startsAt: true, timezone: true, venueName: true, isOnline: true },
      },
    },
  });
  if (!row) return null;
  return {
    orgId: row.orgId,
    ticketId: row.ticketId,
    ticketCode: row.ticket.code,
    eventTitle: row.event.title,
    eventWhen: new Intl.DateTimeFormat("en-IN", {
      timeZone: row.event.timezone,
      dateStyle: "full",
      timeStyle: "short",
    }).format(row.event.startsAt),
    eventWhere: row.event.isOnline ? "Online" : (row.event.venueName ?? "Venue to be announced"),
    timezone: row.event.timezone,
  };
}
