import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { CalendarDays, CircleCheck, Clock, MapPin, UsersRound, Video } from "lucide-react";
import { brandStyle } from "@/components/brand";
import {
  formatDayBlock,
  formatEventWindow,
  formatStampLine,
  zoneLabel,
} from "@/components/format";
import { loadWalletTicket, type WalletTicket } from "@/components/public/ticket-data";
import { OrgMark } from "@/components/public/org-mark";
import { TransferPanel } from "@/components/public/transfer-panel";
import { metadataOrUnavailable } from "@/lib/safe-metadata";
import { pendingTransferForTicket } from "@/lib/transfers";
import { PublicShell } from "@/components/public/site-chrome";
import { WhatsappShareLink } from "@/components/whatsapp-share-link";
import { shareVenueLine } from "@/lib/whatsapp-share";
import { VenueMap } from "@/components/public/venue-map";
import { getCity } from "@/lib/constants";
import { renderLabelledQrDataUri } from "@/lib/qr-label";
import { isTicketSigningConfigured, signTicketQr } from "@/lib/tickets";
import { HelpLink } from "@/components/help/help-link";
import { Button } from "@/components/ui/button";

/**
 * `/t/[token]` — the attendee's ticket. BLUEPRINT.md §2, §4.3.
 *
 * **Attendees have no accounts.** This page is the whole of their relationship with the
 * product: the token in the URL is 32 random bytes, it is the credential, and it is revocable
 * by regenerating the column. There is no login to forget before an event and no password to
 * reset at a venue door with no signal.
 *
 * Three consequences, all of them deliberate:
 *
 * **Never indexed, never cached shared.** `robots: noindex, nofollow` plus `force-dynamic`.
 * A ticket page in a search index is a ticket anyone can use, and an ISR entry keyed only by
 * the URL would be a page one person's browser could serve to another. The check-in state has
 * to be current anyway — a holder refreshing after being scanned should see that it happened.
 *
 * **The QR is signed, not the token — and the payload is not the picture.** What the *scanner*
 * reads is `{keyVersion}.{ticketId}.{HMAC}` from `src/lib/tickets.ts`: no PII, no URL, and
 * verifiable offline against a cached secret. The bearer token never appears in it, so
 * photographing someone's screen at the door yields a code that gets you scanned in — which
 * the replay defence catches — but not a URL that lets you keep re-showing their ticket.
 *
 * The *image* is a different question, and the answer changed. Its caption is baked into the
 * PNG bytes (`src/lib/qr-label/`) and names the attendee, the tier, the ticket code and the
 * platform that issued it,
 * because we tell people to screenshot this page and a bare square that has left it identifies
 * nothing. So forwarding the PNG leaks a name where it used to leak an opaque id. That is the
 * feature, not an oversight, and it hands over no capability the symbol did not already carry:
 * the QR alone checks that person in, with or without a caption under it.
 *
 * **It works on a bad connection.** The QR is rendered server-side into a data URI, so there is
 * no image request, no client JavaScript, and nothing to fetch once the HTML has arrived.
 * Venue wifi is the assumed condition, not the exception.
 */

export const dynamic = "force-dynamic";

/**
 * The unlabelled fallback's geometry, in the same units `src/lib/qr-label/geometry.ts` uses:
 * quiet zone in modules, and pixels *per module*. Together they land on 540 px per side for
 * today's 37-module payload — the labelled render's width — so the plate is the same size
 * whichever path drew it, without either path hardcoding the other's pixel count.
 */
const FALLBACK_MARGIN = 4;
const FALLBACK_SCALE = 12;

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  // A database outage must degrade to a noindex placeholder rather than abort the response
  // before `src/app/error.tsx` can render. `generateMetadata` runs outside the React tree,
  // so a throw here reaches no boundary at all — see src/lib/safe-metadata.ts.
  return metadataOrUnavailable("/t/[token]", () => ticketMetadata(token));
}

