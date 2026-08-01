# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Status: blueprint only.** [BLUEPRINT.md](BLUEPRINT.md) and
> [prisma/schema.prisma](prisma/schema.prisma) exist; the app does not yet. This file
> documents the conventions to build *into* the repo, so it will read as prescriptive until
> phase 0 lands.
>
> - **What to build and why** → [BLUEPRINT.md](BLUEPRINT.md)
> - **Who builds it, in what order, and what runs in parallel** → [BUILD-PLAN.md](BUILD-PLAN.md)
> - **Subagent roles and their hard constraints** → [.claude/agents/](.claude/agents/)
>
> Before dispatching parallel subagents, read BUILD-PLAN.md §0 and §1 — agents are
> partitioned by file ownership, and `prisma/` has exactly one writer.

## Commands

```bash
npm run dev              # Next.js dev server (Turbopack) on :3000
npm run build            # prisma generate && next build
npm run lint             # eslint (flat config)
npm run typecheck        # tsc --noEmit

npm test                 # vitest run
npx vitest run tests/unit/inventory.test.ts     # single unit test file
npx vitest run -t "test name"                   # single test by name

npm run test:e2e         # Playwright — boots its own dev server
npx playwright test tests/e2e/checkout.spec.ts  # single spec
npx playwright test -g "rejects duplicate scan" # single test by name

npm run db:migrate       # prisma migrate dev   (all db:* load .env.local via dotenv-cli)
npm run db:deploy        # prisma migrate deploy
npm run db:seed          # prisma/seed.ts
npm run db:studio
```

CI runs, in order: **lint → typecheck → unit → build → e2e**. Match that sequence locally
before pushing.

Env vars live in `.env.local` (not `.env`) — every `db:*` script and the Playwright config
read that file explicitly. See BLUEPRINT.md §7 for the full variable list.

`scripts/*.mjs` maintenance scripts are dry-run by default and require `--execute` to write;
run with `node --env-file=.env.local scripts/<name>.mjs`.

## Architecture

Single **Next.js 16 App Router monolith** — no separate backend service. All API logic lives
in Route Handlers under `src/app/api/`; business logic lives in `src/lib/` and must be
callable from a route, a cron job, or a script without change. DB is Neon Postgres via
Prisma. Deployed on Vercel.

A route handler does four things and nothing else: parse → authorize → delegate to
`src/lib/` → shape the response. If a handler contains a `prisma.$transaction`, the logic is
in the wrong file.

### Inventory — read this before touching TicketType

`TicketType.quantityTotal / quantityHeld / quantitySold` are mutated **only** through
`src/lib/inventory.ts`. Holds are taken with a single conditional UPDATE that Postgres
serializes on the row:

```sql
UPDATE "TicketType" SET "quantityHeld" = "quantityHeld" + $qty
WHERE id = $id AND "quantityTotal" - "quantitySold" - "quantityHeld" >= $qty
```

Zero rows affected means sold out. There is no lock, no retry loop, and no application-level
mutex — do not add one. A `CHECK` constraint backs this at the DB level, so a bug that tries
to oversell fails loudly instead of issuing a ticket for a seat that does not exist.

`cron/release-holds` runs every minute and is a **safety net, not the primary path** — a hold
is also released the moment its order is cancelled or fails.

### Payment — dual-path idempotency

Modelled on `intelliforge-bootcamp/src/lib/sprint-payment.ts`. Payment is confirmed by two
independent paths that must both stay idempotent:

- `POST /api/webhooks/razorpay` — HMAC-verified against `RAZORPAY_WEBHOOK_SECRET`, authoritative;
- `POST /api/checkout/confirm` — client fallback, verifies the `order|payment` signature or
  re-fetches the payment from Razorpay.

Both funnel into `markOrderPaid()` in `src/lib/checkout.ts`, which **short-circuits when
`status === "PAID"`**. Preserve that guard when editing — it is the only thing between a
duplicate webhook and a double-issued ticket batch. Every Razorpay event id is also
insert-first-process-second into `WebhookEvent` (unique index).

**Ticket minting is transactional with the status flip; delivery is best-effort.** An email
or WhatsApp failure is written to `Order.deliveryError` and retried via
`POST /api/admin/retry-delivery` — it must never roll back a paid order.

**The payment transaction is a lock window.** `consumeHold()` holds the `TicketType` row lock
until the caller commits, so everything inside that transaction blocks every concurrent buyer
on that tier — measured, not theorised: a 6s body stalled all of them for 6s. Call
`consumeHold()` last, mint with a single bulk `createMany`, and keep QR/PDF/email/HTTP
strictly outside. See BLUEPRINT §4.2 "The payment transaction is a lock window".

A ₹0 total skips Razorpay entirely and enters `markOrderPaid()` with `reason: 'FREE'`. Every
downstream path treats free and paid orders identically.

### Check-in

Check-in is another conditional update:

```sql
UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInBy" = $adminId
WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
```

Zero rows affected → already scanned, and the scanner must show *when* and *by whom*, not a
generic error. That distinction is the whole replay defence at the door.

