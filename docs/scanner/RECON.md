# Door scanner — Phase 0 recon

Read-only map of `/scan/[eventId]` as of `origin/master` @ `c6b87fc` (09/12/2026), written before
the mobile redesign. Branch: `feat/scanner-mobile-redesign`, in the worktree
`.claude/worktrees/scanner-redesign` (the main checkout has uncommitted landing-page work and was
left alone).

Design reference: the 5-screen canvas `https://claude.ai/artifact/9UP3C8fy9GAhyaLxEcZsA9`
(`Main`, `Admit`, `AlreadyIn`, `NotFound`, `OrderPicker`, all 390×844).

---

## 1. Route, components, layout

| Path | Role |
|---|---|
| `src/app/scan/page.tsx` | `/scan` — PIN sign-in. `force-dynamic`, `noindex`. Reads `?event=` (id-shaped only) to pre-fill. PWA `start_url`. |
| `src/components/scan/scanner-login.tsx` | Event ID + Door PIN + optional "Your name" (→ `session.label`). Calls `POST /api/scan/[eventId]/auth`. |
| `src/app/scan/[eventId]/page.tsx` | Thin server shell → `<ScannerScreen eventId>`. No server data, no server auth, on purpose (must render offline). |
| `src/components/scan/scanner-screen.tsx` (1193 lines) | **The whole door UI** — header, mode bar, rejections banner, viewfinder, verdict card, manual entry, plus the verdict *orchestration* (`admit`, `serve`, `showRefusal`, `handlePayload`, `submitManual`). |
| `src/components/scan/scan-mode-bar.tsx` | ENTRY / FOOD radiogroup (`min-h-12`), consequence sentence (`text-xs`), "About these two modes" `HelpLink`. |
| `src/components/scan/scan-mode.ts` | `ScanMode = "entry" \| "food"`, persisted per event in `localStorage` (`ef.scan.mode:<eventId>`); `SCAN_MODE_COPY`. |
| `src/components/scan/session.ts` | `ScannerSession {eventId, eventTitle?, token, expiresAt, label?}` in `localStorage` (`ef.scan.session`); `authHeaders()`. |
| `src/components/scan/use-qr-camera.ts` | Camera + zxing-wasm decode loop. |
| `src/components/scan/use-checkin-queue.ts` | React side of the queue: timers, online/offline, SW message, state for the header. |
| `src/components/scan/checkin-sync.ts` | **Pure** send / classify / drain (`sendEntry`, `drainQueue`, `recordThenSend`, `nextSyncStatus`, `localDuplicateEvidence`). Store and fetch are injected. |
| `src/lib/scanner-store.ts` | IndexedDB manifest + queue, and the **pure** verifiers `verifyAgainstManifest()` / `verifyMealAgainstManifest()` / `hmacMatches()`. |
| `src/app/manifest.ts`, `public/sw.js` | PWA manifest (`start_url: /scan`) and the hand-written service worker. |

There is no `src/app/scan/layout.tsx`; the scanner renders inside the root layout.

Layout of `ScannerScreen` today, top to bottom: header (`"N on the list"` + `Online · all synced`,
Refresh icon `size="sm"`, Exit `size="sm"`) → sync-error strip → `ScanModeBar` → post-flush
rejections → viewfinder (`flex-1`, black) with the verdict as a card absolutely positioned at its
**bottom** → manual-entry form + footer line + `HelpLink`.

## 2. Verdict logic — where it lives

It is split across three layers, and only the first two are pure:

1. **Pure, tested — "is this code real?"** `verifyAgainstManifest(payload, manifest)` and
   `verifyMealAgainstManifest(...)` in `src/lib/scanner-store.ts:399-493`. Refusals:
   `MALFORMED | WRONG_KEY | UNKNOWN | BAD_SIGNATURE | REVOKED | WRONG_TYPE` (+ `ALREADY_REDEEMED`
   for meals, from delta-learned redemptions). Pinned in `tests/unit/scanner-store.test.ts` and
   `tests/unit/scanner-meal.test.ts`.
2. **Pure, tested — "what did the server say?"** `sendEntry()` in `checkin-sync.ts:158-229`
   → `ServerVerdict = confirmed | duplicate | rejected(REFUNDED|WRONG_EVENT|BAD_SIGNATURE) | queued`.
   Pinned in `tests/unit/checkin-queue-flush.test.ts` (27 tests).
