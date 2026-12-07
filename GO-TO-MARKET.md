# GO-TO-MARKET.md

Competitive position and the plan to get the first hundred events through the door.

Written 2026-08-07 against what is actually built (CLAUDE.md "What exists") and what is
actually broken (PRODUCTION-HARDENING.md), not against BLUEPRINT.md's design intent. Where
this document and BLUEPRINT.md §1.1 disagree about strategy, this one is later and deliberate
— §1.1 was a feature read of one competitor, not a market plan.

**Revised 2026-08-09.** The first real event has now run, and §1a records what it showed. The
finding that matters is stated first rather than buried: the door was attempted on the scanner
and **it did not work** — two manual check-in attempts, both refused, no attendee admitted
through the product. We also cannot tell from the server whether scans are stranded unsynced on
the volunteer's phone, which is the more expensive half of the problem.

---

## 1. The honest starting position

Three facts shape everything below, and pretending otherwise produces a plan that fails in
month two rather than week two.

**We have supply-side software and no demand side.** The money path works end to end and a
real phone has scanned a real printed ticket. But `/[city]` and `/[city]/[category]` do not
exist, no attendee has ever browsed to an event here, and no attendee ever will until there
are events worth browsing. We cannot sell reach. We can only sell the tool.

**We cannot yet accept an organizer we do not personally know.** Money settles into the
platform's own Razorpay account and is disbursed by manual bank transfer (BLUEPRINT §4.6).
`cron/reconcile-orders` does not exist, so a dropped webhook plus a closed tab captures money
and mints nothing, forever (PRODUCTION-HARDENING §1.1). Nothing retries a failed delivery.
Rate limiting is decorative. Sentry is inert, so every one of those failures is discovered by
running SQL against production.

That is a perfectly workable position for ten hand-held events. It is a catastrophic one for
a self-serve signup button. The plan below is built around that constraint rather than
around wishing it away.

