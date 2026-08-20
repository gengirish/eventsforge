import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CalendarDays, MapPin, Ticket as TicketIcon } from "lucide-react";
import { ClaimForm } from "@/components/public/claim-form";
import { PublicShell } from "@/components/public/site-chrome";
import { loadClaim, type ClaimView } from "@/lib/transfers";

/**
 * `/transfer/[claimToken]` — the incoming holder accepts a handed-over ticket.
 *
 * Same bearer-credential posture as `/t/[token]`: the token in the URL is the authorization,
 * there is no account, and it is `noindex` + `force-dynamic` for the same reasons. A claim page
 * in a search index is a ticket anyone can take, and its state has to be current — somebody
 * refreshing after the sender withdrew the offer must see that, not a cached form.
 *
 * **A dead link explains itself.** Claimed, withdrawn and expired are three very different
 * conversations for the person holding the link, and collapsing them into a 404 turns each one
 * into a support message. Only a genuinely unknown token 404s.
 */

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ claimToken: string }> };

export const metadata: Metadata = {
  title: "Claim your ticket",
  robots: { index: false, follow: false },
};

const DEAD: Record<
  NonNullable<ClaimView["unusableReason"]>,
  { title: string; body: string }
> = {
  NOT_PENDING: {
    title: "This ticket has already been claimed",
    body: "Somebody has accepted this transfer, or the person who offered it withdrew the offer. If you think it should still be yours, ask them to send a new one.",
  },
  EXPIRED: {
    title: "This transfer link has expired",
    body: "Transfer links stay open for a limited time and never past the event itself. Ask the person who sent it to offer the ticket again.",
  },
  TICKET_UNAVAILABLE: {
    title: "This ticket is no longer available",
    body: "It has been refunded, or it was already scanned at the door. Nothing was transferred, and there is nothing to claim.",
  },
  ALREADY_TRANSFERRED: {
    title: "This ticket has already been passed on",
    body: "A ticket can only be transferred once, and this one has been transferred already — so this offer can no longer be claimed. Nothing has changed for whoever holds it now. If the ticket was meant to reach you, ask the person who bought it to sort it out with them directly.",
  },
  // Unreachable from loadClaim — kept so a new reason cannot be added without a message.
  NOT_FOUND: { title: "This transfer link is not valid", body: "Check the link in your email." },
  FORM_INVALID: { title: "Something needs fixing", body: "Please try again." },
};

export default async function ClaimPage({ params }: Props) {
  const { claimToken } = await params;
  const claim = await loadClaim(claimToken);
  if (!claim) notFound();

  const when = new Intl.DateTimeFormat("en-IN", {
    timeZone: claim.event.timezone,
    dateStyle: "full",
    timeStyle: "short",
  }).format(claim.event.startsAt);
  const where = claim.event.isOnline
    ? "Online"
    : (claim.event.venueName ?? "Venue to be announced");

  if (claim.unusableReason) {
    const dead = DEAD[claim.unusableReason];
    return (
      <PublicShell>
        <div className="mx-auto max-w-lg space-y-4 py-16">
          <h1 className="text-2xl font-bold">{dead.title}</h1>
          <p className="text-[var(--ink-muted)]">{dead.body}</p>
          <p className="text-sm text-[var(--ink-muted)]">
            {claim.event.title} · {when}
          </p>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <div className="mx-auto max-w-lg space-y-8 py-12">
        <header className="space-y-3">
          <p className="label-caps text-[var(--ink-muted)]">A ticket for you</p>
          <h1 className="text-2xl font-bold">{claim.event.title}</h1>
          <p className="text-[var(--ink-muted)]">
            <strong className="text-[var(--ink)]">{claim.fromName}</strong> cannot attend and has
            offered you their ticket. It becomes yours once you claim it below — until then it
            stays with them.
          </p>
        </header>

        <dl className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] p-4 text-sm">
          <div className="flex items-start gap-2">
            <CalendarDays aria-hidden="true" className="mt-0.5 size-4 text-[var(--ink-muted)]" />
            <dd>{when}</dd>
          </div>
          <div className="flex items-start gap-2">
            <MapPin aria-hidden="true" className="mt-0.5 size-4 text-[var(--ink-muted)]" />
            <dd>{where}</dd>
          </div>
          <div className="flex items-start gap-2">
            <TicketIcon aria-hidden="true" className="mt-0.5 size-4 text-[var(--ink-muted)]" />
            <dd>
              {claim.ticket.tierName} · <span className="font-mono">{claim.ticket.code}</span>
            </dd>
          </div>
        </dl>

        <ClaimForm
          claimToken={claimToken}
          eventId={claim.event.id}
          fields={claim.fields}
          suggestedName={claim.toName}
        />

        <p className="text-xs text-[var(--ink-muted)]">
          Organised by {claim.orgName}. Keep this link private — whoever opens it can claim the
          ticket.
        </p>
      </div>
    </PublicShell>
  );
}