3. **Not pure, untested in unit tests — "what does the screen show?"** Inside the component:
   `admit()` (`scanner-screen.tsx:202`), `serve()` (`:254`), `showRefusal()` (`:317`),
   `handlePayload()` (`:371`), `submitManual()` (`:629`). This is where local-duplicate-first,
   the 3 s same-payload debounce, typed-code resolution, the online server lookup and all copy
   decisions happen. It is covered only by e2e (`scanner-rescan.spec.ts`).

**Phase 1's `resolveScan()` should be extracted from layer 3**, composing layers 1–2, not
replacing them. The server (`src/lib/checkin.ts`) stays the arbiter: it re-verifies the QR HMAC and
latches with `UPDATE … WHERE checkedInAt IS NULL AND status='ISSUED'`. No UI path marks a ticket
checked in; the only writers are the queue drain and `recordThenSend()` posting to that route.

### Entry vs Food

| | Entry | Food |
|---|---|---|
| Verifier | `verifyAgainstManifest` | `verifyMealAgainstManifest` |
| QR subject | `{ticketId}` | `meal:{couponId}` (namespace inside the MAC) |
| Typed code | `EF-XXXXXX-NN` | `EF-XXXXXX-NN-M` (`MEAL_CODE_SUFFIX`, `meal-coupons.ts:217`) |
| Latch route | `POST /api/tickets/[id]/checkin` | `POST /api/coupons/[id]/redeem` |
| Local duplicate | `findLocalCheckin` (by ticket id, and by typed code) | `findLocalRedemption` (by coupon id) |
| Cross-device duplicate offline | **none** — manifest carries no check-in state | `redeemedMeals` from the delta |
| Unknown typed code | online → server lookup (8 s), offline → refuse | refuse, **never** a server lookup (deliberate) |
| Wrong kind | `WRONG_TYPE` → violet "Wrong scanner mode", not red | same |
| Green headline | "Let them in" | "Give the meal" |

## 3. Offline store, download, sync, conflicts

**No library** — raw IndexedDB, DB `eventsforge-scanner` **v1**, two stores
(`scanner-store.ts:39-200`). The file deliberately never bumps `DB_VERSION`; old records are
defaulted on read by `hydrate()`. Any new field (e.g. Phase 3's re-entry entries) must follow that
rule — no `onupgradeneeded` migration on a door phone.

- **`manifest`** (keyPath `eventId`): `CachedManifest {keyVersion, issuedAt, ttlSeconds, tickets[],
  meals[], revoked[], redeemedMeals[], cachedAt}`. `ManifestTicketDto` is exactly
  `{id, hmac(24 chars), code, name, tierName}` — **no order reference, no buyer, no phone, no email,
  no check-in state.** The DTO comment (`_dto.ts:581`) says so on purpose: "this leaves the
  building on a shared door device".
- **`queue`** (keyPath `id`, indexes `by_status`, `by_event`): `QueuedCheckin` write-ahead log,
  `status pending|sent|failed`, `admittedLocally`, `acknowledged`, `alreadyCheckedInAt`, `by`.
  `sent` entries kept 12 h (`SENT_RETENTION_MS`) as the device's memory of who came in.

**Download** (`scanner-screen.tsx:472-604`): on mount the cached list is shown at once, then
`sync()` runs: full download (paged by `nextCursor`, ≤50 pages × 10k) if no cache or past
`ttlSeconds` (12 h), else `GET …/manifest/delta?since=<issuedAt>` folding in
`added`/`renamed`/`revoked`/`mealsAdded`/`redeemed`. Re-run on every `online` event. The Refresh
icon forces a full download.

**Sync** (`use-checkin-queue.ts`, `checkin-sync.ts`): record first, always; then a 900 ms server
window (`SERVER_WAIT_MS`). Drain triggers: `online`, SW `EF_DRAIN_QUEUE` (Background Sync relay),
2.5 s after an unanswered scan, 3→6→12→24→30 s backoff while pending, 30 s interval backstop.

**Conflict handling** (`checkin-sync.ts:13-27`): 2xx → `sent`; **409 → `sent`** with when/by (a
replay is success); 403 → `failed` + reason, and if it had been `admittedLocally` it surfaces in the
red "Admitted on a ticket the server refused" banner until "Got it"; 401/408/429/5xx → stays
`pending`; network → `pending`, drain stops.

## 4. Codes and how orders relate to tickets

```
Order.reference   EF-XXXXXX        6 chars from "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"   checkout.ts:208,459
Ticket.code       EF-XXXXXX-NN     ticketCodeFor(reference, i) = `${reference}-${i+1:02}` checkout.ts:481
MealCoupon.code   EF-XXXXXX-NN-M
```

**A ticket code is its order reference plus `-NN`.** So "which tickets belong to order
`EF-7QFYQQ`" is answerable **from the manifest already on the phone**: every `code` starting
`EF-7QFYQQ-`. F2 and most of the order picker need no API change.

What the manifest cannot answer: the buyer's name, refunded/voided siblings (only `ISSUED` rows
ship, so "Ticket X of Y" is "of the Y still valid"), and whether a sibling was checked in on
**another** device.