~~**Any organizer can currently zero their own platform fee** through `PUT /api/org`.~~ **Closed
2026-12-06, live 2026-12-07.** The rate is now operator-only: a platform rate in `PlatformSetting`
plus an optional per-org override, both written through `POST /api/admin/fees` behind
`ADMIN_SECRET`. `PUT /api/org` refuses either fee field with 403 `FEE_OPERATOR_ONLY`. Three
orgs kept the overrides they had set themselves; one of them is 0/0 (CLAUDE.md, "Production
rollout").

---

## 1a. What the first real event actually showed

**Added 2026-08-09, and corrected the same day.** The Outskill Hyderabad alumni meetup ran on
2026-08-08, 2–5pm IST at the University of Hyderabad — the first event this platform has
carried end to end.

An earlier draft of this section claimed the door scanner "was not used". **That was wrong.**
It was inferred from `Ticket.checkedInAt` being empty, which does not mean what it looks like:
the scanner is offline-first and records every scan to IndexedDB *before* any request, so an
empty column is equally consistent with fifty scans that never synced. The Vercel runtime logs
say what actually happened, and it is a different — and more serious — story.

| | |
|---|---|
| Tickets issued | **50** live (1 refunded) |
| Gross | **₹20,000** — platform fee ₹0, by the launch promotion |
| Orders imported from a Google Form | **50** |
| Orders through our own checkout | **1** |
| Undelivered emails / stuck orders / oversells | **0 / 0 / 0** |
| Scanner opened during the event | **yes** — `/scan` ×8, `zxing_reader.wasm` ×7 |
| Offline fallback served | **7×** — the device lost connectivity |
| Check-in requests that reached the server | **2, both 403** |
| Successful check-ins | **0** |

### The door was attempted and it failed

At **13:45:51 and 13:46:07 IST**, fifteen seconds apart, two `POST /api/tickets/…/checkin`
requests arrived and both returned **403**. The path carried a ticket *code*, not an id — which
means **manual code entry**, the camera-denial fallback, not a camera scan. Somebody was
standing at a door typing a code in, was refused, tried once more, and stopped.

The code was `EF-ZKN8CV-01`. It matches the shape of a real ticket code exactly
(`{orderReference}-01`) and **exists nowhere in the database**.

Two things follow, and neither is about organizer behaviour:

1. **An unknown or mistyped code is refused as `BAD_SIGNATURE` — "This code is not valid".**
   At a door, that reads as *forgery*. A volunteer who fat-fingers one character gets the same
   red screen as somebody presenting a forged pass, with nothing telling them to check the
   digits. CLAUDE.md is explicit that the five refusals must stay distinct because "`WRONG_KEY`
   … reads very differently at a door from `BAD_SIGNATURE`". The same argument applies here and
   the code does not honour it. See PRODUCTION-HARDENING.
2. **We cannot tell whether scans are stranded on that phone.** The queue flushes only when the
   scanner app is reopened. If the tab was closed after the event, any queued check-ins are
   still sitting in a volunteer's browser storage, and there is no server-side record of a
   scanner session, a manifest download, or a queue depth to check against. Zero rows and fifty
   unsynced rows look identical from here.

### What can and cannot be concluded

**Established:** the scanner was opened; the device was intermittently offline; exactly two
check-in attempts reached the server; both were refused; no attendee was recorded as admitted.

**Not established:** why it stopped after two attempts, whether the camera ever decoded
anything, and whether the manifest was present in IndexedDB at all. None of that is knowable
from the server as currently built.

So this is **not** evidence that organizers will not adopt the scanner. It is evidence that at
the one door we have run, the scanner did not get the job done — and that we are structurally
unable to say why. The second half is the more expensive problem, because it will recur at
every event until it is fixed.

### Almost nothing went through checkout

Fifty of fifty-one tickets were created by importing a Google Form export. Exactly one person
bought through `/e/[slug]`.

The thing that carried this event was **not** the marketplace, **not** discovery, and **not**
checkout. It was: import a list → mint real tickets → email a working QR → keep the ledger
straight. That part worked perfectly — zero undelivered, zero stuck, zero oversells across
fifty tickets and a live refund. Our first paying event treated us as **a fulfilment layer
behind somebody else's registration form**, which is a real, sellable product with a much
shorter adoption path than "switch your ticketing".

### What this changes below

- §4's asset table gets an evidence column. "Proven on hardware" and "worked at a real door"
  are different claims, and only the first is true.
- §7's Wave 1 keeps its exit criteria and the **gate run becomes the binding one** — but the
  blocker is now a product fix, not a sales motion.
- §9 gains **admissions actually scanned as a share of tickets issued**. Every metric we were
  watching stayed green through an event where the door did not work.
- **New Wave 0 item:** the scanner cannot be sold, or honestly recommended, until a door
  failure is diagnosable after the fact. That means distinguishing an unknown code from a
  forgery, and some server-side trace of a scanner session.

---

## 2. Market map — and the parts that are not winnable

India's online event ticketing market was about **USD 3.6bn in 2025**, growing ~8.6% CAGR.
Concerts, standup and live sport are roughly **45% of digital ticketing revenue**. That
headline number is misleading for us, because almost all of it sits in a layer we cannot
enter.

| Layer | Who owns it | Can we win it? |
|---|---|---|
| **Mass consumer live** — concerts, standup, IPL/ISL | BookMyShow (~80% share, ~15m tickets/mo), District (Zomato, post-Paytm acquisition), Insider, Swiggy Scenes | **No.** This is content rights, promoter relationships and a consumer brand with 50m app installs. It is not a software problem and no amount of engineering touches it. |
| **Mid-market registration** — conferences, workshops, marathons, treks, college fests, expos | Townscript (BookMyShow-owned), KonfHub, Explara, MeraEvents, Eventbrite | **Yes.** Fragmented, neglected, and the buyer is the organizer rather than the audience. This is the only layer where better software wins. |
| **Free community events** — meetups, founder dinners, tech socials | Luma, and it is free | **No, and do not try.** Luma is free for organizers, has calendar-subscription network effects, and is already the default for Bengaluru tech meetups. Competing at ₹0 against a well-funded ₹0 is not a strategy. |
| **The actual incumbent** — Google Form + a UPI QR code + a spreadsheet at the gate | Nobody | **Yes, and this is the real fight.** Most paid events under 500 people in India are run this way. The competitor is not Townscript; it is a volunteer with a printed attendee list and a highlighter. |

The last row matters most. Every competitive comparison below is a distraction if we forget
that the majority of the addressable segment is not on any platform at all.

---

## 3. Competitor teardown

### Fee comparison, all-in, on a ₹500 ticket

The number an organizer actually feels is the total deduction, not the headline percentage.
Gateway fees are roughly equal for everyone and inescapable; the spread is in the platform's
own take and whether GST compounds on top.

| Platform | Platform take | Gateway | GST | All-in on ₹500 | All-in on ₹2,000 |
|---|---|---|---|---|---|
| **Townscript** | 1.99% + ₹10, **plus** a separate 2% attendee platform fee | 1.99% | 18% on all fees | **≈ ₹47 (9.4%)** | ≈ ₹153 (7.6%) |
| **KonfHub** (Silver, default) | 3.75% | 2–3% | 18% on both | ≈ ₹40 (8.0%) | ≈ ₹159 (8.0%) |
| **KonfHub** (Lite, UPI-only, ≤300 regs) | 2% | ~2% | 18% on both | ≈ ₹24 (4.7%) | ≈ ₹94 (4.7%) |
| **Eventbrite** | 3.7% + ₹30 | included | — | ≈ ₹49 (9.7%) | ≈ ₹104 (5.2%) |
| **EventsForge** (today) | **0%** (launch promo) | 2% | not yet charged | **≈ ₹10 (2.0%)** | ≈ ₹40 (2.0%) |
| **EventsForge** (planned restore, 3% + ₹3) | 3% + ₹3 | 2% | 18% once registered | ≈ ₹31 (6.2%) | ≈ ₹109 (5.5%) |

Two readings follow. First, **even at the planned restored rate we are the cheapest credible
option below roughly ₹1,500 a ticket** — which is exactly where the beachhead in §5 lives.
Second, **the 0% promo is not a moat.** Townscript is owned by an 80%-share incumbent and can
zero its fee any Tuesday it likes. Anything we win on price we lose on price.

### Read on each

**Townscript** — the closest incumbent and the one BLUEPRINT §1.1 was written against. Owned
by BookMyShow, which cuts both ways: it will never be starved of money, and it will never be
anyone's priority inside BMS. Acquired self-serve tools reliably stagnate. Its fee stack is
genuinely confusing — three separate components plus GST, with four different "who bears it"
configurations — and confusion at settlement time is a real, repeatable source of organizer
churn. Its check-in exists as a separate organizer app.

**KonfHub** — the sharpest competitor in the segment, and the one to avoid rather than
attack. Deep CFP and multi-track session tooling aimed squarely at developer conferences and
hackathons. Free for free tickets, Thursday auto-settlements to the organizer's bank (which
we do not have), transparent plan ladder. If the beachhead were tech conferences, KonfHub
would beat us on day one. It is not, deliberately.

