import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { articlesInSection, helpHref, type HelpSectionId } from "@/lib/help/registry";

/**
 * A section's ordered article list, used by the section page and by the hub.
 *
 * One component for both so the hub can never show a different set — or a different order —
 * from the page it links to. Article order is `registry.order`, the same field the sidebar and
 * prev/next read.
 */
export function HelpSectionIndex({ section }: { section: HelpSectionId }) {
  const articles = articlesInSection(section);

  return (
    <ol className="space-y-3">
      {articles.map((article) => (
        <li key={article.id}>
          <Link
            href={helpHref(article.id)}
            className="lift group flex items-start gap-4 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-4 py-4 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
          >
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-[var(--ink)]">{article.title}</p>
              <p className="mt-1 max-w-[68ch] text-sm text-[var(--ink-muted)]">
                {article.description}
              </p>
            </div>
            <ArrowRight
              aria-hidden="true"
              className="mt-1 size-4 shrink-0 text-[var(--ink-faint)] transition-colors duration-[var(--dur)] group-hover:text-[var(--ink)]"
            />
          </Link>
        </li>
      ))}
    </ol>
  );
}
