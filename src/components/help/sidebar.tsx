"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown } from "lucide-react";

import {
  articlesInSection,
  helpHref,
  type HelpArticle,
  type HelpSection,
} from "@/lib/help/registry";
import { cn } from "@/lib/utils";

/**
 * The section sidebar. The only client component in the whole help feature.
 *
 * It has to be one: `[section]/layout.tsx` receives `params.section` but never `params.slug`,
 * so `usePathname()` is the only way to mark the current article. Everything else under
 * `/help` renders on the server.
 *
 * **Below `lg` this is a native `<details>`, not a Radix Collapsible.** Given the component is
 * already shipping `usePathname`, the question is only what the disclosure costs on top:
 * `<details>` costs nothing, is keyboard- and screen-reader-correct on every platform with no
 * work, and opens before hydration. Radix would add ~2–3 KB to buy an animated height, on the
 * one section of the product whose whole point is being cheap to load.
 *
 * The dashboard's horizontal scroll-snap strip is *not* the precedent here: it carries four
 * items. This carries fourteen, and a 14-item scroll strip is worse than no navigation at all.
 */
export function HelpSidebar({ section }: { section: HelpSection }) {
  const pathname = usePathname();
  const items = articlesInSection(section.id);
  const current = items.find((a) => pathname === helpHref(a.id));

  return (
    <>
      {/*
        `hidden` is `display: none`, so exactly one of these two trees is in the accessibility
        tree at a time. Rendering both visibly would give a screen reader every link twice.
      */}
      <nav
        aria-label={section.navLabel}
        className="hidden lg:sticky lg:top-8 lg:block lg:self-start"
      >
        <p className="label-caps mb-3 px-3 text-[var(--ink-faint)]">{section.label}</p>
        <SidebarList items={items} pathname={pathname} />
      </nav>

      <details className="group rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] lg:hidden">
        {/*
          The summary names where you are, so the strip is useful while closed — which is how
          it spends most of its life on a phone.

          `list-none` AND the webkit marker rule: iOS Safari ignores the first and ships a
          stray disclosure triangle next to our chevron. It passes review on desktop Chrome
          and fails on the phones this product's traffic actually arrives on.
        */}
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">
            <span className="label-caps block text-[var(--ink-faint)]">{section.label}</span>
            <span className="block truncate text-sm font-semibold text-[var(--ink)]">
              {current?.title ?? "All articles"}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-[var(--ink-muted)] transition-transform duration-[var(--dur)] group-open:rotate-180"
          />
        </summary>
        <nav
          aria-label={section.navLabel}
          className="border-t border-[var(--line)] px-2 py-2"
        >
          <SidebarList items={items} pathname={pathname} />
        </nav>
      </details>
    </>
  );
}

function SidebarList({
  items,
  pathname,
}: {
  items: readonly HelpArticle[];
  pathname: string;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((article) => {
        const href = helpHref(article.id);
        const active = pathname === href;
        return (
          <li key={article.id}>
            <Link
              href={href}
              // The dashboard nav's own active treatment, so the two navigations in this
              // product read as the same idea. Weight and fill carry the state alongside
              // colour, per DESIGN.md — colour alone would fail 1.4.1.
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex min-h-11 items-center rounded-[var(--radius-tight)] px-3 py-2 text-sm transition-colors duration-[var(--dur)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none",
                active
                  ? "grad-primary font-semibold text-white"
                  : "text-[var(--ink-muted)] hover:bg-[var(--surface-raised)] hover:text-[var(--ink)]"
              )}
            >
              {article.title}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
