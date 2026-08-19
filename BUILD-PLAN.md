# EventsForge — Subagent Build Plan

> **Status, 2026-08-04.** This is the *original design intent*, kept for the reasoning behind
> each decision. It is not a description of what is currently built, and several things here
> were amended during construction — the scanner PIN is now scrypt-hashed rather than stored,
> the platform fee is zero for the launch month, and delivery resolves its handler by import
> rather than registration.
>
> **Amended again, 2026-08-05.** Phases 7 (check-in) and 9 (refunds) are complete, but were
> built in the opposite order to the one below and as their own plan —
> [PLAN-REFUNDS-SCANNER.md](PLAN-REFUNDS-SCANNER.md). Refunds went first because
> `escalateUnfulfillablePayment()` was already queueing `PENDING` refunds with nothing to drain
> them, and because the scanner's "a refunded ticket is rejected" gate is not end-to-end
> testable without them.
>
> Rule 4 ("use worktree isolation when parallel agents write") needs a caveat: in this session
> every worktree branched from `master` regardless of the checked-out branch, so agents
> silently started without the previous wave's work. **Verify the base commit as the first
> step of every dispatch** — three agents self-corrected, one did not and had to be caught
> mid-flight.
>
> **For what actually exists right now, read [CLAUDE.md](CLAUDE.md) "What exists".** Where the
> two disagree, CLAUDE.md is correct and this file is history. For what still needs doing
> before this carries real money at scale, read
> [PRODUCTION-HARDENING.md](PRODUCTION-HARDENING.md).


How to build the MVP in [BLUEPRINT.md](BLUEPRINT.md) using Claude Code subagents.

This is an execution plan, not a second blueprint. It answers three questions per phase:
**who builds it, what runs in parallel, and what must be true before the next phase starts.**

---

## 0. The rules that make this work

Subagents fail in predictable ways. Four rules prevent almost all of it.

### Rule 1 — Partition by file ownership, not by task

Two agents editing the same file is the single most common way parallel work goes wrong:
last-write-wins silently destroys the other agent's work, and neither reports a failure.

Every parallel dispatch in this plan assigns each agent a **disjoint set of paths**. If two
tasks need the same file, they are not parallel — they are sequential, or they are one agent.

The ownership matrix is section 1. Consult it before inventing a dispatch of your own.

### Rule 2 — One writer for `prisma/`

`prisma/schema.prisma` and `prisma/migrations/` have exactly one owner: `ef-schema`.
Concurrent migration generation produces conflicting migration folders with interleaved
timestamps, and the resulting history cannot be replayed against a fresh database.

Every phase that needs schema changes starts with a **serial** `ef-schema` call that
completes before anything else dispatches.

### Rule 3 — Never parallelize the load-bearing logic

Phases 3 (inventory) and 5 (checkout) are the two places where a subtle bug means overselling
tickets or double-charging a buyer. They run **single-agent, serial, with an adversarial
review gate**. Splitting `inventory.ts` across two agents to save half a day is a bad trade
against the cost of a concurrency bug found in production on sale day.

Parallelism buys wall-clock time on CRUD and UI. It buys nothing on the ten files that
actually matter.

### Rule 4 — Use worktree isolation when parallel agents write

Pass `isolation: "worktree"` for any parallel dispatch where more than one agent writes
files. Each agent gets its own git worktree; you merge deliberately instead of discovering a
clobber later. Cost is ~200–500ms plus disk per agent — worth it every time.

Read-only fan-out (review, audit, exploration) does **not** need worktrees.

**Execution note (2026-08-01):** worktree isolation was unavailable in the session that built
phases 0–1 — the repo was created with `git init` *after* the session started, and the harness
had already cached "not a git repository". Phase 1 therefore ran `ef-api` and `ef-ui`
**sequentially** rather than in parallel. That turned out to be the better ordering anyway:
`ef-ui` builds directly against `ef-api`'s real `src/lib/auth.ts` signature instead of coding
against a guessed one. When worktrees are available, prefer them; when they are not,
**sequential is the correct fallback — never parallel-without-isolation.** Two agents running
`next build` in one directory also fight over `.next/` and `tsconfig.tsbuildinfo`, so the
conflict is not limited to source files.

### An anti-pattern to avoid

`hrms-intelliforge` ships fourteen skill files, and its own CLAUDE.md admits that ten of them
"are generic templates written for a different project" whose code samples describe a
FastAPI/Docker/LiveKit service that does not exist in the repo. Generic agent definitions are
worse than none — they confidently mislead.

Every agent defined in section 2 is specific to this codebase, and any that stops being
accurate should be deleted rather than left to rot.

