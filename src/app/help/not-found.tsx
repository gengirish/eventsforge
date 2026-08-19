import Link from "next/link";

import { Button } from "@/components/ui/button";
import { HELP_ROOT, HELP_SECTIONS, helpSectionHref } from "@/lib/help/registry";

/**
 * A missing help page, inside the help chrome rather than the global 404.
 *
 * It offers the three tracks rather than a bare "go home": someone lands here because a link
 * they followed named an article that has since been renamed, and the section they wanted still
 * exists.
 */
export default function HelpNotFound() {
  return (
    <div className="mx-auto max-w-[68ch] py-12 text-center">
      <h1 className="font-[family-name:var(--font-display)] text-[clamp(1.875rem,4vw,2.5rem)] leading-[1.1] font-bold tracking-[-0.02em] text-[var(--ink)]">
        We could not find that page
      </h1>
      <p className="mt-3 text-[var(--ink-muted)]">
        The guide may have been renamed. Everything is still here — pick the track that
        describes you.
      </p>
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Button asChild>
          <Link href={HELP_ROOT}>Help centre</Link>
        </Button>
        {HELP_SECTIONS.map((section) => (
          <Button key={section.id} asChild variant="outline">
            <Link href={helpSectionHref(section.id)}>{section.label}</Link>
          </Button>
        ))}
      </div>
    </div>
  );
}