async function ticketMetadata(token: string): Promise<Metadata> {
  const ticket = await loadWalletTicket(token);

  // Never indexable, and the title must not carry the event name for a token that does not
  // resolve — that would confirm a guess.
  const robots = { index: false, follow: false, nocache: true } as const;
  if (!ticket) return { title: "Ticket not found", robots };

  return { title: `Your ticket · ${ticket.event.title}`, robots };
}

export default async function TicketPage({ params }: Props) {
  const { token } = await params;
  const ticket = await loadWalletTicket(token);
  if (!ticket) notFound();

  const when = formatDayBlock(ticket.event.startsAt, ticket.event.timezone);
  const valid = ticket.status === "ISSUED" && !ticket.event.cancelled;

  // Concurrent, not sequential: the QR is a CPU-bound rasterize with no dependency on the
  // transfer row, so run it alongside that round trip rather than stacked on top of it.
  //
  // Failure semantics are unchanged. `renderQr()` never rejects — it answers `null` — so the
  // only promise that can settle this `Promise.all` as a rejection is the Prisma one, which
  // still propagates exactly as it did when it was awaited on its own line. And because the
  // other branch cannot reject, a rejecting query leaves behind no unhandled rejection.
  //
  // The QR is rendered here rather than in a client component: no JS ships, and the payload
  // never reaches the browser as data — only as pixels.
  const [pending, qr] = await Promise.all([
    pendingTransferForTicket(ticket.id),
    valid ? renderQr(ticket) : null,
  ]);

  return (
    <PublicShell width="max-w-2xl">
      {/*
        The organizer's accent colour as a custom property, scoped to this ticket — never a
        Tailwind class built from data (`src/components/brand.ts`). It reaches only the identity
        bar and the logo ring below; the QR plate stays solid white regardless (DESIGN.md §7.1),
        and nothing here sets body text or the card surface with it.
      */}
      <article className="space-y-6" style={brandStyle(ticket.org)}>
        <TicketState ticket={ticket} />

        {/*
          The stub: event on top, code beneath, so it reads as a physical object held up at a
          door rather than as a web page.
        */}
        <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--shadow-raised)]">
          <div aria-hidden="true" className="h-1 w-full" style={{ backgroundColor: "var(--org-accent)" }} />
          <header className="flex items-start gap-4 border-b border-[var(--line)] p-6">
            <div className="shrink-0 rounded-[var(--radius-tight)] border border-[var(--line-strong)] px-3 py-2 text-center">
              <span className="numeric block text-[28px] leading-none font-bold">{when.day}</span>
              <span className="label-caps mt-1 block text-[var(--ink-muted)]">{when.month}</span>
            </div>
            <div className="min-w-0 space-y-1">
              <h1 className="text-[22px] leading-[1.15] tracking-[-0.02em] text-balance [overflow-wrap:anywhere]">
                {ticket.event.listed ? (
                  <Link
                    href={`/e/${ticket.event.slug}`}
                    className="underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                  >
                    {ticket.event.title}
                  </Link>
                ) : (
                  // Not publicly listed (a draft, or a cancelled event): /e/[slug] would 404, so
                  // there is nothing to link to.
                  ticket.event.title
                )}
              </h1>
              <p className="flex items-center gap-1.5 text-sm text-[var(--ink-muted)]">
                <OrgMark org={ticket.org} size={20} />
                {ticket.org.name}
              </p>
            </div>
          </header>

          {/* The QR, or an explanation of why there is not one. Never a blank space. */}
          <div className="flex flex-col items-center gap-4 border-b border-dashed border-[var(--line)] p-6">
            {qr ? (
              <>
                {/*
                  **Solid white, full opacity.** The one place in this product where the brand
                  loses (DESIGN.md §7.1): this is read by a cheap camera in daylight at a venue
                  door, and a QR on a dark or translucent plate is a QR that fails exactly when
                  it matters. No tint, no blend mode, no border colour that eats into the quiet
                  zone.

                  No `p-3` any more: the quiet zone is inside the image now, so CSS padding
                  would only fatten the white plate — and padding does not travel with a
                  screenshot, which is where the image spends most of its life. Not square
                  either. The caption band makes it 540×684, and a fixed `size-*` box would
                  squash it; the intrinsic dimensions come straight off the render so the
                  layout does not jump as it decodes.

                  **The widths are arithmetic, not taste.** What a camera reads is the symbol,
                  not the box, and the two differ by the quiet zone: the old plate was
                  `w-56 p-3` around a `margin: 1` symbol, i.e. 37/39 of (224 − 24) = 189.7 CSS
                  px of symbol; the new canvas is 45 modules wide with the quiet zone inside
                  it, so the same `w-56` would draw 224 × 37/45 = 184.2 px — a symbol that got
                  *smaller* when the caption landed. `w-60` restores it to 197.3 px and
                  `sm:w-[268px]` to 220.4 px against the old 220.1. DESIGN.md §9's "224px
                  square minimum" is the square QR region, which is the rendered width: 240 and
                  268 both clear it. Move these and recompute both numbers — 375px is a
                  first-class breakpoint (§8) and it is the one a door actually sees.
                */}
                {/* eslint-disable-next-line @next/next/no-img-element -- a data URI; next/image would round-trip it through the optimizer for nothing */}
                <img
                  src={qr.dataUri}
                  alt={`Entry code for ${ticket.attendeeName}`}
                  width={qr.width}
                  height={qr.height}
                  className="h-auto w-60 rounded-[var(--radius-base)] bg-white sm:w-[268px]"
                />
                <p className="text-center text-sm text-[var(--ink-muted)]">
                  Show this at the door. Screenshot it — it works without a connection.
                </p>
              </>
            ) : (
              <p className="py-8 text-center text-sm text-[var(--ink-muted)]">
                {isTicketSigningConfigured()
                  ? "No entry code — this ticket is not valid for entry."
                  : "Entry codes are not configured for this event yet."}
              </p>
            )}

            {/*
              Forwarding your own ticket to your own chat, in one tap — the manual WhatsApp rail
              (`src/lib/whatsapp-share.ts`). Deliberately here, under the QR and its "screenshot
              it" line, because it answers the same worry: this page is the whole of an attendee's
              relationship with the product and its URL is easy to lose in a mail app on the day.
              A chat message is where people already look.

              Only while the ticket is `valid`. A refunded, voided or cancelled ticket still
              renders — the holder needs to see what happened to it — but pushing a copy of a dead
              link into a chat, where it will outlive this page's explanation of why it is dead,
              helps nobody.
            */}
            {valid ? (
              <div className="flex flex-col items-center gap-2">
                <WhatsappShareLink
                  eventTitle={ticket.event.title}
                  when={formatEventWindow(
                    ticket.event.startsAt,
                    ticket.event.endsAt,
                    ticket.event.timezone
                  )}
                  place={shareVenueLine(ticket.event)}
                  groupUrl={ticket.event.attendeeGroupUrl}
                  tickets={[
                    {
                      attendeeName: ticket.attendeeName,
                      tierName: ticket.tierName,
                      code: ticket.code,
                      path: `/t/${token}`,
                    },
                  ]}
                  label="Send to my WhatsApp"
                  ariaLabel={`Forward this ticket for ${ticket.event.title} to WhatsApp`}
                  size="sm"
                />
                <p className="text-center text-xs text-[var(--ink-muted)]">
                  Opens WhatsApp with the message written. Pick yourself to keep it in your chats.
                </p>
              </div>
            ) : null}
          </div>

          <dl className="grid gap-px bg-[var(--line)] sm:grid-cols-2">
            <Field label="Attendee" value={ticket.attendeeName} />
            <Field label="Ticket type" value={ticket.tierName} />
            <Field label="Ticket code" value={ticket.code} numeric />
            <Field
              label="Starts"
              value={formatEventWindow(
                ticket.event.startsAt,
                ticket.event.endsAt,
                ticket.event.timezone
              )}
            />
          </dl>
        </div>

        {valid && ticket.event.attendeeGroupUrl ? (
          <AttendeeGroup url={ticket.event.attendeeGroupUrl} />
        ) : null}

        <Where ticket={ticket} />

        <TransferPanel
          ticketToken={token}
          pending={
            pending
              ? {
                  toEmail: pending.toEmail,
                  expiresAt: pending.expiresAt.toISOString(),
                  byOrganizer: pending.byOrganizer,
                }
              : null
          }
          disabledReason={transferDisabledReason(ticket)}
        />

        <p className="text-center text-xs text-[var(--ink-muted)]">
          Keep this link private — it is the ticket.{" "}
          {/*
            Same-origin `next/link`, and `HelpLink` sets `prefetch={false}` — nothing about this
            sends the token in the path anywhere. The wallet page is the one surface where that
            deserves saying out loud.
          */}
          <HelpLink to="attendees/where-your-ticket-is" label="Keeping your ticket" />
          {ticket.org.supportEmail ? (
            <>
              {" "}
              Questions?{" "}
              <a
                href={`mailto:${ticket.org.supportEmail}`}
                className="underline underline-offset-4"
              >
                {ticket.org.supportEmail}
              </a>
            </>
          ) : null}
        </p>
      </article>
    </PublicShell>
  );
}

