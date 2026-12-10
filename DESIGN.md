# DESIGN.md — EventsForge

The visual contract. Written before the rework so that "it drifted back to a default" is a
diff against this file rather than a matter of opinion.

**Direction, in one sentence:** EventsForge wears the IntelliForge brand — a deep navy canvas
lit by an indigo→violet gradient, with amber as the signature highlight, soft glow depth, and
pill geometry.

**This replaces the previous light "colour-blocking on warm paper" system entirely.** Every
value below was lifted from `intelliforge.tech`'s own stylesheet rather than approximated:
`--color-background: #0a0b1e`, `--color-forge: #f59e0b`, `linear-gradient(135deg,#6366f1,#8b5cf6)`,
Plus Jakarta Sans / Source Sans 3 / JetBrains Mono.

**Dark first, light available.** Until 2026-12-09 this read "dark only". The dark navy surface
is still the brand and still the default: a visitor who has never touched the switcher sees
exactly what they saw before it existed. A light theme now exists alongside it (§2.1), chosen per
browser from a Light / Dark / Match-device control. The original warning still holds, and it is
why the light theme is built the way it is: two half-resolved surfaces is how a product ends up
looking like neither. So light is not a second design. It re-points the same token names in
`globals.css`, and a component that branches on the theme is a bug.

**CSS strategy: Tailwind v4 only.** Category colours stay **static** class strings — a v4
`@theme` utility built as `` `bg-cat-${slug}` `` is generated JIT, never appears in scanned
source, and is purged silently in production.

---

## 1. Visual Theme and Atmosphere

Engineered and premium, not playful. The canvas is near-black navy with a barely-there indigo
grid and soft radial glows behind focal points — the same atmosphere as the parent site, which
reads as "infrastructure that works" rather than "consumer marketplace".

Depth is **light**, not geometry: surfaces lift by getting fractionally brighter and by casting
a coloured glow, never by hard borders or offset blocks. Nothing on this canvas has a 1.5px
black outline.

**The one deliberate exception is the ticket QR.** It sits on a solid white plate at full
opacity, because it is scanned at a venue door in daylight by a cheap camera, and a QR on a
dark translucent surface is a QR that fails when it matters most. Brand yields to the scanner
exactly once, and this is where.

The plate does carry one piece of brand: `Powered by IntelliForge`, baked into the PNG under the
three ticket lines (`src/lib/qr-label/`). That is not a walk-back of the rule — it is set in the
smallest type on the plate and in grey (`#7a7a7a`), it never touches the symbol or its quiet
zone, and it exists because the image is meant to be screenshotted and forwarded, where a page
footer cannot follow it. Anything louder than that here is wrong.

## 2. Colour Palette and Roles

| Token | Value | Role |
|---|---|---|
| `--canvas` | `#0a0b1e` | Page background. The parent brand's exact `--color-background`. |
| `--surface` | `#111827` | Cards, panels. Their `--color-navy-light`. |
| `--surface-sunk` | `#080915` | Wells, table headers, inset areas. |
| `--surface-raised` | `rgba(255,255,255,0.04)` | Overlay elevation on top of any surface. |
| `--ink` | `#e5e7eb` | Primary text. 15.71:1 on canvas. |
| `--ink-muted` | `#a8b0c0` | Secondary text, metadata. 8.93:1. |
| `--ink-faint` | `#8a93a6` | Placeholders, disabled. 6.30:1 — still readable, unlike a true faint. |
| `--line` | `rgba(255,255,255,0.08)` | Hairlines. |
| `--line-strong` | `rgba(255,255,255,0.14)` | Container borders, focused inputs. |
| `--violet-from` | `#4f46e5` | Primary gradient start. |
| `--violet-to` | `#7c3aed` | Primary gradient end. |
| `--violet-glow` | `#6366f1` | Glows, focus rings, grid lines. Never carries text. |
| `--violet-text` | `#a685ff` | Violet *as text* on dark. 6.87:1. |
| `--forge` | `#f59e0b` | **The signature.** Wordmark, key highlights, one accent per screen. |
| `--positive` | `#00c758` | On sale, paid, checked in. 8.62:1. |
| `--warning` | `#f99c00` | Low stock, expiring hold. 9.06:1. |
| `--critical` | `#ff6568` | Sold out, failed, destructive. 6.77:1. |

