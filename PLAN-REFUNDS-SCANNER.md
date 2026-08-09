# PLAN — Refunds & Scanner

> **STATUS: DELIVERED, 2026-08-05.** Both tracks shipped and are live in production.
> Kept as the record of what was decided and why — the RESOLVED decisions at the end are
> still binding, and the reasoning behind the inventory latch, the void-first ordering and
> the fee treatment is not repeated anywhere else.
>
> | Phase | | Phase | |
> |---|---|---|---|
> | R0 schema guards | ✅ | S0 PIN hashing | ✅ |
> | R1 seat-return primitive | ✅ gate MET | S1 middleware + `requireScannerAccess` | ✅ |
> | R2 refund core | ✅ gate MET | S2 check-in API | ✅ |
> | R3 gateway, webhook, drain cron | ✅ | S3 signed manifest + delta | ✅ |
> | R4 refund API + dashboard | ✅ | S4 scanner PWA | ✅ verified at a real door |
>
> Two things landed that this plan did not anticipate: **migration 0004** converted all 44
> `DateTime` columns to `timestamptz` after `Hold.expiresAt` turned out to be one of four
> zoneless columns compared against `now()` — three of them inside `takeHold`'s conditional
> UPDATE, where the failure is a total sales outage on a non-UTC session. And the scanner's
> HMAC comparison was **broken on arrival**: the manifest ships a truncated 24-char digest
> against a QR's full 43-char one, so it refused every genuine ticket while its unit test
> passed on a fixture that used the same string on both sides.
>
> Ongoing production concerns moved to **[PRODUCTION-HARDENING.md](PRODUCTION-HARDENING.md)**.

Execution plan for the two unbuilt surfaces named in CLAUDE.md "What exists". Follows
[BUILD-PLAN.md](BUILD-PLAN.md) conventions: one owning agent per phase, disjoint file
ownership, an explicit gate before the next phase starts. `prisma/` has exactly one writer
(`ef-schema`) and inventory counters have exactly one writer (`ef-core`) — both are serial
and block their track.

BUILD-PLAN.md scheduled these as phase 7 (check-in) and phase 9 (refunds). **That order is
inverted here**, for reasons in §0.

---

## 0. Ordering, and why

**Track R (refunds) runs first.** Three reasons:

1. **There is live correctness debt.** `escalateUnfulfillablePayment()`
   (`src/lib/checkout.ts:1438`) already queues a full-value `PENDING` `Refund` row whenever a
   payment lands on an expired hold. Nothing processes that queue. Money is captured, the
   order stays `PENDING`, the refund row is written, and it sits there. Every day without
   Track R is a day that backlog can grow silently.
2. **The scanner's red path is not end-to-end testable without it.** The phase 7 gate says "a
   refunded ticket is rejected". You can fake that with a fixture that sets
   `status = 'REFUNDED'`, but the *manifest revocation* design (§S3) depends on knowing how
   and when a ticket actually becomes refunded.
3. Refunds are ~2 days of well-understood work against an existing schema. The scanner is the
   larger, riskier build. Retiring the small known thing first keeps the risky thing from
   being the only thing in flight.

**They are not fully serial.** Once **R1** lands (the inventory primitive — the one serial
bottleneck), Track S's middleware and API work touches entirely disjoint files and can run in
parallel with R2–R4.

```
      R0 ──> R1 ──> R2 ──> R3 ──> R4 ──> R-gate
                     │
                     └────> S0 ──> S1 ──> S2 ──> S3 ──> S4 ──> S-gate
                            (parallel from here)
```

---

## Track R — Refunds

### R0 — Schema guards · `ef-schema` · serial · ~0.5 day

The `Refund` model already exists and is adequate. What is missing is the *constraint* layer
that makes a refund bug fail loudly instead of quietly, in the same spirit as
`TicketType_quantity_check`.

**Files:** `prisma/schema.prisma`, `prisma/migrations/0002_refund_guards/migration.sql`

