# Proposal: Undo an admit, and Allow re-entry

**Status:** proposed 2026-12-09, Phase 4 of the scanner mobile redesign. **Not built.** Both need
a migration and new endpoints, so both need approval (hard rule 2). They can be approved
separately; they share one table.

The designs show two controls that Phase 3 left out:

- **Undo** on the green Admit card (*"Undo"* beside *"Next scan"*).
- **"Allow re-entry (logs a reason)"** on the amber Already in card.

Each is a write that changes who is inside, so each must be decided by the server and recorded,
never decided in UI code (hard rule 5). Each must also work offline first (hard rule 3).

---

## Shared: an admission log

Today the only record of a door is `Ticket.checkedInAt` / `checkedInById` / `checkInSource`, one
latch per ticket. That is right for the first admission and has no room for "un-admitted at 19:43"
or "let back in at 21:10 because they stepped out". Both are **events**, so they get an
append-only table. `Ticket.checkedInAt` stays the latch for the first admission. Nothing that reads
it today changes meaning.

### Migration `20261211120000_ticket_admissions`

```sql
CREATE TYPE "AdmissionKind" AS ENUM ('UNDO', 'REENTRY');
CREATE TYPE "ReentryReason" AS ENUM ('STEPPED_OUT', 'WRISTBAND_LOST', 'STAFF_OR_VENDOR', 'OTHER');
CREATE TYPE "ReentryPolicy" AS ENUM ('OFF', 'LOGGED');

-- Re-entry is the organizer's decision per event, and is OFF until they turn it on.
ALTER TABLE "Event" ADD COLUMN "reentryPolicy" "ReentryPolicy" NOT NULL DEFAULT 'OFF';

CREATE TABLE "TicketAdmission" (
  "id"                TEXT         NOT NULL PRIMARY KEY,
  "orgId"             TEXT         NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
  "eventId"           TEXT         NOT NULL REFERENCES "Event"("id")        ON DELETE CASCADE,
  "ticketId"          TEXT         NOT NULL REFERENCES "Ticket"("id")       ON DELETE CASCADE,
  "kind"              "AdmissionKind" NOT NULL,
  -- When the server wrote it, and when the person was actually at the door (offline queue).
  "at"                TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "scannedAt"         TIMESTAMPTZ(3) NOT NULL,
  -- Who: an admin, or a PIN scanner's label, written exactly as Ticket.checkInSource is.
  "actorAdminId"      TEXT REFERENCES "Admin"("id") ON DELETE SET NULL,
  "actorSource"       TEXT         NOT NULL,
  "reason"            "ReentryReason",
  "note"              VARCHAR(200),
  -- UNDO only: the checkedInAt it cleared, so the log says exactly which admission was undone.
  "undoneCheckedInAt" TIMESTAMPTZ(3),
  -- The phone's queue-entry id: a redelivered entry is the same row, never a second one.
  "clientEntryId"     TEXT         NOT NULL,
  CONSTRAINT "TicketAdmission_reason_iff_reentry" CHECK (("kind" = 'REENTRY') = ("reason" IS NOT NULL)),
  CONSTRAINT "TicketAdmission_note_needs_reason"  CHECK ("note" IS NULL OR "reason" IS NOT NULL),
  CONSTRAINT "TicketAdmission_other_needs_note"   CHECK ("reason" IS DISTINCT FROM 'OTHER' OR "note" IS NOT NULL),
  CONSTRAINT "TicketAdmission_undo_records_what"  CHECK (("kind" = 'UNDO') = ("undoneCheckedInAt" IS NOT NULL))
);

CREATE UNIQUE INDEX "TicketAdmission_event_client_entry_key" ON "TicketAdmission"("eventId", "clientEntryId");
CREATE INDEX "TicketAdmission_eventId_at_idx"  ON "TicketAdmission"("eventId", "at");   -- the delta
CREATE INDEX "TicketAdmission_ticketId_at_idx" ON "TicketAdmission"("ticketId", "at");  -- the card
```

