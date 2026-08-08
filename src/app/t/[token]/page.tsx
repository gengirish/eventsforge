import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { CalendarDays, CircleCheck, Clock, MapPin, Video } from "lucide-react";
import { formatDayBlock, formatEventWindow, zoneLabel } from "@/components/format";
import { loadWalletTicket, type WalletTicket } from "@/components/public/ticket-data";
import { TransferPanel } from "@/components/public/transfer-panel";
import { pendingTransferForTicket } from "@/lib/transfers";
import { PublicShell } from "@/components/public/site-chrome";
import { VenueMap } from "@/components/public/venue-map";
import { getCity } from "@/lib/constants";
import { isTicketSigningConfigured, signTicketQr } from "@/lib/tickets";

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
 * **The QR is signed, not the token.** What the scanner reads is
 * `{keyVersion}.{ticketId}.{HMAC}` from `src/lib/tickets.ts`, which carries no PII and can be
 * verified offline against a cached secret. The bearer token in the URL never appears in the
 * QR, so photographing someone's screen at the door yields a code that gets you scanned in —
 * which the replay defence catches — but not a URL that lets you keep re-showing their ticket.
 *
 * **It works on a bad connection.** The QR is rendered server-side into a data URI, so there is
 * no image request, no client JavaScript, and nothing to fetch once the HTML has arrived.
 * Venue wifi is the assumed condition, not the exception.
 */

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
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

  const pending = await pendingTransferForTicket(ticket.id);

  const when = formatDayBlock(ticket.event.startsAt, ticket.event.timezone);
  const valid = ticket.status === "ISSUED" && !ticket.event.cancelled;

  // Rendered here rather than in a client component: no JS ships, and the payload never
  // reaches the browser as data — only as pixels.
  const qrDataUri = valid ? await renderQr(ticket.id) : null;

  return (
    <PublicShell width="max-w-2xl">
      <article className="space-y-6">
        <TicketState ticket={ticket} />

        {/*
          The stub: event on top, code beneath, so it reads as a physical object held up at a
          door rather than as a web page.
        */}
        <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--shadow-raised)]">
          <header className="flex items-start gap-4 border-b border-[var(--line)] p-6">
            <div className="shrink-0 rounded-[var(--radius-tight)] border border-[var(--line-strong)] px-3 py-2 text-center">
              <span className="numeric block text-[28px] leading-none font-bold">{when.day}</span>
              <span className="label-caps mt-1 block text-[var(--ink-muted)]">{when.month}</span>
            </div>
            <div className="min-w-0 space-y-1">
              <h1 className="text-[22px] leading-[1.15] tracking-[-0.02em] text-balance [overflow-wrap:anywhere]">
                <Link
                  href={`/e/${ticket.event.slug}`}
                  className="underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                >
                  {ticket.event.title}
                </Link>
              </h1>
              <p className="text-sm text-[var(--ink-muted)]">{ticket.org.name}</p>
            </div>
          </header>

          {/* The QR, or an explanation of why there is not one. Never a blank space. */}
          <div className="flex flex-col items-center gap-4 border-b border-dashed border-[var(--line)] p-6">
            {qrDataUri ? (
              <>
                {/*
                  **Solid white, full opacity, generous quiet zone.** The one place in this
                  product where the brand loses (DESIGN.md §7.1): this is read by a cheap
                  camera in daylight at a venue door, and a QR on a dark or translucent plate
                  is a QR that fails exactly when it matters. No tint, no blend mode, no
                  border colour that eats into the quiet zone.
                */}
                {/* eslint-disable-next-line @next/next/no-img-element -- a data URI; next/image would round-trip it through the optimizer for nothing */}
                <img
                  src={qrDataUri}
                  alt={`Entry code for ${ticket.attendeeName}`}
                  width={264}
                  height={264}
                  className="size-56 rounded-[var(--radius-base)] bg-white p-3 sm:size-64"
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
          Keep this link private — it is the ticket.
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
 * PNG data URI. `errorCorrectionLevel: "M"` is the usual trade for a payload this size — enough
 * redundancy to survive a cracked screen protector without inflating the module count to the
 * point where a cheap scanner struggles.
 *
 * Returns null rather than throwing: a QR that cannot be generated must degrade to a ticket
 * page without one, not a 500 on the page someone is holding up at a door.
 */
async function renderQr(ticketId: string): Promise<string | null> {
  const payload = signTicketQr(ticketId);
  if (!payload) return null;

  try {
    return await QRCode.toDataURL(payload, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 528, // 2× the rendered size, for a sharp code on a high-DPI phone
      // Pure black on pure white. Not the brand ink — maximum luminance separation is the
      // only thing a cheap camera in bad light cares about, and this is the one asset whose
      // job is to be machine-read rather than looked at.
      color: { dark: "#000000FF", light: "#FFFFFFFF" },
    });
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
  if (ticket.event.cancelled) return "This event was cancelled.";
  if (new Date(ticket.event.endsAt) <= new Date()) return "This event has finished.";
  return null;
}