**Explara / MeraEvents** — long-lived, broad, and diffuse. Explara has drifted toward
memberships, digital products and fundraising; MeraEvents publishes little. Neither has a
defensible position in any one vertical, which means neither will defend one against us.

**Eventbrite** — priced in a way that punishes cheap tickets (3.7% + ₹30 is ~10% of a ₹300
ticket), with USD-denominated billing volatility. Present in India, committed to it in no
visible way. Not a live threat below ₹1,000.

**Luma** — free, excellent, and the default for exactly the events we should not chase. Worth
watching for one specific move: if Luma ships native UPI and INR payouts, it takes the entire
free-to-cheap community layer permanently. That is a "check quarterly" risk, not a
"reposition now" one.

**Google Forms + UPI** — free, universally understood, zero onboarding. Loses on exactly two
things: money reconciliation (screenshots of UPI receipts matched by hand) and the door
(a name on a printed list, no defence against a forwarded screenshot). Those two are the
entire pitch.

---

## 4. Where EventsForge actually wins

Stripped of aspiration, four assets are real. Two of them are differentiating.

| Asset | Status | Is it a wedge? |
|---|---|---|
| **Offline door scanner with a signed manifest** | Built and proven on hardware — **attempted and failed at the one real door we have run** (§1a) | **Cannot be sold until it is fixed.** The engineering claim still holds on paper: the scanner never holds `TICKET_SIGNING_SECRET`, scans in airplane mode, queues to IndexedDB. But at our own event two manual check-in attempts were refused and nobody was admitted through it, and we cannot reconstruct why. Selling "the door that always works" on this evidence would be selling something we have never seen work for an attendee. Fix, then re-test, then sell. |
| **Custom registration forms with per-order snapshotting** | Built | **Partly.** Townscript and KonfHub both have forms. Snapshotting so a three-month-old export renders the form the attendee actually saw is better engineering, but it is invisible at the point of sale. It is a retention feature, not an acquisition one. |
| **WhatsApp ticket delivery** | **Half of it is built, and the wrong half is missing.** The hub client exists and the `deliverWhatsApp()` seam is filled (2026-08-18), but no `WHATSAPP_HUB_*` variable is set, so every automated send still returns `NOT_CONFIGURED`. What *does* work today is the **manual forward** (2026-08-19): one tap on `/t/<token>` puts the ticket in the holder's own WhatsApp, and an organizer can forward one from theirs. | **Yes, and it is still the highest-leverage thing left.** But the claim has changed shape — see below. |
| **Self-service ticket transfer** | Built 2026-08-08 | **Modestly, and it punches above its cost.** Not a reason anyone switches, but it removes a support burden the organizer feels every single event — "my colleague is going instead" is the most common message an organizer gets, and on Google Forms it is a manual edit nobody trusts. Townscript charges for transfers on some plans; ours is free and the attendee does it themselves. Good demo material, weak moat. |
| **Import a registration list into real, delivered tickets** | Built, and it is what actually carried the first event — 50 of 51 tickets, zero delivery failures | **Yes, and it was not on this list two days ago.** Our first paying event used us as a fulfilment layer behind a Google Form: import a list, mint tickets, email a working QR, keep the ledger straight. That is a much shorter adoption path than "switch your ticketing", because the organizer changes nothing about how they collect registrations. It is also unglamorous, easy to copy, and sells to exactly one pain — so treat it as a *door-opener*, not a moat. |
| **0% platform fee** | Live, promotional, expires 2026-09-03 | **No.** Rented, not owned. Note the first event earned **₹0** on ₹20,000 gross. |

