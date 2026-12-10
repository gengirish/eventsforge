"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Minus, Plus } from "lucide-react";
import { formatDateTime, isUnlimitedCapacity } from "@/components/format";
import type { PaymentMode } from "@prisma/client";
/**
 * Loaded on demand, not with the page.
 *
 * `CheckoutForm` drags in the registration-field renderer, the UPI panel and the checkbox
 * primitive, and it renders only after somebody clicks through to checkout — which most visitors
 * to `/e/[slug]` never do. Importing it statically put all of that in the bundle every visitor
 * downloads, parses and hydrates before the page can respond to anything.
 *
 * This is the same rule `razorpay-checkout.ts` already applies to the third-party script, finally
 * applied to our own code. The download is warmed the moment a tier is picked (`warmCheckout`
 * below), so by the time anyone presses the button the chunk is normally already there.
 *
 * `ssr: false` because it never renders on the server anyway — it is behind an interaction.
 */
const CheckoutForm = dynamic(
  () => import("@/components/public/checkout-form").then((m) => m.CheckoutForm),
  {
    ssr: false,
    loading: () => (
      <p role="status" className="py-6 text-center text-sm text-[var(--ink-muted)]">
        Opening checkout&hellip;
      </p>
    ),
  }
);
import { priceLabel, quantityRange, type PublicTier } from "@/components/public/model";
import { PriceBreakdown } from "@/components/public/price-breakdown";
import {
  applyLiveAvailability,
  clampNote,
  type LiveAvailabilityDto,
} from "@/components/public/live-availability";
import type { FormFieldDef } from "@/lib/registration-forms";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Tiers, split into their headings, in the order the server sent them.
 *
 * A single pass with no sorting: `TIER_SELECT` in `data.ts` orders by
 * `groupSortOrder, groupName, sortOrder`, so rows for one group arrive contiguous. Sorting here
 * as well would be a second ordering to keep in step with that one, and the failure mode of a
 * drift is a group rendered as two headings with the same name.
 *
 * Ungrouped tiers (`groupName: null`) form one unnamed run. Postgres sorts NULLs last under
 * `ASC`, so on an event that groups *some* of its tiers the ungrouped ones land at the bottom,
 * which is where a reader expects "everything else" to be.
 */
function groupTiers(tiers: PublicTier[]): { name: string | null; tiers: PublicTier[] }[] {
  const runs: { name: string | null; tiers: PublicTier[] }[] = [];
  for (const tier of tiers) {
    const last = runs[runs.length - 1];
    if (last && last.name === tier.groupName) last.tiers.push(tier);
    else runs.push({ name: tier.groupName, tiers: [tier] });
  }
  return runs;
}

/**
 * The one line under a collapsed heading: what it costs and whether anything is left.
 *
 * A collapsed group has to answer "is there any point opening this?" without being opened. A
 * bare count would not — five tiers all sold out and five tiers all available look identical —
 * so the price range comes from the tiers that are **actually on sale**, and a group with none
 * says so instead of quoting a price nobody can pay.
 */
function groupSummary(tiers: PublicTier[]): string {
  const live = tiers.filter((t) => t.sale.kind === "on-sale");
  const count = `${tiers.length} ${tiers.length === 1 ? "option" : "options"}`;
  if (live.length === 0) return `${count} · none on sale`;

  const prices = live.map((t) => t.pricePaise);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const range = low === high ? priceLabel(low) : `${priceLabel(low)}–${priceLabel(high)}`;
  return `${count} · ${range}`;
}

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
      // A tier the organizer marked "Unlimited" holds `UNLIMITED_CAPACITY`, so the honest
      // number here is 999,993 — true, and worth nothing to somebody deciding whether to
      // hurry. Same predicate the dashboard uses, so the two surfaces cannot disagree about
      // the same tier.
      return isUnlimitedCapacity(tier.quantityAvailable) ? (
        <span className="text-[var(--ink-muted)]">Available</span>
      ) : (
        <span className="text-[var(--ink-muted)]">
          <span className="numeric font-medium">{tier.quantityAvailable}</span> available
        </span>
      );
    case "not-yet":
      return (
        <span className="text-[var(--ink-muted)]">
          On sale from {formatDateTime(tier.sale.opensAt, timezone)}
        </span>
      );
    case "closed":
      return <span className="text-[var(--ink-muted)]">Sales closed</span>;
    case "sold-out":
      // A word, in the critical colour — never the colour alone. This is read at a glance
      // by someone deciding whether to keep scrolling.
      return <span className="font-bold text-[var(--critical)]">Sold out</span>;
  }
}

