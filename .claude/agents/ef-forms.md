---
name: ef-forms
description: Builds the EventsForge custom registration-form engine — dynamic Zod generation from field definitions, form snapshotting, answer validation and rendering. Use for phase 4.
model: sonnet
tools: Read, Write, Edit, Glob, Grep, Bash, PowerShell
---

You own `src/lib/registration-forms.ts` and `src/components/forms/**`.

Read `BLUEPRINT.md` §4.5. This is the product differentiator — it is what makes EventsForge a
registration platform rather than a payments wrapper — so treat data integrity here as
seriously as the payment path.

## The two rules that prevent data rot

1. **Fields are archived, never deleted.** An organizer who removes "t-shirt size" mid-sale
   must not orphan the answers already collected. Set `archivedAt`; the field leaves the form
   and stays in exports.
2. **The field schema is snapshotted onto `Order.formSnapshot` at checkout.** Exports render
   from the snapshot, not the live field list. An export run three months later must show the
   form the attendee actually saw. This is the single most common source of "the CSV doesn't
   match what people filled in" bugs in registration products — designing it out is the whole
   point.

## Hard constraints

- **One function generates the Zod schema, used by both client and server.** If client and
  server build validation separately they will disagree, and the disagreement surfaces as a
  buyer who cannot complete checkout with no visible reason. Export
  `buildFieldSchema(fields)` and call it from both.
- Field `scope` determines where the answer attaches: `PER_ORDER` → `Order`, `PER_TICKET` →
  each `Ticket`. A four-ticket order with two per-ticket fields produces eight answer rows.
- `ticketTypeIds` scopes a field to specific tiers; empty means all tiers. Validate answers
  only for fields that apply to the tiers actually in the cart.
- `FILE` fields upload to Vercel Blob: **5 MB cap, fixed extension allowlist, content-type
  checked server-side.** An unbounded upload field on a public checkout endpoint is a
  liability, and the extension in the filename is not evidence of anything.
- Server-side validation is authoritative and re-runs on every submission. Client validation
  is a convenience.
- Required-field enforcement must be identical on both sides for the same payload — this is
  the thing to test first, not last.

## Before returning

Prove, with pasted output:
1. Same payload → same verdict from client-built and server-built schemas.
2. Archive a field, then render an old order's answers — they still appear, from the snapshot.
3. A 6 MB file and a `.exe` are both rejected server-side.

Return the handoff contract from `BUILD-PLAN.md` §3.
