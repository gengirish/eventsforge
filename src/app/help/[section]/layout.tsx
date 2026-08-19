import type { ReactNode } from "react";
import { notFound } from "next/navigation";

import { HelpSidebar } from "@/components/help/sidebar";
import { HELP_SECTIONS, getHelpSection } from "@/lib/help/registry";

/**
 * The two-column shell every page inside a section shares.
 *
 * The sidebar sits in its own grid column rather than inside the content, so it is a sibling of
 * the article and screen-reader landmark navigation reaches it without entering the prose.
 *
 * The content column is `minmax(0, 1fr)`: `1fr` alone refuses to shrink below its content's
 * intrinsic width, so one long unbreakable string — a VPA, a UTR, a `code` chip — would push
 * the grid wider than the viewport and scroll the whole page sideways. The article's own
 * measure is capped at 68ch by `.prose-forge`, not by this column.
 */
export function generateStaticParams() {
  return HELP_SECTIONS.map((s) => ({ section: s.id }));
}

export default async function HelpSectionLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ section: string }>;
}) {
  const { section: sectionId } = await params;
  const section = getHelpSection(sectionId);
  if (!section) notFound();

  return (
    <div className="grid gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12">
      <HelpSidebar section={section} />
      <div className="min-w-0">{children}</div>
    </div>
  );
}