### WhatsApp is the single best build before selling anything

In India a ticket that arrives on WhatsApp is a ticket the attendee can find at the gate. A
ticket that arrives by email is a ticket in a promotions tab. Townscript, Explara and
MeraEvents deliver by email. PassNexus gates WhatsApp delivery behind its ₹19,999 tier —
which tells you the market already prices it as a premium feature.

The whole thing is a seam away: `notify()` already fans out, the tenant hub already exists on
Fly, and `.claude/skills/otp-whatsapp-tenant-integration/SKILL.md` documents the exact
sequence including the opt-in and approved-template gates. This converts "we have a ticketing
tool" into "your attendees get their pass on WhatsApp and it scans without internet" — which
is a sentence an organizer repeats to another organizer.

**Amended 2026-08-19 — the seam is closed, and what remains is provisioning, not engineering.**
`whatsapp-hub.ts` is written and `deliverWhatsApp()` sends through it. Nothing is configured, so
nothing is delivered: the remaining work is a hub key, the tenant registration, approved templates
and a per-number opt-in. Do not put "we deliver tickets on WhatsApp" in front of an organizer until
a message has actually landed on a phone — that sentence is the pitch, and it is the one thing here
we have never once seen work end to end.

**What can be said today, without a single Meta credential:** the ticket page and the order page
each have a one-tap forward into *your own* WhatsApp. It is a `wa.me` link, so the sender is the
human. That is materially weaker than delivery — it needs somebody to press send, so it does not
scale to a 500-person event, and nothing is logged, so we cannot report on it — but it is honest,
it is live, and for the fulfilment-layer motion (import a list, mint tickets) it covers the case
that actually bites: one attendee at the gate who cannot find the email. Sell it as "the pass
lands in their chat in one tap", never as "we send it to them".

