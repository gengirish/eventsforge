/**
 * "EventsForge" as ONE text node, with "Forge" in the amber `--forge`.
 *
 * It used to be `Events<span>Forge</span>`. Anything that reads a page by stripping tags —
 * link unfurlers, crawlers, text extractors, some screen-reader modes — turns that boundary
 * into a space, and the homepage was read as "Events Forge" (two words) on 05/12/2026. Here
 * the colour break is a hard-stop gradient clipped to the glyphs, so the markup carries the
 * name exactly once, as one word.
 *
 * `FORGE_START` is where "Forge" begins, measured in the real face (Plus Jakarta Sans 800,
 * -0.02em tracking): 53.47% of the word at every size, because it is a ratio of one font's
 * advances. If the display face or tracking changes, re-measure (scripts/homepage/README.md).
 * Under `forced-colors` the background is dropped and the text gets the system colour, so the
 * name stays visible in Windows high-contrast mode.
 */
const FORGE_START = "53.5%";

export function Wordmark({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-block bg-clip-text font-[family-name:var(--font-display)] font-extrabold tracking-[-0.02em] text-transparent forced-colors:text-[CanvasText] ${className}`}
      style={{
        // Not themeable: this is the brand lockup itself, built from the two brand tokens.
        backgroundImage: `linear-gradient(90deg, var(--ink) 0 ${FORGE_START}, var(--forge) ${FORGE_START} 100%)`,
      }}
    >
      EventsForge
    </span>
  );
}