QR payload is `{ticketId}.{HMAC-SHA256(ticketId, TICKET_SIGNING_SECRET)}` — signed, not
encrypted, and carries no PII. Rotating `TICKET_SIGNING_SECRET` invalidates every issued QR;
the payload carries a key-version prefix so a rotation can accept both.

The scanner PWA caches a signed manifest and queues check-ins in IndexedDB. Venue wifi is
reliably bad — a scanner that stops working at the door is a worse failure than a
double-entry.

### Multi-tenant isolation

Every tenant-scoped table has a `NOT NULL orgId` FK to `Organization` (`ON DELETE CASCADE`),
enforced at the Postgres level — orphan rows are structurally impossible. `orgId` is
assigned at write time from the session; **never trust a client-supplied org id**.

Reads are scoped by an explicit `where: { orgId: session.orgId }` on every query. There is
deliberately no Prisma middleware doing this invisibly — an invisible guard is one raw query
away from being bypassed silently, and an explicit clause is greppable.

### Auth boundaries

`src/middleware.ts` is the single choke point. Public: `/`, `/[city]`, `/e/*`, `/t/*`,
`/o/*`, `/api/webhooks/*`, `/api/checkout/*`. Clerk-required: `/dashboard/*`, `/scan/*`, and
the org-scoped API routes.

**Authentication is in middleware; authorization is in `requireRole()`** (`src/lib/auth.ts`).
Clerk 7 deprecates `createRouteMatcher` because path patterns can diverge from Next's real
routing, and an uncovered route would then be silently unguarded — see BLUEPRINT §3.2
"Amended 2026-08-01" for the reasoning.

Every protected handler starts with `const session = await requireRole(req, "OWNER")`.
`SCANNER` admins reach only `/scan/*` and `POST /api/tickets/*/checkin`; only `OWNER` may
touch `/api/refunds/*`, `/api/org`, `/dashboard/billing`, and admin invites.

`grep -rn "requireRole" src/app/api/` enumerates every guarded route — a handler without one
is visibly missing its guard. **When adding a new admin-only mutation, `requireRole()` is the
first statement in the handler.**

Webhook and cron routes are public in middleware and verify themselves: cron checks
`Authorization: Bearer ${CRON_SECRET}`, Razorpay checks its HMAC.

Attendees have **no accounts**. A ticket is a bearer token at `/t/[token]` — 32 random bytes,
unguessable, revocable by regeneration. Do not add attendee auth without revisiting
BLUEPRINT.md §2.

### Registration forms

`RegistrationField` rows are **archived, never deleted** (`archivedAt`) — hard-deleting a
field orphans answers already collected. The field schema is snapshotted onto
`Order.formSnapshot` at checkout, and exports render from the snapshot, not the live field
list. Validation Zod schemas are generated from the field list by
`src/lib/registration-forms.ts`; client and server call the same function so they cannot
disagree.

### Notifications

All outbound attendee communication goes through the single orchestrator
`notify(recipient, type, data)` in `src/lib/notifications.ts`, which fans out to email
(AgentMail) and WhatsApp (hub), respects opt-in, and writes a `NotificationLog` row.
**Never call the AgentMail or WhatsApp client directly from a route or cron job.**

The app holds no Meta secrets — it is tenant `events` of the central WhatsApp hub on Fly,
reached through `src/lib/whatsapp-hub.ts`. The hub requires opt-in before it will send.

### Fees

Fee components are stored per order in paise and snapshotted from `Organization` at order
time (`platformFeeBpsSnapshot`, `feeBearerSnapshot`). **Never recompute a historical fee from
current org settings** — that is how organizers end up disputing numbers you cannot
reproduce.

## Conventions

- Money: stored in paise (`Int`), displayed as `₹` with `en-IN` locale. Never floats.
- Dates: DD/MM/YYYY display, ISO in DB, timezone Asia/Kolkata (IST). Event times stored UTC
  with an explicit `timezone` column.
- Phone: normalized to E.164 (`+91XXXXXXXXXX`).
- Migrations: `prisma migrate deploy` in production, never `db push`.
- Rate limiting: `rateLimitAsync()` from `src/lib/rate-limit.ts` on every public POST.
  `/api/checkout/hold` is the DoS-shaped endpoint — it mutates inventory before any payment.
- API responses use the `ApiResponse<T>` discriminated union from `src/lib/api-response.ts`.
- External clients expose `isXConfigured()` and return null config rather than throwing at
  import time, so the app boots with the integration unset. Check the guard before calling.
- Marketing copy, city list, category labels, and pricing text live as exported constants in
  `src/lib/constants.ts`, not inlined in components.
- Tests that need a real dependency are **skipped, not failed**, when it is absent.
- After running Playwright against a shared DB, purge test rows:
  `node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`.

## Related repos

Patterns here are lifted from sibling IntelliForge projects — see BLUEPRINT.md appendix for
the file-by-file list. `hrms-intelliforge` is Next 14 / React 18 / Prisma 5, a generation
behind; copy its *logic* (rate-limit, notifications, PDF), not its stack choices.