Two facts that change Phase 1/3 details:

- **The alphabet has no `0`, `1`, `I` or `O`.** In the 6-char reference part, a typed `O`, `0`,
  `I` or `1` is always a misread, so the brief's "treat O↔0 and I↔1 as matches" rule can never
  produce a hit there. Plain edit distance 1 already covers single misreads like `8↔B`, `5↔S`,
  `2↔Z`. The `-NN` suffix *does* contain `0`/`1`, so any normalisation must be positional. A useful
  version: map `O→0` and `I→1` only in the suffix, and treat `0/O` and `1/I` in the reference part
  as "a misread, so suggest".
- **Normalisation today** is only `trim().toUpperCase()` (`scanner-screen.tsx:631`). It does not
  strip inner spaces, add a missing `EF-`, or recognise an order reference.

## 5. Camera / QR

`zxing-wasm/reader` (`readBarcodesFromImageData`, QR only, `tryHarder: false`). The WASM binary is
self-hosted as `public/zxing_reader.wasm`, gitignored and copied by `scripts/sync-zxing-wasm.mjs` on
`postinstall`/`build`, and the service worker caches it first. `getUserMedia({facingMode: {ideal:
"environment"}, 1280×720})`; it decodes every 160 ms on a 640 px offscreen canvas.

- **Started only by the "Start camera" button** (`scanner-screen.tsx:940-958`). No auto-start
  (F4).
- No `visibilitychange` handling: the stream keeps running in a hidden tab. Stopped only on unmount
  or Exit.
- No torch, no camera switch, no device enumeration.
- Errors map to `denied` (NotAllowed/Security) and `unavailable` (no API, NotFound,
  Overconstrained, other).

## 6. Tests, how to run them, seed data

| File | Tests | Covers |
|---|---|---|
| `tests/unit/scanner-store.test.ts` | 15 | verifier refusals, truncated-HMAC relationship |
| `tests/unit/scanner-meal.test.ts` | 30 | food verifier, WRONG_TYPE, redemptions, legacy records |
| `tests/unit/checkin-queue-flush.test.ts` | 27 | classify/drain/backoff/recordThenSend (in-memory store) |
| `tests/unit/checkin.test.ts` | 10 | `checkInTicket()` |
| `tests/unit/checkin-concurrency.test.ts` | 2 | latch under concurrency (DB-gated) |
| `tests/e2e/scanner.spec.ts` | 16 | PIN, manifest, delta, check-in, 409 replay, manual code — **API level** |
| `tests/e2e/scanner-rescan.spec.ts` | 14 | **UI**: rescan amber, unknown code, offline then flush |
| `tests/e2e/scanner-prefill-and-utr-hint.spec.ts` | 14 | `?event=` pre-fill |

```bash
npx vitest run tests/unit/scanner-store.test.ts tests/unit/scanner-meal.test.ts tests/unit/checkin-queue-flush.test.ts
# e2e needs a LOCAL Postgres (playwright.config.ts refuses a remote DATABASE_URL):
docker run -d --name ef-e2e -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=eventsforge \
  -p 55987:5432 postgres:17 -c max_connections=300
export DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:55987/eventsforge' DIRECT_URL="$DATABASE_URL"
npx prisma migrate deploy
npx playwright test tests/e2e/scanner-rescan.spec.ts --workers=1
```