- **Every tenant-scoped row has `orgId`, cascading** (CLAUDE.md, "Multi-tenant isolation").
- **The CHECKs make a half-written row impossible**: no re-entry without a reason, no "Other"
  without a note, no undo that does not say what it undid. `verify-constraints.mjs` gains a test
  for each.
- **No rewrite of existing rows, no backfill.** Rollback is dropping the table, the enums and
  the column.
- **Rollout is migrate first, deploy second.** The old code never reads the table or the column.

---

## A. Undo an admit

### What it is for

A volunteer taps through on the wrong person (a group, a shared screenshot), or scans a ticket that
was handed over. It is a **short-window correction by the same door**, not an admin tool for
rewriting history.

### Rules

1. **Same scanner only.** The `checkInSource` (`pin:<label>`) or admin that made the admission
   is the only one that can undo it. Gate 2 cannot undo Gate 1.
2. **Two minutes**, measured on the server from `checkedInAt`. After that the answer is 409
   `UNDO_WINDOW_PASSED`, and the fix is an organizer, not the door.
3. **Exactly that admission.** The request names the `checkedInAt` the phone saw, so a stale undo
   can never clear a newer check-in.
4. **Still offline-first.**
   - If the admit has **not been sent yet**, Undo deletes the pending queue entry on the phone.
     The server never hears of it, and no endpoint is called.
   - If it **has been sent**, Undo is queued as an `undo` entry and goes through record-then-send
     like everything else.
   - An undo that reaches the server outside the window becomes a post-flush rejection banner
     ("Undo for Asha Rao was too late: still checked in").

### Endpoint `POST /api/tickets/[id]/checkin/undo`

Auth is the same as check-in: a scanner PIN token for this event (`requireScannerAccess`), or an
admin session with `requireRole("SCANNER")`. It has a rate limit.

```ts
// src/lib/validations.ts
export const undoCheckinSchema = z.object({
  eventId: z.string().min(1),
  /** The admission being undone, exactly as the phone recorded it. */
  checkedInAt: z.iso.datetime(),
  clientEntryId: z.string().min(8).max(64),
  /** When the volunteer pressed Undo (offline queue). */
  scannedAt: z.iso.datetime(),
});
```

`src/lib/checkin.ts` → `undoCheckIn()` runs one transaction of two statements:

```sql
UPDATE "Ticket"
   SET "checkedInAt" = NULL, "checkedInById" = NULL, "checkInSource" = NULL
 WHERE "id" = $1 AND "eventId" = $2
   AND "checkedInAt" = $3                               -- exactly this admission
   AND "checkInSource" IS NOT DISTINCT FROM $4          -- by this scanner
   AND "checkedInById" IS NOT DISTINCT FROM $5
   AND "checkedInAt" > now() - interval '2 minutes'     -- inside the window
RETURNING "id";

INSERT INTO "TicketAdmission" (… "kind" = 'UNDO', "undoneCheckedInAt" = $3 …)
ON CONFLICT ("eventId", "clientEntryId") DO NOTHING;
```

The guard is the conditional UPDATE, as with every latch in this codebase. A read above it only
chooses the error message.

| Status | Body | When |
|---|---|---|
| 200 | `{ undone: true, ticketId }` | cleared, or a redelivery of the same `clientEntryId` |
| 409 | `UNDO_WINDOW_PASSED` | older than 2 min |
| 409 | `NOT_YOURS` | a different scanner admitted them; the body names who |
| 409 | `NOT_CHECKED_IN` / `CHANGED` | nothing to undo, or a different admission now |
| 403 | `WRONG_EVENT` | as check-in |

### What other phones learn

The delta gains `uncheckedIn: { ticketId: string; at: string }[]`, read from `UNDO` rows since
`since`. A phone drops a `checkedIn` record whose time is not later than the undo. Without this, a
phone that synced in the two minutes would keep showing amber for someone who is not inside.

### What the screen does

- **Who may undo is decided by a pure function in `scan-resolve.ts`, with tests.** It is
  `undoEligibility(verdict, queue, operator, now) → "local_delete" | "send_undo" | null`. The
  button renders only when this is non-null.
