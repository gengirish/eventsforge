import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { formatPaise } from "@/components/format";
import { RefundVpaForm } from "@/components/public/refund-vpa-form";
import { PublicShell } from "@/components/public/site-chrome";
import { loadBuyerVpaClaim } from "@/lib/refunds";

/**
 * `/refund/[token]` — the buyer tells the organizer where to send a refund that cannot go back
 * through the gateway.
 *
 * Same bearer-credential posture as `/t/[token]` and `/transfer/[claimToken]`: the token in the
 * URL is the authorization, there is no account, and it is `noindex` + `force-dynamic`. A refund
 * link in a search index is a payment somebody else can redirect, and a cached page would show a
 * form to a buyer who has already answered.
 *
 * **The page reveals almost nothing.** An amount, the event, and who is asking — enough for the
 * holder to decide "is this really mine?" and nothing that would reward guessing a token. No buyer
 * name, no email, no ticket codes, no other refunds on the order.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Where should we send your refund?",
  robots: { index: false, follow: false },
};

type Props = { params: Promise<{ token: string }> };

export default async function RefundVpaPage({ params }: Props) {
  const { token } = await params;
  const claim = await loadBuyerVpaClaim(token);

  // Only a genuinely unknown token 404s. Expiry gets its own sentence below, because "this link
  // has expired, ask them for a new one" and "this link never existed" are different problems.
  if (!claim) notFound();

  if ("expired" in claim) {
    return (
      <PublicShell>
        <div className="mx-auto max-w-lg space-y-4 py-16">
          <h1 className="text-2xl font-bold">This refund link has expired</h1>
          <p className="text-[var(--ink-muted)]">
            Refund links stay open for a limited time. Your refund has not been cancelled — ask the
            organizer to send you a new link and it will still be waiting.
          </p>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <div className="mx-auto max-w-lg space-y-8 py-12">
        <header className="space-y-3">
          <p className="label-caps text-[var(--ink-muted)]">Refund</p>
          <h1 className="text-2xl font-bold">Where should we send your refund?</h1>
          <p className="text-[var(--ink-muted)]">
            <strong className="text-[var(--ink)]">{claim.organizationName}</strong> is returning{" "}
            <strong className="text-[var(--ink)]">{formatPaise(claim.amountPaise)}</strong> for your
            booking on {claim.eventTitle}. This payment was collected over UPI rather than through
            a card gateway, so it has to be sent back the same way — which means they need the UPI
            ID you want it paid into.
          </p>
        </header>

        <dl className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] p-4 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-[var(--ink-muted)]">Booking</dt>
            <dd className="font-mono">{claim.orderReference}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-[var(--ink-muted)]">Amount</dt>
            <dd className="font-semibold">{formatPaise(claim.amountPaise)}</dd>
          </div>
        </dl>

        {claim.submittedVpa ? (
          <div
            className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] p-4"
            role="status"
          >
            <p className="font-semibold">You have already answered this.</p>
            <p className="font-mono text-sm">{claim.submittedVpa}</p>
            <p className="text-sm text-[var(--ink-muted)]">
              {claim.organizationName} will send your refund to this UPI ID. If it is wrong, contact
              them — for your own protection this link cannot be used to change it a second time.
            </p>
          </div>
        ) : (
          <RefundVpaForm
            claimToken={token}
            amountPaise={claim.amountPaise}
            organizationName={claim.organizationName}
          />
        )}
      </div>
    </PublicShell>
  );
}
