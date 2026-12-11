# PLAN — Order attribution: which link brought each booking

Status: **phases 1–2 built, 2026-12-11** (branch `feat/order-attribution`). Phase 3 (link builder) is not.

## 0. The gap

An organizer promoting an event posts several images on Instagram and Meta ads. Each post links to
`/e/<slug>?utm_source=instagram&utm_medium=social&utm_campaign=<launch>&utm_content=<image code>`.
Meta counts the **clicks** on those links. EventsForge throws the tags away, so nobody can count
the **bookings** behind them. Today there are two ways to attribute a booking, and both are weak:

- A required registration question ("Where did you see this event?"). It is self-reported and
  coarse ("Instagram"). It shows up in the attendee export.
- The image code printed on each image, which only helps when a guest happens to send a screenshot.

The link already carries exact data. This plan saves it on the order and shows it wherever the
organizer reads orders.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Six nullable columns on `Order`**: `utmSource`, `utmMedium`, `utmCampaign`, `utmContent`, `utmTerm`, `referrerHost`. Not JSON, not a side table. | The organizer's question is a group-by ("bookings per image code"). Columns group and filter in plain SQL and Prisma. A 1:1 table adds a join to every export for six strings. |
| D2 | **Attribution never refuses a checkout.** A malformed or oversized value is dropped (`.catch(undefined)` per field), never a 400. | It is advisory marketing data riding on the DoS-shaped endpoint. A buyer must not lose a seat because a link was mangled in a WhatsApp forward. Same posture as `optionLimits`: approximate is the design. |
| D3 | **Captured in the browser, never from `searchParams` on the server.** | `/e/[slug]` is ISR (`revalidate = 60`). Reading `searchParams` in `page.tsx` makes it dynamic and makes every tagged link a cache miss. `useSearchParams()` in a client component on a static page needs a Suspense boundary or the build fails. Read `window.location` in an effect and an event handler instead. |
| D4 | **Last non-empty touch within the browser session.** On landing, if the URL has any `utm_*`, overwrite `sessionStorage["ef:attr"]`. At hold time, send what is stored. | Covers the realistic paths: tagged link → `/o/[orgSlug]` → event page, a reload, a detour to `/help`. No cookies and no cross-session tracking, so no consent banner (DPDP data minimisation). Last-touch matches what an organizer means by "which post did they come from". |
| D5 | **Click ids are not stored** (`fbclid`, `gclid`, `igsh`, `ttclid`). | They are per-click tracking identifiers, useless without a Meta Conversions API integration, and closer to personal data than a campaign name. Add them only alongside CAPI, as a separate decision. |
| D6 | **`referrerHost` is the host only** (`l.instagram.com`), never the full `document.referrer`. | A full referrer can carry another site's query string. The host tells the organizer "came from Instagram" even when the link was untagged. |
| D7 | **Case is kept, grouping ignores case.** Values are trimmed, control characters stripped, whitespace collapsed, capped at 100 chars. Not lowercased. | The image code printed on the poster (`IMG-07`) must match what the dashboard shows. The breakdown groups on `lower(...)` so `Instagram` and `instagram` are one row. |
| D8 | **Only public checkout writes it.** Comp invites, `import-registrations.ts` and manual paths leave all six NULL. | NULL means "no link data", which is true of them. Never invent a source like `"invite"`: that would put a fact we made up in a column organizers read as link data. |
| D9 | **Written in `createPendingOrder()`'s existing `tx.order.create`**, beside `ipAddress` / `userAgent`. | That is the hold transaction, not the four-statement payment transaction, so the lock-window rule in CLAUDE.md is untouched. A PENDING order that never pays keeps its attribution, so "clicked, held, abandoned" becomes countable later. |

## 2. The pieces

### 2.1 Schema — `ef-schema` (sole writer of `prisma/`)

Migration `2026121x120000_order_attribution`, additive:

```prisma
/// Where the buyer came from — the link's UTM tags at checkout, last touch in their browser
/// session. Advisory: never validated against anything, never used to price or refuse.
/// NULL = no link data (comp invites, imports, untagged visits). See PLAN-ORDER-ATTRIBUTION.md.
utmSource    String? @db.VarChar(100)
utmMedium    String? @db.VarChar(100)
utmCampaign  String? @db.VarChar(100)
utmContent   String? @db.VarChar(100)
utmTerm      String? @db.VarChar(100)
referrerHost String? @db.VarChar(255)

@@index([eventId, utmContent])
```

