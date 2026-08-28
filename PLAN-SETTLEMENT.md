# PLAN — Settlement ledger

> **STATUS: NOT STARTED.** Written 2026-08-28. Three decisions in §0 are **OPEN** and block
> phase T0; everything else is specified. Mark them up before `ef-schema` starts.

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
   settlement ledger there is no artefact in which that shows up.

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
Same argument, same helper. Do them together.

`ADMIN_SECRET=` is already declared in `.env.example:92` — provisioned but unset and unused. No
new environment variable; it just needs a value in Vercel.

- [ ] **DECIDE:** admin-gated (recommended) / OWNER-gated / both, with OWNER read-only

### D2. Per-org or per-event batches?

**Recommendation: per-org.** A payout is one bank transfer. `Settlement.eventId` is already
nullable and stays `null` in v1 — the column exists for a future per-event view; do not consume
it now.

- [ ] **DECIDE:** per-org (recommended) / per-event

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

- [ ] **DECIDE:** freeze + carry forward (recommended) / recompute live / hold window only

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
```

Exactly the shape `Order.settlementId` already has, and for the same reason: it marks "this money
movement has been accounted for in a payout". It is what makes D3's carry-forward exactly-once.

`Settlement.reference` — `ST-XXXXXX`, unique, human-facing. An organizer disputing a payout needs
to be able to name it, the same way `Order.reference` exists.

Two raw-SQL **partial** indexes. Prisma cannot express these; this repo already ships raw SQL in
migrations for the CHECK constraints (0001 `TicketType_quantity_check`, 0002
`Order_refunded_check`), so the precedent is set:

```sql
CREATE INDEX "Order_settlement_sweep" ON "Order" ("orgId", "paidAt")
  WHERE "settlementId" IS NULL AND status = 'PAID';
CREATE INDEX "Refund_settlement_sweep" ON "Refund" ("orgId", "processedAt")
  WHERE "settlementId" IS NULL AND status = 'PROCESSED';
```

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
cutSettlement(orgId, { cutoff })                 → claims orders + refunds into a new PENDING batch
markSettlementPaid(id, { utrReference, notes })  → PENDING → SETTLED, conditional
loadSettlements(orgId, …)                        → read model for the dashboard
```

#### The claim is one transaction, five statements, in this exact order

The whole correctness argument is that **membership and arithmetic are the same statement** —
`RETURNING`, never a `SELECT` followed by an `UPDATE`. An order landing between a select and an
update produces a batch whose total disagrees with its own contents. This is the same discipline
as `markOrderPaid()`'s conditional claim and `takeHold()`'s conditional decrement.

```
1. INSERT "Settlement" (zero totals)     — the FK target must exist before anything references it

2. claim ADJUSTMENTS
     UPDATE "Refund" SET "settlementId" = $b
     WHERE "orgId" = $o AND status = 'PROCESSED' AND "settlementId" IS NULL
       AND "orderId" IN (SELECT id FROM "Order" WHERE "settlementId" IS NOT NULL)
     RETURNING "amountPaise", "feePortionPaise"

3. claim ORDERS
     UPDATE "Order" SET "settlementId" = $b
     WHERE "orgId" = $o AND status = 'PAID' AND "paymentModeSnapshot" = 'GATEWAY'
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
| `POST /api/admin/settlements` | `ADMIN_SECRET` | `cutSettlement()` — body `{ orgId, cutoff? }` |
| `POST /api/admin/settlements/[id]/settle` | `ADMIN_SECRET` | `markSettlementPaid()` — body `{ utrReference, notes? }` |
| `GET /api/org/settlements` | `requireRole("OWNER")` | org-scoped read, paged |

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
reference, period, gross, platform fee, gateway fee, refunds, net, status, UTR, `settledAt`.
Read-only; no "cut batch" button, per D1.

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
5. **`markSettlementPaid()` is idempotent** — second call is a no-op, `settledAt` unmoved.
6. **An order with `gatewayFeePaise = 0` inside the cutoff is excluded.**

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
  opening comment per the standing rule. It must **not** quote a platform fee rate (per-org and
  OWNER-editable, so any number is wrong for somebody) and must **not** describe an automated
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
