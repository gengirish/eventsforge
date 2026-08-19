import { brandForeground } from "@/components/brand";

/**
 * The organizer's identity mark — their logo if they have uploaded one, otherwise an initial
 * avatar filled with their accent colour. Shared by `/e/[slug]`, `/o/[orgSlug]` and `/t/[token]`
 * so an organizer's presentation cannot drift between the three surfaces they appear on.
 *
 * The accent ring/fill is read from `--org-accent`, which the caller must have set on an
 * ancestor via `brandStyle()` (`src/components/brand.ts`) — this component never touches
 * `Organization.brandColor` directly, only the custom property, so it never has to re-sanitise
 * it. The one place it *does* need the raw org is `brandForeground()`, to pick legible text for
 * the initial-avatar fallback (the accent is unmeasured data — see brand.ts for why that call
 * cannot be skipped).
 */
export function OrgMark({
  org,
  size = 40,
}: {
  org: { name: string; logoUrl: string | null; brandColor?: string | null };
  size?: number;
}) {
  if (org.logoUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- organizer-hosted, arbitrary origin; next/image would require configuring every organizer's domain
      <img
        src={org.logoUrl}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        className="shrink-0 rounded-full border-2 border-[var(--org-accent)] object-cover"
        style={{ width: size, height: size }}
      />
    );
  }

  const initial = org.name.trim().charAt(0).toUpperCase() || "?";

  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-full font-[family-name:var(--font-display)] font-bold"
      style={{
        width: size,
        height: size,
        backgroundColor: "var(--org-accent)",
        color: brandForeground(org),
        fontSize: Math.round(size * 0.44),
      }}
    >
      {initial}
    </span>
  );
}