**Seed data:** none is scanner-specific. The e2e specs seed their own org/event/tickets/PIN through
`seedOrg` / `seedTicket` in `tests/e2e/helpers.ts` and `PUT /api/events/[id]/scanner-pin`.
`scripts/qa-2026-12-06-seed-scenarios.mjs` is the precedent for a local-only, dry-run-by-default,
loopback-refusing seed script. Phase 2 needs a new script in that mould (one event, a multi-ticket
order, a meal tier, a door PIN) so the screenshots have something to show.

**The UI specs are tied to the current copy and roles** (`"1 on the list"`, `getByRole("status")`,
textbox `"Ticket code"`, button `"Check in"`). Phases 2–3 will break them; they must be **updated,
not deleted** (hard rule 4).

## 7. Data flow

```mermaid
flowchart TD
  subgraph Phone["Door phone (offline-capable)"]
    CAM["use-qr-camera<br/>zxing-wasm, 160 ms"] -->|payload| HP["handlePayload<br/>(3 s same-payload debounce)"]
    MAN["Manual entry<br/>trim + upper"] --> SM["submitManual"]
    HP --> V{"verify*AgainstManifest<br/>(pure)"}
    SM -->|code in list| V2["find by code"]
    V -->|refusal| RF["showRefusal → card"]
    V -->|ok| LD{"local duplicate?<br/>findLocalCheckin"}
    V2 --> LD
    LD -->|yes| AMB["amber card<br/>(this phone's record)"]
    LD -->|no| RTS["recordThenSend<br/>1. enqueue (IndexedDB)<br/>2. POST, 900 ms window"]
    SM -->|"not in list, online"| LK["lookupCode<br/>8 s, abandon on silence"]
    RTS --> SV{"ServerVerdict"}
    LK --> SV
    SV -->|confirmed / queued| GRN["green card, 3.2 s"]
    SV -->|duplicate 409| AMB
    SV -->|rejected 403| RED["red card"]
    Q[("IndexedDB<br/>eventsforge-scanner v1<br/>manifest · queue")]
    RTS --> Q
    DR["drainQueue<br/>online / SW sync / backoff / 30 s"] --> Q
  end
  subgraph Server
    MF["GET /api/events/:id/manifest<br/>ISSUED only, paged"]
    DL["GET …/manifest/delta?since"]
    CI["POST /api/tickets/:id/checkin<br/>conditional UPDATE"]
    RD["POST /api/coupons/:id/redeem"]
    AU["POST /api/scan/:eventId/auth<br/>PIN → token"]
  end
  MF -->|full sync| Q
  DL -->|added/renamed/revoked/redeemed| Q
  RTS --> CI
  DR --> CI
  DR --> RD
```

## 8. The testing findings, traced to code

| # | Finding | Cause in code | Can it be fixed client-side only? |
|---|---|---|---|
| F1 | Red/amber auto-dismiss | `VERDICT_MS = 3200` applied to **every** verdict (`scanner-screen.tsx:102, 141-145`). The ~6 s observed is most likely 3.2 s plus the wait before the card appears (900 ms window, up to 8 s for a typed unknown code). | Yes |
| F2 | `EF-7QFYQQ` → "not one of ours" | Typed code misses the manifest, so the app posts `lookupCode` → server `findFirst({code})` → null → 403 `BAD_SIGNATURE` (`checkin.ts:106`) → `rejectionCopy` → "This code is not one of ours." (`scanner-screen.tsx:1192`). | **Yes** — prefix-match the manifest (§4). |
| F3 | Small verdict at the bottom | Absolute card at the bottom of the viewfinder section, `text-2xl` headline (`:985-1073`). | Yes |
| F4 | Camera needs a tap | `start()` only on "Start camera" click (`:953`). | Yes |
| F5 | "4 on the list", no progress | `manifest.tickets.length` (`:751-755`); no check-in state anywhere on the phone except its own queue. | **Only partly** — see §10. |
| F6 | 12 px text, 16 px help links, 36 px buttons | `text-xs` throughout; `HelpLink` is `text-xs` + `size-3.5` icon; `Button size="sm"` = `h-9` (36 px) (`ui/button.tsx:48`). | Yes |
| F7 | No search / did-you-mean / undo / re-entry | Not built. Search and did-you-mean are client-side; **undo and re-entry need backend** (§10). | Partly |

