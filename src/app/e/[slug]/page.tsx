import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BadgeCheck, CalendarDays, Clock, MapPin, Video } from "lucide-react";
import { brandStyle } from "@/components/brand";
import { AttributionCapture } from "@/components/public/attribution-capture";
import { formatEventWindow, zoneLabel } from "@/components/format";
import { hasUnavailableFileField, loadEventFormFields } from "@/components/public/checkout-data";
import { loadPublicEvent } from "@/components/public/data";
import { EventBanner } from "@/components/public/event-card";
import { eventDescription, eventJsonLd, jsonLdScript } from "@/components/public/jsonld";
import { Markdown } from "@/components/public/markdown";
import { absoluteUrl, type PublicEvent } from "@/components/public/model";
import { OrgMark } from "@/components/public/org-mark";
import { PublicShell } from "@/components/public/site-chrome";
import { TierPicker } from "@/components/public/tier-picker";
import { VenueMap } from "@/components/public/venue-map";
import { Badge } from "@/components/ui/badge";
import { metadataOrUnavailable } from "@/lib/safe-metadata";
import { categoryClass } from "@/lib/categories";
import {
  CATEGORY_LABELS,
  getCity,
  OG_DEFAULT_ALT,
  OG_DEFAULT_IMAGE,
} from "@/lib/constants";
import { HelpLink } from "@/components/help/help-link";
import { shareVenueLine } from "@/lib/whatsapp-share";

/**
 * `/e/[slug]` — the public event page. Top of the purchase funnel and the SEO surface.
 *
 * **No auth.** A signed-out visitor is the expected caller; `src/middleware.ts` leaves `/e/*`
 * public and nothing here reads a session. The scope is `status: "PUBLISHED"` plus the slug
 * (`loadPublicEvent`), so a DRAFT or CANCELLED event 404s — indistinguishable from a slug that
 * was never used, which is the point: an unannounced event must not be discoverable by
 * guessing.
 *
 * **ISR, 60 seconds.** This page is cheap to serve and expensive to regenerate — a popular
 * event can take thousands of requests a minute during a sale, and every one of them would
 * otherwise be two Postgres round trips. Sixty seconds is chosen against what actually goes
 * stale here: the availability numbers. Those are already advisory — a seat can sell in the
 * time it takes to read the page, which is exactly why phase 3 makes the hold the authoritative
 * check rather than the render. A minute of staleness on a number that is advisory anyway is a
 * good trade for two orders of magnitude fewer queries; a minute of staleness on a *price*
 * would not be, and is why an organizer's price edit is followed by at most a minute before the
 * page catches up.
 */

export const revalidate = 60;

/**
 * Empty on purpose, and load-bearing.
 *
 * Without a `generateStaticParams`, Next 16 treats a dynamic segment as fully dynamic and
 * renders it per request — `revalidate` alone does not opt a route into the ISR cache, which
 * the phase-2 harness caught by reading `cache-control: no-store` off a second request.
 * Declaring the function (even returning nothing to prerender at build time, since the event
 * list is not knowable then) puts the route in the static-with-ISR mode `dynamicParams`
 * defaults to: each slug is generated on first request and served from cache for 60 seconds
 * after that.
 *
 * Phase 8 can return real slugs here to prerender the popular ones at build time.
 */
export function generateStaticParams(): { slug: string }[] {
  return [];
}

type Props = { params: Promise<{ slug: string }> };

// ─────────────────────────────────────────────────────────────────────────────
// Metadata
// ─────────────────────────────────────────────────────────────────────────────

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  // A database outage must degrade to a noindex placeholder rather than abort the response
  // before `src/app/error.tsx` can render. `generateMetadata` runs outside the React tree,
  // so a throw here reaches no boundary at all — see src/lib/safe-metadata.ts.
  return metadataOrUnavailable(`/e/${slug}`, () => eventMetadata(slug));
}