- Add `Refund.requestKey String? @unique`. Refund creation is reachable from a dashboard
  button, a retry endpoint and a cron; a caller-supplied key is what stops a double-click
  from queueing two refunds for the same tickets. (The escalation path passes
  `escalation:{orderId}` so it can only ever queue one.)
- Add `@@index([status, createdAt])` on `Refund` — the drain cron's access path.
- **Migration 0002 adds the money CHECK constraint**, the direct analogue of the inventory
  one:
  ```sql
  ALTER TABLE "Order" ADD CONSTRAINT "Order_refunded_check"
    CHECK ("refundedPaise" >= 0 AND "refundedPaise" <= "totalPaise");
  ```
  This is the thing that turns "the refund math drifted" from a slow ledger discrepancy into
  a failed write with a stack trace.
- Verify `scripts/verify-constraints.mjs` asserts the new constraint (it runs in CI).

**Gate:** `npx prisma migrate deploy` applies cleanly to an empty DB;
`node scripts/verify-constraints.mjs` passes; a hand-written `UPDATE "Order" SET
"refundedPaise" = "totalPaise" + 1` is rejected by Postgres.

---

### R1 — The fourth inventory primitive · `ef-core` · **serial, single writer** · ~1 day

`src/lib/inventory.ts` today has three primitives — take, release, convert — and **none of
them can return a *sold* seat**. Refunds need a fourth. This is the highest-risk change in
either track, because it is the first new writer of `quantitySold` since the module was
written.

**Files:** `src/lib/inventory.ts` (exclusive), `tests/unit/inventory.test.ts` (`ef-test`)

Follow the module's existing shape exactly — one statement, claim-then-decrement:

```sql
WITH claimed AS (
  UPDATE "Ticket" t
  SET "status" = 'REFUNDED'::"TicketStatus", "updatedAt" = now()
  WHERE t."id" IN (...)
    AND t."status" = 'ISSUED'::"TicketStatus"
    AND t."checkedInAt" IS NULL          -- see DECISION 2
  RETURNING t."ticketTypeId"
),
totals AS MATERIALIZED (
  SELECT "ticketTypeId" AS tid, count(*)::int AS qty,
         MAX(t."quantitySold")::int AS sold_before
  FROM claimed JOIN "TicketType" t ON t."id" = claimed."ticketTypeId"
  GROUP BY "ticketTypeId"
),
decremented AS (
  UPDATE "TicketType" t
  SET "quantitySold" = GREATEST(0, t."quantitySold" - (SELECT qty FROM totals WHERE tid = t."id")),
      "updatedAt" = now()
  WHERE t."id" IN (SELECT tid FROM totals)
  RETURNING t."id", (SELECT tot.sold_before < tot.qty FROM totals tot WHERE tot.tid = t."id") AS clamped
)
SELECT ...
```

Three points that are not negotiable, each mirroring an existing decision in the module:

- **The `Ticket` row is the latch, not the `Refund` row.** A refund can be retried, can fail
  at the gateway, and can be re-created; a ticket can be voided exactly once. Gating the
  decrement on the ticket's one-shot `ISSUED → REFUNDED` transition — *in the same statement
  as the decrement* — is what makes a replayed refund decrement `quantitySold` exactly once.
  This is the identical argument to the `Hold` latch in `claimAndReleaseSql()`.
- **Clamp and count the clamp** (`GREATEST(0, …)` + `tiersClamped`), for the reason spelled
  out in that function's header: an abort here would be shared by every unrelated ticket in
  the batch, and the counter is what stops the clamp from hiding corruption.
- **Accept a caller `tx: InventoryTx`** and carry the same ⚠ lock-window warning
  `consumeHold()` carries. Returning seats takes the same `TicketType` row lock every
  `takeHold()` needs. **No gateway call may occur inside a transaction that has called this.**

Export `releaseSoldSeats(ticketIds, tx?)` returning
`{ ticketsVoided, seatsReturned, tiersClamped, alreadyVoided }`.

