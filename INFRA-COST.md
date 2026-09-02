# INFRA-COST.md

What this platform costs to run, per day, per month and per year. Vercel, Neon, Upstash, Fly.

Written 2026-09-02. Ordered by certainty, not by size — what was read from an API, then what
was inferred, then what is modelled — because the largest number on this page is also the least
certain, and a reader budgeting against it needs to know which is which.

> **No invoice was consulted.** Vercel's plan and the deployed cron schedule were read
> directly; everything else is inference from the codebase and its recorded operational
> history. Vendor list prices are as understood in mid-2026 and all four vendors revise them
> regularly. Two figures are worth checking before anyone budgets against this file: the **Neon
> plan** and its **compute-hour allowance**, both in the Neon console.

INR figures use **₹88 to the dollar**. A five-rupee move is ~6% on every rupee figure here.

---

## 1. What is actually being paid

**$20.00/month. One line item.**

| | USD | INR |
|---|---|---|
| Per day | $0.66 | ₹58 |
| Per month | $20.00 | ₹1,760 |
| Per year | $240 | ₹21,120 |

| Vendor | Plan / state | $/mo |
|---|---|---|
| **Vercel** | Pro, 1 seat | 20.00 |
| **Neon** | Free — *inferred*, see §2 | 0.00 |
| **Upstash** | Not provisioned | 0.00 |
| **Fly.io** | Shared hub, unconfigured | 0.00 |
| **Vercel Blob** | Inside the Pro allowance | ~0.00 |

The Vercel plan is **confirmed**, not assumed — the team reads `"plan": "pro"` from the API.
Pro is not optional here: sub-daily cron requires it, and both entries in `vercel.json` are
hourly. Dropping to Hobby would silently reduce `reconcile-orders` to once a day, which
CLAUDE.md's own section calls "the dangerous one" — it is the only thing in the system that
recovers a lost webhook or an unsent ticket email.

**Two of the zeroes are switched-off features, not savings**, and both are recorded as gaps
elsewhere:

- **Upstash** has no credentials anywhere, so `rateLimitAsync()` falls back to the in-process
  `Map` in `src/lib/rate-limit.ts` (PRODUCTION-HARDENING §1.3). On Vercel that limiter resets on
  every cold start and does not coordinate across instances, so the real limit is *N instances ×
  the configured limit* — on the endpoint that mutates inventory before any payment.
- **Fly** costs nothing because no WhatsApp message has ever been sent. The hub is a central
  IntelliForge service and this product is tenant `events`; with no `WHATSAPP_HUB_*` variable
  set, `deliverWhatsApp()` returns `NOT_CONFIGURED` on every call.

Switching both on is cheap — together they are unlikely to exceed **$10/month** at any volume
this product will see in the next year. Neither is a budgeting decision; both are configuration
decisions with a small bill attached.

---

## 2. The cliff is compute-hours, not dollars

**This is the section that matters.** The Free Neon plan meters *compute time*, and this
product has already exceeded it once — 2026-08-20, mid-afternoon, taking every page down.
CLAUDE.md records the outage; this records its arithmetic.

Neon suspends a compute after roughly five minutes idle. So the monthly figure is not really a
function of traffic — it is a function of **how often something wakes the database**. That is
why the two crons are deliberately on the same tick, and this is the number that justifies it:

| Configuration | Compute-hours/mo | Against ~192 |
|---|---|---|
| **Today** — 2 crons, both `0 * * * *` | ~67 | 35% |
| Staggered onto 3 periods (1, 10, 15 min) | ~150 | 78% |
| **August 2026** — `release-holds` at `* * * * *` | ~730 | **380%** |

Aligned wake windows leave a genuine idle gap to suspend in; staggered ones interleave into
continuous uptime. The third row is what "the compute never idled" costs when written as a
number, and it is why `vercel.json` says what it says.

**The budgeting consequence: every cron added on a different period roughly doubles the
floor.** Not the marginal cost — the floor, the part paid whether or not anybody visits.

**Paying Neon is the best value on this page.** ~$19/month converts a proven availability
failure into a predictable line item. It is the only spend here that buys away a failure mode
that has actually happened, and the current 35% headroom is consumed by scheduling decisions
rather than by customers — which means it does not scale down when the product is quiet.

---

## 3. What growth costs

