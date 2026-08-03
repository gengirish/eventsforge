# DESIGN.md — EventsForge

The visual contract. Written before the rework so that "it drifted back to a default" is a
diff against this file rather than a matter of opinion.

**Direction, in one sentence:** bold colour-blocking on warm paper — black ink, a single
electric-lime action colour, and a nine-hue category system, with depth carried by hard
offset blocks instead of blurred shadows.

**CSS strategy: Tailwind v4 only.** No CSS Modules, no CSS-in-JS, no inline `style` for
anything themeable. Category colours are declared as **static** class strings in a lookup
map — Tailwind v4 `@theme` utilities are generated JIT and a class built as
`` `bg-cat-${slug}` `` is purged silently.

---

## 1. Visual Theme and Atmosphere

Energetic, blocky, and confident. Dense enough that a listings page feels like a market with
things actually happening, not a marketing site with three feature cards. The page is warm
paper rather than SaaS white, the type is heavy and tightly tracked, and colour arrives in
large flat areas rather than as tints and gradients.

Nothing glows, nothing blurs, nothing fades into a gradient. If an element looks raised, it
is because a solid block sits behind it, offset by a few pixels — the same logic as a
screen-printed poster.

## 2. Colour Palette and Roles

Light is primary. Dark is fully supported through `prefers-color-scheme`, not a class toggle
(the app has no theme switcher).

| Token | Light | Dark | Role |
|---|---|---|---|
| `--canvas` | `#F6F5F1` | `#0B0B0D` | Page background. Warm paper, never pure white. |
| `--surface` | `#FFFFFF` | `#141417` | Cards, panels, sheets. |
| `--surface-sunk` | `#EDEBE4` | `#0F0F12` | Wells, table headers, inactive tabs. |
| `--ink` | `#0C0B0A` | `#F2F0EC` | Primary text, and the colour of every offset block. |
| `--ink-muted` | `#56524C` | `#A8A29A` | Secondary text, metadata, helper copy. |
| `--ink-faint` | `#8A857C` | `#726D65` | Placeholders, disabled labels. |
| `--line` | `#DDD9D0` | `#2A2A2F` | Hairlines and container borders. |
| `--line-strong` | `#0C0B0A` | `#F2F0EC` | Borders on blocks that carry an offset shadow. |
| `--accent` | `#C6F24E` | `#C6F24E` | The one action colour. Always with `--ink` text on top. |
| `--accent-press` | `#B2DE3A` | `#B2DE3A` | Accent, pressed. |
| `--positive` | `#15803D` | `#4ADE80` | On sale, paid, checked in. |
| `--warning` | `#B45309` | `#FBBF24` | Low stock, expiring hold. |
| `--critical` | `#B91C1C` | `#F87171` | Sold out, failed, destructive. |

**Accent discipline.** Lime is the *action* colour and nothing else. It is used for primary
buttons and for the "on sale" pulse. It is never a background wash, never a heading colour,
never a border. One accent, used sparingly, reads as a decision; used everywhere it reads as
a theme.

**Category system** — nine hues, one per `EventCategory`. This is the memorable thing: a
category is recognisable by its block before the label is read. Every pair meets 4.5:1 with
its own foreground.

| Category | Light | FG | Dark | FG |
|---|---|---|---|---|
| `ENTERTAINMENT` | `#B3005E` | white | `#FF6FB0` | ink |
| `TECH` | `#1D4ED8` | white | `#7CA5FF` | ink |
| `BUSINESS` | `#0F766E` | white | `#5EDCCB` | ink |
| `WORKSHOP` | `#6D28D9` | white | `#B79BFF` | ink |
| `SPORTS_FITNESS` | `#FFB300` | ink | `#FFC94D` | ink |
| `TRAVEL_ADVENTURE` | `#15803D` | white | `#5FD98A` | ink |
| `COMMUNITY` | `#C2410C` | white | `#FF9257` | ink |
| `EDUCATION` | `#334155` | white | `#9FB0C4` | ink |
| `OTHER` | `#1C1917` | white | `#BDB8B0` | ink |

## 3. Typography Rules

Two families, one display and one workhorse. Neither is a reflex font.

- **Display — Space Grotesk**, weights 500/700. Headings, prices, numbers, nav brand. Its
  odd `g`, `a` and single-storey `t` give the product a face; at 700 with tight tracking it
  carries the blocky direction on its own.
- **Body — Public Sans**, weights 400/500/600/700. Everything else. Chosen for legibility at
  13–16px in dense tables and forms, where Space Grotesk gets noisy.

