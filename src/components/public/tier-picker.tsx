"use client";

import { useId, useMemo, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { formatDateTime } from "@/components/format";
import { priceLabel, quantityRange, type PublicTier } from "@/components/public/model";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The tier picker — the only interactive part of `/e/[slug]`, and therefore the only part that
 * ships JavaScript.
 *
 * Everything it needs was decided on the server: `tier.sale` already says whether a tier is
 * buyable, and `tier.quantityAvailable` already came from `TierDto`. Nothing here recomputes
 * availability from counters, and nothing multiplies a price by a quantity — phase 5's server
 * sends the total, because a total assembled in a component is a total that can disagree with
 * the one the buyer is charged.
 *
 * **The checkout button is deliberately inert.** `/api/checkout/*` is phase 5. A button that
 * looks live and does nothing is worse than one that says what it is, so it is `disabled` and
 * accompanied by visible text rather than styled to look enabled.
 *
 * Keyboard: native radios, so ↑/↓ move between tiers and skip the disabled ones for free. The
 * stepper is two real `<button>`s around a labelled `<input type="number">`, so a keyboard user
 * can type the quantity instead of clicking twelve times.
 */

function SaleNote({ tier, timezone }: { tier: PublicTier; timezone: string }) {
  switch (tier.sale.kind) {
    case "on-sale":
      return (
        <span className="text-muted-foreground">
          {tier.quantityAvailable} available
        </span>
      );
    case "not-yet":
      return (
        <span className="text-muted-foreground">
          On sale from {formatDateTime(tier.sale.opensAt, timezone)}
        </span>
      );
    case "closed":
      return <span className="text-muted-foreground">Sales closed</span>;
    case "sold-out":
      return <span className="font-medium text-destructive">Sold out</span>;
  }
}

export function TierPicker({
  tiers,
  timezone,
}: {
  tiers: PublicTier[];
  timezone: string;
}) {
  const groupId = useId();
  const buyable = useMemo(() => tiers.filter((t) => t.sale.kind === "on-sale"), [tiers]);

  const [selectedId, setSelectedId] = useState<string | null>(
    buyable.length > 0 ? buyable[0].id : null
  );
  const selected = tiers.find((t) => t.id === selectedId) ?? null;
  const range = selected ? quantityRange(selected) : null;

  const [quantity, setQuantity] = useState<number>(
    buyable.length > 0 ? quantityRange(buyable[0]).min : 1
  );

  function selectTier(tier: PublicTier) {
    setSelectedId(tier.id);
    // Re-clamp: a tier with minPerOrder 2 must not inherit a quantity of 1 from the last one.
    const next = quantityRange(tier);
    setQuantity((q) => Math.min(Math.max(q, next.min), next.max));
  }

  function step(by: number) {
    if (!range) return;
    setQuantity((q) => Math.min(Math.max(q + by, range.min), range.max));
  }

  if (tiers.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
        Tickets for this event are not on sale yet.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="sr-only">Choose a ticket type</legend>

        {tiers.map((tier) => {
          const disabled = tier.sale.kind !== "on-sale";
          const checked = tier.id === selectedId;
          const inputId = `${groupId}-${tier.id}`;
          return (
            <div
              key={tier.id}
              className={cn(
                "rounded-xl border px-4 py-3 transition-colors",
                // Selection is carried by the checked radio and the border weight, not by a
                // colour alone — a monochrome or colour-blind reader still sees which row is
                // active because the radio itself is filled.
                checked && !disabled
                  ? "border-foreground/40 bg-muted/60"
                  : "border-border",
                disabled && "opacity-70"
              )}
            >
              <label
                htmlFor={inputId}
                className={cn(
                  "flex flex-wrap items-start gap-x-3 gap-y-1",
                  disabled ? "cursor-not-allowed" : "cursor-pointer"
                )}
              >
                <input
                  type="radio"
                  id={inputId}
                  name={groupId}
                  value={tier.id}
                  checked={checked}
                  disabled={disabled}
                  onChange={() => selectTier(tier)}
                  className="mt-1 size-4 accent-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{tier.name}</span>
                  {tier.description ? (
                    <span className="mt-0.5 block text-sm text-muted-foreground text-pretty">
                      {tier.description}
                    </span>
                  ) : null}
                  <span className="mt-1 block text-sm">
                    <SaleNote tier={tier} timezone={timezone} />
                    {tier.minPerOrder > 1 && tier.sale.kind === "on-sale" ? (
                      // One interpolation, not three text nodes — React's SSR comment
                      // separators would otherwise land in the middle of the sentence.
                      <span className="text-muted-foreground">
                        {` · minimum ${tier.minPerOrder} per order`}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="shrink-0 text-right font-semibold tabular-nums">
                  {priceLabel(tier.pricePaise)}
                </span>
              </label>
            </div>
          );
        })}
      </fieldset>

      {selected && range ? (
        <div className="flex flex-wrap items-end justify-between gap-4 rounded-xl border border-border px-4 py-3">
          <div className="space-y-1">
            <label htmlFor={`${groupId}-qty`} className="block text-sm font-medium">
              Quantity
            </label>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => step(-1)}
                disabled={quantity <= range.min}
                aria-label="Decrease quantity"
              >
                <Minus aria-hidden="true" className="size-4" />
              </Button>
              <input
                id={`${groupId}-qty`}
                type="number"
                inputMode="numeric"
                min={range.min}
                max={range.max}
                step={1}
                value={quantity}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (!Number.isFinite(n)) return;
                  setQuantity(Math.min(Math.max(Math.trunc(n), range.min), range.max));
                }}
                className="h-9 w-16 rounded-md border border-input bg-transparent px-2 text-center text-sm tabular-nums focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => step(1)}
                disabled={quantity >= range.max}
                aria-label="Increase quantity"
              >
                <Plus aria-hidden="true" className="size-4" />
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {/* The unit price only. The order total is computed server-side at checkout,
                  along with fees, so there is exactly one place it can be wrong. */}
              {priceLabel(selected.pricePaise)} each · up to {range.max} per order
            </p>
          </div>

          <div className="space-y-1">
            <Button type="button" size="lg" disabled aria-describedby={`${groupId}-soon`}>
              Get tickets
            </Button>
            <p id={`${groupId}-soon`} className="max-w-56 text-xs text-muted-foreground">
              Checkout opens shortly — ticket sales for this event are not live yet.
            </p>
          </div>
        </div>
      ) : (
        <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
          No ticket type is on sale right now.
        </p>
      )}
    </div>
  );
}