- `VarChar(100)` is the backstop for D7's cap, in the same way `Order_refunded_check` backs the
  refund arithmetic.
- One index, `(eventId, utmContent)`, for the per-event breakdown. No index on the other columns
  until a query needs it.
- Rollout: **migrate before deploy.** The columns are nullable, the old code never reads them,
  and the new code writes them on every hold.

### 2.2 The rule — `src/lib/attribution.ts` (new, pure, client-safe) — `ef-core`

One definition, imported by the browser capture and the server schema:

- `ATTRIBUTION_PARAMS`: the five `utm_*` keys → column names.
- `normalizeAttributionValue(raw): string | null` applies D7 and returns `null` for empty.
- `attributionFromSearch(search: string, referrer: string): Attribution | null` returns
  `null` when no `utm_*` is present. The referrer alone does not overwrite a stored touch.
- `referrerHostOf(referrer, selfOrigin)`: the host, or `null` for same-origin and unparseable
  values.
- `attributionSchema`: Zod, each field `z.string().max(500).transform(normalize).optional().catch(undefined)`,
  so D2 holds by construction.

Why it is its own module: the browser and the server must normalise identically, or the breakdown
shows two rows for one code. This is the same "one definition" argument as `seatsAvailable()`.

### 2.3 Capture — `ef-ui`

- **`src/components/public/attribution-capture.tsx`**: a client component that renders nothing.
  In a `useEffect` (no `setState`, so the React-compiler lint passes), it calls
  `attributionFromSearch(location.search, document.referrer)` and, when non-null, writes
  `sessionStorage["ef:attr"]` as `{ ...attribution, at: ISO }`. It wraps storage access in
  try/catch, because Safari private mode and some in-app browsers throw.
- Mount it on `/e/[slug]` and `/o/[orgSlug]`. Not in the root layout, which would also run on
  `/dashboard` and `/scan`.
- **`checkout-form.tsx`**: in the hold body, add `...(attribution ? { attribution } : {})`. It
  reads storage first, then the live URL, so a visitor with storage disabled is still attributed
  from the address bar. It is **top-level**, not inside `buyer`. The comment at
  `checkout-form.tsx:605` records why a nested field is silently stripped.

### 2.4 Server — `ef-api` + `ef-core`

- `checkoutHoldSchema` gains `attribution: attributionSchema.optional().catch(undefined)`.
- `/api/checkout/hold` passes `input.attribution` into `createPendingOrder()`.
- `CreatePendingOrderInput.attribution?: Attribution`. The six fields are written in the existing
  `tx.order.create` (`checkout.ts:1370`). `inviteAttendee()` does not pass it (D8).
- Nothing else in the money path reads these columns. A test asserts `computeOrderMoney()` and
  `priceCart()` take no attribution input, so the money path stays independent of attribution.

### 2.5 Where the organizer sees it — `ef-ui` + `ef-api`

**Phase 1 (ship with the capture):**

1. **`/dashboard/orders/[id]`**: a "Came from" line: `instagram · social · launch · IMG-07`,
   or `via l.instagram.com` when only the referrer is known, or "No link data". Omitted entirely
   for an order with nothing to show.
2. **Orders CSV** (`api/orders/export`): add six columns to `HEADER` after the promo columns,
   each through `csvCell()`. UTM values are attacker-typeable (anyone can craft the link), so the
   formula guard is required, not optional.
3. **Attendee CSV** (`api/events/[id]/attendees/export` + `walkAttendees()` select): the same six
   columns, from the ticket's order. This puts link data beside the "Where did you see this
   event?" answer, so the organizer can compare self-report against the tag.

**Phase 2 (the payoff):**

4. **"Bookings by source" card on `/dashboard/events/[id]`**: PAID + PARTIALLY_REFUNDED orders
   grouped by `lower(utmSource), lower(utmContent)`. Shows orders, tickets and amount collected, plus
   an "Untagged" row so the totals reconcile with the event's own numbers. "Collected" is `totalPaise − refundedPaise`: what buyers actually paid, so it includes GST and a buyer-borne fee, and is not the organizer's net. An order with no source and no image code is Untagged, even if it carries a medium or campaign. One `groupBy` in
   `src/lib/attribution-report.ts` (`orgId`-scoped, MANAGER+). The original casing shown is the
   most common spelling in each group.