**Why the gradient is not the brand's exact `#6366f1 → #8b5cf6`.** White on those measures
4.47:1 and 4.23:1 — below 4.5:1, and button labels at 15px semibold do not qualify as WCAG
large text. `#4f46e5 → #7c3aed` is one step darker on the same indigo→violet ramp, visually
indistinguishable as a gradient on dark, and measures 6.29:1 and 5.70:1. The lighter brand
values are retained for glows and for violet *text*, where they are measured the other way and
pass comfortably.

**Two accents, two jobs.** Violet is the primary action — buttons, focus, selection. Amber is
the signature — the wordmark, the one number worth looking at, the "on sale now" pulse. If a
screen has two amber elements, one of them is wrong.

**Category system** — nine hues, unchanged in intent from the previous system and re-measured
against `#0a0b1e`. All nine carry **ink text** (`#0a0b1e`) and clear 7.5:1.

`ENTERTAINMENT #FF6FB0` · `TECH #7CA5FF` · `BUSINESS #5EDCCB` · `WORKSHOP #B79BFF`
`SPORTS_FITNESS #FFC94D` · `TRAVEL_ADVENTURE #5FD98A` · `COMMUNITY #FF9257`
`EDUCATION #9FB0C4` · `OTHER #BDB8B0`

### 2.1 The light theme

`[data-theme="light"]` in `src/app/globals.css` re-points the tokens above. next-themes writes
the attribute on `<html>` from an inline script before first paint
(`src/components/theme-provider.tsx`); the control is `src/components/theme-switcher.tsx`, in the
public footer, the dashboard header and the operator console header. The choice is stored per
browser in `localStorage` (`ef-theme`), not per account.

| Token | Light value | canvas · surface · sunk |
|---|---|---|
| `--canvas` | `#f6f6fb` | — |
| `--surface` | `#ffffff` | — |
| `--surface-sunk` | `#eceef5` | — |
| `--surface-raised` | `rgba(0,0,0,0.035)` | — |
| `--ink` | `#111827` | 16.47 · 17.74 · 15.30 |
| `--ink-muted` | `#4b5263` | 7.26 · 7.82 · 6.74 |
| `--ink-faint` | `#5f6678` | 5.33 · 5.74 · 4.95 |
| `--line` / `--line-strong` | black at 9% / 16% | — |
| `--violet-text` | `#6d28d9` | 6.60 · 7.10 · 6.13 |
| `--forge` | `#a14a06` | 5.57 · 6.00 · 5.18 |
| `--positive` | `#15703a` | 5.72 · 6.16 · 5.31 |
| `--warning` | `#9a4a08` | 5.81 · 6.26 · 5.40 |
| `--critical` | `#b91c1c` | 6.01 · 6.47 · 5.58 |

Every ink clears 4.5:1 on the **worst** of the three surfaces. The rules:

- **Amber drops a long way.** `#f59e0b` on white is 2.1:1, so light `--forge` is `#a14a06`.
  Text *on* an amber fill reads `--forge-ink` (`#0a0b1e` dark, `#ffffff` light), never
  `--canvas`, which is near-white in light.
- **Unchanged:** the violet gradient (white on it is 6.29 / 5.70:1 on any canvas), `--violet-glow`
  (rings, 4.15:1 on the light canvas, above the 3:1 non-text floor), the nine category fills
  (they carry their own fixed dark ink), the white QR plate, and an organizer's `--org-accent`
  (decorative only; `brandForeground()` picks its own text colour).
