import type { ReactNode } from "react";

import { helpArticleJsonLd, jsonLdScript } from "@/components/public/jsonld";
import { HelpArticleNav } from "@/components/help/article-nav";
import { HelpBreadcrumb } from "@/components/help/breadcrumb";
import {
  HELP_ROOT,
  getHelpSection,
  helpHref,
  helpSectionHref,
  type HelpArticle,
} from "@/lib/help/registry";
import { siteUrl } from "@/lib/site-url";

/**
 * Everything around an article body: breadcrumb, title, lead, the prose column, the updated
 * date, prev/next, and the `TechArticle` graph.
 *
 * **The `<h1>` comes from the registry, not from the MDX.** Article bodies start at `##`, so
 * the visible heading and `<title>` are the same string by construction and cannot drift into
 * disagreeing — which is the usual failure when both are hand-written in two places.
 *
 * `prose prose-forge` (DESIGN.md §10) is applied here, once, and the 68ch cap lives on the
 * class rather than on the grid column, so no layout change can widen the measure.
 */
export function HelpArticleShell({
  article,
  children,
}: {
  article: HelpArticle;
  children: ReactNode;
}) {
  const section = getHelpSection(article.section)!;
  const base = siteUrl();

  const graph = helpArticleJsonLd({
    title: article.title,
    description: article.description,
    url: `${base}${helpHref(article.id)}`,
    updatedAt: article.updatedAt,
    sectionName: section.label,
    sectionUrl: `${base}${helpSectionHref(section.id)}`,
    siteUrl: base,
  });

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(graph) }}
      />

      <HelpBreadcrumb
        crumbs={[
          { name: "Help", href: HELP_ROOT },
          { name: section.label, href: helpSectionHref(section.id) },
          { name: article.title, href: helpHref(article.id) },
        ]}
      />

      <header className="mb-8">
        <h1 className="font-[family-name:var(--font-display)] text-[clamp(1.875rem,4vw,2.5rem)] leading-[1.1] font-bold tracking-[-0.02em] text-[var(--ink)]">
          {article.title}
        </h1>
        <p className="mt-3 max-w-[68ch] text-[var(--ink-muted)]">{article.description}</p>
      </header>

      <article className="prose prose-forge">{children}</article>

      <p className="mt-10 text-xs text-[var(--ink-faint)]">
        Last updated <span className="numeric">{article.updatedAt}</span>
      </p>

      <HelpArticleNav id={article.id} />
    </>
  );
}
