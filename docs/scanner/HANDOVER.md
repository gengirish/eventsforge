# Door scanner mobile redesign: handover

**Branch:** `feat/scanner-mobile-redesign`, merged as PR #28 (`934ac3f`) and deployed to production
2026-12-09.
**Phases:** 0 (recon) to 5 (review), 2026-12-09.
**Design reference:** artifact `449bc5b8-30d4-45c0-8b79-76f6a57682aa`.

This is what a reviewer or the next person needs to ship, test or extend the redesign. Phase
detail is in the phase reports. Design decisions are in `RECON.md`, `PROPOSAL-progress.md` and
`PROPOSAL-undo-reentry.md` (that last one is not built).

## What changed for a volunteer

- **One screen, phone first, at 360 and 390 px.**
  - A top bar shows the event, the mode, the sync chip and Exit.
  - An event-wide progress bar.
  - The camera.
  - The last scan, with history.
  - A sticky code box with **Search by name**.
- **Full-screen verdict cards**, always an icon plus a word:
  - Green **Admit** / **Give meal** clears itself after 2 s, with a countdown.
  - Amber **Already in** / **Already collected** says when, by whom, and on which record (this
    phone, the event list, or the server).
  - Red refusals each say something different: **Do not admit**, **Not on this list**,
    **Can't verify**, **Couldn't check**.
  - Violet **Wrong mode** has a Switch button.
  - Every card except green waits for a tap.
- **The order picker:** typing an order reference opens a sheet of that order's tickets, and
  ticked ones are checked in one at a time through the same path as a typed code.
- **Other gates' check-ins** reach this phone with every sync, which runs about once a minute.
  So a ticket admitted at gate 1 reads amber at gate 2 even if gate 2 is offline by then.
- **Search by name**, offline, over the list already on the phone.
- **Accessibility:** one assertive announcer, a focus-trapped card with the page behind it
  `inert`, Esc to dismiss, and focus returned to where it was.

## Where the logic lives

| Concern | File | Rule |
|---|---|---|
| Every verdict | `src/lib/scan-resolve.ts` | Pure, no clock, no network. The screen performs at most one side effect per scan and passes the outcome back in. |
| Card wording | `src/components/scan/verdict-copy.ts` | Pure. `verdict-card.tsx` is layout only. |
| Progress, history, "who is in" | `src/components/scan/scanner-status.ts` | `admissions()` and `revokedIds()` are shared by the progress bar and search. |
| Name search | `src/components/scan/name-search.ts` | Returns codes, never verdicts. |
| Queue durability | `src/components/scan/checkin-sync.ts` | Record before send. A live send owns its entry (`inFlight`). |
| Manifest cache and the delta cursor | `src/lib/scanner-store.ts` | `deltaSince`, `nextDeltaSince()`, `deltaTruncated()`. |

## Server changes (approved: proposals A and B in Phase 3)

These are additive response fields only. There is no migration and no new endpoint.

- **`GET /api/events/[id]/manifest`:** each ticket gains `checkedInAt` and `checkedInBy`, and each
  meal gains `redeemedAt`.
- **`.../manifest/delta`:** gains `checkedIn: {ticketId, checkedInAt, by}[]`.
- **`POST /api/scan/[eventId]/auth`:** gains `eventTitle`, returned only after the PIN matches.
- **"Scanned by" label (`checkedInByLabel()`):** never an email, and capped at 60 characters.

An old cached client ignores the new fields. A new client detects an old server through
`serverCheckIns`.

## Phase 5 review: what was found and fixed

Three independent adversarial reviews covered the server, the logic and queue, and the screen.
Every finding below was checked against the code before it was fixed, and each fix has a test.

| # | Finding | Fix |
|---|---|---|
| 1 | **"List out of date" told volunteers the code was "probably fine — do not turn anyone away".** The key-version check runs before any revoked or HMAC check, so a refunded ticket's QR rewritten from `v1.` to `v2.` reached that card. | Renamed **Can't verify**: no admit language, "don't let anyone in on this code", and **Search by name** (which runs the normal checks) as the way through. Help updated. |
| 2 | **A refusal the server already gave this phone was forgotten.** A rescan before the next delta read green. | `refusedOnPhone()` checks every path: QR, typed, order picker, both meal paths, search badges and progress. A failed entry with no reason (an abandoned lookup) still says nothing about the ticket. |
| 3 | **A drain could send an entry a live scan was still waiting on.** A first scan then read amber "Already in" against the drain's own commit, and a typed lookup was checked in behind a card about to say "Couldn't check". | `SyncDeps.inFlight`: `recordThenSend()` claims the entry before its first await and releases it only once its outcome is written. The drain skips claimed entries. A mutation check confirmed the test fails without this. |
| 4 | **A lookup the phone gave up on could still commit**, so the retry read amber naming this very phone. | `resolveLookupAnswer()` turns that 409 into a green **recovered** admit when all of these hold: an abandoned try for this code, the same operator label, and a time within 10 min. Otherwise the card stays amber. "Couldn't check" no longer claims "nobody was checked in". |
| 5 | **The manifest cut was timestamped after the query**, so a check-in committing in between was never delivered. | `issuedAt` is now taken before the query in both routes, and the phone asks from 60 s before each cut. |
| 6 | **Every delta re-sent every check-in since the download**, and past 10,000 rows the newest never arrived. | The phone keeps a cursor (`deltaSince`) and does a full download when any delta list comes back at the cap. |
| 7 | **An admin's email was shipped to every PIN phone** as the "Scanned by" label. | Labels never fall back to the email; a missing name shows "an organizer". |
| 8 | **The camera kept scanning (and checking people in) behind open sheets.** The card appeared underneath, unseen and unannounced. | A QR sighting is ignored while any `ScanSheet` is open (`scanSheetOpen()`), while a scan is in flight, or while a batch runs. |
| 9 | **A typed scan could overlap a camera scan**, and the first card was replaced before anyone read it. | The busy flag is now a count. Typed input waits its turn, and the code box disables while a scan is working. |
| 10 | Green-card secondary text measured 4.43:1. | Raised to 5.43:1 (`admit-ink/90`). |
| 11 | Small fixes. | Midnight renders `00:00` on every ICU build (`hourCycle: "h23"`). A camera that fails after permission now releases its stream. The "who to find" line on refusal banners is 15 px. |

