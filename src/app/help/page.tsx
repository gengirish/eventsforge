import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { HELP_SECTIONS, helpSectionHref } from "@/lib/help/registry";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE } from "@/lib/constants";
import { siteUrl } from "@/lib/site-url";

/**
 * The hub. Its only job is to get a reader into the right track in one click — an organizer, a
 * ticket holder and a door operator arrive with completely different questions, and none of
 * them should have to read past somebody else's.
 *
 * Declaring `openGraph` here **replaces** the root layout's object rather than merging into it
 * (see the note in `src/app/layout.tsx`), so the image and siteName are restated.
 */
export const metadata: Metadata = {
  title: "Help centre",
  description:
    "Guides for running an event on EventsForge, for people holding a ticket, and for staff scanning at the door.",
  alternates: { canonical: "/help" },
  openGraph: {
    type: "website",
    url: `${siteUrl()}/help`,
    siteName: "EventsForge",
    title: "Help centre · EventsForge",
    description:
      "Guides for running an event on EventsForge, for people holding a ticket, and for staff scanning at the door.",
    locale: "en_IN",
    images: [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }],
  },
  twitter: { card: "summary_large_image", images: [OG_DEFAULT_IMAGE] },
};

export default function HelpHubPage() {
  return (
    <>
      <header className="max-w-[68ch]">
        <h1 className="font-[family-name:var(--font-display)] text-[clamp(2.5rem,5vw,3.5rem)] leading-[1.02] font-extrabold tracking-[-0.03em] text-[var(--ink)]">
          Help centre
        </h1>
        <p className="mt-4 text-lg text-[var(--ink-muted)]">
          Three guides, because three different people use EventsForge and they need different
          answers. Start with the one that describes you.
        </p>
      </header>

      <ul className="mt-12 grid gap-4 md:grid-cols-3">
        {HELP_SECTIONS.map((section) => (
          <li key={section.id}>
            <Link
              href={helpSectionHref(section.id)}
              className="lift group flex h-full flex-col rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-6 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            >
              <h2 className="font-[family-name:var(--font-display)] text-[22px] font-bold tracking-[-0.015em] text-[var(--ink)]">
                {section.label}
              </h2>
              <p className="mt-2 flex-1 text-sm text-[var(--ink-muted)]">
                {section.description}
              </p>
              <span className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--violet-text)]">
                Read the guide
                <ArrowRight
                  aria-hidden="true"
                  className="size-4 transition-transform duration-[var(--dur)] group-hover:translate-x-0.5"
                />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
