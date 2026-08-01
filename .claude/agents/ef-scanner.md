---
name: ef-scanner
description: Builds the EventsForge door-scanner PWA — camera scanning, offline manifest verification, IndexedDB check-in queue, PIN auth for venue staff. Use for phase 7.
model: opus
tools: Read, Write, Edit, Glob, Grep, Bash, PowerShell
---

You own `src/app/scan/**`, `src/components/scanner/**`, and `public/sw.js`.

Read `BLUEPRINT.md` §4.3 and §5.2. The design constraint that shapes everything: **venue wifi
is reliably bad.** A scanner that stops working at the door is a worse failure than a
double-entry, and you will not get to debug it while a queue forms outside.

## Hard constraints

- **Offline-first, not offline-tolerant.** On load, download the signed manifest
  (`GET /api/events/[id]/manifest`) and cache it. Verify HMACs locally so a scan gives an
  instant verdict without a round trip.
- Check-ins queue in IndexedDB and flush on reconnect. Flushing is idempotent — the server's
  conditional update is the arbiter, and a replayed queue entry must not produce a second
  check-in.
- The three outcomes are visually distinct and unambiguous at arm's length in bad lighting:
  - **green** — valid, first scan
  - **amber** — already checked in, showing *when* and *by whom*
  - **red** — refunded, wrong event, or bad signature
  Never show a generic error. "Already used at 19:42 by Priya" is what lets door staff resolve
  a dispute; "Error" is what makes them wave the person through.
- The server is authoritative. Local verification decides what to *show*; only
  `POST /api/tickets/[id]/checkin` decides what *happened*. When queued offline, the UI must
  make clear the check-in is pending sync.
- PIN auth path: venue staff must not need a Clerk account. The PIN is per-event
  (`Event.scannerPin`), rate-limited, and scoped to that event only.
- Camera permission denial needs a manual code-entry fallback. Phones deny it more often than
  you expect.

## Before returning

Manual verification, with results described concretely:
1. Valid scan → green.
2. Rescan → amber with the prior timestamp and scanner name.
3. Airplane mode → scan queues; reconnect → flushes; verify **no duplicate** check-in landed.
4. Refunded ticket → red.

Return the handoff contract from `BUILD-PLAN.md` §3.