---

## 1. File ownership matrix

| Agent | Owns (writes) | Reads |
| --- | --- | --- |
| `ef-schema` | `prisma/**` | everything |
| `ef-core` | `src/lib/inventory.ts`, `src/lib/checkout.ts`, `src/lib/orders.ts`, `src/lib/promo.ts` | schema, blueprint |
| `ef-api` | `src/app/api/**` (except webhooks), `src/lib/api-response.ts`, `src/lib/validations.ts` | `src/lib/**` |
| `ef-integrations` | `src/lib/notifications.ts`, `agentmail.ts`, `whatsapp-hub.ts`, `whatsapp-share.ts`, `whatsapp-forward.ts`, `razorpay.ts`, `blob.ts`, `src/app/api/webhooks/**` | schema |
| `ef-tickets` | `src/lib/tickets.ts`, `qr.ts`, `pdf.tsx`, `src/app/api/tickets/**` | schema, `checkout.ts` |
| `ef-ui` | `src/app/(public)/**`, `src/app/dashboard/**`, `src/components/**` | `src/lib/**` types |
| `ef-scanner` | `src/app/scan/**`, `src/components/scanner/**`, `public/sw.js` | `src/lib/qr.ts` |
| `ef-forms` | `src/lib/registration-forms.ts`, `src/components/forms/**` | schema |
| `ef-test` | `tests/**`, `vitest.config.ts`, `playwright.config.ts` | everything |
| `ef-review` | nothing — read-only | everything |

One exception to `ef-integrations`' usual posture, added 2026-08-19: **`whatsapp-share.ts` must
stay importable from a client component.** Every other file that agent owns is server-only — it
holds keys, calls out over HTTP, or touches Prisma — but this one is a pure `wa.me` URL builder and
`src/components/whatsapp-share-link.tsx` imports it directly. So no `process.env`, no `server-only`,
no Prisma and no hub client may appear in it. `whatsapp-forward.ts` is server-side but likewise
prisma-free, so it can be unit tested without a database; its route does the query and hands rows
over.

`src/lib/constants.ts` and `src/lib/prisma.ts` are **shared**. They are written once in phase
0 and touched thereafter only by the phase-owning agent, serially. If a parallel dispatch
needs a new constant, the dispatching turn adds it before fanning out.

---

## 2. Agent definitions

Create these in `.claude/agents/`. Definitions are in [.claude/agents/](.claude/agents/) —
each is short on purpose. An agent definition is a role and a set of hard constraints, not a
tutorial.

| File | Model | Effort | Why |
| --- | --- | --- | --- |
| `ef-schema.md` | opus | high | Migrations are irreversible in production |
| `ef-core.md` | opus | max | Inventory and payment idempotency — the two things that must not be wrong |
| `ef-api.md` | sonnet | medium | Route handlers are thin and formulaic by design |
| `ef-integrations.md` | sonnet | medium | Mostly porting proven code from sibling repos |
| `ef-tickets.md` | opus | high | QR signing and single-use check-in are security-relevant |
| `ef-ui.md` | sonnet | medium | Volume work; correctness bar is lower |
| `ef-scanner.md` | opus | high | Offline queue + replay defence, hard to test manually |
| `ef-forms.md` | sonnet | high | Dynamic Zod generation is subtle |
| `ef-test.md` | opus | high | Concurrency tests are the deliverable, not coverage percentage |
| `ef-review.md` | opus | max | Adversarial; runs at every gate |

Model choice is a starting point, not doctrine — raise it when a phase turns out harder than
expected.

---

## 3. The handoff contract

Every agent returns the same shape. Without this, you get prose essays and cannot tell
whether a phase actually completed.

```
FILES:      paths created or modified
EXPORTS:    public functions/types other agents will import, with signatures
ASSUMPTIONS: what it assumed that the next agent must honour
DEFERRED:   what it did not do and why
VERIFY:     exact command(s) run, and their real output
BLOCKED:    anything it could not finish
```

Two rules about `VERIFY`:

- The command must have actually been run and the output pasted. "Should pass" is not a
  verification, and an agent that reports success without running anything is the most
  expensive failure mode in this plan.
- If it failed, the agent says so in `BLOCKED` and does not report the phase complete.

---

## 4. Phases

Legend: **S** = serial (one agent, nothing else running), **P** = parallel fan-out.

---

### Phase 0 — Foundation · S · ~2 days

One agent, no parallelism. Scaffolding decisions cascade into every later file, and two
agents scaffolding concurrently produce two incompatible skeletons.

