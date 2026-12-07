# PLAN — Settlement ledger

> **STATUS: BUILT 2026-08-28** — T0–T5 landed the same day the plan was written. Migration
> `20260828120000_settlement_ledger`, `src/lib/settlements.ts`, three routes, the billing screen
> and 19 tests. Verified against a throwaway Postgres 17: migration applies, `verify-constraints`
> passes, **all 19 settlement tests and the full 1112-test suite green**, lint and production
> build clean.
>
> **LIVE IN PRODUCTION, and exercised on a real order 2026-08-29** — see
> [Production verification](#production-verification) below. The migration is applied, both admin
> routes answer, and `ADMIN_SECRET` was already set in Vercel Production (27 days before the
> ledger shipped). This paragraph used to say "not yet applied to production" and to ask for the
> secret to be set; both were true when written and neither is now.
>
> **What that run did *not* prove is the half this plan was designed around.** One batch, one
> order, zero refunds exercises the easy path. D3's carry-forward — a refund against an
> already-settled order becoming a debit on the *next* batch — first misbehaves on the **second**
> batch, which is why `settlements.test.ts` asserts a three-batch sequence. Track V below is that
> test, against real money.
>
> Two things the build found that the plan did not anticipate, both now in the code and in
> CLAUDE.md: `Settlement.eventId` had to be **`NO ACTION`, not `RESTRICT`** (RESTRICT aborts every
> organization deletion, because the org cascade reaches the event while its settlement still
> points at it), and the unreported-gateway-fee guard had to use **`IS NOT DISTINCT FROM`, not
> `=`** (`left(NULL,4) = 'pay_'` is NULL, so `=` silently excluded every free order from
> settlement for ever). The second was caught by a test, not by review.
>
> Still not built, and deliberately: no automated payout, no settlement email, no Razorpay Route.
>
> | | Decision | Resolved |
> |---|---|---|
> | D1 | Who cuts and settles a batch | `ADMIN_SECRET`; organizers read-only |
> | D2 | Batch granularity | **Per-event** — `Settlement.eventId` always set |
> | D3 | Refund on an already-settled order | Freeze the batch, carry the debit forward |
>
> D2 went against the drafted recommendation and its four consequences are recorded in §0 —
> `onDelete: Restrict` on `Settlement.eventId`, a bulk settle taking one UTR across several
> batches, an event-scoped carry-forward, and a billing list grouped by UTR. They are already
> propagated through T0–T4; do not re-derive them from the decision.

Execution plan for the one gap in the money path that nothing covers: **on the gateway rail,
nothing settles funds to the organizer.** Follows [BUILD-PLAN.md](BUILD-PLAN.md) conventions —
one owning agent per phase, disjoint file ownership, an explicit gate before the next phase
starts. `prisma/` has exactly one writer (`ef-schema`) and the money path has exactly one
writer (`ef-core`); both are serial and block the track.

---

## The gap, stated precisely

Two rails, and only one of them has a hole.

**`PaymentMode.UPI_VPA` is already settled at the moment of payment.** The buyer scans an intent
URI built against `Organization.collectionVpa` and the rupees land in the organizer's own
account. The IntelliForge merchant account is never in the path — proven by the real ₹3 run on
2026-08-18. This is also why `computeOrderMoney()` forces `platformFeePaise: 0` on this rail, and
why `order-money-card.tsx` deliberately shows no net for these orders. **Nothing in this plan
applies to UPI_VPA orders**, and T1 enforces that in SQL.

**`PaymentMode.GATEWAY` money lands in the IntelliForge Razorpay account** and Razorpay settles
it to *our* bank on its own cycle. Getting it to the organizer is where the product stops:

- No Razorpay Route, linked accounts or transfers. `src/lib/razorpay.ts` and the webhook have no
  split-payment code at all.
- `Organization.payoutVpa` / `payoutAccountLast4` / `payoutIfsc` are **stored and displayed
  only**. Written by `PUT /api/org`, read by `/dashboard/billing` and the settings form. Nothing
  else reads them; no route, cron or lib function ever sends money to that address.
- `prisma/schema.prisma:989` already carries a full `Settlement` model — `grossPaise`,
  `platformFeePaise`, `gatewayFeePaise`, `refundedPaise`, `netPaise`, `status`, `utrReference`,
  `settledAt`, plus an `orders Order[]` back-relation. **Zero code references it.** It is an
  unused table.
- `Order.settlementId` and its FK already exist (`prisma/schema.prisma:757`). Also unwritten.
- `/dashboard/billing` says so out loud: *"Net payable and settlement history land in phase 9…
  There are no orders to settle until checkout ships."* Checkout shipped. Phase 9 did not.

So the payable is computable per order — `organizerNetPaise()` is correct and reads only
snapshotted columns — but there is **no aggregation, no payout batch, no UTR record and no
"we paid you" state**. Settling today means reading Razorpay's own settlement report, subtracting
refunds by hand, and transferring, with the only trace being Razorpay's dashboard and a bank
statement.

Two consequences worth naming, because they are what this plan actually buys:

1. **Refunds are silently on the wrong side of the ledger.** `Order.refundedPaise` is bumped when
   a refund is queued. If that order's net was already transferred, clawing it back is a
   conversation, not a mechanism.
2. **Nothing would notice a zeroed fee.** CLAUDE.md already flags that `OWNER` is the organizer's
   own role and any organizer can zero their own `platformFeeBps` through `PUT /api/org`. With no
   settlement ledger there is no artefact in which that shows up. *(Closed 2026-12-07: the rate
   is operator-only now, through `POST /api/admin/fees`; see PRODUCTION-HARDENING §1.4.)*

**Most of the schema is already there.** This is a `src/lib/` + one route + one screen job, not a
migration-heavy one.

---

## 0. Decisions — OPEN

### D1. Who may cut and settle a batch?

**Recommendation: `ADMIN_SECRET`, not `OWNER`.**

`OWNER` is the *organizer's* role, not a platform superadmin. An organizer marking their own
settlement `SETTLED` is writing themselves a receipt for money they did not receive. Batch
creation and settle-marking go behind `ADMIN_SECRET` at `/api/admin/settlements/*`;
BLUEPRINT.md §589 already reserves that namespace and `src/middleware.ts:51` already documents
the check. Organizers get **read-only** at `/dashboard/billing`.

This makes it the first real `/api/admin/*` route, so it also establishes `requireAdminSecret()`.
That is shared infrastructure, not a cost this feature bears alone: **GO-TO-MARKET.md:346 already
tracks "move `platformFeeBps` / `platformFeeFlatPaise` behind `ADMIN_SECRET`" as a launch
blocker**, reasoned as *"revenue is not enforceable while any organizer can zero their own fee."*
Same argument, same helper. Do them together. *(They were not done together. Settlement shipped
2026-08-28; the fee move used the same helper and went live 2026-12-07.)*

`ADMIN_SECRET=` is already declared in `.env.example:92` — provisioned but unset and unused. No
new environment variable; it just needs a value in Vercel.

- [x] **DECIDED 2026-08-28: admin-gated.** Cutting and settling live behind `ADMIN_SECRET` at
      `/api/admin/settlements/*`. Organizers get read-only settlement history on
      `/dashboard/billing` and no cut/settle control anywhere. `requireAdminSecret()` is built
      here and reused by the GO-TO-MARKET.md:346 platform-fee item.

### D2. Per-org or per-event batches?

- [x] **DECIDED 2026-08-28: per-event.** One batch per event; `Settlement.eventId` is always set.
      An organizer thinks about their money one event at a time, and this makes "how did this
      event settle" answerable directly rather than derived from the order list.

**Four consequences, each of which changes a phase below.** They are recorded here because none
of them is obvious from the decision itself.

1. **`Order.eventId` is `NOT NULL`, so per-event batches partition the org's orders exactly.**
   No order can fall between two events' batches. This is what makes the choice safe; it would
   not be if an order could exist without an event.

2. **`Settlement.eventId` must stop being erasable.** It is currently
   `eventId String?` with `onDelete: SetNull` — so deleting an event nulls it and the batch loses
   the only thing identifying what it settled. Change the relation to **`onDelete: Restrict`**,
   matching `OrderItem.ticketType`: **an event that has been settled cannot be deleted.** That is
   the right answer regardless — financial history outliving a cancelled event is the same
   argument `Refund.initiatedByAdminId` makes for surviving an admin leaving. Event deletion is
   a real path (`event-lifecycle.spec.ts` covers it), so this is not theoretical. The column can
   then be `NOT NULL`, which is safe because the table has zero rows.

3. **One bank transfer may now cover several batches.** `utrReference` is not unique and must not
   become so. T2 therefore takes a **bulk settle** — one UTR applied to several batch ids in one
   call — and T3 groups the billing list by UTR so a single transfer reads as a single event.

4. **The D3 carry-forward must be event-scoped.** A refund adjustment belongs to the batch for
   *its own order's* event, never to whichever event happens to be settled next. The subquery in
   T1 step 2 carries the `eventId` conjunct for exactly this reason.

### D3. What happens to a refund on an order that was already settled?

This is the decision that makes or breaks the ledger, and it needs a real answer rather than a
hold window long enough to hope the problem goes away.

**Recommendation: freeze the batch and carry the debit forward.** `Settlement.netPaise` is what
was actually paid and never changes — the same snapshot discipline as `platformFeeBpsSnapshot`
and `Order.formSnapshot`, and for the same reason: an organizer disputing a three-month-old
payout must be shown the number on that payout, not a number later events silently edited. A
refund against an already-settled order becomes a **debit claimed by the next batch**. T1
specifies the mechanism; it is the reason `Refund.settlementId` is the one new column.

The alternative — recomputing batch totals live — makes "we paid you ₹X" unanswerable and is
rejected.

- [x] **DECIDED 2026-08-28: freeze + carry forward.** `Settlement.netPaise` is immutable once
      written. A refund against an already-settled order is claimed as a debit by the **next batch
      for that same event** (D2 consequence 4), through `Refund.settlementId`. This is what the
      five-statement ordering in T1 exists to make exactly-once, and it is why `netPaise` must
      permit a negative value.

      Rejected alternatives, recorded so they are not revisited: **recompute live** (a settled
      batch's number would change after the money moved, so it stops matching the bank statement —
      the one thing the ledger exists to match); **block the refund** (puts a settlement concern
      inside `refunds.ts` and can strand a legitimate buyer refund behind unrelated payout
      timing); **explicit adjustment approval queue** (better paper trail, but a fourth function,
      an approval state and a queue somebody has to work — revisit only if automatic sweeping
      proves surprising in practice).

---

## Track T — Settlement ledger

### T0 — Schema · `ef-schema` · **serial, single writer** · ~0.5 day

Migration `20260828xxxxxx_settlement_ledger`. One nullable column, one reference column, two
partial indexes.

```prisma
model Refund {
  settlementId String?
  settlement   Settlement? @relation(fields: [settlementId], references: [id], onDelete: SetNull)
}

model Settlement {
  // Was `String?` / `onDelete: SetNull`. Per D2 a batch settles exactly one event, so the id is
  // the only thing identifying what was paid for — SetNull erased it whenever an event was
  // deleted. Restrict instead: an event that has been settled cannot be deleted. Safe to make
  // NOT NULL because the table has never had a row written to it.
  eventId String
  event   Event  @relation(fields: [eventId], references: [id], onDelete: Restrict)
}
```

Exactly the shape `Order.settlementId` already has, and for the same reason: it marks "this money
movement has been accounted for in a payout". It is what makes D3's carry-forward exactly-once.

`Settlement.reference` — `ST-XXXXXX`, unique, human-facing. An organizer disputing a payout needs
to be able to name it, the same way `Order.reference` exists.

Two raw-SQL **partial** indexes. Prisma cannot express these; this repo already ships raw SQL in
migrations for the CHECK constraints (0001 `TicketType_quantity_check`, 0002
`Order_refunded_check`), so the precedent is set:

```sql
CREATE INDEX "Order_settlement_sweep" ON "Order" ("eventId", "paidAt")
  WHERE "settlementId" IS NULL AND status = 'PAID';
CREATE INDEX "Refund_settlement_sweep" ON "Refund" ("orgId", "processedAt")
  WHERE "settlementId" IS NULL AND status = 'PROCESSED';
```

Both lead on the column the sweep filters by. `Order` is keyed on `eventId` per D2 — the batch
claims one event's orders, and `orgId` would make the index a prefix scan over every event the
org has ever run.

Without them, cutting a batch sequential-scans the org's entire order history — the same argument
the `@@index([orgId, status, paymentClaimedAt])` comment already makes for the verification queue.

**`netPaise` must permit a negative value.** A period with more refunds than sales genuinely means
the organizer owes money back. Do **not** add a `>= 0` CHECK.

> ⚠️ **`onDelete: SetNull` on both `settlementId` columns is a live hazard.** Deleting a
> `Settlement` row silently un-settles every order it contained; those orders are then swept into
> the next batch and **paid a second time**. There is no delete path today. This plan must not add
> one, and that reasoning belongs in a schema comment beside the relation — the same class of
> warning as `Hold.orderId`'s `ON DELETE SET NULL` note in the e2e purge instructions.

**Gate:** `npm run db:migrate`, `node --env-file=.env.local scripts/verify-constraints.mjs`,
`npm run typecheck`.

### T1 — Settlement core · `ef-core` · **serial, single writer** · ~1.5 days

`src/lib/settlements.ts`. Three exported functions. **None of them moves money** — the same
posture `recordOfflinePayout()` already establishes on the refund side: recording a payout is not
a payout, exactly as `claimUpiPayment()` mints nothing.

```
cutSettlement(eventId, { cutoff })                 → claims orders + refunds into a new PENDING batch
markSettlementsPaid(ids, { utrReference, notes })  → PENDING → SETTLED, conditional, bulk
loadSettlements(orgId, …)                          → read model for the dashboard
```

`cutSettlement` takes an **event** id per D2 and derives `orgId` from it — never accepts both, or
a mismatched pair becomes a batch filed under the wrong organization.

`markSettlementsPaid` is **plural** per D2 consequence 3: one real bank transfer may cover several
events, and they must share one `utrReference` recorded in one call rather than several that can
half-fail. It settles ids belonging to one org only; a mixed-org list is refused outright.

#### The claim is one transaction, five statements, in this exact order

The whole correctness argument is that **membership and arithmetic are the same statement** —
`RETURNING`, never a `SELECT` followed by an `UPDATE`. An order landing between a select and an
update produces a batch whose total disagrees with its own contents. This is the same discipline
as `markOrderPaid()`'s conditional claim and `takeHold()`'s conditional decrement.

```
1. INSERT "Settlement" (zero totals)     — the FK target must exist before anything references it

2. claim ADJUSTMENTS  (event-scoped, per D2 consequence 4)
     UPDATE "Refund" SET "settlementId" = $b
     WHERE status = 'PROCESSED' AND "settlementId" IS NULL
       AND "orderId" IN (SELECT id FROM "Order"
                         WHERE "eventId" = $e AND "settlementId" IS NOT NULL)
     RETURNING "amountPaise", "feePortionPaise"

3. claim ORDERS
     UPDATE "Order" SET "settlementId" = $b
     WHERE "eventId" = $e AND status = 'PAID' AND "paymentModeSnapshot" = 'GATEWAY'
       AND "settlementId" IS NULL AND "paidAt" < $cutoff
     RETURNING id, "totalPaise", "platformFeePaise", "gatewayFeePaise",
               "refundedPaise", "feeBearerSnapshot"

4. absorb THIS batch's own refunds
     UPDATE "Refund" SET "settlementId" = $b
     WHERE "settlementId" IS NULL AND "orderId" IN (<ids returned by 3>)

5. UPDATE "Settlement" SET grossPaise = …, netPaise = …   (computed in JS from 2 and 3)
```

**The ordering of 2, 3 and 4 is load-bearing and each position is a different double-count.**

- **2 before 3.** Step 2 catches refunds against *previously* settled orders — the D3
  carry-forward debit. Step 3's orders were `settlementId IS NULL`, so the two sets are provably
  disjoint. Run 3 first and the orders it just claimed become eligible for 2, which debits their
  refunds a second time on top of the `refundedPaise` already inside their net.
- **4 after 3.** Step 3's `refundedPaise` already bakes in every refund against those orders.
  Stamping those refunds now is what stops a *later* batch's step 2 from claiming them as
  adjustments and debiting them twice — a bug that first appears on the **second** batch, a month
  after it ships, which is exactly the kind that gets written off as a reconciliation mistake.

Reorder any of it and you get a double-count that no single-batch test detects. This ordering
gets its own named test in T4.

#### Arithmetic rules

- **Per-order net is `organizerNetPaise()`, summed. Never reimplemented.** It already reads only
  stored columns, never `Organization`, and already handles the `feeBearerSnapshot` asymmetry
  (`src/lib/checkout.ts:366`). This joins CLAUDE.md's one-definition list — a second copy here
  would drift the moment the fee model changes, and the drift would be invisible until an
  organizer's own arithmetic disagreed with ours.
- **`UPI_VPA` orders are excluded by the `paymentModeSnapshot = 'GATEWAY'` conjunct in step 3.**
  There is no net on that rail; the money never touched us. A UPI order inside a settlement batch
  is a claim to owe somebody money we never held.
- **The fee actually retained subtracts `SUM(Refund.feePortionPaise)`.** This is already specified
  in the schema at `prisma/schema.prisma:891` — *"settlement subtracts SUM(feePortionPaise) over
  the order's refunds when it needs the fee actually retained"*. Implement it; do not rediscover
  it. `feePortionPaise` is a component **of** `amountPaise`, not an addition to it.
- **`netPaise` may be negative**, per T0. The UI renders it as "owed back", never as `₹0.00`.

#### The cutoff

`cutoff` defaults to `now − SETTLEMENT_HOLD_HOURS`. Its only job is to keep orders with
`gatewayFeePaise = 0` out of a batch: Razorpay reports its cut on capture, so settling before the
fee lands **overstates the net by whatever Razorpay took**. This is the same fact
`order-money-card.tsx` already encodes by printing "not reported yet" rather than ₹0.00.

Also exclude any order carrying a `PENDING` refund. It is about to move; there is no reason to pay
it out and claw it back on the next batch.

#### `markSettlementPaid()`

A conditional UPDATE `WHERE id = $1 AND status = 'PENDING'`, matching every other terminal
transition in this codebase. A double-clicked settle button must be a no-op, not a second
`settledAt`.

**Gate:** T4's unit tests green, `ef-review` pass on the ordering argument specifically.

### T2 — Admin routes + read model · `ef-api` · ~1 day

| Route | Guard | Does |
|---|---|---|
| `POST /api/admin/settlements` | `ADMIN_SECRET` | `cutSettlement()` — body `{ eventId, cutoff? }` |
| `POST /api/admin/settlements/settle` | `ADMIN_SECRET` | `markSettlementsPaid()` — body `{ ids: string[], utrReference, notes? }` |
| `GET /api/org/settlements` | `requireRole("OWNER")` | org-scoped read, paged, grouped by event |

The settle route is a **collection** endpoint taking `ids`, not `/[id]/settle`, per D2 consequence
3 — one transfer, one UTR, one call, one transaction. A per-id route would let a three-event
transfer half-succeed and leave two batches claiming a UTR that a third does not.

`requireAdminSecret()` lands in `src/lib/auth.ts` beside `requireRole()`: constant-time compare,
throws an `AuthError` so `withApiErrors()` maps it to 401 with the same JSON shape as everything
else. Rate-limited via `rateLimitAsync()` — it is the first surface here with no session cookie
behind it.

Handlers stay four steps (parse → authorize → delegate → shape). If a handler grows a
`prisma.$transaction`, the logic is in the wrong file.

**`utrReference` is deliberately not validated as a UTR.** Same reasoning as
`Refund.payoutReference`: `normalizeUtr()` enforces the 12 digits a UPI app returns, and a payout
is usually NEFT/IMPS/RTGS, whose references are neither. A stricter rule pushes people into
inventing a number to get past the form.

`GET /api/org/settlements` is `no-store, private` — it carries an org's full revenue position.

### T3 — UI · `ef-ui` · ~1 day

**`/dashboard/billing`** — replace the stale "land in phase 9 … there are no orders to settle
until checkout ships" card (`src/app/dashboard/billing/page.tsx:100-104`) with a real list:
reference, **event**, period, gross, platform fee, gateway fee, refunds, net, status, UTR,
`settledAt`. Read-only; no "cut batch" button, per D1.

**Rows group by `utrReference`, not by event**, per D2 consequence 3. One bank transfer covering
three events is one thing that happened to the organizer's account, and three ungrouped rows
carrying the same UTR reads as three payments they cannot find. Batches still `PENDING` are
ungrouped and sort first — those are the ones nobody has been paid for yet.

**Every event's batches are also reachable from `/dashboard/events/[id]`**, which is where an
organizer asking "how did this event settle" actually stands. That link is the payoff for D2 and
should not be dropped from scope.

**Two blocks, not one running column** — the rule `order-money-card.tsx` already establishes.
Under `BUYER` bearing the platform fee is inside gross and then subtracted, which reads as
double-counting in a single column; under `ORGANIZER` it is absent from what buyers paid entirely.

**A negative net renders as "owed back"** with its own treatment, not as a minus sign a reader can
miss.

**`/dashboard/orders/[id]`** — add the settlement reference to `order-money-card.tsx` when
`settlementId` is set. *"Paid out in ST-4KQ2M9 on 14/09/2026"* is the line that ends a
reconciliation argument. It reads the stored id and must never reach `Settlement` for a
recomputed figure.

### T4 — Tests · `ef-test` · ~1 day · runs alongside T2–T3

`tests/unit/settlements.test.ts`, DB-gated — every one of these is only decidable against real
Postgres, which is why the integration CI job exists:

1. **Two concurrent `cutSettlement()` calls never put one order in two batches.** The
   conditional-UPDATE analogue of the double-issuance test.
2. **The 2/3/4 ordering.** Settle a batch → refund one of its orders → cut a second batch: the
   refund is debited **exactly once**. Cut a third: it debits nothing. This is the test that would
   have to fail if someone "tidied" the statement order.
3. **A `UPI_VPA` order is never claimed**, whatever the org's fee configuration says.
4. **`netPaise` goes negative** on a refund-heavy period rather than clamping.
5. **`markSettlementsPaid()` is idempotent** — a replayed call is a no-op, `settledAt` unmoved,
   and a list containing one already-SETTLED id does not roll back the others.
6. **An order with `gatewayFeePaise = 0` inside the cutoff is excluded.**
7. **A batch never claims another event's orders or refunds.** Two events under one org, both with
   unsettled orders and both with a refund against an already-settled order: cutting event A
   leaves every one of event B's rows untouched. This is the D2 test — the failure it catches is
   an event-scoping conjunct dropped from step 2's subquery, which silently pays event A's
   organizer a debit belonging to event B.
8. **An event with a settlement cannot be deleted** — the `onDelete: Restrict` from T0, asserted
   at the database rather than trusted from the schema file.

`tests/e2e/settlements.spec.ts`: the `ADMIN_SECRET` refusals (absent → 401, wrong → 401) and the
organizer's read-only view. Use the **sequential JSON warm-up helper** from
`registration-file.spec.ts` — under `next dev` an uncompiled route answers Next's own HTML 404,
which silently satisfies a status-code authorization assertion at roughly one run in four.

> ⚠️ **Two fixture traps this repo has already been bitten by, both live here.** `seedEvent` must
> state `paymentMode: 'GATEWAY'` explicitly — the column default is `UPI_VPA`, which would make
> every settlement test claim zero orders and pass. `seedTicket` must set `razorpayPaymentId`.
> The general rule already recorded in CLAUDE.md: **a fixture must state anything a product
> default might later move under it.**

Run locally with `--workers=1` and a throwaway `DATABASE_URL`; `playwright.config.ts` refuses a
non-loopback host.

### T5 — Docs · same PR as T3 · ~0.5 day

- **CLAUDE.md** — a "Settlement" section. State the 2/3/4 ordering, the `UPI_VPA` exclusion, the
  `SetNull` hazard, and add `organizerNetPaise()` to the one-definition list. Remove the implicit
  "Settlement is an unused table" status.
- **BLUEPRINT.md §589** — add the two admin routes to the table.
- **PRODUCTION-HARDENING.md** — this closes a gap; record what remains (no automated payout, no
  organizer notification).
- **`/dashboard/billing`'s own copy** — the stale phase-9 sentence is user-visible and wrong.
- **`src/content/help/`** — a "How and when you get paid" article, declaring its sources in the
  opening comment per the standing rule. It must **not** quote a platform fee rate (a platform
  rate with per-org overrides, so any number is wrong for somebody) and must **not** describe an automated
  payout, because there isn't one. `tests/unit/help-registry.test.ts` greps for both.

---

## Explicitly out of scope

- **No RazorpayX or automated payout.** `payoutVpa` / `payoutAccountLast4` / `payoutIfsc` stay
  display-only; the transfer is still a human at a bank app. This plan makes that transfer
  *recorded and reconcilable*, which is the actual gap. `prisma/schema.prisma:258` already
  anticipates a RazorpayX fund account id attaching here later.
- **No settlement email to the organizer.** `notify()` stays out of the money path for v1; the
  dashboard is the surface.
- **No Razorpay Route / split payments.** That is a different product decision — linked accounts
  and KYC per organizer — and it would *obsolete* this ledger rather than extend it. Worth knowing
  before building; not worth blocking on.
- **No settlement deletion or un-settling.** See the T0 hazard.

---

## Sequencing

```
T0 ef-schema   serial, alone        (prisma/ has one writer)
   ↓ gate: migrate + verify-constraints green
T1 ef-core     serial, alone        (money path has one writer)
   ↓ gate: T4 unit tests green, ef-review on the statement ordering
T2 ef-api  ∥  T4 ef-test
   ↓
T3 ef-ui   ∥  T5 docs
   ↓ gate: ef-review, full suite, both CI jobs
```

## Estimate

| Phase | Owner | Days |
|---|---|---|
| T0 schema | `ef-schema` | 0.5 |
| T1 settlement core | `ef-core` | 1.5 |
| T2 admin routes | `ef-api` | 1 |
| T3 UI | `ef-ui` | 1 |
| T4 tests | `ef-test` | 1 |
| T5 docs | — | 0.5 |
| **Total** | | **~4 days** with T2∥T4 and T3∥T5 |

Rough code size: migration ~20 lines, `settlements.ts` ~250, routes ~120, billing screen ~150,
tests ~400.

---

## Production verification

**2026-08-29, event `cmtefrrxu0001k304eyefs5nk` ("Settlement-Test", org *Intelliforge
Hyderabad*).** The first settlement batch ever cut in production, against one real Razorpay
capture — `pay_TVcCHAc7BCUC7J`, ₹40.50, paid 14:16 UTC.

Four calls against `https://eventsforge.intelliforge.tech`:

| Call | Expected | Got |
|---|---|---|
| `POST /api/admin/settlements` | 201, one batch | `201` — `ST-4C2UH8`, net **₹24.05** |
| same again | claim guard refuses | `409 NOTHING_TO_SETTLE` |
| `POST .../settle` | records the transfer | `200` — `settled: [ST-4C2UH8]` |
| same again | replay is not an error | `200` — `alreadySettled: [ST-4C2UH8]` |

The batch matched the arithmetic predicted from the order row to the paise:

```
gross 4050 − platformFee 1550 − gatewayFee 95 − refunded 0 = netPaise 2405
orderCount 1 · adjustmentCount 0 · absorbedRefundCount 0
```

Read back from Postgres afterwards: `Settlement ST-4C2UH8` is `SETTLED` with
`utrReference: TEST-SETTLE-20260829` and `settledAt` set; `Order EF-2DNQ9S` carries the
`settlementId`; and the net recomputed from the four stored components equals the recorded
`netPaise`.

Three guards fired for real rather than in a fixture:

- **The step-3 claim guard.** The replayed cut found nothing, which is `settlementId IS NULL`
  refusing to pay one order out twice.
- **Settle is idempotent by *reporting*, not by erroring** — the replay answered
  `alreadySettled` and overwrote nothing, which is the posture the route documents: a second
  assertion is not more true than the first.
- **The `pay_` fee guard admitted the order** rather than excluding it, because
  `gatewayFeePaise` was 95. Had Razorpay not yet reported its fee, the batch would have come
  back empty — correctly, and with no visible signal. That branch is still unobserved in
  production.

**Two operational notes, both of which look like bugs and are not.**

- **`SETTLEMENT_HOLD_HOURS = 48` bites every manual test.** The claim needs `paidAt < cutoff`
  and cutoff defaults to `now − 48h`, so a freshly-paid order yields `409 NOTHING_TO_SETTLE`.
  Pass `cutoff` explicitly — the run above used `now + 1h`.
- **There is no UI for cutting.** `GET /api/org/settlements` is read-only by design (D1), so
  both writes are `curl` with `ADMIN_SECRET`. Pull it with
  `vercel env pull <file> --environment=production` rather than pasting it anywhere.

---

## Track V — carry-forward verification · **NEXT**

The production run above exercised the easy path. **D3 is untested anywhere**: the 16 DB-gated
tests in `settlements.test.ts` — including the three-batch sequence that pins the step 2/3/4
ordering — have never executed, because GitHub Actions has been billing-blocked since
2026-08-06 and there is no local Postgres or Docker on the build machine. So the carry-forward
has no evidence behind it at all, in CI or in production.

This track is the smallest sequence that produces the bug class D3 exists to prevent. It moves
**real money** — a genuine Razorpay refund to the buyer — which is acceptable here only because
the event is a test event and both ends are the operator's own accounts.

### V1 — refund the settled order · **manual, dashboard**

Refund `EF-2DNQ9S` in full from `/dashboard/orders/<id>`.

**This step cannot be curled and must not be scripted around.** `POST /api/refunds` is
`requireRole("OWNER")` — a Clerk session, not `ADMIN_SECRET` — and driving
`voidAndQueueRefund()` directly from a script would skip the route layer that the
`GATEWAY_UNREFUNDABLE` acknowledgement and the derived idempotency key live in.

Expected: a `PENDING` `Refund` of **4050 paise** with `feePortionPaise: 1550`
(`gross = ticketPortion 2500 + feeReturnable 1550`, clamped to `remainingPaise`), tickets
voided, `Order.refundedPaise` bumped to 4050 in the same transaction. The order's
`settlementId` is **unchanged** — `ST-4C2UH8` is frozen and must stay so.

### V2 — drain it · `POST /api/cron/drain-refunds`

Step 2 of the cut claims **`status = 'PROCESSED'` only**, so a `PENDING` refund is invisible to
it. Drive the sweep by hand rather than waiting for the daily tick:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
  https://www.eventsforge.app/api/cron/drain-refunds
```

(The old `eventsforge.intelliforge.tech` host now 308s to `www`, and `curl -X POST` without `-L`
stops at the redirect.)

This is the call that actually returns the money. Verify `Refund.status = 'PROCESSED'` and a
`razorpayRefundId` before going on; if it comes back `FAILED`, stop — V3 would then cut a batch
that debits a refund which never left, which is a different (and worse) test.

### V3 — cut the second batch

Same event, explicit cutoff again. **No new orders exist**, so every figure comes from the
carry-forward:

```
orders []          adjustments [4050]
gross 0 − platformFee 0 − gatewayFee 0 − refunded 4050 = netPaise −4050
orderCount 0 · adjustmentCount 1 · absorbedRefundCount 0
```

**A negative `netPaise` is the pass condition, not a failure.** The migration deliberately
carries no CHECK forbidding it: a period whose carried-forward refunds exceed its new sales
means the organizer owes money back, and clamping at zero would report a debt as settled.

The cross-batch invariant worth asserting, because it is the whole point of freezing a batch:

```
ST-4C2UH8 net 2405  +  batch 2 net −4050  =  −1645  =  −(platformFee 1550 + gatewayFee 95)
```

The organizer ends up down by exactly the fees they never kept — the buyer's ₹40.50 came back
in full including the ₹15.50 platform fee they paid under `BUYER` bearing, while Razorpay's
₹0.95 is not returned. If instead batch 1's stored `netPaise` has *moved*, D3 has been violated
and a settled batch no longer matches the bank statement it was cut against.

### V4 — prove the stamp prevents a double debit

Cut a third time. Expect **`409 NOTHING_TO_SETTLE`**: the refund now carries batch 2's
`settlementId`, so step 2's `settlementId IS NULL` excludes it. A third batch with
`netPaise −4050` means the same refund is being debited on every subsequent cut — the exact
failure the step-4 stamp exists to prevent, and the one a single-batch test cannot see.

### V5 — what would falsify the design

Each of these is a real outcome, not a formality; record whichever occurs:

| Symptom | What it means |
|---|---|
| Batch 2 claims the refund **and** re-claims the order | step 2/3 ordering is inverted |
| Batch 1's `netPaise` changed | the freeze is not a freeze; D3 is broken |
| Batch 3 debits again | step 4's stamp is not landing |
| `NOTHING_TO_SETTLE` at V3 | the refund never reached `PROCESSED` — go back to V2 |

### V6 — close the coverage hole properly · **DONE 2026-08-31**

The manual walk above verifies one path, once, on one event. It was never a substitute for
`settlements.test.ts` actually running, and on 2026-08-31 that suite ran for the first time
against a real Postgres — a local `postgres:17` container, since Actions is still billing-blocked.

**All 19 settlement tests pass, including the 16 DB-gated ones** — the three-batch sequence that
pins the step 2/3/4 ordering, the `IS NOT DISTINCT FROM` guard, and the negative-`netPaise`
carry-forward. The whole unit suite went **1113/1113 with zero skipped** (it had been 806 passing
and 306 skipping), `prisma migrate deploy` applied all 12 migrations cleanly to an empty database,
and `verify-constraints.mjs` passed all 28 assertions.

So D3 now has automated evidence behind it, and Track V's V1–V4 remain worth doing only as a
production smoke test of the *deployed* path — no longer as the sole evidence the carry-forward
works. See CLAUDE.md "Running the DB-backed suites locally" for the exact commands, including the
`max_connections=300` the suite needs.
