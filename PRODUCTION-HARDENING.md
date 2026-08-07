# PRODUCTION-HARDENING.md

What is configured, what is not, and which gaps cost money. Specific to this deployment —
every item names the file or command that proves or fixes it.

Ordered by what it costs when it goes wrong, not by how hard it is.

> **Verify against Vercel, not `.env.local`.** Everything below inspects the local file
> because that is what is readable from here. Production values live in the Vercel project
> and can differ. `vercel env ls` (after `npm i -g vercel`) is the authoritative check.

---

## 1. Gaps that lose money

### 1.1 `cron/reconcile-orders` does not exist — and the docs say it does

**Status: MISSING. Highest-value gap in this list.**

`vercel.json` schedules it every 15 minutes. There is no handler, so it 404s ~96 times a day.

That would be cosmetic except for what it is *for*. BLUEPRINT §5.1 and CLAUDE.md's payment
section both describe it as the recovery path for one specific failure: **the Razorpay webhook
never arrives and the buyer also closed the tab.** Both confirmation paths are then gone, the
order sits `PENDING` with the money captured, and nothing ever reconciles it.

`escalateUnfulfillablePayment()` does **not** cover this — it fires when a payment lands on an
*expired hold*, which is a different case entirely.

Fix: implement `GET /api/cron/reconcile-orders` to poll Razorpay for `PENDING` orders older
than 15 minutes and route matches into `markOrderPaid({reason:'RECONCILE'})`. The reason code
already exists in `MarkPaidReason`. Until then, run this query before every settlement:

```sql
SELECT reference, "totalPaise", "createdAt" FROM "Order"
WHERE status = 'PENDING' AND "createdAt" < now() - interval '30 minutes'
ORDER BY "createdAt";
```

### 1.2 Nothing retries a failed delivery

`fulfillOrder()` writes `Order.deliveryError` and moves on — correct, an email must never
unwind a paid order. But `POST /api/admin/retry-delivery`, which `src/lib/checkout.ts` names in
its own comments, **does not exist**. A ticket that fails to send stays unsent until a human
notices.

This has already happened twice: once emailing a `localhost` link, once refusing to
(§4.2). Both were found by querying the database, not by an alert.

Interim: `fulfillOrder(orderId)` is safe to re-run. Standing check —

```sql
SELECT reference, "buyerEmail", "deliveryError" FROM "Order"
WHERE status = 'PAID' AND "deliveredAt" IS NULL;
```

### 1.3 Rate limiting is in-memory — Upstash is not configured