- **The door scanner is always dark.** `/scan` and `/scan/*` set `forcedTheme="dark"`, so its
  portalled sheets follow as well. The `--scan-*`, `--verdict-*` and `--status-*` tokens have no
  light values, by design (§4 "Door scanner"). The stored choice comes back when the visitor
  leaves the scanner.
- **`dark:` means the chosen theme, not the OS.** `globals.css` redefines the variant on
  `[data-theme="dark"]`. Prefer a token over `dark:` regardless.
- **Out of scope:** `global-error.tsx` stays dark (it renders outside the root layout, from
  literals), and so do emails, OG images and the PWA manifest colours, whose `start_url` is the
  scanner.

## 3. Typography Rules

Three families, exactly as the parent brand ships them.

- **Display — Plus Jakarta Sans**, 700/800. Headings and the wordmark.
- **Body — Source Sans 3**, 400/600. Everything read rather than scanned.
- **Mono — JetBrains Mono**, 500/700. **Every number**: prices, seat counts, ticket codes,
  order references, dates. This replaces the previous system's use of the display face for
  numerals and is a straight upgrade — JetBrains Mono is genuinely tabular, and a ticket code
  in mono reads as a code rather than as prose.

**All three are self-hosted** from `src/app/fonts/` through `next/font/local` (since 2026-12-07),
never fetched from Google at build time. Each family is two files, Google's `latin` and `latin-ext`
subsets, and **`₹` lives only in `latin-ext`**. Dropping that file, or putting a fallback ahead of
it in a stack, silently sets every rupee sign in Arial. `src/app/layout.tsx` explains the order, and
`tests/e2e/self-hosted-fonts.spec.ts` asserts it.

| Level | Family | Size (mobile → desktop) | Weight | Tracking | Leading |
|---|---|---|---|---|---|
| Display | Plus Jakarta Sans | 40px → 68px | 800 | `-0.03em` | 1.02 |
| H1 | Plus Jakarta Sans | 30px → 40px | 700 | `-0.02em` | 1.1 |
| H2 | Plus Jakarta Sans | 22px → 26px | 700 | `-0.015em` | 1.2 |
| H3 | Plus Jakarta Sans | 17px → 19px | 700 | `-0.01em` | 1.3 |
| Body | Source Sans 3 | 15px → 16px | 400 | `0` | 1.65 |
| Small | Source Sans 3 | 13px | 400/600 | `0` | 1.5 |
| Label | Source Sans 3 | 11px | 700 | `0.1em` uppercase | 1.2 |
| Numeric | JetBrains Mono | inherit | 500/700 | `-0.02em` | — |

## 4. Component Stylings

**Button — primary.** `linear-gradient(135deg, var(--violet-from), var(--violet-to))`, white
text 600, **pill** radius, no border. Rest: `0 1px 2px rgba(0,0,0,.4)`. Hover:
`translateY(-1px)` plus a violet glow `0 6px 20px -6px var(--violet-glow)`. Active:
`translateY(0) scale(.98)`. Focus-visible: 3px `--violet-glow` ring at 2px offset.

**Button — signature.** Solid `--forge`, ink text. Same geometry. One per screen at most.
**Button — outline.** Transparent fill, `--line-strong` border, ink text; hover raises to
`--surface-raised`.
**Button — ghost.** No border; hover background only.
All sizes ≥44px tall. `sm` (36px) is for dense dashboard toolbars only.

**Card / panel.** `--surface`, 1px `--line`, radius `lg` (16px), `0 1px 3px rgba(0,0,0,.5)`.
Interactive cards add a violet glow and `translateY(-2px)` on hover.

**Event card.** As above plus a 3px full-height category bar down the left edge and, when there
is no banner, a 56px category band. The date block is JetBrains Mono 700 on `--surface-sunk`.

**Input.** `--surface-sunk`, 1px `--line`, radius `md` (12px), 44px min height, `text-base` at
every breakpoint (under 16px triggers iOS zoom-on-focus that never reverses). Focus: border to
`--line-strong` plus a 3px `--violet-glow` ring. Error: `--critical` border, message below the
field.