**Gate:** 50 concurrent `releaseSoldSeats()` calls on the same 10 tickets void exactly 10 and
decrement `quantitySold` by exactly 10. A ticket already `REFUNDED` returns
`alreadyVoided` and moves no counter. `quantitySold` never goes negative. Run against the
real-Postgres CI job — the bare job skips these.

---

### R2 — Refund core · `ef-core` · ~1 day

**Files:** `src/lib/refunds.ts` (new, exclusive), `tests/unit/refunds.test.ts`

Three functions, and the split between them is the whole design:

| Function | Does | Must not |
|---|---|---|
| `quoteRefund()` | pure math + eligibility; returns amount, tickets, resulting order status | touch the DB for writes |
| `voidAndQueueRefund()` | **one transaction**: void tickets (R1) + bump `Order.refundedPaise` + flip order status + insert `Refund` PENDING | call Razorpay |
| `processRefund()` | calls the gateway, flips `PENDING → PROCESSED/FAILED` | hold any inventory lock |

**The ordering question — void first, pay second.** `voidAndQueueRefund()` commits the ticket
void *and* the durable `PENDING` `Refund` row atomically, before any HTTP happens. The failure
modes:

- Gateway call fails → tickets are void, refund row is `PENDING`/`FAILED`, the drain cron
  retries it, and the attendee's money arrives late. Recoverable, and visible in
  `/dashboard/orders`.
- The reverse ordering (pay first, void second) leaves a crash window where money is returned
  and the ticket is still valid — a free entry, and the seat is gone from inventory with
  nothing to show for it.

Money is recoverable by retry; a seat handed to two people is not. This is the same asymmetry
`escalateUnfulfillablePayment()` already resolves the same way — queue a durable PENDING
refund, drain it later.

Order status transitions, computed from `refundedPaise` after the increment, never from the
request: `refundedPaise === totalPaise` → `REFUNDED`; `0 < refundedPaise < totalPaise` →
`PARTIALLY_REFUNDED`. The increment is conditional
(`WHERE "refundedPaise" + $amt <= "totalPaise"`) so concurrent partial refunds cannot sum past
the total — the CHECK from R0 is the backstop, not the guard.

`organizerNetPaise()` in `checkout.ts` already subtracts `refundedPaise`, so settlement math
composes with no change there. **See DECISION 1** for the platform-fee question.

**Gate:** a full refund sets `REFUNDED` and restores `quantitySold`; two partial refunds
summing to the total leave the order `REFUNDED` exactly once; 50 concurrent full-refund
attempts on one order produce exactly one `Refund` row and one decrement.

---

### R3 — Gateway + drain + notify · `ef-integrations` · ~1 day

**Files:** `src/lib/razorpay.ts`, `src/app/api/webhooks/razorpay/route.ts`,
`src/app/api/cron/drain-refunds/route.ts` (new), `src/lib/ticket-delivery.ts`

- `createRazorpayRefund({paymentId, amountPaise, requestKey})` in `razorpay.ts`, following the
  existing `createRazorpayOrder()` shape: returns a discriminated result, never throws, and
  reports `NOT_CONFIGURED` rather than exploding when credentials are absent. Send
  `Idempotency-Key: {requestKey}` — Razorpay honours it, and it is what makes a network-timeout
  retry safe.
- **Razorpay refunds are asynchronous.** The create call returns `status: "pending"`; the
  money moves minutes to days later. So `PROCESSED` is set by the **webhook**
  (`refund.processed`), not by the create call's return value. Add `refund.processed` and
  `refund.failed` to the webhook's event switch, matched on `razorpayRefundId` (already
  `@unique` in the schema), and insert-first-process-second into `WebhookEvent` like every
  other event.
- `GET /api/cron/drain-refunds` — picks up `PENDING` refunds, calls the gateway, bounded batch,
  `Authorization: Bearer ${CRON_SECRET}`. **This is what finally drains the
  `escalateUnfulfillablePayment()` backlog.** Register it in `vercel.json` (`*/10 * * * *`).
  Retry with backoff and a `FAILED` terminal state after N attempts — a stuck refund must
  become visible, not loop forever.