```
Agent(ef-schema) run_in_background: false
  Scaffold Next.js 16 App Router + TypeScript + Tailwind v4 (create-next-app --yes).
  Wire Prisma 6 against the existing prisma/schema.prisma, generate the initial migration,
  add the CHECK constraint on TicketType counters as a raw-SQL migration.
  Add: src/lib/prisma.ts, api-response.ts, rate-limit.ts, constants.ts (city + category lists),
  Clerk middleware skeleton, Sentry, eslint flat config, vitest + playwright configs,
  .github/workflows/ci.yml running lint → typecheck → unit → build → e2e.
  Port rate-limit.ts verbatim from hrms-intelliforge.
```

**Gate:** `npm run lint && npm run typecheck && npm run build` all pass on a clean clone.
`npx prisma migrate deploy` applies to an empty database. The CHECK constraint rejects a
manual oversell — prove it with a raw `INSERT`/`UPDATE` that violates it.

Also confirm during this phase: **Vercel plan supports sub-daily crons**. If it is Hobby,
`release-holds` will not fire and phase 3's design needs a fallback (release-on-read).

---

### Phase 1 — Organizer core · S then P · ~3 days

```
S:  Agent(ef-schema)   — migrations for Organization, Admin, AdminInvite, Event, TicketType
                         (already in schema.prisma; generate + apply)

P:  Agent(ef-api)      — /api/org, /api/events, /api/events/[id], /api/events/[id]/tiers
                         Clerk session → orgId resolution, role guards in middleware
    Agent(ef-ui)       — /dashboard shell + nav, event list, event editor, tier editor
    isolation: worktree
```

`ef-api` and `ef-ui` touch disjoint trees. The one shared surface is response types — `ef-api`
owns `src/lib/api-response.ts` and `ef-ui` imports it, so `ef-api`'s `EXPORTS` block is the
contract. Dispatch `ef-api` a few minutes ahead if you want its types settled first.

**Gate:** create an org, create an event with two tiers, publish it. Role guard verified:
a `SCANNER` admin gets 403 on `POST /api/events`, and the guard lives in middleware, not in
the handler.

---

### Phase 2 — Public event page · P · ~2 days

```
P:  Agent(ef-ui)       — /e/[slug] page, tier picker, availability display, JSON-LD, metadata
    Agent(ef-test)     — Playwright: published event renders, draft event 404s
    isolation: worktree
```

**Gate:** an unauthenticated request renders a published event; a draft returns 404. `Event`
JSON-LD validates in Google's Rich Results test.

---

### Phase 3 — Inventory · S · ~3 days · **no parallelism**

The highest-risk phase in the build. One agent, maximum effort, adversarial review before it
is allowed to close.

```
S:  Agent(ef-core)     — src/lib/inventory.ts: conditional-update holds, release, consume
                         Hold + HoldItem lifecycle
                         /api/cron/release-holds
                         NOTHING else may write the three counters

S:  Agent(ef-test)     — concurrency tests against a REAL Postgres, real Promise.all writes:
                           • 50 concurrent holds on a 10-seat tier → exactly 10 succeed
                           • expiry restores availability exactly once (run the cron twice)
                           • consume is idempotent
                         Mocked inventory tests prove nothing. Reject them.

S:  Agent(ef-review)   — adversarial: try to construct an oversell. Read inventory.ts and
                         name a concrete interleaving that breaks it, or state that none exists.
```

**Gate — all four must hold:**
1. Concurrency test passes against real Postgres, run 10× consecutively without flaking.
2. The CHECK constraint is live and has been observed rejecting a bad write.
3. `grep -rn "quantityHeld\|quantitySold" src/` shows writes only in `inventory.ts`.
4. `ef-review` found no viable oversell interleaving.

Do not proceed on three of four.

---

### Phase 4 — Registration forms · S then P · ~3 days

Deliberately before checkout: answers are collected *during* checkout, so building the form
engine afterwards means reopening the highest-risk flow.

```
S:  Agent(ef-schema)   — RegistrationField, RegistrationAnswer migrations

P:  Agent(ef-forms)    — src/lib/registration-forms.ts: field list → Zod schema generation,
                         snapshot/restore, answer validation. One function used by both
                         client and server so they cannot disagree.
    Agent(ef-ui)       — /dashboard/events/[id]/form builder (add/reorder/archive)
    Agent(ef-api)      — /api/events/[id]/fields — archive, never delete
    isolation: worktree
```

**Gate:** archive a field mid-sale, then export the CSV — previously collected answers still
render, from `Order.formSnapshot` rather than the live field list. Required-field validation
fails identically on client and server for the same payload.

---

### Phase 5 — Checkout · S · ~5 days · **no parallelism on the money path**

