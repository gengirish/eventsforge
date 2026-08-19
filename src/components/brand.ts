import type { CSSProperties } from "react";

/**
 * Organizer branding — the accent colour and logo an organizer sets on `Organization`, rendered
 * on the public surfaces that carry their identity: `/e/[slug]`, `/o/[orgSlug]`, `/t/[token]`.
 *
 * **The mechanism matters.** `Organization.brandColor` is *data*, not a design token, so it can
 * never become a Tailwind class — that is exactly the silent-purge trap the static category-
 * colour map in `src/lib/categories.ts` exists to avoid (a class built as `` bg-cat-${slug} ``
 * never appears in scanned source and is dropped from the production build, with no error).
 * `globals.css` already themes entirely through `:root` custom properties consumed via
 * `var(--token)` inside Tailwind arbitrary values (`border-[var(--line)]` and friends), so
 * setting one custom property on a wrapper element — `brandStyle()` below — is that same
 * mechanism, not an exception to "no inline style for anything themeable" in CLAUDE.md.
 *
 * **Accents only, and sanitised at the boundary.** The colour must never set body text or a
 * surface background — the contrast ratios recorded per token in `globals.css` (e.g. `--ink` at
 * 15.71:1 on canvas) are load-bearing for readability, and an organizer's arbitrary hex must not
 * be able to undo them. `Organization.brandColor` carries a DB CHECK for `#rrggbb`, but this is
 * the boundary where that value is interpolated into a `style` attribute, so it is re-validated
 * here rather than trusted across the network hop — a value that is not a hex colour is a CSS
 * injection point regardless of what the database enforced when it was written.
 */

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

/** The site's own signature amber (`--forge` in globals.css) — what every branded surface
 * already renders when an organizer has not set a colour of their own, so "no brand colour" and
 * "the default brand colour" are visually the same state. */
export const DEFAULT_BRAND_COLOR = "#f59e0b";

export type Brandable = { brandColor?: string | null };

/**
 * The one place an organizer's colour becomes CSS.
 *
 * Returns a style object carrying `--org-accent` as a custom property, meant for a wrapper
 * element whose descendants then read it via `var(--org-accent)` — e.g.
 * `className="border-[var(--org-accent)]"` or `style={{ backgroundColor: "var(--org-accent)" }}`
 * on a purely decorative element (a bar, a ring, a badge fill — never body text, never a card
 * or page surface). Falls back to `DEFAULT_BRAND_COLOR` when `brandColor` is null or fails
 * sanitisation, so every call site gets a real colour without its own null check.
 */
export function brandStyle(org: Brandable): CSSProperties {
  return { "--org-accent": sanitizeBrandColor(org.brandColor) } as CSSProperties;
}

/**
 * A legible foreground for text that sits *on* the accent colour — a badge fill or an avatar
 * initial, and only ever that. Unlike the nine category hues in `globals.css`, which were
 * hand-picked and re-measured against the canvas (all clear 7.5:1 with fixed ink text), an
 * organizer's colour is unmeasured data: a pale yellow needs dark text, a deep indigo needs
 * light text, and assuming one or the other is exactly the failure this function exists to
 * prevent. Computed by WCAG relative luminance, the same test used to choose black-vs-white
 * overlay text generally; the dark branch returns the product's own ink-on-dark pairing
 * (`#0a0b1e`, the canvas colour) rather than pure black, so a light accent's badge stays
 * visually consistent with the rest of the page.
 */
export function brandForeground(org: Brandable): string {
  const { r, g, b } = hexToRgb(sanitizeBrandColor(org.brandColor));
  return relativeLuminance(r, g, b) > 0.45 ? "#0a0b1e" : "#ffffff";
}

function sanitizeBrandColor(value: string | null | undefined): string {
  if (!value) return DEFAULT_BRAND_COLOR;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : DEFAULT_BRAND_COLOR;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** WCAG relative luminance, sRGB. */
function relativeLuminance(r: number, g: number, b: number): number {
  const channel = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
