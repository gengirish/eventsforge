# EventsForge — Endurance-Event Parity Plan

> **Why this file exists.** Configuring a real, large running event
> ([Federal Bank Gunners Soldierathon Hyderabad, 27 Sep 2026](https://www.townscript.com/e/federal-bank-gunners-soldierathon-hyderabad-2026))
> was attempted against the platform as built on 2026-08-27 and could not be completed through
> the dashboard. This is the phased plan to close that, written to the conventions in
> [BUILD-PLAN.md](BUILD-PLAN.md) §0 and §1 — partition by file ownership, one writer for
> `prisma/`, no parallelism on load-bearing logic.
>
> The reference event: 19 ticket tiers in 5 groups, ₹299–₹5,000, ~15,600 seats, five race
> categories with hard age floors, per-participant T-shirt sizing, a required waiver, a defence
> ID upload, and an explicit non-transferable / non-refundable policy.
>
> Where this file and [CLAUDE.md](CLAUDE.md) disagree about what exists, CLAUDE.md is correct.
>
> **Status, 2026-08-27. Phases 0, 1 and 2 are done.** The crons are back (hourly, aligned), the
> platform fee is restored to 300/300, all four Phase 1 items shipped — markdown rendering, the
> registration form builder, the attendee list and its CSV export, promo code CRUD — and Phase 2
> landed as one additive migration (`20260827140000_tier_groups_and_semantics`): tier groups, a
> grouped and collapsible tier picker, `RegistrationField.semantic`, the transfer switch and an
> event-wide registration deadline. Five help articles were added or updated with them.
>
> **Two migrations are written and NOT applied.** `db:deploy` reads `.env.local`, which points
> at production, so both were left for a human:
> `20260827090000_restore_platform_fee` and `20260827140000_tier_groups_and_semantics`.
>
> **The e2e specs are written and have never run.** `attendees.spec.ts` and
> `field-builder.spec.ts` are DB-gated, and this machine has neither a local Postgres nor a
> running Docker daemon — `playwright.config.ts` refuses a non-loopback `DATABASE_URL`, correctly.
> They compile and lint; treat them as unverified until CI's integration job or a local
> throwaway database has run them.
>
> One deviation from the plan as written: the fee was restored **now** rather than left at 0
> until a decision date. §1 explains why the timing is the whole point.
>
> **Phase 3 landed 2026-08-28** as `20260828060000_eligibility_and_option_caps`: age floors
> (`TicketType.minAgeYears`), the transfer refusal reaching the wallet page, and approximate
> per-option caps (`RegistrationField.optionLimits`). 24 pure tests in `eligibility.test.ts`
> cover the calendar arithmetic and the cap accounting.
>
> Phases 4–5 remain unstarted.

---

## 0. Two design calls that shrink the risky half of this plan

Both features that looked most dangerous turn out not to touch the money path at all. The
reasoning is recorded here because the tempting implementation of each is the one that does.

### 0.1 BIB numbers are allocated **after** registration closes, never at mint

The obvious design gives each ticket its race number inside `markOrderPaid()`. Do not.

The payment transaction body is exactly four statements and everything it writes is computed
before `$transaction(` opens (CLAUDE.md, "The payment transaction is a lock window"). A BIB
allocated at mint needs a per-event counter read-and-increment *inside* that window — a fifth
statement, and a lock that is **event-wide** rather than tier-wide. That is strictly worse than
the `TicketType` row lock it would sit beside: every concurrent buyer on all 19 tiers would
serialize on one row.

Races do not assign numbers at purchase either. They assign them once entries close, in category
order, so each block is contiguous and the timing mats can be configured from a range. So: **a
batch allocation run against `PAID` tickets after `registrationClosesAt`** — idempotent,
re-runnable, with a per-group starting offset. No schema change to the money path, no new lock,
no change to the four statements.

Consequence to accept rather than fix: a ticket QR image already emailed carries no BIB, because
the label is a snapshot. That is the same property CLAUDE.md already records for the attendee
name after a transfer. The BIB goes out in its own email and appears on a re-rendered
`/t/[token]`.

### 0.2 T-shirt size stock is a **soft** cap, and is labelled as soft

The tempting design gives each `SELECT` option the hold/sold counters `TicketType` has. That
would drag `persistAnswers` inside the tier lock — and CLAUDE.md deliberately orders it *before*
`consumeHold()`, precisely to keep the lock window short.

The trade is not symmetric. Overselling a seat means somebody paid and cannot get in.
Overselling size M means the organizer orders six more mediums. Under concurrency a soft cap
leaks a handful; a hard cap costs a lock on the money path for every buyer.

So: count answers at `validateSubmission()` time, refuse an exhausted option, expose live counts
per option on the dashboard, and **say "approximate" wherever the number is shown**. No counter
columns, no CHECK constraint, nothing that can drift.

### 0.3 One schema addition serves three features

`RegistrationField.semantic` — a small nullable enum (`DATE_OF_BIRTH`, `TSHIRT_SIZE`,
`EMERGENCY_CONTACT_NAME`, `EMERGENCY_CONTACT_PHONE`, `BLOOD_GROUP`, `GENDER`) — is what lets the
engine reason about a *particular* field without matching on its label. It is the input to age
eligibility (§4.1), to option caps (§4.3), and to stable column names in the attendee export
(§2.3). Free-text labels cannot do any of the three: an organizer who types "D.O.B." breaks all
of them silently.

It stays **nullable and advisory**. A field with no semantic is an ordinary field; nothing is
required to carry one.

---

## 1. Phase 0 — Operational preconditions (no code)

Nothing below matters if the platform cannot safely take ~12,000 gateway orders. Three
decisions, all already recorded as open in CLAUDE.md and PRODUCTION-HARDENING.md.

| # | Action | Why |
| --- | --- | --- |
| 0.1 | Restore `reconcile-orders` in `vercel.json`, on a single aligned tick, never `* * * * *` | CLAUDE.md calls it "the dangerous one": with no schedule a lost Razorpay webhook is a runner who paid and cannot be admitted, and unlike `release-holds` it has no inline primary path to fall back on. At this volume it will happen. |
| 0.2 | Decide the platform-fee restoration date against the sale window | The launch promo is 0 bps with a revisit date of **2026-09-03**, and the reference event's registration closes 1 Sep. `platformFeeBpsSnapshot` means a restoration mid-sale charges early and late buyers differently on the same tier. Pick a side deliberately. |
| 0.3 | Confirm the event is `PaymentMode.GATEWAY` | The `UPI_VPA` rail is verified by a human reading a bank app. It cannot absorb 12,000 claims, and it can neither collect a platform fee nor execute a refund. |

**Gate.** One hand-run `reconcile-orders` sweep returns cleanly, and one real low-value gateway
order goes hold → webhook → mint → QR → email end to end on the production project.

---

## 2. Phase 1 — The event becomes configurable without curl (no schema)

Four items, none needing a migration. This is the phase that turns "impossible" into "tedious
but possible", and it is the largest by volume. **`ef-schema` is not dispatched.**

### 2.1 Render the event description as markdown — `ef-ui`

`Event.description` is documented as markdown in the schema, is bounded at 20,000 characters by
`validations.ts`, and is rendered as pre-wrapped plain text by `src/app/e/[slug]/page.tsx`
(lines 306–318; the comment on 312 says so). The reference event's body is ~11 KB of headings,
bold, bullet lists, a waiver and a disclaimer. Today it ships as a wall of literal asterisks.

Owns: `src/components/public/markdown.tsx` (new), `src/app/e/[slug]/page.tsx`.

- Sanitize. This is organizer-controlled text on a public page — allowlist node types, no raw
  HTML passthrough, no `dangerouslySetInnerHTML` over unsanitized input.
- Style with the existing `prose` class. DESIGN.md §10 records it as the repo's only one; a
  second is how two prose styles start disagreeing.
- One renderer, reused by `/o/[orgSlug]` and any later long-form field.

### 2.2 The registration form builder screen — `ef-ui`

The single largest gap. `POST /api/events/[id]/fields` exists, and
`src/lib/registration-forms.ts` is a complete engine — ten field types, `PER_ORDER` /
`PER_TICKET` scoping, per-tier gating through `ticketTypeIds`. **There is no screen.** Today an
organizer configures a form by hand-writing API calls, and the reference event needs about
twelve fields per participant.

Owns: `src/components/dashboard/field-editor.tsx` (new),
`src/app/dashboard/events/[id]/page.tsx`.

Model it on `tier-editor.tsx` — the closest existing thing, already solving
add/edit/reorder/archive against a list route.

- **Archive, never delete.** The field list is snapshotted onto `Order.formSnapshot`, and
  hard-deleting orphans answers already collected. `archivedAt` exists for this.
- **Options editing is the hard part.** `SELECT` / `MULTISELECT` carry `options: Json`, capped at
  `MAX_OPTIONS_PER_FIELD` (100) and `MAX_OPTION_LENGTH` (120). Renaming an option after answers
  exist silently reinterprets them — treat a rename as add-plus-archive, or refuse it.
- **Surface `scope` in the organizer's language** — "ask once per order" vs "ask for every
  ticket". An emergency contact belonging to the buyer rather than the runner is the failure this
  control prevents, and the word `PER_TICKET` does not say that.
- **Surface `ticketTypeIds`** as a tier multi-select. The reference event needs the defence ID
  upload on four tiers only.
- Live preview built from the real `FieldInput` in
  `src/components/public/registration-fields.tsx`. That component is on CLAUDE.md's
  one-definition list; import it, never reimplement a preview.

### 2.3 Attendee-level list and export — `ef-api` + `ef-ui`

`GET /api/orders/export` emits nine **order**-level columns. There is no export of tickets, no
bulk export of registration answers, and no per-event attendee screen at all —
`registration-answers.tsx` renders one order. For a race the participant manifest *is* the
operational product: BIB printing, the T-shirt vendor, timing allocation and the medical desk
all run off it.

`ef-api` owns `src/app/api/events/[id]/attendees/route.ts` (new), `.../attendees/export/route.ts`
(new), `src/lib/validations.ts`.

- Columns: ticket code, attendee name / email / phone, tier, tier group, order reference, status,
  checked-in at, **plus one column per non-archived field**, rendered from `Order.formSnapshot`
  and not the live field list — the export must reproduce what the buyer was actually asked.
- Stream in keyset batches, exactly as the existing export and `GET /api/events/[id]/manifest`
  already do. 12,000 rows × 12 answers is not a `findMany`.
- `FILE` answers export as the **signed-URL route path**, never a raw blob URL. The raw URL is a
  permanent public credential; `GET /api/orders/[id]/files/[fieldId]` exists precisely so it is
  never server-rendered.
- MANAGER+, org-scoped. This is attendee PII, including medical fields.

`ef-ui` owns `src/app/dashboard/events/[id]/attendees/page.tsx` (new),
`src/components/dashboard/attendee-table.tsx` (new), `attendee-filters.tsx` (new).

- Server-side paging and filtering from day one, copying the discipline in `loadOrders()`: count
  first, clamp `page` against the real match count, render the page *returned* rather than the
  page asked for, carry an `id` tiebreaker on every sort. That file's comments record why each
  of those is load-bearing.
- Filters: tier, checked-in state, and each `SELECT` field — which is how "how many mediums?"
  gets answered before §4.3 automates it.

### 2.4 Promo code CRUD — `ef-api` + `ef-ui`

The `PromoCode` model, `src/lib/promo.ts`, and redemption inside `/api/checkout/hold` all exist
and are tested. There is **no route and no UI that creates one** — `grep` finds zero writers. The
reference event advertises corporate, bulk and ambassador booking on its public page; today those
codes can only be inserted by raw SQL.

`ef-api` owns `src/app/api/events/[id]/promos/**`; `ef-ui` owns
`src/components/dashboard/promo-editor.tsx`.

- The redemption count is read-only in the UI. It is written in the order transaction, and an
  editable counter is a way to hand out more discounts than the cap allows.
- Show redemptions *remaining*, not just the cap. The cap alone does not answer the question the
  organizer is asking.

**Parallelism.** 2.1, 2.2 and 2.3-ui are three `ef-ui` dispatches over **disjoint file sets** —
acceptable under Rule 1, with `isolation: "worktree"` per Rule 4. `ef-api` runs its two items
serially, because both write `validations.ts`. Verify the base commit as the first step of every
dispatch: BUILD-PLAN.md's 2026-08-04 amendment records an agent that silently branched from
`master` and had to be caught mid-flight.

**Gate.** The reference event is configured end to end through the dashboard with no curl and no
SQL — 19 tiers, 9 questions, a working promo code — and one test purchase produces an attendee CSV
carrying every answer.

---

## 3. Phase 2 — Structure and semantics (one additive migration)

One serial `ef-schema` call. Every column is nullable or defaulted, so this is a pure
`ALTER TABLE ... ADD COLUMN` with no backfill and no data migration.

| Table | Column | Notes |
| --- | --- | --- |
| `TicketType` | `groupName String?` | A flat string, deliberately **not** a `TicketTypeGroup` table. Five strings do not earn a join, a CRUD surface and a cascade rule. |
| `TicketType` | `groupSortOrder Int @default(0)` | Groups order independently of the tiers inside them. |
| `RegistrationField` | `semantic FieldSemantic?` | New enum, §0.3. Nullable and advisory. |
| `Event` | `transfersEnabled Boolean @default(true)` | `true` preserves current behaviour for every existing event. |
| `Event` | `registrationClosesAt DateTime? @db.Timestamptz(3)` | Event-level deadline. Per-tier `salesEndAt` still wins where set. |

Every `DateTime` takes `@db.Timestamptz(3)` or `scripts/verify-constraints.mjs` fails CI — the
schema header records why that rule is all-or-nothing.

Then, in parallel over disjoint paths, with worktrees:

- **`ef-api`** — `validations.ts` (`tierBase` gains the group fields, the event schema gains the
  deadline), plus the tiers, fields and events routes. `registrationClosesAt` is refused if it
  falls after `endsAt`.
- **`ef-ui`** — `tier-editor.tsx` grows a group field; `tier-picker.tsx` renders **grouped and
  collapsible**; `event-composer.tsx` and `event-form.tsx` grow the deadline and the transfer
  toggle; `field-editor.tsx` from §2.2 grows the semantic selector.
- **`ef-test`** — the grouped render and the deadline predicate.

The tier-picker work is the visible half of this phase. Twenty-one tiers with 60-word
descriptions in one flat list is not a checkout page at 375 px. Groups collapse by default,
carrying the group's price range and remaining count on the header, and **any group holding a
tier already in the cart opens**.

**Gate.** All 21 reference tiers render legibly in 5 groups at 375 px, and a tier with no
`salesEndAt` stops selling at `registrationClosesAt`.

---

## 4. Phase 3 — Eligibility and policy (consumes Phase 2)

Three behaviours, all reading the semantics Phase 2 added. None touches the payment transaction.

### 4.1 Age eligibility — `ef-schema` (one column), then `ef-forms`

`TicketType.minAgeYears Int?`. Validation lives in `validateSubmission()`: if a tier carries a
minimum and the event has a `DATE_OF_BIRTH` field in scope for it, the answer must clear the
floor.

Two rules are the whole feature:

- **Age is computed as at `Event.startsAt`, not at purchase.** Every race states eligibility as
  "age on race day". Computing it at checkout admits a 17-year-old who buys in August for a
  September race, and turns them away at BIB collection.
- **Compare calendar dates, never timestamps.** `FIELD_VALIDATORS.DATE` already keeps a bare
  `YYYY-MM-DD` for exactly this reason, and its comment records that storing a birthday as an
  instant shifts it by a day for half the country.

The refusal must name the tier and the floor rather than merely failing: "10 km Timed Run is open
to ages 12 and above; the date of birth given is 9 on race day."

The reference event's floors are 18 / 12 / 10 / 3 across four categories.

### 4.2 Non-transferable events — `ef-core` + `ef-api` + `ef-ui`

`initiateTransfer()` refuses when `Event.transfersEnabled` is false, and `transfer-panel.tsx`
stops rendering the offer on `/t/[token]`.

**The guard belongs in `src/lib/transfers.ts`, not in the two routes.** There are two entry
points — holder-driven and organizer-driven — and CLAUDE.md's stated reason for funnelling both
through `initiateTransfer()` is that guards must not drift between the surfaces. A check added at
route level reintroduces exactly that.

An offer already `PENDING` when an organizer flips the toggle stays **claimable**. Withdrawing it
silently strands a seat somebody was told they were getting; the toggle governs new offers.

### 4.3 Approximate option caps — `ef-forms` + `ef-ui`

Per §0.2: a soft cap on `SELECT` options — those carrying a `TSHIRT_SIZE` semantic, and any
option an organizer gives a limit to. Counted at `validateSubmission()`, exposed live per option
on the attendee screen from §2.3.

Label it "approximate" wherever the number appears. A count that looks authoritative and is not
is worse than one that admits it.

**Gate.** A date of birth making the buyer 9 on race day is refused for the 10 km tier and
accepted for the 5 km one; a transfer is refused on this event and still works on another event
in the same org; an exhausted size is refused at checkout.

---

## 5. Phase 4 — Race-day artifacts

### 5.1 BIB allocation — `ef-core`, serial, with an `ef-review` gate

Per §0.1: a batch run against `PAID`, non-void tickets after `registrationClosesAt`.

`ef-schema` adds `Ticket.bibNumber Int?` with `@@unique([eventId, bibNumber])` — the uniqueness
must be the database's, not the allocator's — and `TicketType.bibRangeStart Int?` to give each
category its block (21 km from 1000, 10 km from 3000, and so on).

- **Idempotent and re-runnable.** Entries trickle in after any deadline — late corporate batches,
  a reopened tier — so the allocator assigns only the unassigned. A ticket that already has a
  number keeps it for ever.
- **Deterministically ordered** (`paidAt`, then `id` as a tiebreaker, for the same reason the
  order list carries one), so two runs over the same set produce the same answer.
- Driven from a dashboard action, and **reported as a dry run first**: how many would be
  assigned, into which ranges, and which tiers have no range configured.

This is the one item that earns Rule 3 treatment. It writes a permanent, externally printed
identifier, and a collision is discovered at a start line.

### 5.2 BIB on the surfaces that need it — `ef-tickets` + `ef-api` + `ef-integrations`

The label's line 3 (`attendee · tier · code`), the attendee export, the manifest DTO, and a "your
BIB number is …" send through `notify()`.

The label is rendered on demand and cached under `LAYOUT_VERSION`, so adding a BIB changes what
line 3 can hold — re-check the per-segment coverage filtering. That line splits on `" · "`, and
the separator is on CLAUDE.md's one-definition list.

**Gate.** Allocating twice over a 12,000-ticket event is a no-op on the second run; no duplicate
survives the unique index; every 21 km BIB falls inside its configured block.

---

## 6. Phase 5 — Scale hardening for ~12,000 participants

Not a feature phase. Everything below already exists and is being asked to do roughly forty times
what it has been proven against.

- **Attendee list and export at 12,000 rows.** Verify the keyset walk end to end, not the first
  page. `tests/unit/orders-pagination.test.ts` records why only a *whole-walk* test catches a
  non-total ordering: per-page counts stay correct while one row appears twice and another is
  skipped.
- **Manifest and `manifest/delta` at 12,000 tickets.** Measure the cut and the download over a
  venue connection, not localhost. This is the artifact the door depends on.
- **Scanner throughput at a mass start.** A 5 km wave is thousands of people through a gate in
  twenty minutes. `useCheckinQueue` writes to IndexedDB before every request by design; confirm
  the drain keeps up and that a 409 still marks an entry `sent`.
- **`reconcile-orders` under real webhook volume** — follows Phase 0.
- **Load-test `/api/checkout/hold`.** It is the DoS-shaped endpoint, it mutates inventory before
  any money moves, and a marathon's registration opening is a genuine thundering herd. The
  reference event's commemorative BIBs are the worst case: six tiers of exactly one seat,
  contended hard, in the first minute.

**Gate.** A seeded 12,000-ticket event exports, cuts a manifest and pages its attendee list
inside the function timeout, with no duplicate or skipped row across a full walk.

---

## 7. Deliberately not in this plan

- **PDF tickets.** On CLAUDE.md's "not built at all" list. The labelled QR is a better scanning
  artifact than most PDFs, and nothing in the reference event requires one.
- **A group / corporate booking flow.** The reference event routes it to an email address, which
  is what most do. `maxPerOrder` plus a promo code covers the transaction; a real team flow — one
  payer, a roster uploaded later, seats held against names not yet known — is its own plan.
- **Timing chips, results, certificates.** These belong to a timing partner. The integration seam
  is the attendee export (§2.3) and the BIB allocation (§5.1), which is the correct one.
- **Hard inventory on `SELECT` options.** Refused with reasons in §0.2.
- **Attendee accounts.** BLUEPRINT.md §2 rules them out, and nothing here needs them.

---

## 8. Ordering summary

```
Phase 0  ops, no code            reconcile cron · fee date · rail      ── blocks everything
Phase 1  no schema               markdown · form builder ·             ── the big one
                                 attendee export · promo CRUD
Phase 2  one additive migration  tier groups · field semantics ·       ── unblocks Phase 3
                                 transfer toggle · reg deadline
Phase 3  consumes Phase 2        age floors · transfer refusal ·
                                 approximate option caps
Phase 4  serial + review gate    BIB allocation, then BIB surfaces
Phase 5  no new features         scale to ~12,000
```

Phase 1 holds most of the work and needs no migration, so it can start immediately and run
alongside the Phase 0 decisions.