## Known limits and flags (not fixed)

- **USB or Bluetooth scanners that type into the page.** On amber and red cards, focus sits on
  "Back to scanning", so a scan's Enter dismisses the card. During a green card, a typed scan is
  dropped. Out of scope for a camera-first redesign; fixing it means changing where cards put
  focus.
- **Key rotation:** the manifest carries one `keyVersion`, so tickets under the old key read
  **Can't verify** for as long as a rotation runs, and re-downloading does not help. This
  predates the redesign. The card is now safe (it admits nobody), but a door mid-rotation will
  lean on Search by name.
- **IndexedDB write per poll:** each minute's delta still rewrites the whole cached manifest
  record (needed for `syncedAt`). That is about 2 MB per minute for a 10,000-ticket event.
  Acceptable for now; splitting sync metadata into its own record is a store version bump.
- **Name search has no proof of identity.** The help tells volunteers to check something with the
  name on it. Whether the scanner should ask for that is a product call.
- **The login screen** still has 12 px text and a small home link. This predates the redesign and
  was not touched.
- **Undo and Allow re-entry** are designed (`PROPOSAL-undo-reentry.md`) and not built. They need
  a migration and two endpoints.
- **CI** has not run on this repo since 2026-08-06 (billing). The suites below were run locally.
- **CLAUDE.md** describes the delta cursor, `inFlight`, `refusedOnPhone()` and the scan gates
  under "The scanner screen", inside "The PWA and the door scanner".

## Tests

| Kind | File | Covers |
|---|---|---|
| Unit | `tests/unit/scan-resolve.test.ts` | Every resolver branch, server folds, refusal memory, recovered lookups |
| Unit | `tests/unit/verdict-copy.test.ts` | Every card's words, Can't verify, recovered line, announcements |
| Unit | `tests/unit/scanner-status.test.ts` | Progress, history, `atTime` (incl. midnight) |
| Unit | `tests/unit/name-search.test.ts` | Matching, badges, `admissions()` |
| Unit | `tests/unit/offline-shell.test.ts` | Offline shell caching rules |
| Unit | `tests/unit/scanner-delta-cursor.test.ts` | `nextDeltaSince`, `deltaTruncated`, the label rule |
| Unit (extended) | `scanner-store`, `scanner-meal`, `checkin-queue-flush`, `help-registry` | Cursor persistence, live-send ownership |
| E2E | `tests/e2e/scanner-layout.spec.ts` | Layout, sizes, targets, both widths |
| E2E | `tests/e2e/scanner-verdicts.spec.ts` | Real multi-ticket orders: admit, amber, picker, batch, wrong mode, offline, two phones |
| E2E | `tests/e2e/scanner-a11y.spec.ts` | Announcer, focus, inert, trap, Esc, keyboard sheets, search, 4× throttled timing |
| E2E (extended) | `scanner.spec.ts`, `scanner-rescan.spec.ts` | The earlier scanner flows on the new card |

Last run, 2026-12-09:
- Typecheck and lint clean.
- Unit suite with local Postgres: **2147 passed, 6 skipped, 0 failed**.
- The five scanner e2e specs: **34 of 34 passed**.

```bash
# Local Postgres on 55987 (see CLAUDE.md, "Running the DB-backed suites locally")
U='postgresql://postgres:postgres@127.0.0.1:55987/ef_scanner?schema=public'
export DATABASE_URL="$U" DIRECT_URL="$U"
npx vitest run --hookTimeout=120000 --testTimeout=30000
npx playwright test tests/e2e/scanner*.spec.ts --workers=1
# Screenshots go to each spec's phase folder; redirect a run with:
SCANNER_SHOTS_DIR=docs/scanner/screenshots/final npx playwright test tests/e2e/scanner-{layout,verdicts,a11y}.spec.ts --workers=1
```

## Scripts (all kept)

| Script | What it does |
|---|---|
| `scripts/verify-scan-offline-reload.ts` | Against a production build: download the list, go offline, reload, and scan from cache. |
| `scripts/measure-scan-throttled.ts` | Against a production build: Enter-to-card time and green-card visibility at 1× and 4× CPU. |
| `scripts/next-font-offline-mock.cjs` | Lets `next build` run with no Google Fonts access (`NEXT_FONT_GOOGLE_MOCKED_RESPONSES`). |

The two `.ts` scripts refuse a non-loopback `DATABASE_URL`, seed their own records, and purge
them afterwards. The font mock touches no database.

## Artefacts

- `docs/scanner/screenshots/final/`: 34 screenshots at 390×844 and 360×740, from the run
  above.
- `docs/scanner/screenshots/phase2…phase4/`: each phase's record, left as taken.

## Rollout

1. No migration. Deploy order does not matter.
2. A phone with the old scanner shell cached keeps working: it ignores the new fields.
3. Before the first event on the new scanner, do one real two-phone check at a real door:
   - Admit at A.
   - See amber at B, offline after a sync.
   - Open a sheet and confirm the camera admits nobody behind it.

   Headless Chromium has no camera, which is the reason `scanner.spec.ts` exists in the first
   place.