5. **Order search filter**: `/dashboard/orders?source=&content=&paid=1`, through `loadOrders()` like
   every other filter. A card row links to exactly the group it counts: both sides are always sent,
   an empty side as `~` (`ATTRIBUTION_FILTER_NONE`), and `paid=1` restricts to the same
   PAID / PARTIALLY_REFUNDED set. Prisma runs insensitive `equals` as `ILIKE`, so the value goes
   through `escapeIlike()` or `IMG_07` matches `IMGx07`. Any filter change drops `page`.

**Phase 3 (optional):**

6. **Link builder** on `/dashboard/events/[id]`: the organizer picks a channel and types an image
   code, and the builder outputs the tagged `/e/<slug>?…` URL with a copy button. This removes
   hand-typed UTMs, the most common way attribution data goes bad.

### 2.6 Help — same PR as phase 1

A new article under `src/content/help/organizers/` named "See which post brought each booking".
It covers how to tag a link (or use the builder, once it exists), where the data shows up, and
what it cannot see: a guest who types the URL or opens it in another browser shows as
"No link data". Add it to `registry.ts`. Update the existing exports article with the new columns.
The help-content rules apply: no fee rates, nothing on the "Not built" list.

## 3. Tests — `ef-test`

| Test | Asserts |
|---|---|
| `tests/unit/attribution.test.ts` | normalisation (trim, control chars, cap, case kept); `referrerHostOf` drops path and query and drops same-origin; no `utm_*` → null; click ids ignored |
| `checkout.test.ts` (DB-gated) | a hold with attribution writes all six columns; a malformed `attribution` (number, 10 kB string, array) **still creates the order** with NULLs (D2); an invite leaves them NULL (D8) |
| hold route test | `attribution` nested in `buyer` is not read (pins the top-level rule) |
| `csv.test.ts` | `utm_content==HYPERLINK(…)` is neutralised in both exports |
| `tests/e2e/attribution.spec.ts` | land on `/e/<slug>?utm_source=instagram&utm_content=IMG-07`, go to `/o/<org>` and back, buy a free ticket, and see `IMG-07` on the order page and in the orders CSV; an untagged visit shows "No link data" |
| ISR check (`scripts/verify-availability-isr.mjs` style, `next build && next start`) | `/e/<slug>?utm_source=x` is served from the ISR cache like `/e/<slug>`, which proves D3 held |

The free-ticket e2e uses `seedOrg` with an explicit `paymentMode`, per the fixture rule.

## 4. Order of work

BUILD-PLAN §0 applies: `prisma/` has one writer, and the money path is serial.

```
1. ef-schema   migration + schema comment                     (serial, first)
2. ef-core     attribution.ts, createPendingOrder input        (serial, after 1)
3. in parallel, disjoint files:
     ef-api    checkoutHoldSchema, hold route, both exports
     ef-ui     attribution-capture, checkout-form, order page
     ef-test   unit + e2e from §3
4. ef-review   adversarial pass: D2 (can attribution ever 400 a hold?), csvCell on every new
               column, page.tsx still never touches searchParams
5. migrate production → deploy → verify one real tagged booking end to end
6. phase 2 (breakdown card + filter), then phase 3 (link builder) as separate PRs
```

## 5. What this does not solve

- **Cross-device and cross-browser.** A guest who sees the post on a phone and books on a laptop
  is "No link data". Only accounts or ad-platform modelling close that, and attendees have no
  accounts (BLUEPRINT §2).
- **Instagram bio and story links without tags.** `referrerHost` catches some of these as
  `l.instagram.com`. It cannot say which story.
- **Spend and ROAS.** Ad spend lives in Meta Ads Manager. The CSV is what an organizer joins
  against it. A Meta Conversions API integration (sending purchases back to Meta) is a separate,
  larger decision with real consent implications (D5).
- **Old orders.** There is no backfill. Orders taken before the deploy stay NULL, so for the live
  event the "Where did you see this event?" question remains the only source for those bookings.