- `notify(recipient, 'REFUND_ISSUED', …)` — the enum member already exists. Through the
  orchestrator only; never call AgentMail directly.

While here: `vercel.json` schedules three crons with no handlers
(`reconcile-orders`, `event-reminder`, `post-event`). Out of scope for this plan, but they are
404ing on every tick — worth a separate ticket.

**Gate:** a refund created with the gateway unconfigured stays `PENDING` and logs, it does not
throw. A `refund.processed` webhook flips it to `PROCESSED`; a replayed one changes nothing.
The drain cron picks up a pre-existing escalation-queued refund and processes it.

---

### R4 — API + UI · `ef-api` ∥ `ef-ui` · ~1 day

**Files:** `src/app/api/refunds/**` (`ef-api`), `src/app/dashboard/orders/**` +
`src/components/dashboard/refund-*.tsx` (`ef-ui`)

- `POST /api/refunds` — `requireRole("OWNER")` as the **first statement**. Refunds are the
  OWNER-only surface CLAUDE.md already names.
- `GET /api/refunds` (list, org-scoped via explicit `where: { orgId: session.orgId }`),
  `POST /api/refunds/[id]/retry` (OWNER).
- `rateLimitAsync()` is not required here (authenticated, OWNER-only), but the amount and
  ticket-id list must be validated with Zod in `src/lib/validations.ts` and the ticket ids
  re-checked against the order server-side — never trust a client-supplied ticket id list to
  belong to the order it names.
- Middleware needs no change: `/api/refunds(.*)` is already in `isProtectedRoute`.
- UI: refund panel on the order detail — full/partial toggle, ticket picker, resulting
  fee/net breakdown from `quoteRefund()`, and the refund history with status. Per DESIGN.md,
  status colour uses the semantic tokens, never a bare colour.

**Track R gate (BUILD-PLAN §9 wording):** a refund restores `quantitySold` and the refunded
ticket fails check-in. Plus: the escalation backlog drains, and a partial refund leaves the
remaining tickets valid at `/t/[token]`.

---

## Track S — Scanner PWA & check-in

### S0 — PIN storage · `ef-schema` · serial · ~0.5 day

**`Event.scannerPin` is stored in plaintext today.** `src/lib/validations.ts:182` accepts
4–8 digits and `src/app/api/events/route.ts:105` writes it straight to the column. The DTO
layer is correct — `src/app/api/_dto.ts:220` exposes only `hasScannerPin: Boolean(...)`, and
the public data modules explicitly allowlist it out — so it does not leak over the API. But it
is a shared door credential sitting in cleartext in the database.

**Files:** `prisma/schema.prisma`, `prisma/migrations/0003_scanner_pin_hash/migration.sql`

- Replace `scannerPin String?` with `scannerPinHash String?` + `scannerPinSetAt DateTime?`.
- Hash with `node:crypto` `scrypt` (already available; no new dependency).
- **The migration cannot preserve existing pins** — that is the point of a hash. Check whether
  any production rows have one set; if so, the migration nulls them and organizers re-set the
  pin from the dashboard. Say so in the migration comment.