```
S:  Agent(ef-core)     — src/lib/checkout.ts
                         markOrderPaid() with the status==='PAID' short-circuit
                         fee arithmetic + snapshotting, free-order path (reason:'FREE')
                         hold → sold conversion inside the same transaction as the status flip

S:  Agent(ef-integrations) — /api/webhooks/razorpay (HMAC), WebhookEvent insert-first,
                             /api/checkout/confirm client fallback,
                             /api/cron/reconcile-orders

P:  Agent(ef-ui)       — checkout flow UI, Razorpay client, /checkout/success
    Agent(ef-test)     — idempotency tests:
                           • markOrderPaid twice → one ticket batch
                           • webhook + client fallback racing → one batch
                           • duplicate webhook event id → second is a no-op
                           • ₹0 order never touches Razorpay
                           • fee arithmetic reproducible after org settings change
    isolation: worktree

S:  Agent(ef-review)   — adversarial: name an interleaving that double-issues or double-charges
```

**Gate:** all idempotency tests green; a replayed webhook payload is provably a no-op; a paid
order whose email fails still has valid tickets reachable at `/t/[token]`; changing the org's
fee settings does not alter any historical order's stored fees.

---

### Phase 6 — Tickets · S then P · ~3 days

```
S:  Agent(ef-tickets)  — src/lib/qr.ts (HMAC payload + keyVersion prefix), tickets.ts minting
                         Minting must be transactional with the order status flip.

P:  Agent(ef-tickets)  — /t/[token] page, PDF via @react-pdf/renderer, add-to-calendar
    Agent(ef-integrations) — notify() orchestrator, AgentMail + WhatsApp hub fan-out,
                             NotificationLog, /api/admin/retry-delivery
    isolation: worktree
```

**Gate:** a tampered QR fails verification; a ticket for event A is rejected by event B's
verifier; `grep -rn "agentmail\|whatsapp-hub" src/app/` returns nothing outside
`notifications.ts` — no route or cron calls a transport directly.

---

### Phase 7 — Check-in · P · ~3 days

```
P:  Agent(ef-api)      — POST /api/tickets/[id]/checkin (conditional update, 409 with prior
                         scan time and scanner identity), GET /api/events/[id]/manifest
    Agent(ef-scanner)  — /scan/[eventId] PWA: camera, local HMAC verify, IndexedDB queue,
                         flush on reconnect, PIN auth path for venue staff
    isolation: worktree
```

**Gate:** scan a valid ticket → green. Scan it again → amber showing *when* and *by whom*, not
a generic error. Airplane-mode scan queues locally, then flushes on reconnect with no
duplicate check-ins. A refunded ticket is rejected.

---

### Phase 8 — Discovery · P · ~2 days

Pure growth work, and the first thing to cut if the schedule compresses — a marketplace with
no supply is worth nothing.

```
P:  Agent(ef-ui)       — /[city], /[city]/[category], generateStaticParams, ISR, metadata
    Agent(ef-api)      — sitemap.xml generation, robots.txt
    isolation: worktree
```

**Gate:** city and category pages render server-side and appear in the sitemap; Lighthouse SEO
≥ 95 on `/e/[slug]`.

---

### Phase 9 — Operations · P · ~3 days

The most parallelizable phase — four independent CRUD surfaces, disjoint files.

```
P:  Agent(ef-core)     — refunds (inventory restore + ticket voiding), promo redemption cap
                         under concurrency (conditional update, same pattern as holds)
    Agent(ef-api)      — /api/refunds, /api/promo, attendee list + CSV export
    Agent(ef-ui)       — /dashboard/billing (fee breakdown, net payable, settlement history),
                         refund and promo UI
    Agent(ef-integrations) — cron/event-reminder, cron/post-event, organizer daily sales digest
    isolation: worktree
```

**Gate:** a refund restores `quantitySold` and the refunded ticket fails check-in. A promo code
with `maxRedemptions: 5` survives 50 concurrent redemption attempts with exactly 5 applied.
CSV export includes archived-field answers.

---

### Phase 10 — Hardening · P fan-out · ~3 days

The one phase where wide parallel fan-out is the right shape: independent reviewers with
different lenses find more than one reviewer iterating.

```
P:  Agent(ef-review)   — lens: concurrency & data integrity
    Agent(ef-review)   — lens: auth, tenant isolation, IDOR (can org A read org B's orders?)
    Agent(ef-review)   — lens: money — fee arithmetic, refund math, ledger reconciliation
    Agent(ef-review)   — lens: input validation, file uploads, rate limits
    Agent(ef-test)     — full E2E: purchase → email → /t/[token] → scan → duplicate rejected
    read-only, no worktree needed
```

