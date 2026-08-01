import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BadgeCheck } from "lucide-react";
import { loadOrgProfile } from "@/components/public/data";
import { EventGrid } from "@/components/public/event-card";
import { absoluteUrl } from "@/components/public/model";
import { PublicShell } from "@/components/public/site-chrome";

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
  const profile = await loadOrgProfile(orgSlug);
  if (!profile) {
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
      ...(org.logoUrl ? { images: [{ url: org.logoUrl, alt: org.name }] } : {}),
    },
    twitter: { card: "summary", title: org.name, description },
  };
}

export default async function OrgPage({ params }: Props) {
  const { orgSlug } = await params;
  const profile = await loadOrgProfile(orgSlug);
  if (!profile) notFound();

  const { org, upcoming, past } = profile;

  return (
    <PublicShell>
      <div className="space-y-10">
        <header className="space-y-2">
          <h1 className="flex flex-wrap items-center gap-2 text-3xl font-semibold tracking-tight text-balance">
            {org.name}
            {org.verified ? (
              <span className="inline-flex items-center gap-1 text-sm font-normal text-muted-foreground">
                <BadgeCheck aria-hidden="true" className="size-4" />
                Verified
              </span>
            ) : null}
          </h1>
          {org.about ? (
            <p className="max-w-2xl text-muted-foreground text-pretty">{org.about}</p>
          ) : null}
          {org.website ? (
            <p className="text-sm">
              <a
                href={org.website}
                rel="nofollow noopener noreferrer"
                target="_blank"
                className="underline underline-offset-4 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {org.website}
              </a>
            </p>
          ) : null}
        </header>

        <section aria-labelledby="upcoming" className="space-y-4">
          <h2 id="upcoming" className="text-xl font-semibold tracking-tight">
            Upcoming events
          </h2>
          {upcoming.length > 0 ? (
            <EventGrid events={upcoming} />
          ) : (
            <p className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
              {org.name} has no upcoming events on sale.
            </p>
          )}
        </section>

        {past.length > 0 ? (
          <section aria-labelledby="past" className="space-y-4">
            <h2 id="past" className="text-xl font-semibold tracking-tight">
              Past events
            </h2>
            <EventGrid events={past} />
          </section>
        ) : null}
      </div>
    </PublicShell>
  );
}
