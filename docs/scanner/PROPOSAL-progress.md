# Proposal: event-wide progress on the door scanner

**Status:** proposed 2026-12-09, Phase 2 of the scanner mobile redesign. **Not built.** Nothing in
this document exists in code yet. It needs approval, because it changes two API response
contracts (hard rule 2). It needs **no migration**: every column it reads already exists.

Until it is approved, the progress bar counts only scans recorded **on this phone** and says so
("12 of 400 checked in · on this phone"). That figure is honest but small. At a three-phone door,
each phone shows about a third of the truth.

---

## A. Check-in state in the manifest and its delta

### The problem

`EventManifestDto.tickets[]` (`ManifestTicketDto`) carries `id, hmac, code, name, tierName` and
nothing about admission. The delta (`EventManifestDeltaDto`) carries:

- `revoked`
- `added`
- `renamed`
- `mealsAdded`
- `redeemed` (meals, since `since`)

It has no check-in list. So a phone cannot know:

1. **How many people are already in.** This is the progress bar's real numerator.
2. **That a ticket was scanned on *another* phone**, until it tries to send and gets the server's 409.

   Offline, two phones at one door both show green. The resolver already has the evidence slot for
   this (`ScanEvidence.source: "manifest"`, used today for meals redeemed elsewhere). Tickets never
   fill it, because nothing supplies the data.

Meals are already half-covered. The delta's `redeemed` gives cross-phone redemptions since the
list was cut, and `CachedManifest.redeemedMeals` stores them. What is missing for meals is only
the state *at* cut time.

### Contract changes

All of them add fields, and every new field is optional on the client:

```ts
// src/app/api/_dto.ts
export type ManifestTicketDto = {
  id: string;
  hmac: string;
  code: string;
  name: string;
  tierName: string;
  /** NEW. ISO time the server latched this ticket in; null if not yet. */
  checkedInAt: string | null;
  /**
   * NEW. Who latched it, already resolved for display, exactly as the 409 from
   * POST /api/tickets/[id]/checkin resolves it today (`checkedInBy.name` → email → the label in
   * `checkInSource` "pin:<label>"). Null when checkedInAt is null.
   */
  checkedInBy: string | null;
};

export type ManifestMealDto = {
  couponId: string;
  code: string;
  ticketId: string;
  name: string;
  hmac: string;
  /** NEW. ISO time collected; null if not yet. Mirrors checkedInAt. */
  redeemedAt: string | null;
};

export type EventManifestDeltaDto = {
  // …all existing fields unchanged…
  /**
   * NEW. Tickets checked in since `since`, from any scanner. Mirrors `redeemed` for meals.
   * Keyed by ticket id; the scanner upserts into CachedManifest.checkedIn.
   */
  checkedIn: { ticketId: string; checkedInAt: string; by: string | null }[];
};
```

The client parses each new field with Zod at the boundary. A missing field means "this server
predates the change". The phone then keeps the "on this phone" behaviour, so an old server
paired with a new client degrades rather than breaks:

```ts
// src/lib/scanner-store.ts (parse side)
const manifestTicketSchema = z.object({
  id: z.string(),
  hmac: z.string(),
  code: z.string(),
  name: z.string(),
  tierName: z.string(),
  checkedInAt: z.iso.datetime().nullable().optional(),
  checkedInBy: z.string().max(120).nullable().optional(),
});

const deltaCheckedInSchema = z
  .array(
    z.object({
      ticketId: z.string(),
      checkedInAt: z.iso.datetime(),
      by: z.string().max(120).nullable(),
    })
  )
  .optional()
  .default([]);
```

**Signature.** The manifest and delta HMACs cover "the rest of this object (stable key order)".
New keys are inside that, so a tampered check-in time fails verification like any other field.
Nothing to change there beyond the fields being present when the server signs.

### Server cost

- **Manifest:** two columns added to `MANIFEST_TICKET_SELECT` (`checkedInAt`, `checkInSource`).
  It also needs the `checkedInBy` relation's `name`/`email`, which is one join on a nullable FK,
  already indexed as a FK. Same rows, same keyset page.