| Level | Family | Size (mobile → desktop) | Weight | Tracking | Leading |
|---|---|---|---|---|---|
| Display | Space Grotesk | 40px → 68px | 700 | `-0.035em` | 0.95 |
| H1 | Space Grotesk | 30px → 40px | 700 | `-0.028em` | 1.05 |
| H2 | Space Grotesk | 22px → 26px | 700 | `-0.02em` | 1.15 |
| H3 | Space Grotesk | 17px → 19px | 700 | `-0.01em` | 1.25 |
| Body-lg | Public Sans | 17px → 18px | 400 | `0` | 1.6 |
| Body | Public Sans | 15px → 16px | 400 | `0` | 1.6 |
| Small | Public Sans | 13px | 400/500 | `0` | 1.5 |
| Label | Public Sans | 11px | 700 | `0.12em` uppercase | 1.2 |
| Numeric | Space Grotesk | inherit | 500/700 | `0` | — |

**Every price, count, capacity and date uses `tabular-nums`.** Money that jitters as it
updates reads as untrustworthy, and this product is about money.

## 4. Component Stylings

**Button — primary.** `--accent` fill, `--ink` text, weight 700, 1.5px `--line-strong`
border, radius `base`, offset block `3px 3px 0 var(--ink)`.
- hover: `translate(1px,1px)`, offset shrinks to `2px 2px`
- active: `translate(3px,3px)`, offset `0 0`, `scale(0.99)`
- focus-visible: 3px ring at `--ink` with 2px offset — the ring is never removed
- disabled: `--surface-sunk` fill, `--ink-faint` text, no offset, no translate

**Button — secondary.** `--surface` fill, `--ink` text and border, same offset mechanics.
**Button — ghost.** No border, no offset; background steps to `--surface-sunk` on hover.

**Event card.** `--surface`, 1.5px `--line-strong` border, radius `block`, offset
`4px 4px 0 var(--ink)`. A full-bleed category colour bar runs down the left edge at 6px. On
hover the whole card shifts `2px 2px` and the offset halves. The date sits in its own
bordered block, top-left, in Space Grotesk 700.

**Category block.** Solid category fill, category foreground, radius `block`, label in
Label style. Acts as a filter toggle on the landing page; selected state inverts to `--ink`
fill with a 3px accent underline.

**Input.** `--surface`, 1.5px `--line`, radius `base`, 44px min height. Focus: border becomes
`--line-strong` plus a 3px `--accent` ring. Errors: `--critical` border with the message
below the field, never only at the top of the form.

**Table.** Header row `--surface-sunk`, Label typography. Rows separated by 1px `--line`,
no zebra striping. Row hover steps the background to `--surface-sunk`. Numeric columns are
right-aligned and tabular.

**Badge / status.** Radius `tight`, Label typography, 1.5px border in its own colour at 30%
plus a 10% fill. Status is always word + colour, never colour alone.

## 5. Layout Principles

- Spacing scale: `4 · 8 · 12 · 16 · 24 · 32 · 48 · 64 · 96`. Nothing between.
- Section rhythm on public pages: **64px** mobile, **96px** desktop. The style calls for
  large blocks and generous gaps; cramped sections kill it.
- Content width: 1200px public, 1440px dashboard. Text columns never exceed 68ch.
- Grid: listings are 1 col → 2 col @768px → 3 col @1152px. Category blocks 2 → 3 → 5.
- Radius scale, committed, four tiers only: `tight 6px`, `base 12px`, `block 24px`, `pill`.
  `pill` is reserved for status dots and filter chips. Nothing else invents a radius.

## 6. Depth and Elevation

There is no blur in this system. Four levels:

0. **Flush** — no border, no offset. Body text, table rows.
1. **Outlined** — 1px `--line`. Static containers, form groups.
2. **Block** — 1.5px `--line-strong` + `3px 3px 0` offset. Anything interactive.
3. **Raised block** — 1.5px `--line-strong` + `4px 4px 0` offset. Event cards, the checkout
   panel, the one primary CTA per screen.

Dark mode keeps the offsets but draws them in `--ink` (light in dark mode), so the block
still reads. Surface separation in dark mode comes from luminance steps
(`canvas → surface → surface-sunk`), because dark-on-dark shadows are invisible.

## 7. Do's and Don'ts

1. **Do** give every event card its category colour on the left edge. It is the fastest
   scan cue on a listings page and the reason the palette exists.
2. **Don't** use lime for anything that is not an action. No lime headings, no lime borders.
3. **Do** keep `tabular-nums` on every number a buyer or organizer might compare.
4. **Don't** add a blurred `box-shadow` anywhere. If something needs elevation it gets an
   offset block; if that looks wrong, it did not need elevation.