- **The green card keeps its 2 s countdown**, and the Undo button sits beside Next scan. Pressing
  it pauses the countdown and shows a confirm sheet ("Undo the check-in for Asha Rao?").
- **After an undo**, a neutral card reads "Check-in undone · Asha Rao is not checked in". Nothing
  is ever undone by a timer or a gesture without the confirm.

---

## B. Allow re-entry (logs a reason)

### What it is for

Someone steps out to a car, or a wristband snaps. Today the only answer at the door is amber,
"Already in", and the volunteer either refuses a paying attendee or waves them through with no
record. This makes the second choice **visible and attributed**.

### Rules

1. **Off unless the organizer turns it on**, per event (`Event.reentryPolicy`, toggled on the
   event page). When it is off, the button does not render and the endpoint answers 409
   `REENTRY_OFF`. The manifest carries the policy, so the phone knows offline.
2. **A reason is required.** The choices are stepped out, wristband lost, staff or vendor, or
   other with a note of at most 200 characters.
3. **It never touches the first admission.** `checkedInAt` stays as it was. A re-entry is a row
   in the log, so "First check-in 19:04" stays true on every card.
4. **Offline-first.** The phone records a `reentry` queue entry and shows a green "Re-entry"
   card with the reason. The server can still refuse later (refunded, wrong event), and that
   arrives as a post-flush banner, exactly like an offline admit today.

### Endpoint `POST /api/tickets/[id]/reentry`

Auth is the same as check-in.

```ts
export const reentrySchema = z
  .object({
    eventId: z.string().min(1),
    reason: z.enum(["STEPPED_OUT", "WRISTBAND_LOST", "STAFF_OR_VENDOR", "OTHER"]),
    note: z.string().trim().min(1).max(200).optional(),
    clientEntryId: z.string().min(8).max(64),
    scannedAt: z.iso.datetime(),
  })
  .refine((b) => b.reason !== "OTHER" || !!b.note, { message: "Say why", path: ["note"] });
```

`recordReentry()` checks that the ticket is `ISSUED`, on this event, and has `checkedInAt` set
(a re-entry presupposes an entry). It also checks that the policy is `LOGGED`, then inserts the
row `ON CONFLICT DO NOTHING`.

| Status | Body | When |
|---|---|---|
| 200 | `{ recorded: true, count }` | recorded, or a redelivery; `count` = re-entries for this ticket |
| 409 | `REENTRY_OFF` | the organizer has not enabled it |
| 409 | `NOT_CHECKED_IN` | use a normal check-in |
| 403 | `REFUNDED` / `WRONG_EVENT` | as check-in |

### What other phones and the organizer see

- **The delta gains `reentries: { ticketId; at; by; reason }[]`.** The amber card then adds a
  row: "Re-entered 2× · last 21:10 by Gate 3 (stepped out)". That row is the honest version of
  the design's "Scans today: 2nd attempt". Refused scans still are not recorded anywhere, and
  this proposal does not change that.
- **The attendee manifest and its CSV export** gain a "Re-entries" column.

---

## Cost, and what approval unlocks

| | A. Undo | B. Re-entry |
|---|---|---|
| Migration | `TicketAdmission` + enums | the same, plus `Event.reentryPolicy` |
| New endpoints | `POST /api/tickets/[id]/checkin/undo` | `POST /api/tickets/[id]/reentry` |
| Changed responses | delta (`uncheckedIn`) | manifest (`reentryPolicy`), delta (`reentries`) |
| New queue kinds | `undo` | `reentry` |
| Pure logic + tests | `undoEligibility()`, delta merge | re-entry card copy, delta merge |
| Organizer UI | none | a toggle on the event page; a column in attendees |
| Old client, new server | ignores the new fields | ignores them; the button never shows |
| New client, old server | no Undo button (the manifest does not advertise undo) | no button (no policy field → off) |

**Recommendation.** Build B first. It replaces an unrecorded wave-through, which happens at every
event, with a recorded one. A is rarer, and the two-minute same-scanner rule is the part most
worth a second look before it ships.