### The positioning that follows

> **Your event, your page, your buyers, and a gate that works with no signal.**

We are not a marketplace and should stop describing ourselves as one for now. BLUEPRINT §1.1
treats discovery as "the SEO engine and the demand side of a two-sided marketplace." That is
correct eventually and wrong now: a two-sided marketplace with zero supply and zero demand is
the hardest business to start, and we would be starting it against a competitor with 80%
share and 2bn page views.

Better: sell the tool, and make *not* being a marketplace part of the pitch. Organizers who
have used BookMyShow resent that the platform owns the customer relationship and the audience
data. "You keep your buyer list" is a real selling point to exactly the people we want. §9's
metrics are built for a tool business, not a marketplace one.

---

## 5. Beachhead — one city, one vertical

**Bengaluru amateur endurance events: run clubs, timed 5K/10Ks, cycling brevets, and weekend
treks.** Everything else waits.

Why this segment and not the obvious ones:

- **Custom forms are mandatory, not optional.** T-shirt size, emergency contact, blood group,
  medical declaration, ICE phone number. This single requirement eliminates Luma outright and
  is precisely what is already built.
- **The gate is the product.** Bib collection happens at 5:15am in a park with no usable
  mobile data, run by volunteers, with a queue. That is the exact scenario the offline scanner
  was built for and the exact scenario where a Google Sheet fails visibly and expensively.
- **WhatsApp is already the native channel.** Every run club in the country coordinates on
  WhatsApp. Delivering the pass there is not a feature we are introducing; it is meeting a
  behaviour that already exists.
- **Ticket values sit in our pricing sweet spot** — ₹300–₹1,500, where we are meaningfully
  cheaper than Townscript all-in.
- **They recur.** Monthly or quarterly, with an annual calendar. One won organizer is 4–12
  events a year, not one.
- **They are reachable without a marketing budget.** Bengaluru run clubs are public, meet
  weekly at known locations, and have Instagram accounts a human can DM.
- **They refer.** The community is tight and organizers know each other. A smooth gate is
  discussed at the next weekend's run.

Secondary target, for volume and stress-testing only: **two or three college fests** (August
to March season). Thousands through a gate, custom fields for college name and roll number,
and near-zero revenue. Take these for the load test and the war story, not the money.

Explicitly **not** wave one: tech conferences (KonfHub wins), free meetups (Luma wins), and
anything BookMyShow lists.

---

## 6. Pricing

**Do not restore 3% + ₹3 blindly on 2026-09-03.** Restore it *for organizations onboarded
after that date*, and grandfather the design partners at 0% for twelve months, contractually.
Marginal cost per order is near zero, and ten referenceable organizers are worth far more
than the fee income from ten organizers.

**"Near zero" is true against the ticket price and not against the take rate**, which is the
number that funds the company. INFRA-COST.md §4 does the arithmetic: at 3,000 orders a month
infrastructure is ₹2.08 an order against a ₹24 fee — **8.7%**, before Razorpay's cut, GST or
support. That does not change the recommendation above; grandfathering ten organizers still
costs almost nothing. It matters for recommendation 2 below, because a capped high-value ticket
costs exactly the same to serve as an uncapped one.

Three recommendations beyond that:

1. **Free events stay free forever.** Townscript and KonfHub both do this. It is table stakes
   and it is the cheapest supply-acquisition mechanism available — a ₹0 tier already skips
   Razorpay entirely as its own code path.
2. **Cap the per-ticket fee at ₹50.** Nobody in this market advertises a cap, and it wins
   every high-value event outright: on a ₹5,000 workshop ticket, Townscript takes ~₹280 and
   KonfHub ~₹220, against our ₹50. This needs one new column
   (`platformFeeCapPaise` on `Organization`, snapshotted onto the order like the other two)
   and one clamp inside `computeOrderMoney()` — a genuinely small change to a pure function
   that already has unit tests around it.
