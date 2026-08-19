# EventsForge — Beta Testing Plan

**For the beta testing team.** You do not need to know the codebase. You do need to read §1,
because two of the rules there protect real money.

- **Live site:** https://eventsforge.intelliforge.tech
- **Round:** Beta 1
- **Report bugs to:** gen.girish@gmail.com

---

## 1. Read this first — the rules that matter

**1. Payments are LIVE. Real money moves.** This is not a sandbox. Razorpay is in live mode,
so every purchase charges a real card or UPI account. Only buy tickets on events whose title
begins with `TEST —`, and keep amounts at ₹1. If you accidentally pay for something real,
say so immediately — refunds are now issued from the organizer dashboard
(`/dashboard/orders/<order>`), and the money takes minutes to days to reach you because
Razorpay settles refunds asynchronously. Tell us either way, so it is not missed.

**2. Your ticket link is a bearer credential.** `/t/<token>` needs no login — anyone holding
the URL holds the ticket. Do not paste one into a shared channel, a screenshot with the
address bar visible, or a bug report. Quote the **order reference** (`EF-XXXXXX`) instead;
that is safe to share and is what we search by.

**3. There is no door scanner yet.** The QR codes are real and signed, but the scanning app
does not exist. Do not plan a test that involves checking someone in at a venue — see §6.

**4. Refunds are not self-serve.** If a test purchase needs reversing, it happens manually.
Budget for that; do not test "cancel my order" flows expecting them to work.

**5. Free events cost nothing and exercise almost everything.** Where a scenario does not
specifically need a payment, use a ₹0 tier. The path is identical after checkout — the same
order, the same minting, the same email — so a free test finds the same bugs for ₹0.

---

## 2. What is worth testing, and what is not built

Testing an unbuilt feature produces a bug report we already know about, so here is the honest
boundary.

### Ready — please test hard

| Area | What to exercise |
|---|---|
| Discovery | Landing page, category filter, event cards |
| Event page | `/e/<slug>`, tier selection, quantity, sold-out and sales-window states |
| Checkout | Free and ₹1 paid, registration questions, validation errors |
| Payment | Razorpay UPI / card / netbanking, and **abandoning** the payment |
| Ticket | The emailed link, the QR, refresh behaviour, screenshot-and-reopen |
| Organizer console | Create org, create event, tiers, publish/unpublish, registration fields |
| Settings | Org profile, fee configuration, payout fields |
| Door scanner | `/scan/<eventId>` with the event PIN — camera scan, rescan, **airplane mode**, camera denial → manual code entry |
| Refunds | Full, partial and money-only from `/dashboard/orders/<id>`; a refunded ticket must read red at the door |
| Ticket transfer | Hand a ticket on from `/t/<token>` or the order page; claim it, then check the **old link is dead** and the new QR scans |
| Delivery resend | The Ticket delivery card on an order, and the per-row button on `/dashboard/orders` |
| WhatsApp forward | **Send to my WhatsApp** on `/t/<token>`, and **Forward myself** on the order's Ticket delivery card — does the message arrive with the link intact, and does the link work from the chat? |
| Order search | Search by reference / name / email; filter by status, event and ticket-email state |
| **Direct UPI rail** | An event selling to the organizer's own UPI id: pay from a real UPI app, type the 12-digit UTR, then have the organizer verify it from `/dashboard/orders/<id>`. **The ticket must not exist until a human approves.** |
| **Refund by UPI** | On a UPI-rail order, request a refund → the app refuses a gateway refund → ask the buyer for their UPI id → they submit it at `/refund/<token>` → organizer records the transfer they made by hand |
| **Meal coupons** | Tick **Includes a meal** on a tier, buy one, and collect the meal at `/scan/<eventId>` in **Food** mode. The entry QR must be refused at the counter and the meal QR refused at the door — each with its own wording, never "forged" |
| **Branding** | Upload an organizer logo and an event banner; set a brand colour and check it never makes text unreadable |
| **Marketing consent** | The unticked box at checkout. Ticking it must never be a condition of getting the ticket, and leaving it unticked must not affect delivery |
| **Leads and paid** | The overview strip on `/dashboard/orders` — leads, paid, revenue, conversion — plus the CSV exports |
| **Help centre** | The `?` links next to refunds, transfer, the door PIN and UPI verification: does the article answer the question you actually had? |

### Not built — do not file bugs

- **City / category browse pages.** The city chips on the landing page are intentionally not
  links.