Three usage tiers. **Modest** is ~2 events and ~400 orders a month; **Growth** is ~10 events
and ~3,000 orders, arriving in bursts around on-sale moments rather than steadily.

| Line | Today | Modest | Growth |
|---|---|---|---|
| Vercel Pro (seat + overage) | 20 | 20 | 30 |
| Neon (Free → Launch) | 0 | 19 | 29 |
| Upstash | 0 | 0 | 5 |
| Fly.io (share of the hub) | 0 | 0 | 3 |
| Vercel Blob | 0 | 1 | 4 |
| **Per month** | **$20** | **$40** | **$71** |
| **Per day** | $0.66 | $1.31 | $2.33 |
| **Per year** | **$240** | **$480** | **$852** |
| **Per year (INR)** | ₹21,120 | ₹42,240 | ₹74,976 |

**Treat the Growth column as a floor.** The realistic range at that tier is **$70–120/month**,
and the variance is almost entirely Neon: if traffic keeps the compute warm through the working
day rather than in hourly bursts, Launch's included hours go quickly and Scale at ~$69 becomes
the honest number.

The largest single step change available is not traffic. It is **a second Vercel seat, at
$20/month** — a 100% increase on today's bill for one collaborator.

---

## 4. Cost per order, against the fee that pays for it

GO-TO-MARKET §6 asserts that "marginal cost per order is near zero". That is true against the
ticket price and **misleading against the take rate**, which is the number that actually funds
the company.

At 3,000 orders/month and $71:

| | |
|---|---|
| Infrastructure per order | ₹2.08 |
| Platform fee, ₹699 ticket (3% + ₹3) | ₹24.00 |
| **Infrastructure as share of fee** | **8.7%** |
| Break-even | ~89 orders/month |

Before Razorpay's own cut, GST, or any support cost. Roughly three small events a month covers
the entire stack.

The shape is healthy — but 8.7% is a real fraction, not a rounding error, and one proposal
would move it. **The ₹50 fee cap in GO-TO-MARKET §6.2 bites exactly where infrastructure cost
is identical but the fee is a fraction of the percentage.** A ₹5,000 workshop ticket costs the
same ₹2.08 to serve whether the fee is ₹153 or ₹50. That does not argue against the cap — it
wins high-value events outright, which is the point — but the unit economics of a capped
high-value event are materially different from an uncapped ₹699 one, and nothing models that
yet.

---

## 5. Deliberately not counted

Real costs, but not infrastructure. Mixing them in hides the number this file exists to give.

| | |
|---|---|
| **Razorpay** | ~2% + GST per transaction, recorded per order in `gatewayFeePaise`. Cost of goods sold; scales with revenue, not with servers. |
| **Clerk** | Free below 10,000 MAU. Only organizers have accounts — attendees are bearer tokens — so this stays free for a long time. |
| **AgentMail** | Shared with `intelliforge-bootcamp` on one account. A lapse in either kills ticket email in **both**; that coupling is worth pricing even though the line is ₹0. |
| **Domain** | A subdomain of an existing domain. No incremental cost. |
| **Sentry** | Wired but inert — no DSN set (PRODUCTION-HARDENING §3.1). The free tier covers this volume, so switching it on adds observability at no cost. |
| **GitHub Actions** | Billing-blocked since 2026-08-06. Currently $0 and delivering nothing. Restoring it is a cost *increase* that buys back a working test gate. |

---

## 6. Assumptions

Each would move the numbers if wrong.

- **Vendor pricing** — list prices as understood in mid-2026. None came from an invoice.
- **Neon plan** — inferred as Free, because exceeding the quota *suspended* production rather
  than billing overage. Paid tiers bill; free tiers cut you off. Confirm in the console.
- **Compute-hour allowance** — ~192/month is assumed. Every percentage in §2 depends on it.
- **Exchange rate** — ₹88/$.
- **Seats** — one Vercel seat.
- **Idle timeout** — Neon scale-to-zero at ~5 minutes. Raising it multiplies §2's floor directly.
- **Traffic shape** — bursty around on-sale moments, not steady. Steady traffic is *worse* for
  Neon, because it defeats scale-to-zero.

---

## 7. If you change one thing

**Pay for Neon.** ~$19/month, and it is the only item here that removes a failure that has
already happened in production. Everything else on this page is either already free, already
correct, or too small to argue about.