3. **Publish one number, not three.** Townscript's three-component stack plus GST plus four
   bearer configurations is a real source of settlement disputes. "3% + ₹3, capped at ₹50,
   plus your gateway's fee" fits on one line and is checkable by the organizer against their
   own bank statement. Fee transparency is a differentiator in this specific market because
   the incumbent's is genuinely confusing.

**GST caveat:** the moment we charge a platform fee we are supplying a service and must
charge 18% GST on it and remit. Separately, an operator collecting on behalf of sellers falls
under the e-commerce TCS provisions — which is what Townscript's "1% of the ticket price is
deducted for GST-registered organizers" line is. Neither is modelled anywhere in the schema
today. **Get a CA to confirm the treatment before organizer number three**, not after.

---

## 7. The motion

### Wave 0 — make it safe to sell (target: 2 weeks, before any outreach)

Nothing here is growth work. It is the set of things that must be true before putting someone
else's money through the system on a promise.

| Do | Why | Ref |
|---|---|---|
| Set `SENTRY_DSN` | Turns every failure below from "found by SQL" into "found by alert". One variable. | PH §3.1 |
| Provision Upstash | `/api/checkout/hold` mutates inventory before payment and its limiter currently resets on every cold start. | PH §1.3 |
| Build `cron/reconcile-orders` | Money captured with no ticket minted and no recovery path. The single highest-value gap. | PH §1.1 |
| **Provision** the WhatsApp hub — key, tenant, templates, opt-in — and land one real message on a real phone | The headline feature of the pitch. The code is written (2026-08-18); nothing is configured, so nothing has ever been delivered. Manual forwarding covers the gate case in the meantime. | §4 above |
| ~~Move `platformFeeBps` / `platformFeeFlatPaise` behind `ADMIN_SECRET`~~ **Done 2026-12-07** — `PlatformSetting` + `POST /api/admin/fees` | Revenue was not enforceable while any organizer could zero their own fee. | PH §1.4 |
| Build `admin/retry-delivery` | Otherwise a failed ticket email stays failed until a human queries the database. | PH §1.2 |
| **Make a door failure diagnosable** — distinguish an unknown code from a forged one, and leave some server-side trace of a scanner session | **Blocks selling the scanner at all.** §1a: the one door we ran refused two attempts and we cannot say why. Zero check-ins and fifty unsynced check-ins are indistinguishable from the server, so every future event fails the same way, silently. | §1a |

**Exit criterion:** a deliberately dropped webhook on a test order is recovered automatically
within 15 minutes, and a deliberately failed delivery raises a Sentry alert.

### Wave 1 — ten design partners, hand-held (weeks 2–10)

Founder-led, high-touch, deliberately unscalable. Ten organizers in Bengaluru, drawn from §5.

The offer: **0% platform fee locked for twelve months, and we run your door.** In exchange:
a logo, a written testimonial, and permission to film the check-in queue.

"We run your door" is the highest-converting motion available and it costs a Saturday
morning. Show up at 5am with a charged phone, scan the queue, and fix whatever breaks in
front of you. It closes the sale, it produces the marketing asset, and it is the only
realistic way to find the next bug of the class that the truncated-HMAC bug belonged to —
the one whose unit test passed the whole time.

Run the §6 door checklist in PRODUCTION-HARDENING before every one of these, without
exception.

**Exit criteria — all four, and the third is now the binding one:**
- 10 events completed, ≥3,000 tickets issued
- Zero oversells, zero `PAID` orders with a null `deliveredAt`, zero `PENDING` orders aged
  past 30 minutes
- **≥8 of the 10 events have their door actually run on the scanner**, at least one of them
  entirely offline, with the queue flushing clean and no duplicate check-in landing.
  *Raised from "at least one" on 2026-08-09.* §1a is why: at our own first event the door was
  attempted on the scanner and refused every attempt, and a single successful demo gate would
  have let us keep believing the wedge was proven. Note this is gated on a **product fix**
  landing first — see Wave 0 — not on a sales motion.
- **≥5 of the 10 organizers book a second event** — still the truest signal of the four