- **PDF tickets.** Only the web ticket page exists.
- **WhatsApp messages sent *by us*.** Nothing is delivered automatically over WhatsApp — that
  needs a hub key and a per-number opt-in, and neither is configured. The **forward buttons are
  live** and do work: they open *your* WhatsApp with the message written, and you press send.
- **Attendee accounts.** By design — attendees never sign up. The link *is* the account.
- **Attendee-requested refunds.** An organizer can issue one; there is no "request a refund"
  button for the buyer.
- **Ticket resale.** Transfer hands a ticket to a named person for free. There is no pricing,
  no escrow, and none is planned.

### Known and already logged

Report these only if the behaviour differs from what is written here.

- Three scheduled jobs (`reconcile-orders`, `event-reminder`, `post-event`) are scheduled but
  have no handler yet; they fail silently and affect nothing you can see.
- Platform fee is **₹0 for the launch month**, so a ₹400 ticket charges exactly ₹400.
- **A refund on an externally-imported order cannot return money.** Those orders were settled
  outside Razorpay, so the app now refuses with an explicit warning rather than voiding the
  ticket and paying nobody. Expect the warning; it is the feature.
- **A transfer claimed after door staff downloaded the manifest shows the previous holder's
  name** until the scanner next has signal. The ticket still scans green. Not a bug — see
  PRODUCTION-HARDENING §1.7.
- **A ticket can be handed on exactly once.** A → B is allowed; B → C is refused with "this
  ticket has already been transferred once". Deliberate, and new — a cancelled or lapsed offer
  does *not* burn the one transfer, so a mistyped address is recoverable.
- **Offline, a meal collected at another counter shows *when* but not *by whom*.** The
  manifest delta does not carry the operator name. Online it does.
- **An offline refund stays at status FAILED even after it has been paid by hand.** FAILED
  means "the gateway cannot do this", not "the buyer got nothing" — the payout is tracked
  separately on the same row.

---

## 3. Test scenarios

Work through these in order. Each says what "correct" looks like, so a deviation is a bug.

### A. Free ticket, happy path
1. Open the site, find a `TEST —` event with a ₹0 tier.
2. Choose 1 ticket → **Get tickets** → fill name and email → **Confirm and pay**.
3. **Expect:** no payment window; a confirmation reading *"You're going."*, your email
   address, and an order reference.
4. **Expect within ~1 minute:** an email with a *View ticket & QR* button.
5. Open the link on a phone. **Expect:** event name, date in IST, your name, ticket code, and
   a QR on a white panel.

### B. Paid ₹1 ticket
Same as A on a ₹1 tier. At step 3 the Razorpay window opens.
- **Expect:** the amount is exactly ₹1.00, and the merchant name is recognisable.
- After paying, the confirmation appears and the email follows.
- **Report:** any wait longer than about 30 seconds between paying and the confirmation.

### C. Abandon a payment
Start a ₹1 purchase, reach the Razorpay window, then **close it without paying**.
- **Expect:** a message that the payment was cancelled and your seats are held briefly.
- **Expect:** no email, no ticket, no charge.
- Re-check the event page: the seat count should return within ~10 minutes.

### D. Registration questions
Use a `TEST —` event that asks extra questions.
- Leave a required question blank → **expect** the browser to refuse to submit.
- Answer everything → **expect** the answers to reach us (we will confirm from our side).
- Buy 2 tickets on an event with a per-attendee question → **expect** to be asked once per
  attendee, not once overall.

### E. Ticket page behaviour
With a ticket open:
- Refresh it. **Expect:** it still works — it is not single-use.
- Screenshot the QR, turn on aeroplane mode, open the screenshot. **Expect:** the QR is still
  readable. This matters because venue wifi is usually bad.
- Try a made-up token, e.g. `/t/aaaaaaaa`. **Expect:** a "could not find that ticket" page,
  not an error.
- Tap **Send to my WhatsApp** and send it to yourself. **Expect:** WhatsApp opens with the event,
  the date, your name and tier, and the ticket link already written — then the link opens the same
  ticket from the chat. Please say which phone and WhatsApp version, since this is a real client
  parsing a real link and no test here can prove it works.
- Open a ticket that has been **refunded or cancelled**. **Expect:** no forward button at all — a
  dead link should not end up in somebody's chat.