- **Delta:** one more query, `WHERE "eventId" = $1 AND "checkedInAt" > $since ORDER BY
  "checkedInAt"`. `Ticket` already has `@@index([eventId, checkedInAt])` (checked in
  `prisma/schema.prisma` on 2026-12-09), so it is an index range scan. **No migration.**
- **Payload:** about 60 bytes more per checked-in ticket in the manifest; a delta carries only the
  rows since the last sync.

### What the scanner does with it

1. **Progress = server check-ins ∪ this phone's unsynced check-ins**, de-duplicated by ticket id,
   over `tickets.length`. The scope label changes from "on this phone" to "at this event · as of
   HH:mm". The time is the last successful delta, so a phone offline for an hour says so instead
   of passing off an old count as current.
2. **`resolveScan()` gains manifest evidence for tickets**, with the same shape meals already use.
   A ticket the delta says is in shows amber *"Already checked in · 19:42 by Gate 3"* offline,
   instead of a provisional green that the server overturns on sync. The pure module and its tests
   change. The server stays the only latch: amber is a refusal to admit, never a check-in (hard
   rule 5).
3. **Offline still works first** (hard rule 3). Everything above reads the cached manifest in
   IndexedDB. The delta refreshes it whenever there is signal.

### Privacy

`checkedInBy` is the staff label or admin name the door already shows in the 409 card. The full
list now carries it for every admitted ticket. That is the same audience (PIN-holding staff for
that event) seeing data they can already get one scan at a time. No attendee data is added.

### Tests that would come with it

- `scanner.spec.ts`:
  - the manifest marks a checked-in ticket;
  - the delta reports a check-in made by another scanner after `since`;
  - a tampered `checkedInAt` fails the signature.
- `scan-resolve.test.ts`: manifest evidence for tickets, and that it outranks nothing the phone
  itself recorded more recently.
- `scanner-status.test.ts`: the "at this event · as of HH:mm" scope and the union arithmetic, with
  no double counting.
- A two-context e2e: phone A admits, phone B syncs, then phone B's bar moves and B's scan of the
  same ticket is amber offline.

---

## B. The event's name in the scanner sign-in response

### The problem

The top bar shows the event name ("Bengaluru Design Week"), falling back to "Door scanner".
`ScannerSession.eventTitle` exists on the client, but nothing ever fills it: `POST
/api/scan/[eventId]/auth` returns `ScannerAuthDto = { token, expiresAt }`. So every phone shows
"Door scanner" today. This is visible in every Phase 2 screenshot.

The name matters at a multi-event venue. A volunteer who typed the wrong event id should see the
wrong name before scanning anyone in.

### Contract change

```ts
// src/app/api/scan/[eventId]/auth/route.ts
export type ScannerAuthDto = {
  token: string;
  expiresAt: string;
  /** NEW. Event.title, so the scanner can name the event it is signed into. */
  eventTitle: string;
};
```

Client side, `scanner-login.tsx` parses the response with
`z.object({ token, expiresAt, eventTitle: z.string().max(200).optional() })` and stores it into
`saveSession({ … eventTitle })`. Absent means "Door scanner", as now.

**Exposure:** the title is already public on `/e/[slug]` for any published event, and the caller
has just proved the PIN for this event. For a DRAFT event (crew tests the door before launch), the
PIN holder is staff. There is no new audience.

**Cost:** `exchangeScannerPin()` already reads the event row to check the hash. This adds `title`
to that select.

---

## What approval unlocks

| | A (progress + cross-phone evidence) | B (event name) |
|---|---|---|
| Migration | none (the delta's index already exists) | none |
| New endpoint | none | none |
| Changed response | manifest, delta | scanner auth |
| Old client, new server | ignores the extra fields | ignores the extra field |
| New client, old server | "on this phone", as today | "Door scanner", as today |
| Phase | 3 (with the verdict cards, since both touch amber evidence) | 3 |