`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are **unset**, so
`rateLimitAsync()` silently falls back to the in-process `Map` in `src/lib/rate-limit.ts`.

On Vercel that limiter is close to decorative: it resets on every cold start and does not
coordinate across concurrent instances, so the real limit is *N instances × the configured
limit*.

It matters most at `/api/checkout/hold`, which CLAUDE.md flags as the DoS-shaped endpoint —
**it mutates inventory before any payment**. Someone hammering it can hold an event sold out
for free until the reap catches up. The scanner PIN exchange has the same weakness, and a
4-digit PIN is 10,000 guesses.

Fix: provision Upstash and set both variables. No code change — the guard is already there.

### 1.4 The platform fee is zero, by promotion

`Organization.platformFeeBps` and `platformFeeFlatPaise` default to `0` (migration
`zero_platform_fee_launch_promo`, set 2026-08-03). **Revisit 2026-09-03** and restore
`300` / `300`, which is what the fee arithmetic and its unit tests were written against.

Related, and more urgent once there is a second organizer: `OWNER` is the *organizer's* role,
not a platform superadmin, so **any organizer can zero their own platform fee** through
`PUT /api/org`. Move those two fields behind `ADMIN_SECRET` before onboarding anyone.

### 1.5 Accepted money behaviours — do not "fix" without revisiting

Both are deliberate and documented; they are here so a settlement discrepancy is recognised
rather than investigated as a bug.

- **Goodwill refunds erode the platform fee** (PLAN-REFUNDS-SCANNER decision 4). A money-only
  refund books against the fee first, and `organizerNetPaise()` already subtracts the whole
  refund — so the three parties stop summing to the order total by exactly the sum of
  `feePortionPaise` across the order's money-only refunds.
- **A money-only refund for the full total permanently strands inventory.** The order reads
  `REFUNDED` while every ticket stays `ISSUED` and `quantitySold` never moves, and no later
  refund can recover the seats. The dashboard panel guards this with explicit confirmation
  copy; **the API does not**.

### 1.6 An externally-settled order cannot be refunded through the gateway

**Guarded since 2026-08-07. Read this before refunding anything imported by script.**

`markOrderPaidManually()` — which every `scripts/import-registrations.ts --settled-externally`
row goes through — synthesizes a `manual_…` payment reference. Razorpay has no payment object
for it, so `payments/{id}/refund` answers **"Payment not found"**.

That is correct behaviour and not fixable: the money never arrived through Razorpay, so it
cannot leave through Razorpay.

What made it dangerous was the ordering. `voidAndQueueRefund()` voids the tickets, frees the
seats and flips the order to `REFUNDED` in one local transaction; `processRefund()` only talks
to the gateway afterwards. So the local half committed, the remote half 404'd, and a **real
attendee was left with a dead ticket and no money while the order read `REFUNDED`** — with no
alert, because the row is terminal (`retryable: false`) and the stuck-refund check watches only
retryable rows.

Now: `isGatewayRefundable()` (`src/lib/checkout.ts`) is checked **before** the void, and such a
refund is refused with `GATEWAY_UNREFUNDABLE` unless the caller passes
`acknowledgeOfflineRefund`. The dashboard asks once, in its own dialog, and states plainly that
the tickets die and the money must be returned by hand.

Two things to know when it happens:

- **The refund still shows as `FAILED`.** `RefundStatus` has no "owed, pay by hand" member, so
  the liability is carried in the row's `error` text rather than its status. A dedicated status
  (or a settlement-channel column) is the real fix and is not done.
- **`Order.refundedPaise` is still incremented**, so `organizerNetPaise()` subtracts money that
  was never returned. Reconcile that by hand at settlement.

Standing check for any event whose orders were imported:

```sql
SELECT o.reference, r.status, r."amountPaise", r.error
FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
WHERE o."razorpayPaymentId" LIKE 'manual\_%' AND r.status <> 'PROCESSED';
```

---

## 2. Availability

### 2.1 No timeout on outbound gateway calls

Neither the Razorpay SDK path nor `createRazorpayRefund()`'s `fetch` sets one. A hung call
pins a Vercel function against its wall clock while holding nothing useful. Pre-existing, not
introduced by the refund work. Add an `AbortSignal.timeout(…)` to the `fetch` and a client
timeout to the SDK.

### 2.2 The payment transaction is a lock window

Already correct in code, and the single easiest thing for a future change to break.
`consumeHold()` holds `TicketType` row locks until the caller commits, blocking **every**
concurrent buyer on those tiers. Measured: a 6s body stalled them all for 6s.

If you add anything to `markOrderPaid()`'s transaction or `voidAndQueueRefund()`'s, it must be
a database write and nothing else. No HTTP, no email, no PDF, no blob upload.

### 2.3 Hold expiry no longer depends on the server clock

Fixed in migration `0004_timestamptz`, applied in production. Worth knowing why it mattered:
every `DateTime` was `timestamp without time zone` compared against `now()` (`timestamptz`),
so on a non-UTC session `takeHold`'s conditional UPDATE refused tiers that were **100% free** —
a total sales outage presenting as a healthy app.

`scripts/verify-constraints.mjs` now fails if any zoneless column reappears. Keep that check in
CI.

---

## 3. Observability — currently near zero

### 3.1 Sentry is wired but inert

`SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` are **unset**, so `Sentry.init` never runs and
`onRequestError` is a no-op. `sentry.server.config.ts`, `sentry.edge.config.ts` and
`instrumentation.ts` are all in place — this is one environment variable away from working.

Until it is set, every failure in this document is discovered by running SQL.

### 3.2 What has no alert today

Each writes `console.error` and nothing else. Once Sentry is on, these deserve alerts:

| Signal | Where | Means |
|---|---|---|
| `INVENTORY CORRUPTION absorbed by the reap` | `inventory.ts` | `tiersClamped > 0` — ledger already broken |
| `PAYMENT_UNFULFILLABLE` | `checkout.ts` | money captured, no tickets, refund queued |
| stuck refunds (>24h, still retryable) | `cron/drain-refunds` | money owed to a real person |
| `DELIVERY_PENDING` / `deliveryError` | `checkout.ts` | a buyer has no ticket email |

---

## 4. Security posture

### 4.1 Currently correct — keep it that way

- **`E2E_BYPASS_CLERK` is double-locked**: it requires `NODE_ENV !== "production"` *and* the
  flag, and even then only supplies a claimed user id whose `Admin` row must already exist.
  It must never appear in Vercel's production environment.
- **The scanner never holds `TICKET_SIGNING_SECRET`.** The server signs the manifest; the
  scanner does a lookup and a comparison. A stolen scanner phone can recognise tickets, not
  mint them.
- **Door PINs are scrypt hashes** (migration 0003). They cannot be recovered, only replaced —
  which is why the dashboard shows a PIN once, at the moment it is set.
- **`orgId` is never taken from a request.** Every scoped query carries an explicit
  `where: { orgId: session.orgId }`. Verify with
  `grep -rn "requireRole\|requireSession\|requireScannerAccess" src/app/api/`.

### 4.2 `NEXT_PUBLIC_APP_URL` is load-bearing for correctness, not just links

A real buyer was once emailed `http://localhost:3000/t/…` from a laptop-run retry, and every
signal said the send succeeded. Delivery now refuses to compose links against localhost. The
consequence to remember: **any script that sends email must be run with the production
origin explicitly set** —

