import Link from "next/link";
import { ChevronRight } from "lucide-react";

import { breadcrumbJsonLd, jsonLdScript } from "@/components/public/jsonld";
import { siteUrl } from "@/lib/site-url";

export type Crumb = { name: string; href: string };

/**
 * The visible trail, plus the `BreadcrumbList` that describes it.
 *
 * Both in one component on purpose: the structured data must reflect navigation the reader can
 * actually see, and the surest way to keep that true is for one array to produce both. A
 * separate JSON-LD call somewhere else is how the two end up describing different trails.
 *
 * The last crumb is the current page — plain text with `aria-current`, not a link to itself.
 */
export function HelpBreadcrumb({ crumbs }: { crumbs: readonly Crumb[] }) {
  const base = siteUrl();
  const graph = breadcrumbJsonLd(
    crumbs.map((c) => ({ name: c.name, url: `${base}${c.href}` }))
  );

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(graph) }}
      />
      <nav aria-label="Breadcrumb" className="mb-6">
        <ol className="flex flex-wrap items-center gap-1 text-xs text-[var(--ink-muted)]">
          {crumbs.map((crumb, i) => {
            const last = i === crumbs.length - 1;
            return (
              <li key={crumb.href} className="flex items-center gap-1">
                {i > 0 ? (
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3 shrink-0 text-[var(--ink-faint)]"
                  />
                ) : null}
                {last ? (
                  <span aria-current="page" className="text-[var(--ink)]">
                    {crumb.name}
                  </span>
                ) : (
                  <Link
                    href={crumb.href}
                    className="rounded-[var(--radius-tight)] transition-colors duration-[var(--dur)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                  >
                    {crumb.name}
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
    </>
  );
}