/**
 * The state banner. A word and a colour, never a colour alone — this is read in sunlight, on a
 * cheap screen, by someone in a queue.
 */
function TicketState({ ticket }: { ticket: WalletTicket }) {
  if (ticket.event.cancelled) {
    return (
      <Banner tone="critical" title="This event was cancelled">
        The organizer cancelled this event. Contact them about a refund.
      </Banner>
    );
  }
  if (ticket.status === "REFUNDED") {
    return (
      <Banner tone="critical" title="This ticket was refunded">
        It is no longer valid for entry.
      </Banner>
    );
  }
  if (ticket.status === "VOIDED") {
    return (
      <Banner tone="critical" title="This ticket was voided">
        It is no longer valid for entry. Contact the organizer if this is unexpected.
      </Banner>
    );
  }
  if (ticket.checkedInAt) {
    // Not an error. A holder who refreshes after being scanned should see it worked, and a
    // second scan at the door is refused by the check-in endpoint, not by hiding this.
    return (
      <Banner tone="positive" title="Checked in" icon>
        Scanned at {new Date(ticket.checkedInAt).toLocaleTimeString("en-IN", {
          timeZone: ticket.event.timezone,
          hour: "2-digit",
          minute: "2-digit",
        })}
        .
      </Banner>
    );
  }
  if (!ticket.event.listed && !ticket.event.cancelled) {
    return (
      <p className="rounded-[var(--radius-tight)] border border-[var(--line)] px-4 py-3 text-sm text-[var(--ink-muted)]">
        This event isn&apos;t listed publicly right now. Your ticket is still valid — contact the
        organizer if you have questions.
      </p>
    );
  }
  return null;
}