```bash
NEXT_PUBLIC_APP_URL="https://eventsforge.intelliforge.tech" npx dotenv -e .env.local -- tsx …
```

### 4.3 Secret rotation is supported but never exercised

`TICKET_SIGNING_SECRET` accepts `"v2:new,v1:old"`; the first signs, all verify, and the QR
carries its key version. Rehearse a rotation **before** you need one — an untested rotation
path during an incident invalidates every issued QR.

### 4.4 Accepted risk: the manifest signature is not verified client-side

`EventManifestDto.signature` is stored but never checked by the scanner, so a tampered
IndexedDB cache is undetected offline. Bounded: the server re-verifies every check-in, so a
forged local manifest changes what is *displayed*, never what is *recorded*.

---

## 5. Data and privacy

- **Registration CSVs are PII** — names, emails, phone numbers. `/*.csv` is gitignored. Never
  paste rows into commits, issues or logs.
- **Test fixtures have polluted production before**: 33 of 34 organizations were once
  `checkout-test-…` throwaways, a dozen of them PUBLISHED and publicly listed. After any
  Playwright run against a shared database:
  `node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`
- **Delete the organization, never just the orders.** `Hold.orderId` is `ON DELETE SET NULL`,
  so an order-only cleanup leaves a `CONSUMED` orphan hold propping up `quantitySold` on a tier
  with no matching order — a permanently oversold event.
- **Confirm Neon backups / PITR retention** covers at least one full event cycle.

---

## 6. Before each event — the door checklist

1. **A real phone scans a real printed ticket.** Not an emulator. This caught the HMAC
   truncation bug that would have refused every genuine attendee.
2. **Rescan the same ticket** → amber naming *when* and *by whom*. If it goes green twice, the
   replay defence is gone.
3. **Airplane mode**: scan queues, reconnect, flushes, and **no duplicate check-in lands**.
4. **A refunded ticket reads red.**
5. **Camera denial** falls back to manual code entry — phones refuse permission more than you
   expect.
6. **The door PIN is known to the staff who will be there**, and works. It cannot be recovered
   if lost, only replaced.
7. **Capacity**: `quantityTotal - quantityHeld - quantitySold` covers everyone expected.
8. **No `PENDING` orders older than 30 minutes** (§1.1 query) and **no `PAID` orders with a
   null `deliveredAt`** (§1.2 query).

---

## 7. Fix order

If you do nothing else, do these three — they are the ones that cost money or hide failures:

1. **Set `SENTRY_DSN`** (§3.1). One variable; turns every other item from "found by SQL" into
   "found by alert".
2. **Provision Upstash** (§1.3). One variable pair; makes the limiter on the inventory-mutating
   endpoint real.
3. **Build `cron/reconcile-orders`** (§1.1), or remove it and the other two phantom crons from
   `vercel.json` so the schedule stops lying about a safety net that does not exist.