### Wave 2 — remove the founder from the loop (weeks 10–24)

Wave 1's constraint is that money touches our account and a human moves it. That has to go
before organizer eleven.

- **Razorpay Route for split settlement**, so funds settle to the organizer's own linked
  account and never sit in ours awaiting a manual transfer. This is the gating item for
  self-serve, and it is also the cleanest answer to the payment-aggregator question in §10.
- Automated payouts and a settlement view the organizer can reconcile themselves.
- Open self-serve signup. Restore the fee for new organizations only.
- Grow by referral inside running/trekking, then step sideways into the adjacent verticals
  that share the two requirements — mandatory forms and a hard door: cycling events, adventure
  and trek operators, marathons in tier-2 cities, ticketed food and craft popups.

### Wave 3 — earn the demand side (months 6–12)

Only now does discovery make sense, because only now is there anything to discover. Build
`/[city]` and `/[city]/[category]`, the sitemap and `Event` JSON-LD. Add WhatsApp reminder
and post-event loops on top of the hub that already exists. Consider a second city — Pune or
Hyderabad, chosen by where the referrals already point rather than by size.

---

## 8. Channels — and what not to do

**Do:**
- **Show up in person.** Bengaluru run clubs meet at fixed places on fixed mornings. Attend,
  run, and talk to the organizer afterwards. This is not a growth hack; it is the channel.
- **Instagram DMs to organizer accounts.** This is genuinely how Indian event organizers
  communicate. Email to a `@gmail` address is ignored; a DM is answered.
- **WhatsApp groups**, once one member vouches. Never cold.
- **The filmed 5am offline gate.** Thirty seconds of a queue moving in a park with no signal
  is worth more than any landing page copy, and it is the one asset no competitor can
  trivially reproduce.
- **Referral, made explicit.** Ask every satisfied organizer for exactly one introduction.

**Do not:**
- **SEO or content marketing yet.** Zero domain authority, zero supply, a six-month lag, and
  it competes directly with an 80%-share incumbent's 2bn page views. It is the right channel
  in wave 3 and pure waste before it.
- **Paid acquisition.** There is no funnel to pour into and no payback model to measure it
  against.
- **Chase logos outside the beachhead** because one is flattering. A conference in Delhi we
  cannot attend the door of is a support burden, not a reference.
- **Open self-serve signup before wave 2.** Every operational gap in §1 becomes a stranger's
  money.

---

## 9. What to measure

Not GMV. GMV at this stage is a vanity number that a single large event distorts beyond use.

**Wave 1 — reliability. All four must be zero or the product is not real:**

| Metric | Target | How |
|---|---|---|
| Oversells | 0 | `tiersClamped > 0` in the reap, plus the `TicketType_quantity_check` constraint |
| `PAID` orders with null `deliveredAt` | 0 | PH §1.2 query |
| `PENDING` orders older than 30 min | 0 | PH §1.1 query |
| Failed door scans of genuine tickets | 0 | Scanner refusal counts by reason code |
| **Admissions actually scanned, as a share of tickets issued** | **>80% per event** | `Ticket.checkedInAt IS NOT NULL` over issued. **The leading indicator this plan was missing.** Our first event read 50 tickets issued and looked like a success; it was 2% scanned, and every other number we were watching stayed green. Tickets issued measures whether we delivered. This measures whether the product was *used*. |

**Wave 1 — the only real PMF signal:**

| Metric | Target |
|---|---|
| **Design partners who run a second event** | **≥50%** |
| Check-ins completed while offline | tracked, not targeted — proves the wedge is used |
| Organizer time from signup to published event | < 10 minutes |

**Wave 2 onward:** repeat rate, tickets per organizer per quarter, referred organizers as a
share of new signups, and only then take rate and GMV.

---