**Table.** Header `--surface-sunk` in Label style. Rows separated by 1px `--line`, no zebra.
Hover raises to `--surface-raised`. Numeric columns right-aligned JetBrains Mono.

**Badge.** Pill, Label style, 1px border in its own colour over a 12% fill. Status is always
word + colour, never colour alone.

**Composer row.** The one place a control has no visible label — `/dashboard/events/new`, built
from `src/components/dashboard/composer-parts.tsx`. Rows are grouped in a `--surface` panel at
radius `lg` and separated by 1px `--line`; the border and the sunk fill belong to the *panel*,
never to each control inside it, which is the whole visual difference from **Input**. Rows keep
the 44px minimum and `text-base`.

Two rules, and neither is stylistic:

- **The visual label goes; the accessible label never does.** Every row still renders a real
  `<Label htmlFor>` — `sr-only` on a chromeless row, drawn on an options row — and wires
  `aria-describedby` / `aria-invalid` through the same `fieldA11y()` the labelled forms use.
  Placeholder-as-label is the single most common way one of these forms becomes unusable with a
  screen reader, and a chromeless design is exactly the thing that invites it.
- **This shape does not spread.** Labelled `Field` rows (`form-parts.tsx`) remain the default
  for every other dashboard form. A composer earns the trade because it is the first screen a
  new organizer meets and fourteen labelled fields is the thing being fixed; a settings form
  read once a quarter earns nothing by hiding its labels.

**Door scanner.** `/scan/[eventId]` (`src/components/scan/`) is the one surface with its own
palette, because it is used one-handed, at arm's length, in a dark venue, by a volunteer who did
not choose this app. Its tokens are `--scan-*` and `--verdict-*` in `globals.css`, each annotated
with its measured contrast; **nothing outside `src/components/scan/` uses them.**

- **Verdicts are a colour, an icon and a word — never colour alone.** Admit `--verdict-admit` on
  `--verdict-admit-ink` (6.54:1), already in `--verdict-repeat` / `-ink` (8.97:1), do not admit
  `--verdict-refuse` / `-ink` (6.47:1).
