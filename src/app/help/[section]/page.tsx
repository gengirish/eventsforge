import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { HelpBreadcrumb } from "@/components/help/breadcrumb";
import { HelpSectionIndex } from "@/components/help/section-index";
import { HELP_ROOT, HELP_SECTIONS, getHelpSection, helpSectionHref } from "@/lib/help/registry";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE } from "@/lib/constants";
import { siteUrl } from "@/lib/site-url";

type Props = { params: Promise<{ section: string }> };

export function generateStaticParams() {
  return HELP_SECTIONS.map((s) => ({ section: s.id }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { section: id } = await params;
  const section = getHelpSection(id);
  if (!section) return { title: "Not found", robots: { index: false, follow: false } };

  const href = helpSectionHref(section.id);
  const title = `${section.label} · Help`;

  return {
    title,
    description: section.description,
    alternates: { canonical: href },
    // Replaces the root object wholesale — image and siteName restated deliberately.
    openGraph: {
      type: "website",
      url: `${siteUrl()}${href}`,
      siteName: "EventsForge",
      title: `${title} · EventsForge`,
      description: section.description,
      locale: "en_IN",
      images: [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }],
    },
    twitter: { card: "summary_large_image", images: [OG_DEFAULT_IMAGE] },
  };
}

export default async function HelpSectionPage({ params }: Props) {
  const { section: id } = await params;
  const section = getHelpSection(id);
  if (!section) notFound();

  return (
    <>
      <HelpBreadcrumb
        crumbs={[
          { name: "Help", href: HELP_ROOT },
          { name: section.label, href: helpSectionHref(section.id) },
        ]}
      />

      <header className="mb-8 max-w-[68ch]">
        <h1 className="font-[family-name:var(--font-display)] text-[clamp(1.875rem,4vw,2.5rem)] leading-[1.1] font-bold tracking-[-0.02em] text-[var(--ink)]">
          {section.label}
        </h1>
        <p className="mt-3 text-[var(--ink-muted)]">{section.description}</p>
      </header>

      <HelpSectionIndex section={section.id} />
    </>
  );
}