## 10. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| **Payment aggregator exposure.** Funds settle into our Razorpay account and are disbursed manually. Collecting and holding money on behalf of third-party sellers is the activity RBI's payment aggregator guidelines regulate. | **High — gating** | Move to Razorpay Route (escrow-compliant split settlement) in wave 2, before organizer eleven. Confirm the structure with a CA and a payments lawyer. Do not scale organizer count on the manual path. |
| **GST / TCS treatment is unmodelled.** No GST on the platform fee, no e-commerce TCS handling. | High | §6. Resolve before organizer three; retrofitting a tax ledger onto historical orders is the same class of pain BLUEPRINT §1.1 warned about for fees. |
| **One bad gate in a tight community.** The referral loop that makes §5 attractive runs in reverse just as fast. | High | Run the first five doors personally. The manual-code-entry fallback for camera denial is not optional. Rehearse the PRODUCTION-HARDENING §6 checklist every time. |
| **Townscript zeroes its fee**, funded by BookMyShow. | Medium | Already assumed. This is why the wedge is the door and WhatsApp, not price. |
| **Luma ships UPI and INR payouts** and takes the cheap-ticket layer. | Medium | Watch quarterly. Our defence is mandatory custom forms and offline check-in, neither of which Luma is positioned to build. |
| **Concentration in one vertical in one city.** | Medium | Acceptable and deliberate in waves 1–2. Wave 2's sideways expansion is the exit; do not delay it past month six. |
| **Founder is the bottleneck** — "we run your door" does not scale past ~10 events. | Medium | That is the point of the wave 1 exit criteria. If the second-event rate is below 50%, the answer is to fix the product, not to hire. |
| **Seasonality.** Endurance events cluster October–February; college fests August–March. | Low | Both peak seasons start within weeks of this plan. Wave 0 is two weeks for a reason. |

---

## 11. The one-paragraph version

We cannot win mass consumer live events and should not try; that layer is BookMyShow's and
it is a content and brand business, not a software one. We can win the mid-market
registration layer, whose incumbents are neglected (Townscript, inside BMS), narrow
(KonfHub, in dev conferences) or drifting (Explara, MeraEvents) — and whose true incumbent is
a Google Form and a highlighter at the gate. Our wedge is not price, because price is rented:
it is a door scanner that works with no signal and a pass that arrives on WhatsApp, sold into
Bengaluru run clubs and trek operators where custom forms are mandatory and the gate opens at
5am in a park. Ten hand-held design partners at 0%, with us physically running their doors,
until half of them book a second event. Then Razorpay Route, then self-serve, then — and only
then — discovery.

**The correction the first event forces (§1a).** That paragraph asserts the scanner as the
wedge. At the only door we have run, it was attempted and refused every attempt — two manual
check-ins, both 403, nobody admitted — and we cannot reconstruct why from the server. So the
honest version is: the scanner is an *unvalidated* wedge with a known defect, and nothing above
should be sold on it until a door failure is diagnosable and a real gate has run clean. What
demonstrably did work, unglamorously, was being the fulfilment layer behind somebody else's
registration form: 50 of 51 tickets imported, delivered and reconciled without a single
failure. That is the product we can honestly sell this week. The door is the product we have to
earn.

---

## Sources

- [India Online Event Ticketing Market Size, Share Report 2034 — IMARC](https://www.imarcgroup.com/india-online-event-ticketing-market)
- [Market Report: India — International Ticketing Report](https://www.iqmagazine.com/publications/international-ticketing-report/india/)
- [BookMyShow 2026: Business Model, Revenue & Market Analysis](https://founderpin.com/startup_story/bookmyshow/)
- [Zomato buys Paytm's entertainment ticketing business — TechCrunch](https://techcrunch.com/2024/08/21/zomato-buys-paytms-entertainment-ticket-business-for-244-million)
- [Townscript charges — Townscript support](https://support.townscript.com/support/solutions/articles/1000098920-how-much-are-townscript-charges-)
- [KonfHub pricing](https://konfhub.com/pricing)
- [Explara event ticketing](https://www.explara.com/event-ticketing)
- [MeraEvents pricing](https://www.meraevents.com/pricing)
- [Luma pricing](https://luma.com/pricing?locale=en-IN)
- [Best Event Ticketing Platforms in India 2026 — PassNexus](https://www.passnexus.in/blog/best-event-ticketing-platforms-india-2026) (competitor-authored; fee figures cross-checked against primary sources above)
