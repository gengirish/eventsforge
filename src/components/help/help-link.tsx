import Link from "next/link";
import { CircleHelp } from "lucide-react";

// From `links.ts`, never `registry.ts` — this component renders inside fifteen client
// components including the door scanner, and importing the full registry would ship 23
// articles' descriptions into each of those bundles for no benefit. The `HelpArticleId`
// import is type-only and erases at build time.
import { HELP_ARTICLE_TITLES, helpHref } from "@/lib/help/links";
import type { HelpArticleId } from "@/lib/help/registry";
import { cn } from "@/lib/utils";

/**
 * The one way a product surface links into `/help`. A Server Component — nothing here reaches
 * the client bundle, which is why it is safe to drop into the door scanner and the checkout
 * panel as well as the dashboard.
 *
 * **`to` is a `HelpArticleId`, not a string, and that is the whole component.** The styling is
 * incidental; the typing is the point. Renaming or deleting an article becomes a compile error
 * at every call site, so the failure mode a help centre normally rots into — a "Learn more"
 * pointing at a page that no longer exists — cannot survive `npm run typecheck`.
 *
 * **Accessible names are unique (WCAG 2.4.4).** Five "Learn more" links on the settings page
 * all reading "Learn more" is a useless link list in a screen reader, so an `sr-only` suffix
 * built from the registry title distinguishes them. It also makes every one of them
 * addressable from a Playwright role locator, which is what `tests/e2e/help.spec.ts` uses.
 *
 * **`prefetch={false}` is deliberate.** These render inside the scanner and the UPI checkout
 * panel, where speculatively pulling a help page over a venue's connection spends the
 * bandwidth the thing that matters needs. A help article is read on purpose or not at all.
 */
export function HelpLink({
  to,
  label = "Learn more",
  className,
}: {
  to: HelpArticleId;
  label?: string;
  className?: string;
}) {
  const title = HELP_ARTICLE_TITLES[to];

  return (
    <Link
      href={helpHref(to)}
      prefetch={false}
      className={cn(
        "inline-flex items-center gap-1 rounded-[var(--radius-tight)] text-xs font-semibold text-[var(--violet-text)] underline underline-offset-4 transition-colors duration-[var(--dur)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none",
        className
      )}
    >
      <CircleHelp aria-hidden="true" className="size-3.5 shrink-0" />
      {label}
      <span className="sr-only"> about {title.toLowerCase()}</span>
    </Link>
  );
}