"Working correctly" today and to keep: an empty field disables the button (`:1098`), codes are
upper-cased, a duplicate shows time + device (`localDuplicateEvidence`), and an unknown code is
rejected.

## 9. Where the brief and this repo disagree

Flagged now rather than at the phase that trips over them:

- **`main` → `master`.** The default branch is `master`; the draft PR targets that.
- **No Turborepo or `@intelliforge/*` packages.** This is a single Next.js 16 monolith (CLAUDE.md
  "Architecture"); new modules go under `src/lib/` and `src/components/scan/`.
- **Palette.** The repo's tokens are not the brief's hexes: `--canvas #0a0b1e`, `--surface #111827`,
  `--line` = 8% white, `--violet-glow #6366f1` ("glows… never text"), `--positive #00c758`,
  `--critical #ff6568`. The brief's verdict colours (`#22C55E`/`#FBBF24`/`#B91C1C` with dark/white
  text) are full-bleed *backgrounds*, which the current tokens are not designed for. Proposal: add
  scanner-scoped tokens (`--verdict-admit-bg` etc.) in `globals.css` rather than hard-coding hexes,
  per the "Tailwind v4 only, no inline style for anything themeable" rule. That is a DESIGN.md
  entry too. Fonts already match: Source Sans 3 + JetBrains Mono, plus Plus Jakarta Sans as
  `--font-display`, which the scanner headings currently use.
