import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { BadgeCheck } from "lucide-react";
import { brandStyle } from "@/components/brand";
import { AttributionCapture } from "@/components/public/attribution-capture";
import { loadOrgProfile, loadRenamedOrgSlug } from "@/components/public/data";
import { EventGrid } from "@/components/public/event-card";
import { jsonLdScript, organizerJsonLd } from "@/components/public/jsonld";
import { absoluteUrl } from "@/components/public/model";
import { OrgMark } from "@/components/public/org-mark";
import { PublicShell } from "@/components/public/site-chrome";
import { metadataOrUnavailable } from "@/lib/safe-metadata";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE } from "@/lib/constants";

/**
 * `/o/[orgSlug]` — an organizer's public profile.
 *
 * Public, no session, and only `PUBLISHED` events: a profile page that listed drafts would be
 * a side channel around the event page's own 404. Nothing from the org's finance block —
 * `payoutIfsc`, fee configuration — is loaded at all; `ORG_SELECT` in `data.ts` is the
 * allowlist.
 *
 * ISR 5 minutes, matching the landing page. An organizer publishing an event wants it visible
 * quickly, not instantly.
 */

export const revalidate = 300;

/** See the note on `/e/[slug]` — `revalidate` alone does not put a dynamic segment in the ISR cache. */
export function generateStaticParams(): { orgSlug: string }[] {
  return [];
}

type Props = { params: Promise<{ orgSlug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { orgSlug } = await params;
  // A database outage must degrade to a noindex placeholder rather than abort the response
  // before `src/app/error.tsx` can render. `generateMetadata` runs outside the React tree,
  // so a throw here reaches no boundary at all — see src/lib/safe-metadata.ts.
  return metadataOrUnavailable(`/o/${orgSlug}`, () => orgMetadata(orgSlug));
}

async function orgMetadata(orgSlug: string): Promise<Metadata> {
  const profile = await loadOrgProfile(orgSlug);
  if (!profile) {
    // A renamed org's old slug redirects; `metadataOrUnavailable` rethrows the redirect.
    const renamed = await loadRenamedOrgSlug(orgSlug);
    if (renamed) permanentRedirect(`/o/${renamed}`);
    return { title: "Organizer not found", robots: { index: false, follow: false } };
  }

  const { org, upcoming } = profile;
  const description =
    org.about?.trim() ||
    `${org.name} on EventsForge — ${upcoming.length} upcoming ${
      upcoming.length === 1 ? "event" : "events"
    }.`;

  return {
    title: org.name,
    description,
    alternates: { canonical: `/o/${org.slug}` },
    openGraph: {
      type: "profile",
      url: absoluteUrl(`/o/${org.slug}`),
      siteName: "EventsForge",
      title: org.name,
      description,
      locale: "en_IN",
      images: org.logoUrl
        ? [{ url: org.logoUrl, alt: org.name }]
        : [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }],
    },
    twitter: { card: "summary", title: org.name, description },
  };
}

export default async function OrgPage({ params }: Props) {
  const { orgSlug } = await params;
  const profile = await loadOrgProfile(orgSlug);
  if (!profile) {
    // QA D10: an organizer who changed their slug keeps every old link. Permanent (308), so
    // search engines move the listing to the new address.
    const renamed = await loadRenamedOrgSlug(orgSlug);
    if (renamed) permanentRedirect(`/o/${renamed}`);
    notFound();
  }

  const { org, upcoming, past } = profile;

  return (
    <PublicShell>
      <AttributionCapture />
      {/* Organizer name/about are user-controlled: `jsonLdScript()` escapes them. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLdScript(organizerJsonLd(org, absoluteUrl(`/o/${org.slug}`))),
        }}
      />
      {/*
        The organizer's accent colour, as a custom property on this wrapper — never a Tailwind
        class built from data (`src/components/brand.ts`). Everything below that wants it reads
        `var(--org-accent)`, and it never sets body text or a surface: only the logo ring and the
        thin identity bar under the masthead.
      */}
      <div className="space-y-16" style={brandStyle(org)}>
        {/* The organizer's name is the page. Set at display scale on an ink rule so a profile
            reads as a masthead rather than as a section heading on a listings page. */}
        <header className="space-y-3 border-b border-[var(--line)] pb-8">
          <div
            aria-hidden="true"
            className="h-1 w-16 rounded-[var(--radius-pill)]"
            style={{ backgroundColor: "var(--org-accent)" }}
          />
          <h1 className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[clamp(2rem,6vw,3.5rem)] leading-[1.02] tracking-[-0.03em] text-balance [overflow-wrap:anywhere]">
            <OrgMark org={org} size={48} />
            {org.name}
            {org.verified ? (
              <span className="label-caps inline-flex items-center gap-1.5 rounded-[var(--radius-tight)] border border-[var(--positive)] px-2 py-1 text-[var(--positive)]">
                <BadgeCheck aria-hidden="true" className="size-3.5" />
                Verified
              </span>
            ) : null}
          </h1>
          {org.about ? (
            <p className="max-w-[62ch] text-lg leading-relaxed text-[var(--ink-muted)] text-pretty">
              {org.about}
            </p>
          ) : null}
          {org.website ? (
            <p className="text-sm">
              <a
                href={org.website}
                rel="nofollow noopener noreferrer"
                target="_blank"
                className="font-semibold underline decoration-[1.5px] underline-offset-4 [overflow-wrap:anywhere] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                {org.website}
              </a>
            </p>
          ) : null}
        </header>

        <section aria-labelledby="upcoming" className="space-y-6">
          <h2 id="upcoming" className="text-[26px] tracking-[-0.02em]">
            Upcoming events
          </h2>
          {upcoming.length > 0 ? (
            <EventGrid events={upcoming} />
          ) : (
            <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--line)] px-6 py-16 text-center text-[var(--ink-muted)]">
              {org.name} has no upcoming events on sale.
            </p>
          )}
        </section>

        {past.length > 0 ? (
          <section aria-labelledby="past" className="space-y-6">
            <h2 id="past" className="text-[26px] tracking-[-0.02em]">
              Past events
            </h2>
            <EventGrid events={past} />
          </section>
        ) : null}
      </div>
    </PublicShell>
  );
}
