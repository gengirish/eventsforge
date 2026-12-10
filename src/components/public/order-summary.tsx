"use client";

import { Minus, Plus } from "lucide-react";
import type { FeeBearer } from "@prisma/client";
import { Button } from "@/components/ui/button";
import { formatPaise } from "@/components/format";
import { gstPercentText } from "@/lib/gst-rules";

/**
 * The money half of `/api/checkout/hold`'s response — `OrderMoney` from `src/lib/checkout.ts`,
 * restated as a client type so this file never imports the Prisma-backed module.
 */
export type HoldMoney = {
  subtotalPaise: number;
  discountPaise: number;
  platformFeePaise: number;
  totalPaise: number;
  ticketCount: number;
  feeBearerSnapshot: FeeBearer;
  platformFeeBpsSnapshot: number;
  /** The flat component actually charged on this order — already multiplied by the ticket count. */
  platformFeeFlatPaise: number;
  paidTicketCount: number;
  /** GST on the tickets, at `ticketGstBpsSnapshot` — always inside `totalPaise`. */
  ticketGstPaise: number;
  ticketGstBpsSnapshot: number;
  /** GST on the platform fee — inside `totalPaise` only when the buyer bears the fee. */
  feeGstPaise: number;
  feeGstBpsSnapshot: number;
};

/**
 * The itemised order summary on the checkout review step — every charge, by category, before the
 * buyer agrees to pay.
 *
 * **Every amount here is one the server returned.** `checkout-form.tsx`'s rule holds in this file
 * too: nothing is added, multiplied or discounted in the browser. The subtotal, the discount, the
 * fee and the total are `OrderMoney` fields read straight off the hold, so the summary cannot
 * disagree with what Razorpay is about to be handed — that order was created server-side from
 * these same numbers. The unit price is the tier's own list price, shown as a label.
 *
 * **The booking fee appears only when the buyer pays it.** Under `feeBearer: ORGANIZER` it is
 * deducted from the organizer's payout and is not in `totalPaise`; listing it would show the buyer
 * a charge they are not paying, in a column that then fails to add up. The fee caption quotes the
 * rate *this order* was charged (`platformFeeBpsSnapshot` and the flat part actually applied),
 * which is a fact about the order, not a published rate — the help articles' no-rate rule is
 * about prose that outlives any one order.
 *
 * **GST is two lines, each shown only when it was charged.** Ticket GST is always in the buyer's
 * total. GST on the booking fee follows the fee: under `ORGANIZER` bearing it leaves with the fee,
 * so the rows above "Total to pay" always add up to it.
 *
 * Razorpay's own processing cut is never shown: it is taken from the organizer's side, not added
 * to the buyer's total, and it is unknown until capture anyway.
 */
export function OrderSummary({
  tierName,
  unitPricePaise,
  money,
  promo,
}: {
  tierName: string;
  unitPricePaise: number;
  money: HoldMoney;
  promo: { code: string; discountPaise: number } | null;
}) {
  const buyerPaysFee = money.feeBearerSnapshot === "BUYER" && money.platformFeePaise > 0;

  return (
    <dl className="space-y-3 text-sm">
      <Row
        term={
          <>
            <span className="font-semibold text-[var(--ink)]">
              <span className="numeric">{money.ticketCount}</span> × {tierName}
            </span>
            <span className="block text-xs text-[var(--ink-muted)]">
              <span className="numeric">{formatPaise(unitPricePaise)}</span> each
            </span>
          </>
        }
        value={formatPaise(money.subtotalPaise)}
      />

      {money.discountPaise > 0 ? (
        <Row
          term={
            <>
              <span className="text-[var(--ink)]">Discount</span>
              {promo ? (
                <span className="block text-xs text-[var(--ink-muted)]">
                  Promo code <span className="font-mono font-bold">{promo.code}</span>
                </span>
              ) : null}
            </>
          }
          value={`− ${formatPaise(money.discountPaise)}`}
          valueClassName="text-[var(--positive)]"
        />
      ) : null}

      {buyerPaysFee ? (
        <Row
          term={
            <>
              <span className="text-[var(--ink)]">Booking fee</span>
              <span className="block text-xs text-[var(--ink-muted)]">{feeCaption(money)}</span>
            </>
          }
          value={`+ ${formatPaise(money.platformFeePaise)}`}
        />
      ) : null}

      {buyerPaysFee && money.feeGstPaise > 0 ? (
        <Row
          term={
            <>
              <span className="text-[var(--ink)]">GST on booking fee</span>
              <span className="block text-xs text-[var(--ink-muted)]">
                {gstPercentText(money.feeGstBpsSnapshot)}
              </span>
            </>
          }
          value={`+ ${formatPaise(money.feeGstPaise)}`}
        />
      ) : null}

      {money.ticketGstPaise > 0 ? (
        <Row
          term={
            <>
              <span className="text-[var(--ink)]">GST on tickets</span>
              <span className="block text-xs text-[var(--ink-muted)]">
                {gstPercentText(money.ticketGstBpsSnapshot)}
              </span>
            </>
          }
          value={`+ ${formatPaise(money.ticketGstPaise)}`}
        />
      ) : null}

      <div className="flex items-baseline justify-between gap-4 border-t border-[var(--line-strong)] pt-3">
        <dt className="font-[family-name:var(--font-display)] text-[17px] font-bold">Total to pay</dt>
        <dd className="numeric text-[19px] font-bold">{formatPaise(money.totalPaise)}</dd>
      </div>

      <p className="text-xs text-[var(--ink-faint)]">
        This is the amount the payment window will charge.
      </p>
    </dl>
  );
}

function Row({
  term,
  value,
  valueClassName,
}: {
  term: React.ReactNode;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="min-w-0 [overflow-wrap:anywhere]">{term}</dt>
      <dd className={`numeric shrink-0 text-right font-medium ${valueClassName ?? ""}`}>{value}</dd>
    </div>
  );
}

/** "3.00% + ₹6.00 for 2 tickets" — the parts of this order's fee, from the order's own snapshot. */
function feeCaption(money: HoldMoney): string {
  const pct = money.platformFeeBpsSnapshot > 0 ? `${(money.platformFeeBpsSnapshot / 100).toFixed(2)}%` : null;
  const flat =
    money.platformFeeFlatPaise > 0
      ? `${formatPaise(money.platformFeeFlatPaise)} for ${money.paidTicketCount} ${
          money.paidTicketCount === 1 ? "ticket" : "tickets"
        }`
      : null;
  if (pct && flat) return `${pct} + ${flat}`;
  return pct ?? flat ?? "Platform fee";
}

/**
 * − [n] + for a ticket count. Two real buttons around a labelled number input, so a keyboard user
 * can type the count — the same shape as the tier picker's stepper.
 */
export function QuantityStepper({
  id,
  label,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (n: number) => void;
}) {
  const clamp = (n: number) => Math.min(Math.max(Math.trunc(n), min), max);
  return (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={() => onChange(clamp(value - 1))}
        disabled={disabled || value <= min}
        aria-label="Remove a ticket"
      >
        <Minus aria-hidden="true" className="size-4" />
      </Button>
      <input
        id={id}
        aria-label={label}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) onChange(clamp(n));
        }}
        className="numeric h-11 w-16 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-2 text-center text-base font-bold focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none disabled:opacity-60"
      />
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={() => onChange(clamp(value + 1))}
        disabled={disabled || value >= max}
        aria-label="Add a ticket"
      >
        <Plus aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