function Banner({
  tone,
  title,
  icon = false,
  children,
}: {
  tone: "positive" | "critical";
  title: string;
  icon?: boolean;
  children: React.ReactNode;
}) {
  const color = tone === "positive" ? "var(--positive)" : "var(--critical)";
  return (
    <div
      role="status"
      className="flex gap-3 rounded-[var(--radius-base)] border px-4 py-3"
      style={{ borderColor: color, backgroundColor: `color-mix(in oklch, ${color}, transparent 92%)` }}
    >
      {icon ? (
        <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0" style={{ color }} />
      ) : null}
      <div className="text-sm">
        <p className="font-bold" style={{ color }}>
          {title}
        </p>
        <p className="text-[var(--ink-muted)]">{children}</p>
      </div>
    </div>
  );
}

/**
 * `Event.attendeeGroupUrl` — the organizer's group invite. Like the joining link in `Where`, this
 * is one of the only places it is rendered (with the ticket email and the WhatsApp forward):
 * `PublicEvent` has no such field, so it cannot leak from `/e/[slug]`, and here the bearer token
 * is the authorization. `loadWalletTicket()` already nulls it for a ticket that is not `ISSUED`;
 * the caller also hides it for a cancelled event, matching the share button.
 */
function AttendeeGroup({ url }: { url: string }) {
  return (
    <section className="space-y-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-5">
      <h2 className="label-caps flex items-center gap-2 text-[var(--ink-muted)]">
        <UsersRound aria-hidden="true" className="size-4" />
        Attendees&rsquo; group
      </h2>
      <p className="text-sm text-[var(--ink-muted)]">
        The organizer shares updates with ticket holders here. This link is for you — please do
        not forward it.
      </p>
      <Button asChild size="sm">
        <a href={url} rel="noopener noreferrer" target="_blank">
          Join the group
        </a>
      </Button>
    </section>
  );
}