### F. Organizer console
1. Sign in at `/dashboard` and create an organization.
2. Create an event, add two tiers (one free, one paid), publish it.
3. Try to publish an event with **no** tiers. **Expect:** a refusal explaining why.
4. Reduce a tier's capacity below what is already sold. **Expect:** a refusal quoting the real
   numbers.
5. Open the public page in a private window. **Expect:** it matches what you entered.

### G. The direct UPI rail — the one with no safety net
This rail has **no webhook, no signature and no API to ask**. The only evidence a payment
happened is the reference the buyer types, and the only verifier is a human with a bank app open.
Test it as adversarially as you can stand.

1. On a `UPI_VPA` event, buy a ticket. **Expect:** the organizer's UPI id and a QR, not Razorpay.
2. Pay from a real UPI app. **Expect:** your app pre-fills the right amount against the right
   handle. Say which app — this is the one thing no test here can prove.
3. Type the 12-digit UTR and submit. **Expect:** "recorded, not confirmed". **No ticket yet.**
   A ticket appearing at this point is an S1 bug: it would mean twelve typed digits are worth a
   free entry.
4. As the organizer, verify it from `/dashboard/orders/<id>`. **Expect:** the ticket mints and
   the email arrives.
5. Now try to break it: submit the **same UTR** on a second order. **Expect:** refused. Submit a
   reference that is not 12 digits. Reject a claim, then re-submit a corrected one — **expect the
   second attempt to work**, because rejecting frees the reference again.

### H. Meal coupons at a food counter
Do this with a **printed** coupon and a **real phone**, not a screen showing another screen.

1. Tick **Includes a meal** on a tier, then buy a ticket on it.
2. **Expect:** the email carries two QRs, captioned so it is obvious which is which.
3. At `/scan/<eventId>`, switch to **Food** mode and scan the meal QR. **Expect:** green.
4. Scan it again. **Expect:** "already collected", with the **time and the operator's name** —
   not a generic error.
5. Now the pair that matters most: scan the **entry** QR in Food mode, and the **meal** QR in
   Entry mode. **Expect:** both say wrong mode, in a way that is obviously an operator mistake.
   If either says *bad signature* or *forged*, that is a bug — it accuses an attendee of
   forgery for pressing the wrong button.
6. Put the phone in airplane mode and repeat 3–5.

### I. Getting money back on the UPI rail
1. Refund a UPI-rail order from `/dashboard/orders/<id>`. **Expect:** a refusal saying the
   gateway cannot return this money — that refusal is the feature.
2. Accept it, then send the buyer the UPI-id link.
3. As the buyer, open `/refund/<token>` and submit a UPI id. **Expect:** a confirmation that is
   clear *nothing has been sent yet* — a person still has to pay it.
4. Open the same link again and try a different id. **Expect:** refused. The link decides where
   money goes; it must not be re-pointable by whoever ends up holding it.
5. As the organizer, record the transfer reference. **Expect:** the order shows it was paid by
   hand, even though the refund still reads FAILED.

### J. Try to break it
Genuinely useful, and where beta rounds earn their keep.
- Very long event titles, emoji, right-to-left text, HTML like `<script>alert(1)</script>`.
- Buy more tickets than a tier allows per order, or more than remain.
- Two people buying the last ticket at the same time. **Expect:** exactly one succeeds and the
  other is told it is gone.
- Open checkout, wait 15 minutes, then submit. **Expect:** a clear failure, not a silent one.
- Reload during payment; press back mid-checkout; double-click **Confirm and pay**.
  **Expect:** never two charges and never two tickets for one payment.

---

## 4. Devices and browsers

Prioritise **mobile**, because that is how nearly all real traffic arrives — usually a
WhatsApp link opened on a mid-range Android.

| Priority | Environment |
|---|---|
| 1 | Android phone, Chrome |
| 2 | iPhone, Safari |
| 3 | Desktop Chrome or Edge |
| 4 | Desktop Safari or Firefox |

Please also try: a phone in **dark mode** (the site is dark by design), a **slow connection**
(throttle to 3G), and **one very small screen** if you have one.

---

## 5. How to report a bug

Send to **gen.girish@gmail.com** with this shape. The first three lines are the ones that
make a report actionable.

```
WHAT I DID       — the steps, numbered
WHAT I EXPECTED  — one line
WHAT HAPPENED    — one line
ORDER REFERENCE  — EF-XXXXXX, if a purchase was involved
WHEN             — date and time, with your timezone
DEVICE           — e.g. Samsung A54, Chrome, Android 14
SCREENSHOT       — crop out any /t/ link before attaching
```

