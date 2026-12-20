import type { Metadata } from "next";
import { cache, type ReactNode } from "react";
import { notFound } from "next/navigation";
import { formatDate, formatDateTime12, formatPaise } from "@/components/format";
import { PrintButton } from "@/components/public/print-button";
import { PublicShell } from "@/components/public/site-chrome";
import { gstPercentText } from "@/lib/gst-rules";
import { loadReceipt as readReceipt } from "@/lib/receipts";
import { metadataOrUnavailable } from "@/lib/safe-metadata";

/**
 * `/receipt/[token]` — what the buyer paid, itemised, on one printable page.
 *
 * Same bearer-credential posture as `/t/[token]`: no account, `noindex`, `force-dynamic`, and a
 * 404 that does not say why. The token is the order's own, never a ticket's — see
 * `src/lib/receipts.ts`, which also decides what this page is allowed to know.
 *
 * `print-sheet` is what makes it print as black on white whatever theme is on screen
 * (globals.css, "Printing").
 */

export const dynamic = "force-dynamic";

/**
 * One query for the page and its metadata. Wrapped here rather than in `src/lib/receipts.ts`,
 * which ticket delivery also imports from crons and scripts, outside any React render.
 */
const loadReceipt = cache(readReceipt);

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  return metadataOrUnavailable("/receipt/[token]", async () => {
    const receipt = await loadReceipt(token);
    return {
      // Also the filename a browser suggests when the page is saved from the print dialog.
      title: receipt ? `Receipt ${receipt.reference}` : "Receipt not found",
      robots: { index: false, follow: false, nocache: true },
    };
  });
}

export default async function ReceiptPage({ params }: Props) {
  const { token } = await params;
  const receipt = await loadReceipt(token);
  if (!receipt) notFound();

  const { event, org, payment, refunds } = receipt;
  const refunded = refunds.sentPaise + refunds.pendingPaise > 0;

  return (
    <PublicShell width="max-w-2xl">
      <article
        aria-labelledby="receipt-title"
        className="print-sheet space-y-8 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-6 sm:p-8 print:border-0 print:p-0"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 id="receipt-title" className="text-2xl font-bold">
              Payment receipt
            </h1>
            <p className="mt-1 text-[var(--ink-muted)] [overflow-wrap:anywhere]">{org.name}</p>
          </div>
          <PrintButton label="Print receipt" />
        </div>

        <dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2 print:grid-cols-2">
          <Fact term="Order">
            <span className="font-mono">{receipt.reference}</span>
          </Fact>
          {receipt.paidAt ? (
            <Fact term="Paid on">{formatDateTime12(receipt.paidAt, event.timezone)}</Fact>
          ) : null}
          <Fact term="Received from">{receipt.buyerName}</Fact>
          <Fact term="Payment method">{payment.method}</Fact>
          <Fact term="Event">
            {event.title}
            <span className="block text-[var(--ink-muted)]">
              {formatDate(event.startsAt, event.timezone)}
            </span>
          </Fact>
          {payment.reference ? (
            <Fact term={payment.reference.label}>
              <span className="font-mono">{payment.reference.value}</span>
            </Fact>
          ) : null}
        </dl>

        {/* Every figure is a column on the order. Only a line's quantity × unit price is worked out
            here, and both of those are the order's own snapshots too. */}
        <dl className="text-sm" data-testid="receipt-amounts">
          {receipt.items.map((item) => (
            <Amount
              key={item.id}
              label={`${item.quantity} × ${item.tierNameSnapshot}`}
              note={`${formatPaise(item.unitPricePaise)} each`}
              paise={item.quantity * item.unitPricePaise}
            />
          ))}
          {receipt.items.length !== 1 ? (
            <Amount label="Tickets subtotal" paise={receipt.subtotalPaise} />
          ) : null}
          {receipt.discountPaise > 0 ? (
            <Amount label="Discount" paise={receipt.discountPaise} sign="− " />
          ) : null}
          {receipt.bookingFeePaise > 0 ? (
            <Amount label="Booking fee" paise={receipt.bookingFeePaise} />
          ) : null}
          {receipt.bookingFeeGstPaise > 0 ? (
            <Amount
              label={`GST on booking fee (${gstPercentText(receipt.feeGstBps)})`}
              paise={receipt.bookingFeeGstPaise}
            />
          ) : null}
          {receipt.ticketGstPaise > 0 ? (
            <Amount
              label={`GST on tickets (${gstPercentText(receipt.ticketGstBps)})`}
              paise={receipt.ticketGstPaise}
            />
          ) : null}
          <Amount label="Total paid" paise={receipt.totalPaise} strong />
          {refunds.sentPaise > 0 ? (
            <Amount label="Refunded" paise={refunds.sentPaise} sign="− " />
          ) : null}
          {refunds.pendingPaise > 0 ? (
            <Amount label="Refund in progress" paise={refunds.pendingPaise} sign="− " />
          ) : null}
          {refunded ? (
            <Amount
              label="Total after refunds"
              paise={receipt.totalPaise - refunds.sentPaise - refunds.pendingPaise}
              strong
            />
          ) : null}
        </dl>

        <div className="space-y-1 text-sm text-[var(--ink-muted)]">
          <p>This is a payment receipt, not a GST tax invoice.</p>
          {org.supportEmail ? (
            <p className="[overflow-wrap:anywhere]">
              Questions about this payment? Contact {org.name} at{" "}
              <a href={`mailto:${org.supportEmail}`} className="underline">
                {org.supportEmail}
              </a>
              .
            </p>
          ) : null}
          <p>Issued through EventsForge.</p>
        </div>
      </article>
    </PublicShell>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[var(--ink-muted)]">{term}</dt>
      <dd className="mt-0.5 font-semibold [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Amount({
  label,
  note,
  paise,
  sign = "",
  strong = false,
}: {
  label: string;
  note?: string;
  paise: number;
  sign?: string;
  strong?: boolean;
}) {
  return (
    <div
      className={`flex items-baseline justify-between gap-4 border-t py-2.5 ${
        strong ? "border-[var(--line-strong)] text-base font-bold" : "border-[var(--line)]"
      }`}
    >
      <dt className="min-w-0 [overflow-wrap:anywhere]">
        {label}
        {note ? <span className="block text-xs text-[var(--ink-muted)]">{note}</span> : null}
      </dt>
      <dd className="numeric shrink-0">
        {sign}
        {formatPaise(paise)}
      </dd>
    </div>
  );
}