function Where({ ticket }: { ticket: WalletTicket }) {
  const { event } = ticket;

  if (event.isOnline) {
    return (
      <section className="space-y-2 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-5">
        <h2 className="label-caps flex items-center gap-2 text-[var(--ink-muted)]">
          <Video aria-hidden="true" className="size-4" />
          Joining link
        </h2>
        {event.onlineUrl ? (
          // The one place in the entire product this is rendered. `PublicEvent` has no such
          // field precisely so it cannot leak from /e/[slug]; here the bearer token is the
          // authorization.
          <a
            href={event.onlineUrl}
            rel="noopener noreferrer"
            target="_blank"
            className="font-semibold underline decoration-[1.5px] underline-offset-4 [overflow-wrap:anywhere] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
          >
            {event.onlineUrl}
          </a>
        ) : (
          <p className="text-sm text-[var(--ink-muted)]">
            The organizer has not published a joining link yet.
          </p>
        )}
      </section>
    );
  }

  const city = event.city ? getCity(event.city) : undefined;
  const locality = [city?.label, event.state ?? city?.state].filter(Boolean).join(", ");

  return (
    <section className="space-y-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-5">
      <div className="flex gap-3">
        <MapPin aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-[var(--ink-muted)]" />
        <div className="min-w-0">
          <p className="font-semibold">{event.venueName ?? "Venue to be announced"}</p>
          {event.venueAddress ? (
            <p className="text-sm text-[var(--ink-muted)] text-pretty">{event.venueAddress}</p>
          ) : null}
          {locality ? <p className="text-sm text-[var(--ink-muted)]">{locality}</p> : null}
          <div className="mt-3">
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
      </div>
      <div className="flex gap-3">
        <CalendarDays aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-[var(--ink-muted)]" />
        <div>
          <p className="font-semibold">
            {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
          </p>
          <p className="inline-flex items-center gap-1.5 text-sm text-[var(--ink-muted)]">
            <Clock aria-hidden="true" className="size-3.5" />
            Times shown in {zoneLabel(event.startsAt, event.timezone)} ({event.timezone})
          </p>
        </div>
      </div>
    </section>
  );
}

function Field({ label, value, numeric = false }: { label: string; value: string; numeric?: boolean }) {
  return (
    <div className="bg-[var(--surface)] px-6 py-4">
      <dt className="label-caps text-[var(--ink-muted)]">{label}</dt>
      <dd className={`mt-1 [overflow-wrap:anywhere] ${numeric ? "numeric font-bold" : "font-semibold"}`}>
        {value}
      </dd>
    </div>
  );
}

/**
 * The labelled entry code as a PNG data URI, with its intrinsic dimensions.
 *
 * Signing stays here. `signTicketQr()` produces `{keyVersion}.{ticketId}.{HMAC}` and the
 * renderer is handed the finished string — `src/lib/qr-label/` must never see
 * `TICKET_SIGNING_SECRET`, and keeping the boundary at this line is what guarantees it.
 *
 * `errorCorrectionLevel: "M"` is the usual trade for a payload this size — enough redundancy
 * to survive a cracked screen protector without inflating the module count to the point where
 * a cheap scanner struggles. Both branches below use it, so a fallback render is the same
 * symbol as the labelled one, minus the caption.
 *
 * Returns null rather than throwing: a QR that cannot be generated must degrade to a ticket
 * page without one, not a 500 on the page someone is holding up at a door.
 */
async function renderQr(
  ticket: WalletTicket
): Promise<{ dataUri: string; width: number; height: number } | null> {
  const payload = signTicketQr(ticket.id);
  if (!payload) return null;

  const labelled = await renderLabelledQrDataUri(payload, {
    title: ticket.event.title,
    stamp: formatStampLine(ticket.event.startsAt, ticket.event.timezone),
    // `" · "` — space, U+00B7, space — is a contract, not a styling choice. The renderer
    // splits line 3 on exactly that string and filters each segment on its own, so a name it
    // has no glyphs for costs the name and nothing else; the tier and the ticket code still
    // draw. Any other separator collapses line 3 back into one all-or-nothing unit, and the
    // segment that is then lost with it is the code a door operator retypes.
    ident: `${ticket.attendeeName} · ${ticket.tierName} · ${ticket.code}`,
  });
  if (labelled) return labelled;

  // The caption failed (and reported itself). Fall back to the bare symbol: an unlabelled QR
  // still admits the holder, and a missing one does not.
  try {
    const dataUri = await QRCode.toDataURL(payload, {
      errorCorrectionLevel: "M",
      // Four modules, because ISO/IEC 18004 says four. This used to be `1` and got away with
      // it only because `p-3` on the `<img>` supplied the rest of the quiet zone optically —
      // which the labelled path made unnecessary, so that padding is gone and this cannot
      // lean on it any more. A screenshot cropped to the image would have lost it regardless.
      margin: FALLBACK_MARGIN,
      // `scale:`, never `width:`. `width:` is a *pixel target* that `qrcode` reaches by
      // nearest-neighbour, so it emits modules unevenly 13 or 14 px wide unless the target
      // divides the module count exactly — which `width: 540` did, by luck, at this one symbol
      // version. A payload one byte longer moves N from 37 to 41 and the same 540 becomes
      // 11.02 px per module. `scale:` is px *per module*: integer by construction, at every N.
      scale: FALLBACK_SCALE,
      // Pure black on pure white. Not the brand ink — maximum luminance separation is the
      // only thing a cheap camera in bad light cares about, and this is the one asset whose
      // job is to be machine-read rather than looked at.
      color: { dark: "#000000FF", light: "#FFFFFFFF" },
    });
    // Measured, not assumed: `qrcode` renders (N + 2·margin) · scale px per side, and N is
    // whatever this payload encodes to. Hardcoding 540 here was right only while N was 37, and
    // a wrong `width`/`height` on the `<img>` reflows the page the moment the image decodes.
    const side = (QRCode.create(payload, { errorCorrectionLevel: "M" }).modules.size +
      FALLBACK_MARGIN * 2) * FALLBACK_SCALE;
    return { dataUri, width: side, height: side };
  } catch (err) {
    console.error("[t/[token]] QR generation failed", err);
    return null;
  }
}

/**
 * Why this ticket cannot be handed on, or null when it can.
 *
 * Mirrors the guards in `initiateTransfer()`. Rendering a control the API would refuse is worse
 * than rendering an explanation — especially "already scanned", which the holder needs to
 * understand rather than retry.
 */
function transferDisabledReason(ticket: WalletTicket): string | null {
  if (ticket.checkedInAt) return "This ticket has been scanned, so it can no longer be transferred.";
  if (ticket.status !== "ISSUED") return "This ticket is no longer live, so it cannot be transferred.";
  /*
   * The organizer's own switch, and the only reason here that is a *policy* rather than a fact
   * about this ticket. It is checked before the event-state reasons because it is the broadest:
   * on an event that forbids transfers, nothing about this particular ticket is the explanation.
   *
   * `initiateTransfer()` refuses regardless — the guard lives there so the holder-driven and
   * organizer-driven paths cannot drift. This only stops offering something that would bounce.
   */
  if (!ticket.event.transfersEnabled) {
    return "The organizer has turned off ticket transfers for this event.";
  }
  if (ticket.event.cancelled) return "This event was cancelled.";
  if (new Date(ticket.event.endsAt) <= new Date()) return "This event has finished.";
  return null;
}