Then: dedupe findings, verify each one adversarially before fixing (a plausible-sounding
finding that isn't real costs more than it saves), and fix in severity order.

Also in this phase: load-test `/api/checkout/hold` — 200 concurrent holds on a 100-seat tier
must yield exactly 100 successes. This is the last chance to catch an oversell before real
money is involved.

**Gate:** BLUEPRINT.md §9 launch checklist, every box ticked.

---

### Phase 11 — Help centre · mostly S · ~2 days

Net-new scope, added after phase 10: a public `/help` with three audience tracks (organizers,
attendees, door staff), 23 articles authored in MDX, and typed "Learn more" links wired from the
product surfaces into them.

The shape is a **serial spine, then a wide fan-out**. Everything up to the registry is serial
because it touches the repo's three highest-contention files; after it, article writing is
23 disjoint prose files that cannot break a build.

```
S:  ef-core          — package.json, next.config.ts, src/mdx-components.tsx
                       (withMDX applied ONCE to a const both Sentry branches use)
S:  ef-ui            — src/app/globals.css only: the .prose-forge block, @layer utilities
S:  ef-ui            — src/lib/help/{registry,links}.ts, 23 stub .mdx, bodies.ts, the six route
                       files, the help components, site-chrome.tsx  ← the fan-out gate
P:  ef-ui            — components/help/mdx/**, src/lib/help/verdicts.ts
    6 writers        — disjoint .mdx files only
    3 streams        — the deep-link pass: dashboard / public / scan (disjoint file sets)
    ef-ui            — src/app/{sitemap,robots}.ts, jsonld.ts additions
    ef-test          — tests/unit/help-registry.test.ts, tests/e2e/help.spec.ts
S:  docs             — DESIGN.md §10, BLUEPRINT §7, CLAUDE.md, ef-ui.md, this file
```

Shared-ownership files, each touched by exactly one step: `package.json` and `next.config.ts`
(step 1), `src/app/globals.css` (step 2), `site-chrome.tsx` (step 3), `nav.tsx` (the deep-link
pass). **`src/lib/constants.ts` is not touched at all** — help metadata lives in
`src/lib/help/registry.ts` specifically to avoid §1's contention point.

**Gate:** `npm run build` twice — once with `SENTRY_DSN` unset and once with it set. MDX
resolution must not depend on which Sentry branch runs, and Next 16 builds with Turbopack by
default so there is no webpack fallback to lean on.

---

## 5. Dispatch reference

Serial, when you need the result before continuing:

```
Agent(subagent_type: "ef-core", run_in_background: false,
      prompt: "<task> ... Return the handoff contract from BUILD-PLAN.md §3.")
```

Parallel — all calls in **one message**, or they will not actually run concurrently:

```
Agent(subagent_type: "ef-api",  isolation: "worktree", prompt: "...")
Agent(subagent_type: "ef-ui",   isolation: "worktree", prompt: "...")
Agent(subagent_type: "ef-test", isolation: "worktree", prompt: "...")
```

Every prompt should carry: the phase, the exact paths the agent owns, the paths it must not
touch, the gate it is being measured against, and a pointer to BLUEPRINT.md for reasoning.
Agents that are told only *what* to build reinvent decisions the blueprint already made.

Continue a finished agent with `SendMessage` rather than spawning a fresh one — a new `Agent`
call starts with no memory of what it just built.

---

## 6. Where this plan expects trouble

| Risk | Signal | Response |
| --- | --- | --- |
| Agent reports success without running anything | `VERIFY` block has no pasted output | Reject the handoff; re-dispatch demanding real command output |
| Parallel agents clobber a shared file | A change silently disappears | Worktree isolation on every writing fan-out; check the ownership matrix before dispatching |
| Two migration folders with interleaved timestamps | `migrate deploy` fails on a fresh DB | Only `ef-schema` writes `prisma/`, always serial |
| Concurrency tests written against mocks | Tests pass instantly and never flake | Reject; they must hit real Postgres with real `Promise.all` |
| Agent invents an architecture the blueprint already decided | Handoff describes an approach not in BLUEPRINT.md | Point the prompt at the specific blueprint section next time |
| Review agents produce plausible non-findings | Findings that cannot be reproduced | Verify adversarially before fixing anything |
| Agent definitions drift out of date | An agent's constraints reference files that moved | Delete stale agents rather than leaving them — see the HRMS anti-pattern in §0 |

The estimate assumes an operator reviewing every gate. Subagents compress the typing, not the
judgement — phases 3, 5, and 10 need a human reading the diff regardless of how confident the
handoff sounds.