export function TierPicker({
  tiers: isrTiers,
  timezone,
  eventId,
  eventTitle,
  fields = [],
  fileFieldsUnavailable = false,
  eventWhen,
  eventWhere,
  paymentMode,
}: {
  tiers: PublicTier[];
  timezone: string;
  eventId: string;
  eventTitle: string;
  fields?: FormFieldDef[];
  /** True when the form asks for a FILE answer and this deployment cannot currently collect one
   *  (`hasUnavailableFileField()` — a configuration question, not a fact about the field type). */
  fileFieldsUnavailable?: boolean;
  /** Server-formatted event date and place, forwarded to the confirmation screen so the message
   *  a buyer forwards to themselves carries the same details the email does. */
  eventWhen: string;
  eventWhere: string | null;
  /** Forwarded to the checkout form so it can decide whether the Razorpay script is worth
   *  fetching ahead of the buyer committing. Not used for any money decision here. */
  paymentMode: PaymentMode;
}) {
  const groupId = useId();

  /**
   * The page is ISR, so `isrTiers` can be minutes behind the counters. Ask the server once on
   * mount and lay the fresh numbers over them; on any failure the ISR numbers simply stay (the
   * hold route is the authority either way). Fire-and-forget, no loading state: the page is
   * already usable and a number changing a moment later beats a spinner on every visit.
   */
  const [live, setLive] = useState<LiveAvailabilityDto["tiers"] | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetch(`/api/availability/${encodeURIComponent(eventId)}`, {
      cache: "no-store",
      signal: ctl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { success?: boolean; data?: LiveAvailabilityDto } | null) => {
        if (body?.success && body.data && Array.isArray(body.data.tiers)) setLive(body.data.tiers);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [eventId]);
  const tiers = useMemo(
    () => (live ? applyLiveAvailability(isrTiers, live) : isrTiers),
    [isrTiers, live]
  );

  const buyable = useMemo(() => tiers.filter((t) => t.sale.kind === "on-sale"), [tiers]);

  /**
   * Two steps in one panel rather than a modal.
   *
   * A dialog would trap the buyer away from the thing they are deciding about — the price, the
   * date, what is left — and on a phone it would cover the whole page to show six fields. The
   * tier list stays visible above the form, and "Back" returns without losing the selection.
   */
  const [checkingOut, setCheckingOut] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(
    buyable.length > 0 ? buyable[0].id : null
  );
  const selected = tiers.find((t) => t.id === selectedId) ?? null;
  const range = selected ? quantityRange(selected) : null;

  const [rawQuantity, setQuantity] = useState<number>(
    buyable.length > 0 ? quantityRange(buyable[0]).min : 1
  );
  // Fresh counts can shrink the range under a quantity chosen earlier; clamp at read time.
  const quantity = range ? Math.min(Math.max(rawQuantity, range.min), range.max) : rawQuantity;
  /** Why a typed number was changed, shown beside the field until the next edit. */
  const [note, setNote] = useState<string | null>(null);

  /**
   * Pull the checkout chunk down as soon as somebody shows intent, without waiting for them to
   * press the button.
   *
   * Picking a tier, or touching the quantity stepper, is the earliest honest signal that this
   * visitor might actually buy — and it is typically several seconds before they commit. Warming
   * here turns the dynamic import above from a delay into a no-op at the moment it matters.
   *
   * Failure is ignored on purpose: `dynamic()` will request it again when the component renders,
   * and this must never surface anything to the buyer.
   */
  const warmCheckout = useCallback(() => {
    void import("@/components/public/checkout-form").catch(() => {});
  }, []);

  function selectTier(tier: PublicTier) {
    warmCheckout();
    setNote(null);
    setSelectedId(tier.id);
    // Keep the chosen tier's group open. Reachable when a selection is made from outside the
    // group's own rows — and it means the group never collapses out from under the row the
    // buyer is looking at.
    if (tier.groupName) toggleGroup(tier.groupName, true);
    // Re-clamp: a tier with minPerOrder 2 must not inherit a quantity of 1 from the last one.
    const next = quantityRange(tier);
    setQuantity((q) => Math.min(Math.max(q, next.min), next.max));
  }

  function step(by: number) {
    if (!range) return;
    setNote(null);
    setQuantity(Math.min(Math.max(quantity + by, range.min), range.max));
  }

  const groups = useMemo(() => groupTiers(tiers), [tiers]);

  /*
   * Which named groups are open.
   *
   * Seeded once, from the tier that is selected on first render — an event with 19 tiers across
   * five groups is unreadable with all of them expanded, and expanding all of them is also the
   * one state in which the headings buy the reader nothing.
   *
   * A `useState` initialiser rather than an effect: the correct set is knowable at first render
   * and computing it in an effect would flash every group shut and then open one.
   */
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    const selectedGroup = tiers.find((t) => t.id === selectedId)?.groupName;
    return new Set(selectedGroup ? [selectedGroup] : []);
  });

  function toggleGroup(name: string, open: boolean) {
    setOpenGroups((prev) => {
      // `<details>` fires `toggle` after it has already changed, including on the very first
      // paint for a group rendered open — so this has to be idempotent rather than a flip.
      if (prev.has(name) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  if (tiers.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
        Tickets for this event are not on sale yet.
      </p>
    );
  }

  /**
   * One tier row. Extracted so the flat list and the grouped one cannot drift — the row is the
   * thing a buyer actually reads, and two copies of it is two chances for a price or an
   * availability note to be rendered differently depending on whether the organizer used groups.
   */
  function renderTier(tier: PublicTier) {
          const disabled = tier.sale.kind !== "on-sale";
          const checked = tier.id === selectedId;
          const inputId = `${groupId}-${tier.id}`;
          return (
            <div
              key={tier.id}
              className={cn(
                "rounded-[var(--radius-base)] border transition-[border-color,background-color] duration-[var(--dur)] ease-[var(--ease)]",
                // Selection is carried by the checked radio and the border weight, not by a
                // colour alone — a monochrome or colour-blind reader still sees which row is
                // active because the radio itself is filled.
                checked && !disabled
                  ? "border-[var(--line-strong)] bg-[var(--surface-sunk)]"
                  : "border-[var(--line)]",
                disabled && "opacity-70"
              )}
            >
              <label
                htmlFor={inputId}
                // 44px minimum, and the padding is on the label rather than the wrapper so
                // the whole row is the hit area. This is tapped one-handed, often in a queue.
                className={cn(
                  "flex min-h-11 flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3.5 [touch-action:manipulation]",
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
                  className="mt-1 size-4 accent-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-[family-name:var(--font-display)] text-[17px] font-bold tracking-[-0.01em] [overflow-wrap:anywhere]">
                    {tier.name}
                  </span>
                  {tier.description ? (
                    <span className="mt-0.5 block text-sm text-[var(--ink-muted)] text-pretty">
                      {tier.description}
                    </span>
                  ) : null}
                  <span className="mt-1 block text-[13px]">
                    <SaleNote tier={tier} timezone={timezone} />
                    {tier.minPerOrder > 1 && tier.sale.kind === "on-sale" ? (
                      // One interpolation, not three text nodes — React's SSR comment
                      // separators would otherwise land in the middle of the sentence.
                      <span className="text-[var(--ink-muted)]">
                        {` · minimum ${tier.minPerOrder} per order`}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="numeric shrink-0 text-right text-[17px] font-bold">
                  {priceLabel(tier.pricePaise)}
                </span>
              </label>
            </div>
          );
  }

  return (
    // The one raised block on the page. This is where money is decided, so it is the surface
    // that sits highest — DESIGN.md §6 level 3, one per screen.
    <div className="space-y-5 rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)] p-5 shadow-[var(--shadow-raised)]">
      {/*
        The tier list stays visible and readable during checkout, but stops being interactive:
        changing the tier mid-form would silently invalidate the per-ticket fields already
        filled in against it.
      */}
      <fieldset className="space-y-2" disabled={checkingOut}>
        <legend className="sr-only">Choose a ticket type</legend>

        {groups.length <= 1 ? (
          // No groups configured — every existing event. Rendered exactly as before, with no
          // heading and no disclosure to click through.
          tiers.map(renderTier)
        ) : (
          <div className="space-y-2">
            {groups.map((group) => {
              if (group.name === null) {
                // The ungrouped run stays flat and un-headed. Inventing a heading for it ("Other")
                // would be us naming something the organizer chose not to name.
                return (
                  <div key="__ungrouped" className="space-y-2">
                    {group.tiers.map(renderTier)}
                  </div>
                );
              }
              const open = openGroups.has(group.name);
              return (
                /*
                 * `<details>` rather than a hand-rolled disclosure: it is keyboard-operable and
                 * announced correctly by assistive tech for free, and — the reason that matters
                 * here — its content is findable by the browser's own in-page search even while
                 * collapsed in modern engines. Somebody hunting "Cheer Buddy" among 19 tiers is
                 * the exact reader this feature is for.
                 */
                <details
                  key={group.name}
                  open={open}
                  onToggle={(e) => toggleGroup(group.name!, e.currentTarget.open)}
                  className="rounded-[var(--radius-base)] border border-[var(--line)]"
                >
                  <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 [touch-action:manipulation]">
                    <span className="font-[family-name:var(--font-display)] text-[15px] font-bold tracking-[-0.01em]">
                      {group.name}
                    </span>
                    <span className="text-[13px] text-[var(--ink-muted)]">
                      {groupSummary(group.tiers)}
                    </span>
                  </summary>
                  <div className="space-y-2 px-2 pb-2">{group.tiers.map(renderTier)}</div>
                </details>
              );
            })}
          </div>
        )}
      </fieldset>

      {selected && range && checkingOut ? (
        <div className="space-y-4 border-t border-[var(--line)] pt-5">
          {/* The count and tier are shown — and editable — inside the form, which can add or
              remove tickets without leaving checkout. */}
          <CheckoutForm
            eventWhen={eventWhen}
            eventWhere={eventWhere}
            paymentMode={paymentMode}
            unitPricePaise={selected.pricePaise}
            eventId={eventId}
            eventTitle={eventTitle}
            ticketTypeId={selected.id}
            tierName={selected.name}
            quantity={quantity}
            minQuantity={range.min}
            maxQuantity={range.max}
            onQuantityChange={setQuantity}
            fields={fields}
            fileFieldsUnavailable={fileFieldsUnavailable}
            timezone={timezone}
            onCancel={() => setCheckingOut(false)}
          />
        </div>
      ) : selected && range ? (
        <div className="space-y-4 border-t border-[var(--line)] pt-5">
          <div className="space-y-2">
            <label htmlFor={`${groupId}-qty`} className="label-caps block text-[var(--ink-muted)]">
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
                  const typed = Math.trunc(n);
                  // An emptied box reads as 0; that is not a request worth explaining.
                  setNote(e.target.value === "" ? null : clampNote(typed, selected, range));
                  setQuantity(Math.min(Math.max(typed, range.min), range.max));
                }}
                aria-describedby={note ? `${groupId}-qty-note` : undefined}
                className="numeric h-11 w-16 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-2 text-center text-base font-bold focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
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
            {note ? (
              <p
                id={`${groupId}-qty-note`}
                role="status"
                className="text-xs font-medium text-[var(--ink)]"
              >
                {note}
              </p>
            ) : null}
            <p className="text-xs text-[var(--ink-muted)]">
              {/* The unit price only. The aggregated total — fees and GST included — is the
                  server's, rendered by PriceBreakdown from POST /api/checkout/quote. */}
              {priceLabel(selected.pricePaise)} each · up to {range.max} per order
            </p>
          </div>

          {selected.pricePaise > 0 ? (
            <PriceBreakdown eventId={eventId} ticketTypeId={selected.id} quantity={quantity} />
          ) : null}

          <Button
            type="button"
            variant="default"
            size="lg"
            className="w-full"
            // Belt and braces on top of the tier-select warm: a pointer landing on this button
            // is the last moment before the chunk is actually needed, and on desktop it buys the
            // whole hover-to-click interval. Both paths are idempotent — the module cache means
            // the second call costs nothing.
            onPointerEnter={warmCheckout}
            onFocus={warmCheckout}
            onClick={() => setCheckingOut(true)}
          >
            Get tickets
          </Button>
        </div>
      ) : (
        <p className="rounded-[var(--radius-base)] border border-dashed border-[var(--line)] px-4 py-6 text-center text-sm text-[var(--ink-muted)]">
          No ticket type is on sale right now.
        </p>
      )}
    </div>
  );
}