5. **Do** state status as a word. "Sold out", not a red dot. The check-in screen and the
   tier picker both depend on this being readable in bright sun on a cheap phone.
6. **Don't** ship a control that does not work yet. City chips stay non-interactive text
   until `/[city]` exists — a link that 404s is worse than an honest label.
7. **Do** keep the 44×44px touch minimum on the tier stepper and every scanner control.
   These are used one-handed at a venue door.
8. **Don't** let the dashboard borrow the public hero rhythm. Dashboard surfaces open with
   orientation and status, never a hero.
9. **Do** respect `prefers-reduced-motion` — the block shift is the only motion in the
   product and it must be removable.

## 8. Responsive Behaviour

- Breakpoints: 375 / 768 / 1024 / 1440. 375px is a first-class target, not a fallback —
  most Indian ticket traffic arrives from a shared WhatsApp link on a mid-range Android.
- Public header collapses to brand + single action at <768px; the city selector drops out.
- Dashboard nav becomes a horizontally scrollable tab strip under the header at <1024px,
  with `scroll-snap` and no hidden overflow.
- The `/e/[slug]` ticket panel is a sticky sidebar ≥1024px and a bottom-anchored summary bar
  below it, so the price and the buy action are never scrolled away on a phone.
- Touch targets ≥44×44px, spacing between adjacent targets ≥8px.
- Tables never scroll the page horizontally; they scroll inside their own container.

## 9. Agent Prompt Guide

```
canvas #F6F5F1   surface #FFFFFF   surface-sunk #EDEBE4
ink #0C0B0A      ink-muted #56524C ink-faint #8A857C
line #DDD9D0     line-strong #0C0B0A
accent #C6F24E   accent-press #B2DE3A
positive #15803D warning #B45309   critical #B91C1C
radius: tight 6px · base 12px · block 24px · pill 999px
motion: 180ms cubic-bezier(0.2, 0, 0, 1), transform+box-shadow only
```

Paste-ready prompts:

1. "Build the landing hero on `#F6F5F1`: eyebrow in Public Sans 11px/700 uppercase
   letter-spacing 0.12em `#56524C`; headline in Space Grotesk 700 at 40px mobile → 68px
   desktop, line-height 0.95, letter-spacing -0.035em, colour `#0C0B0A`, max-width 16ch;
   supporting line Public Sans 18px/1.6 `#56524C` max-width 52ch; primary CTA fill
   `#C6F24E`, text `#0C0B0A` 700, border 1.5px `#0C0B0A`, radius 12px, box-shadow
   `3px 3px 0 #0C0B0A`, hover translate(1px,1px) shadow `2px 2px 0`, 180ms."

2. "Build an event card: `#FFFFFF`, border 1.5px `#0C0B0A`, radius 24px, box-shadow
   `4px 4px 0 #0C0B0A`, 6px full-height category bar on the left edge using the static
   category class; date block top-left in Space Grotesk 700 20px tabular-nums; title
   Space Grotesk 700 19px letter-spacing -0.01em; venue and city Public Sans 13px
   `#56524C`; price row Space Grotesk 500 tabular-nums; hover translate(2px,2px) with
   box-shadow `2px 2px 0 #0C0B0A` over 180ms."

3. "Build the tier picker panel: `#FFFFFF`, border 1.5px `#0C0B0A`, radius 24px, box-shadow
   `4px 4px 0 #0C0B0A`, sticky at top 32px ≥1024px. Each tier is a native radio row with a
   44px hit area, name in Space Grotesk 700 17px, price right-aligned tabular-nums,
   availability in Public Sans 13px `#56524C`; sold-out rows use `#B91C1C` text plus the
   word 'Sold out' and `aria-disabled`."

4. "Build the dashboard events table: header row `#EDEBE4` with Public Sans 11px/700
   uppercase letter-spacing 0.12em; body rows separated by 1px `#DDD9D0`, no zebra; hover
   background `#EDEBE4`; status as a badge with radius 6px, 1.5px border in its own colour;
   sold/capacity column right-aligned Space Grotesk 500 tabular-nums."

5. "Build the category filter strip: 9 blocks, each solid in its category colour with its
   own foreground, radius 24px, Public Sans 11px/700 uppercase letter-spacing 0.12em,
   min-height 44px, `aria-pressed` toggle; selected inverts to `#0C0B0A` fill with a 3px
   `#C6F24E` bottom border; all class names static, never interpolated."
```

---

**Replacing placeholder content:** event banners currently fall back to a flat category
block when `bannerUrl` is null — that is intentional, not a placeholder. Real organizer
banners land through Vercel Blob and should be 16:7. The only true placeholder is the
wordmark, which is set in Space Grotesk 700 and should be replaced with a real logotype
before launch.