async function eventMetadata(slug: string): Promise<Metadata> {
  // `loadPublicEvent` is `cache()`d, so this shares one query with the page below.
  const event = await loadPublicEvent(slug);

  if (!event) {
    // A 404 must not be indexable, and it must not carry the title of an event that may exist
    // as a draft.
    return { title: "Event not found", robots: { index: false, follow: false } };
  }

  const url = absoluteUrl(`/e/${event.slug}`);
  const description = eventDescription(event);
  // An event with no banner still gets a card. A link with no image renders on LinkedIn and
  // WhatsApp as a bare grey strip, which reads as broken rather than as plain.
  const images = event.bannerUrl
    ? [{ url: event.bannerUrl, alt: event.title }]
    : [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }];

  return {
    title: event.title,
    description,
    // An unlisted event (QA D9) keeps its page for whoever has the link, but asks search engines
    // not to list it -- otherwise "hidden from the public pages" is undone by a web search.
    ...(event.unlisted ? { robots: { index: false, follow: false } } : {}),
    alternates: { canonical: `/e/${event.slug}` },
    openGraph: {
      type: "website",
      url,
      siteName: "EventsForge",
      title: event.title,
      description,
      locale: "en_IN",
      images,
    },
    twitter: {
      card: "summary_large_image",
      title: event.title,
      description,
      images: images.map((i) => i.url),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pieces
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Venue, or an online badge.
 *
 * `onlineUrl` is not a field on `PublicEvent`, so there is no way to render it here even by
 * mistake — the joining link is issued with the ticket (BLUEPRINT.md §4).
 */
function Where({ event }: { event: PublicEvent }) {
  if (event.isOnline) {
    return (
      <div className="flex gap-3">
        <Video aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div>
          <p className="font-medium">Online event</p>
          <p className="text-sm text-muted-foreground">
            The joining link is sent with your ticket.
          </p>
        </div>
      </div>
    );
  }

  const city = event.city ? getCity(event.city) : undefined;
  const locality = [city?.label, event.state ?? city?.state, event.pincode]
    .filter(Boolean)
    .join(", ");

  return (
    <div className="flex gap-3">
      <MapPin aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 space-y-3">
        <div>
          <p className="font-medium">{event.venueName ?? "Venue to be announced"}</p>
          {event.venueAddress ? (
            <p className="text-sm text-muted-foreground text-pretty">{event.venueAddress}</p>
          ) : null}
          {locality ? <p className="text-sm text-muted-foreground">{locality}</p> : null}
        </div>
        <VenueMap
          title={event.title}
          place={{
            isOnline: event.isOnline,
            venueName: event.venueName,
            venueAddress: event.venueAddress,
            cityLabel: city?.label,
            state: event.state ?? city?.state,
            pincode: event.pincode,
            latitude: event.latitude,
            longitude: event.longitude,
          }}
        />
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

export default async function EventPage({ params }: Props) {
  const { slug } = await params;
  const event = await loadPublicEvent(slug);
  if (!event) notFound();

  // The registration questions this event asks at checkout. Loaded here so the form renders
  // from the same `FormFieldDef[]` the server validates against — client and server cannot
  // disagree about what was asked (src/lib/registration-forms.ts).
  const fields = await loadEventFormFields(event.id);

  // Resolved in the loader against the same `now` that decided each tier's sale state, rather
  // than from a second `Date.now()` here — one clock per render.
  const ended = event.ended;
  const canonical = absoluteUrl(`/e/${event.slug}`);
  const orgUrl = absoluteUrl(`/o/${event.org.slug}`);

  return (
    <PublicShell>
      <AttributionCapture />
      {/*
        Structured data. `jsonLdScript` escapes `<`, `>` and `&` into their JSON unicode
        escapes, so an organizer whose event title contains `</script>` cannot break out of
        this tag — the title is user input and this is the one place it reaches the page
        outside React's own escaping.
      */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLdScript(eventJsonLd(event, canonical, orgUrl)),
        }}
      />

      {/*
        The organizer's accent colour as a custom property on the article wrapper — never a
        Tailwind class built from data (`src/components/brand.ts`). It reaches exactly two
        places below: the logo ring on the byline, and nothing else — it must never set body
        text or a surface, and the category hue above already owns this page's one decorative
        background colour.
      */}
      <article className={`${categoryClass(event.category)} space-y-10`} style={brandStyle(event.org)}>
        {event.bannerUrl ? (
          <EventBanner
            src={event.bannerUrl}
            alt={`Banner for ${event.title}`}
            priority
            className="aspect-[16/7] w-full rounded-[var(--radius-lg)] border border-[var(--line-strong)] object-cover shadow-[var(--shadow-raised)]"
          />
        ) : null}

        <header className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="category">{CATEGORY_LABELS[event.category]}</Badge>
            {ended ? (
              // A word, not a colour — this has to survive a monochrome render.
              <Badge variant="secondary">This event has ended</Badge>
            ) : null}
          </div>

          <h1 className="max-w-[20ch] text-[clamp(2rem,5.5vw,3.25rem)] leading-[1.02] tracking-[-0.03em] text-balance [overflow-wrap:anywhere]">
            {event.title}
          </h1>

          {event.summary ? (
            <p className="max-w-[62ch] text-lg leading-relaxed text-[var(--ink-muted)] text-pretty">
              {event.summary}
            </p>
          ) : null}

          <p className="flex items-center gap-2 text-sm">
            <OrgMark org={event.org} size={24} />
            <span>
              <span className="text-[var(--ink-muted)]">Organised by </span>
              <Link
                href={`/o/${event.org.slug}`}
                className="font-semibold underline decoration-[1.5px] underline-offset-4 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                {event.org.name}
              </Link>
              {event.org.verified ? (
                <span className="ml-1 inline-flex items-center gap-1 align-middle text-[var(--ink-muted)]">
                  <BadgeCheck aria-hidden="true" className="size-4" />
                  <span className="sr-only">Verified organizer</span>
                </span>
              ) : null}
            </span>
          </p>
        </header>

        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_24rem]">
          <div className="min-w-0 space-y-8">
            <section
              aria-labelledby="when-where"
              className="space-y-5 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-6"
            >
              <h2 id="when-where" className="sr-only">
                When and where
              </h2>

              <div className="flex gap-3">
                <CalendarDays
                  aria-hidden="true"
                  className="mt-0.5 size-5 shrink-0 text-muted-foreground"
                />
                <div>
                  {/*
                    Rendered in the event's own timezone, never the viewer's — a Bengaluru
                    event shows Bengaluru time to a reader in Dubai, because that is when the
                    doors actually open. The zone abbreviation is printed so the reader can
                    tell it is not their local clock.
                  */}
                  <p className="font-medium">
                    {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
                  </p>
                  <p className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                    <Clock aria-hidden="true" className="size-3.5" />
                    Times shown in {zoneLabel(event.startsAt, event.timezone)} ({event.timezone})
                  </p>
                </div>
              </div>

              <Where event={event} />
            </section>

            {event.description ? (
              <section aria-labelledby="about" className="space-y-3">
                <h2 id="about" className="text-[22px] tracking-[-0.02em]">
                  About this event
                </h2>
                {/*
                  `description` is markdown in the schema and is finally rendered as markdown.
                  `Markdown` never reaches `innerHTML` and does not load `rehype-raw`, so raw
                  HTML in an organizer's description is dropped rather than executed — see the
                  header of that file before changing its plugin list.

                  A real event description runs to thousands of words of headings, lists and
                  policy text (waivers, refund terms, category eligibility). As pre-wrapped
                  text that shipped as a wall of literal asterisks.
                */}
                <Markdown>{event.description}</Markdown>
              </section>
            ) : null}
          </div>

          {/*
            Sticky from `lg` up so the price and the buy action are never scrolled away while
            the reader is still in the description. Below `lg` it simply follows the content —
            a fixed bottom bar on a phone would cover the tier list it is summarising.
          */}
          <aside aria-labelledby="tickets" className="lg:sticky lg:top-8 lg:self-start">
            <h2 id="tickets" className="mb-4 text-[22px] tracking-[-0.02em]">
              Tickets
            </h2>
            {ended ? (
              <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--line)] px-4 py-8 text-center text-sm text-[var(--ink-muted)]">
                This event has ended. Tickets are no longer on sale.
              </p>
            ) : (
              <>
                {/*
                  Open the connection to the gateway host before anyone needs it.
                  React hoists these into <head>.

                  This is a DNS lookup and a TLS handshake and NOT the script — no payload, so it
                  does not undo the rule that `/e/[slug]` must not ship a payment script to the
                  many visitors who never buy. What it removes is the cold-start penalty on the
                  fetch `CheckoutForm` kicks off the moment somebody opens checkout; on a mobile
                  network that handshake alone is a few hundred milliseconds, spent at the point
                  the buyer is least willing to wait.

                  Gated on the rail and on there being something to pay for: a free event, or one
                  collecting through the organizer's own VPA, never opens Razorpay at all.
                */}
                {(event.paymentMode === "GATEWAY" || event.paymentMode === "RAZORPAY_CONNECT") &&
                event.tiers.some((t) => t.pricePaise > 0) ? (
                  <>
                    <link rel="preconnect" href="https://checkout.razorpay.com" />
                    <link rel="dns-prefetch" href="https://checkout.razorpay.com" />
                  </>
                ) : null}
                <TierPicker
                  tiers={event.tiers}
                  timezone={event.timezone}
                  eventId={event.id}
                  eventTitle={event.title}
                  fields={fields}
                  fileFieldsUnavailable={hasUnavailableFileField(fields)}
                  // Formatted here, on the server, in the event's own timezone — the same
                  // helpers the ticket email and `/t/[token]` use, so a buyer forwarding their
                  // confirmation to WhatsApp gets the details the email would have given them.
                  eventWhen={formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
                  eventWhere={shareVenueLine({
                    isOnline: event.isOnline,
                    venueName: event.venueName,
                    city: event.city,
                  })}
                  paymentMode={event.paymentMode}
                />
                <p className="mt-4 text-center">
                  <HelpLink to="attendees/buying-a-ticket" label="How buying works" />
                </p>
              </>
            )}
          </aside>
        </div>
      </article>
    </PublicShell>
  );
}