**Severity, so we triage in the right order:**

- **S1 — money or access is wrong.** Charged twice, charged the wrong amount, paid and got no
  ticket, someone else's data visible, a ticket that will not open.
- **S2 — a task cannot be completed.** Checkout will not submit, an event will not publish.
- **S3 — wrong or confusing.** Bad copy, wrong date, misleading error.
- **S4 — cosmetic.** Layout, spacing, colour.

**Report S1 immediately by phone or message, not email.** Anything touching real money is
worth interrupting for.

---

## 6. What we are specifically unsure about

Beta rounds are most valuable where the team already suspects weakness. Extra attention here:

1. **The gap between paying and the confirmation.** Two independent paths race to confirm a
   payment. It is correct for either to win, but *you* should never see a difference. Tell us
   if it ever feels stuck, or if the page says something different from the email.
2. **The email itself.** Does it land in spam? Is the sender recognisable? Is the button
   obviously tappable on a phone? Does it render sensibly in Gmail, Outlook and Apple Mail?
   This is the only artefact a buyer keeps, and it has had the least real-world exposure.
3. **Dark-mode legibility in daylight.** The whole product is dark. Take a ticket outdoors in
   the sun and tell us whether the QR still scans and the text is still readable — this was a
   known trade-off when the brand was adopted, and we want it tested rather than assumed.
4. **Timezone display.** Everything should read in IST regardless of your device's timezone.
   If you can, set your phone to another timezone and check an event page and a ticket.
5. **The date an organizer types versus the date an attendee sees.** We have already had one
   event where these disagreed. Create an event, then check the public page, the email and the
   ticket all agree.
6. **Everything shipped in the last week has never been seen in a browser by anyone.** The meal
   toggle, the upload fields, the brand colour, the leads panel and the help links were built
   and tested, then merged straight to production. Assume the *logic* is right and the *screen*
   is not: a control that is invisible on a small phone, a colour that makes text vanish, a
   button that is there twice.
7. **No camera has ever scanned a meal coupon.** Every check ran in headless Chromium, which has
   no camera. This is the exact gap that once let a bug reach a real door where the scanner
   refused *every* genuine ticket while its unit test stayed green.
8. **A brand colour is attacker-shaped input from us.** Pick the worst colour you can — pale
   yellow, near-black, neon — and tell us if any text becomes unreadable. It is meant to be
   confined to accents; if it ever sets a background behind words, that is a bug.

---

## 7. Timeline and logistics

| | |
|---|---|
| **Round length** | 1 week from kickoff |
| **Daily** | Report as you find; do not batch S1 or S2 |
| **Mid-round check-in** | Day 3, 30 minutes, what is blocked |
| **End of round** | Findings triaged and prioritised |

### Before you invite anyone

Four things are true of the live site right now and would each waste a tester's round.

1. **The Soldierathon event is listed twice** (18 Aug and 27 Sept). Unpublish the stray one, or
   half your reports will be about an event nobody meant to sell.
2. **It has a free "Food Coupon" tier that does the opposite of what its name says.** That tier
   mints an ordinary *entry* ticket — the door admits it, the food counter rejects it as unknown.
   Archive it and tick **Includes a meal** on Early Bird instead. The flag applies only to
   tickets minted *after* it is set, so do this before anyone buys.
3. **WhatsApp messages sent by us still cannot send** — no approved Meta template. The *forward*
   buttons work and need nothing. Say so in the invite or you will get the same report ten times.
4. **Decide what a tester is allowed to buy.** Real events charge real money to real accounts.
   Either point the round at a clearly-labelled `TEST —` event, or reimburse; do not leave it
   implicit.

**Test data is periodically wiped.** Anything with a `TEST —` title, and its orders and
tickets, may be deleted between sessions. If a bug depends on a specific order, include the
reference so it can be found before cleanup.

**A closing note on scope.** This paragraph used to say the build "does not yet scan tickets at
a door or refund them in-product". Both have shipped, and so has a second payment rail, meal
coupons, branding, and a help centre — the table in §2 is the current boundary, not this note.

What that changes about a beta round: the risk has moved from *does the software work* to *does
it work in the room*. Nearly everything above has been proven by automated tests and almost none
of it by a person holding a phone. The two things a test suite provably cannot do for us are a
**camera scanning a printed code** and a **real payment moving between two real bank accounts**.
Weight the round accordingly.