- **A verdict is a full-screen card** (`verdict-card.tsx`): icon disc, the word in capitals (CSS
  only), the name, chips, then boxed detail on a panel tone — `--verdict-repeat-panel` (#fde68a,
  repeat-ink on it 12.3:1) on amber, `--verdict-refuse-panel` (#7f1d1d, white on it 10.2:1) on
  red. "Did you mean" rows are white cards inside the red. The middle scrolls, the buttons never
  do. **The words live in `verdict-copy.ts`, not in the card** — one pure function with a test per
  wording rule.
- **Only green moves on its own**, with a visible countdown bar (`@keyframes verdict-countdown`,
  duration taken from `ADMIT_RESUME_MS`, still under reduced motion). Every other card says
  "Stays until you tap".
- **One assertive voice.** Verdicts are announced from a single always-mounted
  `aria-live="assertive"` region filled by `verdictAnnouncement()`; the card itself is not a live
  region (one that mounts already filled is read unreliably). While a card is up the page behind
  is `inert`, Tab wraps inside the card, Esc dismisses, and focus returns to where it was —
  `ScanSheet` does the same for every sheet, since none has a Radix trigger to return to.
- **Status tones are tokens too** — `--status-ok-*`, `--status-wait-*`, `--status-off-*` for the
  sync chip and the queue banners, `--scan-sunken`, `--scan-bar*`, `--scan-link*` for the
  surfaces. No hex literal remains in `src/components/scan/`.
- **`--scan-accent` (#6366f1) never sits under white text** — that pair measures 4.47:1. Filled
  controls (the active mode segment, the Check in button) use `--scan-accent-strong` (#4f46e5,
  6.29:1). The accent itself is for fills with no text: the progress bar, rings.
- **Floors, all of them hard:** every control ≥44px, body text ≥15px, secondary text ≥13px
  (`text-[13px]`, never `text-xs` here), contrast ≥4.5:1.
- **Mode is a segmented control, not a band.** Entry is indigo, Food coupon is `--brand` amber,
  and the active segment is filled — shape, word and colour, so it survives greyscale.

## 5. Layout Principles

- Spacing scale: `4 · 8 · 12 · 16 · 24 · 32 · 48 · 64 · 96`. Nothing between.
- Section rhythm: 64px mobile, 96px desktop.
- Content width 1200px public, 1440px dashboard. Text columns ≤68ch.
- Listings 1 → 2 @768px → 3 @1152px.
- **Radius scale, four tiers:** `sm 8px` · `md 12px` · `lg 16px` · `xl 24px`, plus `pill`.
  Pill is for buttons, chips and badges — that is the parent brand's geometry and it is not
  optional. Surfaces use `lg`/`xl`. Nothing invents a fifth value.

## 6. Depth and Elevation

Light, not geometry. Four levels:

0. **Flush** — no border, no shadow. Body text, table rows.
1. **Outlined** — 1px `--line`. Static containers.
2. **Raised** — `--surface` + 1px `--line` + `0 1px 3px rgba(0,0,0,.5)`. Cards, panels.
3. **Lit** — level 2 plus a coloured glow `0 8px 32px -8px var(--violet-glow)`. Reserved for
   the one focal surface per screen: the ticket panel, the primary CTA, the checkout summary.

Dark-on-dark drop shadows do most of their work by darkening the gap beneath an element, so
each level also steps the surface luminance. A panel that is only shadowed and not lightened
will disappear.

## 7. Do's and Don'ts

1. **Do** put the QR on solid white at full opacity. It is scanned in daylight; brand loses
   here.
2. **Don't** use amber for anything that is not the signature. No amber body text, no amber
   borders, no second amber button.
3. **Do** set every number in JetBrains Mono with `tabular-nums`.
4. **Don't** reintroduce hard offset blocks or 1.5px black borders. That was the previous
   system and mixing the two reads as an unfinished migration.
5. **Do** keep the category bar on event cards — it is still the fastest scan cue on a
   listings page, and the hues were re-measured against the new canvas.
6. **Don't** ship a control that does not work yet. City chips stay non-interactive text until
   `/[city]` exists.
7. **Do** keep 44×44px touch targets on the tier stepper and every scanner control.
8. **Don't** let a glow become decoration. One lit surface per screen; more and none of them
   read as focal.
9. **Don't** style long-form content with ad-hoc classes. Two surfaces carry running prose —
   `/help` and an event's own description — and both use `.prose prose-forge`. Nothing else
   uses `prose` at all — see §10.

10. **Do** respect `prefers-reduced-motion` — and note that the lift-and-glow is the only motion
   this system *designed*, not the only motion that ships. Two more arrive with the component
   layer and are covered explicitly in `globals.css`: `animate-pulse` on skeletons loses the
   throb and keeps the shape (the placeholder is reserving height, which is structure), and
   `animate-spin` on the busy indicator only slows down. The spinner stays because it is the
   only thing saying a request is in flight — that is information, and WCAG 2.3.3 asks for
   non-essential motion. A third animation added later is not covered until it is added there.

## 8. Responsive Behaviour

- Breakpoints 375 / 768 / 1024 / 1440. 375px is first-class — most traffic is a shared
  WhatsApp link on a mid-range Android.
- Public header collapses to wordmark + one action below 768px.
- Dashboard nav becomes a horizontally scrolling snap strip below 1024px.
- `/e/[slug]` ticket panel is sticky ≥1024px, inline below.
- Touch targets ≥44×44px, ≥8px apart.
- Tables scroll inside their own container; the page never scrolls sideways.

## 9. Agent Prompt Guide

```
canvas #0a0b1e   surface #111827   surface-sunk #080915
ink #e5e7eb      ink-muted #a8b0c0 ink-faint #8a93a6
line rgba(255,255,255,.08)   line-strong rgba(255,255,255,.14)
gradient 135deg #4f46e5 → #7c3aed    glow #6366f1    violet-text #a685ff
forge #f59e0b    positive #00c758    warning #f99c00   critical #ff6568
radius: sm 8 · md 12 · lg 16 · xl 24 · pill 999
motion: 180ms cubic-bezier(.2,0,0,1), transform + box-shadow only
```

1. "Hero on `#0a0b1e` with a faint `#6366f10a` 32px grid and a violet radial glow behind the
   headline: eyebrow Source Sans 3 11px/700 uppercase `.1em` `#a8b0c0`; headline Plus Jakarta
   Sans 800 clamp(2.5rem,8vw,4.25rem) line-height 1.02 tracking -0.03em `#e5e7eb` max-width
   14ch; body Source Sans 3 18px/1.65 `#a8b0c0` max-width 52ch; CTA pill filled
   `linear-gradient(135deg,#4f46e5,#7c3aed)` white 600, hover translateY(-1px) with
   `0 6px 20px -6px #6366f1`, 180ms."

2. "Event card: `#111827`, 1px `rgba(255,255,255,.08)`, radius 16px, shadow
   `0 1px 3px rgba(0,0,0,.5)`; 3px full-height category bar on the left; date block JetBrains
   Mono 700 28px on `#080915` radius 8px; title Plus Jakarta Sans 700 19px tracking -0.01em;
   meta Source Sans 3 13px `#a8b0c0`; price JetBrains Mono 700; hover translateY(-2px) plus
   `0 8px 32px -8px #6366f1`."

3. "Ticket panel: `#111827`, 1px `rgba(255,255,255,.14)`, radius 24px, glow
   `0 8px 32px -8px #6366f1`, sticky top 32px ≥1024px. Tier rows are native radios with 44px
   hit areas, name Plus Jakarta Sans 700 17px, price right-aligned JetBrains Mono 700, sold-out
   rows `#ff6568` plus the word 'Sold out'."

4. "Ticket QR plate: solid `#ffffff`, radius 12px, 16px padding, 224px square minimum, centred
   on `#111827`. No opacity, no blend mode, no dark QR modules on a tinted plate — it is
   scanned in daylight."

5. "Dashboard table: header `#080915` Source Sans 3 11px/700 uppercase `.1em` `#a8b0c0`; rows
   split by 1px `rgba(255,255,255,.08)`, no zebra; hover `rgba(255,255,255,.04)`; status as a
   pill badge with 1px border in its own colour over a 12% fill; sold/capacity right-aligned
   JetBrains Mono 500."
```

---

## 10. Long-form prose

Two surfaces in this product carry running prose, and they are the only two allowed to use
`.prose`: `/help`, whose 28 articles are the repo's only authored prose, and the **About this
event** block on `/e/[slug]`, which renders organizer-written markdown through
`src/components/public/markdown.tsx`.

They share the class deliberately. An organizer's `##` and a help article's `##` are the same
typographic object, and a second definition would let them drift — one of them would get a
heading scale nobody chose. The renderer is likewise single: see §10.1 for why its plugin list
is a security boundary rather than a formatting preference.

The class pair is `prose prose-forge`; `prose-forge` is defined once in
`src/app/globals.css` and maps every `--tw-prose-*` variable onto the tokens in §2. There is no
`prose-invert` and no `dark:` variant. Every value is a token, and the light theme (§2.1)
re-points the tokens, so the block is already correct in both themes.

It lives in **`@layer utilities`, after the components block**, and that is load-bearing: the
typography plugin emits `.prose` into `utilities`, and a companion class in `components` loses
every tie at equal specificity. Placed in the wrong layer the overrides are inert, with no error
and slate-grey body text as the only symptom.

| Prose role | Token |
|---|---|
| Body, headings, bold, quotes | `--ink` |
| Lead paragraph, captions | `--ink-muted` / `--ink-faint` |
| Links | `--violet-text` — never `--forge` |
| Bullets, counters | `--ink-faint` |
| Rules, quote borders, table borders | `--line` / `--line-strong` |
| Inline code, `<pre>`, `<kbd>` | `--font-mono` on `--surface-sunk`, 1px `--line`, radius `sm` |

- Measure is capped at **68ch** on `.prose-forge` itself, per §5. Nothing widens it, and the cap
  sits on the class rather than the grid column so no layout change can move it.
- Body is 15px → 16px at 768px, leading 1.65 — the §3 body scale, not the plugin's 1.75. Base
  `prose`, **never `prose-lg`**: an 18px body would make help the only surface in the product
  with a body scale of its own.
- Headings h1–h4 are `--font-display`, sized per §3. h4 is restated explicitly because `@layer
  base` only covers h1–h3 and the plugin resets weights.
- **No amber in prose.** `--forge` appears zero times in `.prose-forge` and zero times in
  `src/components/help/**`. The only amber on a help page is the wordmark's "Forge".
- Callouts carry the semantic tones — `--positive`, `--warning`, `--critical`, and a neutral note
  on `--line-strong` / `--surface-raised`. **At most one `warning` callout per article**, and
  never on the same screen as anything else amber: `--warning` `#f99c00` sits close enough to
  `--forge` `#f59e0b` that two of them read as competing signatures.
- Numbers in prose are marked `<Num>` (which sets `.numeric`), per §7 rule 3. Nothing automatic —
  a rule matching digits would set dates and version numbers in mono mid-sentence.

### 10.1 The two prose surfaces are authored very differently

They share a stylesheet and share nothing else, and the difference decides what each may do.

| | `/help` | **About this event** |
| --- | --- | --- |
| Author | us, in the repo | an organizer, through a form |
| Format | MDX, compiled at build time | markdown, rendered per request |
| Components | real React components (`<Num>`, callouts, `HelpLink`) | none — no JSX is evaluated |
| Raw HTML | irrelevant; the source is trusted | **dropped, never parsed** |

`/help` may use MDX because we write it. An event description may not, for the obvious reason:
MDX *evaluates JSX*, so an MDX pipeline pointed at a form field is remote code execution with
extra steps. `src/components/public/markdown.tsx` is plain markdown through `react-markdown`,
which builds React elements and never touches `innerHTML`, with `rehype-raw` deliberately
absent so embedded HTML is discarded rather than run.

**That plugin list is a security boundary, not a formatting preference.** Adding `rehype-raw`
to get one organizer their `<iframe>` would put a script tag on the most-visited page in the
product. The answer to "markdown cannot express this" is a new field with its own validation.

The visible consequence to design around: an organizer cannot use callouts, `<Num>`, or any of
the components a help article gets. Long policy text — waivers, refund terms, eligibility —
renders as headings, lists and bold, and that has to be enough.

---

## 11. The 404

Three routes answer a 404 in their own words, because the copy has to be careful about what it
confirms: `/e/[slug]` and `/t/[token]` must not distinguish "never existed" from "draft" or
"revoked" (that is how an unannounced launch, or a guessed bearer token, gets confirmed), and
`/dashboard` must not distinguish "deleted" from "belongs to another organization".

Everything else lands on the root `not-found.tsx`, and that page is not an edge case. Two of the
routes reaching it are *routine*: a `/transfer/[claimToken]` link stops resolving the moment the
recipient claims it, and a `/refund/[token]` link has a 14-day life. Both were sent to somebody
who expected them to work, so the page says the one thing true of every route above — the link
did not resolve — and offers a way out for the attendee and the organizer alike.

Without that file Next serves its own: unstyled, product-less, next-step-less. It is the same
gap `error.tsx` was written to close, one status code over.

---

**Replacing placeholder content:** the wordmark is set in Plus Jakarta Sans 800 with "Forge" in
`--forge`, mirroring intelliforge.tech. Swap for the real logotype when there is one. The
category-block banner fallback is intentional, not a placeholder — real organizer banners land
through Vercel Blob at 16:7.
