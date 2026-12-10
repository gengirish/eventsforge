"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/components/api-client";
import { formatPaise } from "@/components/format";
import { gstPercentText } from "@/lib/gst-rules";
import type { QuoteDto } from "@/app/api/checkout/quote/route";

/**
 * The aggregated ticket value, itemised — tickets, discount, platform fee, GST on the fee, GST on
 * the tickets, total — shown before the buyer commits to anything.
 *
 * **Every number is the server's.** It renders `POST /api/checkout/quote`, which prices the cart
 * through the same `priceCart()` the hold runs, and adds nothing up itself: a total assembled in
 * a component is a total that can disagree with the one charged (the rule the tier picker and the
 * checkout form have always followed). Lines are shown only when non-zero, so an event with no
 * fee and no GST reads as a plain total.
 *
 * Debounced, and a response that arrives after a newer request was sent is dropped, so a buyer
 * tapping + quickly sees the total for the quantity on screen, not for one they passed through.
 */

type Props = {
  eventId: string;
  ticketTypeId: string;
  quantity: number;
  /** Optional, from the checkout form. A code the server refuses is reported, not applied. */
  promoCode?: string;
};

type State =
  | { kind: "loading" }
  | { kind: "ready"; quote: QuoteDto; promoError: string | null }
  | { kind: "error"; message: string };

const DEBOUNCE_MS = 250;

export function PriceBreakdown({ eventId, ticketTypeId, quantity, promoCode }: Props) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const seq = useRef(0);
  const code = promoCode?.trim() ?? "";

  useEffect(() => {
    const mine = ++seq.current;
    const timer = setTimeout(async () => {
      const items = [{ ticketTypeId, quantity }];
      let res = await api.post<QuoteDto>("/api/checkout/quote", {
        eventId,
        items,
        ...(code ? { promoCode: code } : {}),
      });
      let promoError: string | null = null;
      // A refused code still has a price without it: show that, and say why the code did not apply.
      if (!res.ok && code && res.status === 422) {
        promoError = res.error;
        res = await api.post<QuoteDto>("/api/checkout/quote", { eventId, items });
      }
      if (mine !== seq.current) return;
      setState(res.ok ? { kind: "ready", quote: res.data, promoError } : { kind: "error", message: res.error });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [eventId, ticketTypeId, quantity, code]);

  if (state.kind === "error") {
    return (
      <p className="text-xs text-[var(--ink-muted)]" role="status">
        The total could not be worked out just now ({state.message}). It is calculated again when you
        confirm.
      </p>
    );
  }

  const m = state.kind === "ready" ? state.quote.money : null;
  const buyerBearsFee = m?.feeBearerSnapshot === "BUYER";

  return (
    <div aria-live="polite" aria-busy={state.kind === "loading"} className="space-y-1">
      <dl className="divide-y divide-[var(--line)] rounded-[var(--radius-base)] border border-[var(--line)] px-3 text-sm">
        {m ? (
          <>
            <Row label={`Tickets (${m.ticketCount})`} paise={m.subtotalPaise} />
            {m.discountPaise > 0 ? <Row label="Promo discount" paise={m.discountPaise} sign="−" /> : null}
            {buyerBearsFee && m.platformFeePaise > 0 ? (
              <Row label="Platform fee" paise={m.platformFeePaise} sign="+" />
            ) : null}
            {buyerBearsFee && m.feeGstPaise > 0 ? (
              <Row label={`GST on platform fee (${gstPercentText(m.feeGstBpsSnapshot)})`} paise={m.feeGstPaise} sign="+" />
            ) : null}
            {m.ticketGstPaise > 0 ? (
              <Row label={`GST on tickets (${gstPercentText(m.ticketGstBpsSnapshot)})`} paise={m.ticketGstPaise} sign="+" />
            ) : null}
            <Row label="Total" paise={m.totalPaise} strong />
          </>
        ) : (
          <div className="flex items-baseline justify-between gap-4 py-2">
            <dt className="text-[var(--ink-muted)]">Total</dt>
            <dd className="text-[var(--ink-muted)]">Calculating…</dd>
          </div>
        )}
      </dl>
      {state.kind === "ready" && state.promoError ? (
        <p className="text-xs text-[var(--critical)]">Promo code not applied: {state.promoError}</p>
      ) : null}
    </div>
  );
}

function Row({ label, paise, sign, strong = false }: { label: string; paise: number; sign?: "+" | "−"; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <dt className={strong ? "font-semibold" : "text-[var(--ink-muted)]"}>{label}</dt>
      <dd className={strong ? "numeric font-bold" : "numeric"}>
        {sign ?? ""}
        {formatPaise(paise)}
      </dd>
    </div>
  );
}
