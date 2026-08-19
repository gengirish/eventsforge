import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { HELP_MDX_COMPONENTS } from "@/components/help/mdx";
import { HelpArticleShell } from "@/components/help/article-shell";
import { HELP_BODIES } from "@/content/help/bodies";
import { HELP_ARTICLES, getHelpArticle, helpHref } from "@/lib/help/registry";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE } from "@/lib/constants";
import { siteUrl } from "@/lib/site-url";

type Props = { params: Promise<{ section: string; slug: string }> };

/**
 * All 23 prerendered at build time. Nothing under `/help` touches Prisma, so the whole section
 * is database-free — which is what lets `tests/e2e/help.spec.ts` run in CI's *bare* job
 * alongside `smoke.spec.ts`, with every integration unset.
 */
export function generateStaticParams() {
  return HELP_ARTICLES.map((a) => ({ section: a.section, slug: a.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { section, slug } = await params;
  const article = getHelpArticle(`${section}/${slug}`);
  if (!article) return { title: "Not found", robots: { index: false, follow: false } };

  const href = helpHref(article.id);

  return {
    // Picks up the "%s · EventsForge" template from the root layout.
    title: article.title,
    description: article.description,
    alternates: { canonical: href },
    /*
     * Declaring `openGraph` REPLACES the root layout's object — Next does not merge into it
     * (see src/app/layout.tsx). Without restating `images` here, every help article would
     * share a link preview with no picture. Generated once, in this shared route, rather than
     * declared per file, precisely so it cannot be forgotten on the fourteenth article.
     */
    openGraph: {
      type: "article",
      url: `${siteUrl()}${href}`,
      siteName: "EventsForge",
      title: `${article.title} · EventsForge`,
      description: article.description,
      locale: "en_IN",
      images: [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }],
    },
    twitter: { card: "summary_large_image", images: [OG_DEFAULT_IMAGE] },
  };
}

export default async function HelpArticlePage({ params }: Props) {
  const { section, slug } = await params;
  const article = getHelpArticle(`${section}/${slug}`);
  if (!article) notFound();

  const Body = HELP_BODIES[article.id];

  return (
    <HelpArticleShell article={article}>
      {/*
        The component map is passed explicitly as well as through `src/mdx-components.tsx`, so
        an article renders correctly whether or not Next consults that convention file — which
        has changed between major versions before. Both cost one line.
      */}
      <Body components={HELP_MDX_COMPONENTS} />
    </HelpArticleShell>
  );
}