- No `ScannerSession` table. The PIN exchange returns a **stateless signed token** (HMAC over
  `{eventId, exp}` with `TICKET_SIGNING_SECRET`'s active key), ~12h TTL, event-scoped.
  Revocation is "rotate the pin", which is the granularity a venue actually wants. A table
  would buy per-device revocation nobody has asked for.

**Gate:** the plaintext column is gone; setting a pin twice produces different hashes;
`grep -rn "scannerPin" src/` shows no path that returns the hash to a client.

---

### S1 — Unblock the middleware · `ef-api` · ~0.5 day

**This is a hard blocker and must land before S2.** `src/middleware.ts:36-45` currently has:

```ts
const isProtectedRoute = createRouteMatcher([
  "/scan(.*)",
  "/api/tickets/(.*)/checkin",
  ...
]);
```

Both demand a Clerk session. `.claude/agents/ef-scanner.md` requires that venue staff reach
the scanner **without a Clerk account**. As written, the PIN path cannot work at all.

**Files:** `src/middleware.ts`, `src/lib/auth.ts`

- Move `/scan(.*)`, `/api/tickets/(.*)/checkin` and the new `/api/scan/(.*)` into
  `isSelfVerifyingRoute`, and document them in that block's comment alongside the webhook and
  cron entries.
- Add `requireScannerAccess(eventId)` to `src/lib/auth.ts`, sitting beside `requireRole()` and
  throwing the same `AuthError` so `withApiErrors()` maps it identically. It accepts **either**:
  - a Clerk session whose `Admin` row satisfies `requireRole("SCANNER")` **and** whose `orgId`
    owns the event — the ranked check means MANAGER and OWNER pass too; or
  - a valid event-scoped PIN token for that exact `eventId`.

  It returns a discriminated `ScannerIdentity` (`{kind: 'admin', adminId, name}` or
  `{kind: 'pin', label}`) so the check-in handler can attribute the scan.

This keeps CLAUDE.md's invariant intact: **authentication in middleware, authorization in the
handler**, and `grep -rn "requireRole\|requireSession\|requireScannerAccess" src/app/api/`
still enumerates every guarded route.

**Gate:** an unauthenticated `POST /api/tickets/x/checkin` returns a JSON 403 from the handler
(not a middleware redirect); a SCANNER admin of org A is refused an event owned by org B.

---

### S2 — Check-in API · `ef-api` · ~1 day

**Files:** `src/app/api/tickets/[id]/checkin/route.ts`, `src/app/api/scan/[eventId]/auth/route.ts`

The conditional update, per BLUEPRINT §4.3 — and it is the **server** that decides what
happened, regardless of what the client verified locally:

```sql
UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInById" = $adminId, "checkInSource" = $src
WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
```

Response contract (BLUEPRINT §5.2), and the 409 body is the whole point of the feature:

| Status | Body | Scanner shows |
|---|---|---|
| 200 | `{name, tierName, checkedInAt}` | green |
| 409 | `{alreadyCheckedInAt, by}` | amber — **"Already used at 19:42 by Priya"** |
| 403 | `{reason: 'REFUNDED' \| 'WRONG_EVENT' \| 'BAD_SIGNATURE'}` | red |

Requirements that are easy to miss:

- **Re-verify the HMAC server-side** with `verifyTicketQr()`. Local verification decides what
  to display; it is not authorization.
- **Check the ticket belongs to the scanned event.** A valid ticket for event A presented at
  event B is `WRONG_EVENT`, not a successful check-in. This is a real failure mode at
  multi-event venues.
- **A replayed offline-queue entry must be indistinguishable from a duplicate scan** — it gets
  the same 409 with the same prior timestamp, and the client treats that as "already done,
  drop from queue", not as an error to retry forever.
- **Attribution for PIN scanners.** `Ticket.checkedInById` FKs to `Admin`, and a PIN scanner
  has no `Admin` row. Write `checkedInById = null` and put the identity in `checkInSource`
  (e.g. `"pin:gate-2"`), or add a `checkedInByLabel String?` column in S0. The 409 amber
  screen has to be able to say *who*, and "null" is exactly the generic error the spec
  forbids. **Decide in S0, not here.**
- `POST /api/scan/[eventId]/auth` — the PIN exchange. `rateLimitAsync()` is mandatory: a
  4-digit PIN is 10,000 guesses. Rate-limit per IP **and** per event, and use
  `getClientIp()` (which correctly prefers the unspoofable `x-vercel-forwarded-for`).

**Gate:** valid scan 200; immediate rescan 409 carrying the first timestamp and scanner name;
refunded ticket 403 `REFUNDED`; ticket from another event 403 `WRONG_EVENT`; tampered QR 403
`BAD_SIGNATURE`; 20 concurrent scans of one ticket produce exactly one 200.

---

### S3 — Signed manifest · `ef-api` · ~1 day

**Files:** `src/app/api/events/[id]/manifest/route.ts`, `src/lib/manifest.ts`

`GET /api/events/[id]/manifest` → the offline verification set, itself HMAC-signed so a
tampered browser cache is detectable:

```jsonc
{
  "eventId": "...", "keyVersion": "v1", "issuedAt": "...", "ttlSeconds": 43200,
  "tickets": [{"id": "...", "hmac": "...", "code": "EF-8KQ2M4-03",
               "name": "...", "tierName": "..."}],
  "signature": "..."
}
```

- **`ISSUED` tickets only.** A refunded ticket must not be in the manifest at all.
- **Key rotation:** the manifest names the `keyVersion` it was built with. `src/lib/tickets.ts`
  already supports `"v2:new,v1:old"` and verifies against any configured key — the manifest
  must not assume a single key.
- **The stale-manifest problem, stated honestly.** A ticket refunded *after* a scanner
  downloaded the manifest still verifies offline and shows green. This is unavoidable in an
  offline-first design and must be *handled*, not hidden:
  - offline check-ins are rendered as **provisional** ("pending sync"), never as confirmed;
  - the server rejects them at flush with 403 `REFUNDED`;
  - the scanner surfaces a post-flush **rejection list** so door staff learn a specific person
    was let in on a void ticket, rather than the app silently swallowing it;
  - `GET /api/events/[id]/manifest/delta?since=<issuedAt>` returns revocations, and the
    scanner pulls it on every reconnect — cheap, and it closes the window to seconds when
    there is any connectivity at all. *(Extended 2026-08-08: it now also returns **renames**,
    for tickets that changed hands via `TicketTransfer`. They ride as full manifest entries so
    the scanner's existing upsert-by-id handles them.)*
- **Size.** 5,000 tickets × ~120 bytes ≈ 600 KB before gzip. Keep the payload to
  id + truncated HMAC + code + name + tier — no email, no phone, no answers. Paginate above
  10,000. The manifest is cached in **IndexedDB, not the service-worker cache**; it is data,
  not an asset.
- Authorization is `requireScannerAccess(eventId)` from S1.

**Gate:** manifest excludes refunded tickets; a modified manifest fails signature check;
delta returns a ticket refunded after the parent manifest was issued.

---

### S4 — The PWA · `ef-scanner` · ~2 days

**Files:** `src/app/scan/**`, `src/components/scanner/**`, `public/sw.js`,
`public/manifest.webmanifest`

`public/` **does not exist yet** — this phase creates it. One thing is already handled: the
middleware matcher at `src/middleware.ts:111` excludes `.js` and `.webmanifest`, so the
service worker and manifest are served without a Clerk round trip. Do not change that regex.

- `/scan` — event picker (Clerk admins see their org's live events); `/scan/[eventId]` — the
  scanner itself, reachable by PIN.
- **`zxing-wasm` is already a dependency.** Use it; do not add a second QR library.
- **Offline-first, not offline-tolerant.** Manifest to IndexedDB on load, HMAC verified
  locally, verdict rendered with **no network round trip**.
- Check-in queue in IndexedDB; flush on `online` with bounded backoff. Flushing is idempotent
  — the server's conditional update is the arbiter (S2).
- **Three outcomes, unambiguous at arm's length in bad lighting**, using DESIGN.md's semantic
  tokens: green (valid, first scan) / amber (already checked in — *when* and *by whom*) /
  red (refunded, wrong event, bad signature). **Never a generic error**: "Error" is what makes
  door staff wave people through.
- **Manual code entry fallback.** Phones deny camera permission more often than you expect.
  `Ticket.code` (`EF-8KQ2M4-03`) is the typable identifier — it is already unique-indexed.
- Service worker: precache the app shell only. A stale JS bundle at the door is as bad as no
  bundle.

**Gate (the ef-scanner contract, verified manually and described concretely):**
1. Valid scan → green.
2. Rescan → amber with the prior timestamp and scanner name.
3. Airplane mode → scan queues, UI says pending; reconnect → flushes; **no duplicate
   check-in landed**.
4. Refunded ticket → red.
5. Camera denied → manual entry works.

---

### S5 — Tests · `ef-test` · ~1 day · runs alongside S2–S4

**Files:** `tests/unit/checkin.test.ts`, `tests/unit/manifest.test.ts`,
`tests/e2e/scanner.spec.ts`

- Unit: HMAC verify across a key rotation; `WRONG_EVENT`; `REFUNDED`; concurrent-scan
  single-winner (real-Postgres job).
- E2E: Playwright `context.setOffline(true)` covers the airplane-mode gate — queue, reconnect,
  flush, assert exactly one `checkedInAt`.
- Remember `tests/setup-env.ts` blanks live credentials to `""` rather than deleting them
  (`next dev` re-reads `.env.local` off disk), and that DB-gated tests **skip** rather than
  fail — the integration CI job is what actually runs them.
- Purge fixtures afterwards: `node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`.

---

## Decisions — RESOLVED 2026-08-04

1. **Platform fee on refund → ALWAYS RETURNED IN FULL**, on any refund, partial or full. The
   platform absorbs the gateway cost.

   **Implementation constraint, and it is not optional:** do *not* express this by zeroing
   `Order.platformFeePaise`. That column, with `platformFeeBpsSnapshot` and
   `feeBearerSnapshot`, is a historical snapshot, and CLAUDE.md is explicit that an organizer
   disputing an old invoice must get the number they were actually charged. The returned fee
   is recorded **per refund row** on `Refund.feePortionPaise` (added in R0), leaving the order
   snapshot immutable. `quoteRefund()` computes it; `organizerNetPaise()` keeps reading stored
   columns only.

2. **A checked-in ticket may NOT be voided.** R1's claim predicate carries
   `AND t."checkedInAt" IS NULL`. Someone who walked through the door got the goods. An OWNER
   may still issue a money-only refund (`ticketIds: []` — the "goodwill" shape BLUEPRINT §4.4
   describes), which returns money and leaves the seat consumed. That path is handled in
   `refunds.ts` and never reaches the inventory primitive.

3. **PIN auth ships in v1.** S0 hashes `Event.scannerPin` (scrypt, `node:crypto`, no new
   dependency) and S1 adds `requireScannerAccess()` accepting either a Clerk `SCANNER` session
   or an event-scoped PIN token. Door volunteers need no Clerk invite.

4. **A money-only (goodwill) refund books against the platform fee first** —
   `feePortionPaise = min(feeReturnable, amountPaise)`, the existing clamp, kept as-is.

   Taken with the ledger consequence on the table, so it is intended behaviour rather than an
   oversight: `organizerNetPaise()` already subtracts the whole `refundedPaise`, so attributing
   part of a goodwill refund to the fee counts it twice and the three parties stop summing to
   the order total — a 1,500 goodwill refund on a 102,000 order with a 2,000 fee leaves 1,500
   unaccounted, and a 2,000 goodwill gesture zeroes the platform's fee while every attendee
   still attends.

   **If you are reconciling a settlement**, expect the shortfall to equal the sum of
   `feePortionPaise` across the order's money-only refunds. The reasoning is restated at the
   clamp in `src/lib/refunds.ts`; do not "fix" it there without revisiting this decision.
   `tests/unit/refunds.test.ts` pins only the derivable invariants and asserts no particular
   split for this case.

## Estimate

| Track | Phases | Serial days |
|---|---|---|
| R — Refunds | R0–R4 | ~4 |
| S — Scanner | S0–S5 | ~6 |
| **Total, with the parallel overlap from §0** | | **~8** |