- **The proposed `resolveScan` union is coarser than the existing refusals.** The brief has
  `admit | already_in | not_found | order_match | wrong_event | food_coupon_used`. The repo keeps
  `WRONG_KEY` ("re-download") apart from `BAD_SIGNATURE` (forgery), `UNKNOWN` ("your list may be
  old — don't turn anyone away", from the 2026-08-08 incident where 96% of an event read "Do not
  admit") and `WRONG_TYPE` ("wrong scanner mode", deliberately not red), and tests pin each one.
  Recommendation: keep those as a `reason` on `not_found` (or as their own variants), and add
  `wrong_mode`, `revoked` and `no_list`. Collapsing them would undo specific production fixes.
- **`wrong_event` is not decidable offline.** A ticket from another event is simply absent from
  this event's manifest (same signing key across events), so locally it is `UNKNOWN`. Only the
  server's 403 `WRONG_EVENT` can say so. `resolveScan` can return it only from a server verdict.
- **"Door · staff name".** There is one free-text field, `session.label` ("Your name" at sign-in,
  also what the server records as `pin:<label>`). There is no door name. The design's
  "Main door · Girish" would need a second sign-in field or a convention like `Main door · Girish`
  typed into the one box.
- **"Vercel preview with seed data only."** `.env.local` here is production, and preview
  deployments may share the production database. Unless a preview is confirmed to point at a
  separate Neon branch, Phases 2–5 run on local dev + the docker Postgres only.
- **Feature flags.** There is no flag system. For "UI behind a flag set off", the lightest fit is a
  `NEXT_PUBLIC_SCANNER_UNDO_REENTRY` env constant read once in `scan-mode.ts`-style config. The
  Vercel Flags SDK would be a new dependency; ask first.
- **Haptics on iOS.** `navigator.vibrate` does not exist in iOS Safari. The patterns will be
  Android-only; iOS gets the visual + `aria-live` cue (feature-detect, which the code already does).
- **Torch.** `MediaStreamTrack.applyConstraints({advanced:[{torch:true}]})` works on Android Chrome.
  On iOS it is not dependable, so the button is shown only when `getCapabilities().torch` is true.
- **`CHANGELOG.md` does not exist**, and `docs/scanner/` is new (this file). Repo convention
  also requires the **help articles** to change in the same PR as the behaviour they describe:
  `src/content/help/door/{what-each-verdict-means,entry-vs-food-mode,download-the-list-and-scan-offline,install-the-scanner-and-sign-in}.mdx`.
  Phase 5's README is not a substitute for those.
- **Removing "About these two modes"** removes the only in-product link to
  `door/entry-vs-food-mode`. Fine, but `help-registry.test.ts` does not require an inbound link, so
  nothing will catch an article that becomes unreachable. Keep it reachable from History or the
  sync sheet.

## 10. Risks

1. **Offline cold start may be broken today (pre-existing, unverified).** `public/sw.js` precaches
   only `/scan` and `/offline`; navigations are network-first and **cache nothing**, and RSC fetches
   go untouched. Reading the code, a door phone that reloads `/scan/<eventId>` (or has the tab
   evicted, or opens the installed app and is client-routed there) with no signal falls back to
   `/offline`, even though the manifest and queue are safe in IndexedDB. Hard rule 3 makes this
   worth verifying in Phase 2 with an offline-reload Playwright check before any redesign ships.
2. **Progress (F5) cannot be honest from the local store alone.** The queue knows only this
   phone's scans. With two doors, or a phone that re-signed in, "N of M checked in" from local data
   is an undercount presented as a fact. Options for approval in Phase 2: (a) label it "N checked in
   on this phone"; (b) add `checkedInAt` per ticket to the manifest and a `checkedIn[]` list to the
   delta. (b) is a contract change to existing endpoints, not a new one, and it also fixes the bigger
   gap in the table above: a ticket admitted at door A reads green at door B while B is offline.
3. **Name/phone search needs data the manifest withholds on purpose.** Names are there; phones are
   not, by design (`_dto.ts:581`). Last-4 phone search means shipping at least `phoneLast4` per
   ticket to every door device. This is a privacy decision for you, not a technical one.
4. **Order picker "bought by" and "Paid"** are not in the manifest. "Paid" is redundant (only
   ISSUED tickets of paid orders ship). The buyer name would need a manifest field; without it the
   sheet can list attendee names only.
5. **Undo and re-entry have no backend.** There is no un-check-in path, and `Ticket` has one
   `checkedInAt`. Both need a schema change (an append-only check-in event/audit table), a new
   endpoint and a new queue `kind` that drains correctly offline. Per the brief: propose, then stop
   (Phase 3).
6. **Debounce semantics.** The brief's 1.5 s camera debounce is shorter than today's 3 s; and
   `changeMode()` deliberately resets it. Keep that reset.
7. **`role="status"` with `aria-live="assertive"`** on the verdict (`:986`): `status` implies
   polite. Full-screen verdicts should use `role="alert"` or a dedicated assertive live region that
   is always mounted (a live region inserted with its content is often not announced).
8. **Shared `node_modules`.** Phases 1+ need dependencies in this worktree. The memory note on
   junctions applies: either `npm ci` here, or a junction that is unlinked with the `.ps1` recipe
   before `git worktree remove`.

## 11. Decisions I need before the phases that use them

| For | Question | My recommendation |
|---|---|---|
| Phase 1 | Keep the existing refusal reasons inside `resolveScan` rather than collapsing to the brief's six? | Yes (§9) |
| Phase 2 | Progress: "on this phone" label, or extend manifest + delta with check-in state? | Extend (fixes the cross-door gap too); proposal comes with Phase 2 |
| Phase 2 | Verdict colours as new CSS tokens + DESIGN.md entry? | Yes |
| Phase 4 | Ship `phoneLast4` and/or `buyerName` in the manifest? | Buyer name yes; phone last-4 only if you accept it on shared devices |
| Phase 3 | Feature-flag mechanism | `NEXT_PUBLIC_` env constant, no new dependency |

## 12. Phase 1 plan (on "go")

1. `npm ci` in the worktree (no junction).
2. New pure module `src/lib/scan-resolve.ts`: `normalizeScanInput()` (trim, upper, strip spaces,
   add `EF-`, positional O/0 and I/1 handling), `resolveScan(input, store, mode)` returning a
   Zod-typed discriminated union that composes `verify*AgainstManifest`, the local-queue evidence
   and order-prefix matching (`order_match` lists siblings with local status; it **never** admits),
   plus a `ScanDebouncer` (identical input within 1.5 s ignored) and a `verdictPersistence(kind)`
   policy (`admit` → auto-resume after a configurable 2000 ms; everything else → sticky).
3. Wire `scanner-screen.tsx` through it with minimal UI change: sticky non-green cards dismissed by
   a tap/button; typed order references no longer reach `lookupCode`.
4. `tests/unit/scan-resolve.test.ts`: every branch (lowercase, missing prefix, inner spaces, order
   code, ticket from another event via server verdict, revoked, wrong key, wrong mode, meal used,
   double-fire within 1.5 s, and a different code within 1.5 s **not** swallowed). Update
   `scanner-rescan.spec.ts` only where the sticky-verdict change requires it.
5. Report with test output and a diff summary, then stop.
