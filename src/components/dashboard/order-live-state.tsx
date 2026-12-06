"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { OrderStatus } from "@prisma/client";
import { Loader2 } from "lucide-react";
import { formatDateTime } from "@/components/format";
import { OrderStatusBadge } from "@/components/dashboard/states";
import { Badge } from "@/components/ui/badge";
import { useRefreshAfterMutation } from "@/components/use-refresh-after-mutation";

/**
 * Lets a client panel on `/dashboard/orders/[id]` tell the *server-rendered* parts of the same
 * page what it just did, before `router.refresh()` has brought the real data back.
 *
 * Without it the header badge and the "Paid" cell are server HTML that can only change when the
 * refresh lands — and on production latency (QA P2-4) that is seconds of "Pending / Not paid"
 * under a green "Verified" banner. The override is keyed on the server values it was made
 * against, so the moment the refreshed props differ it stops applying and the server's answer
 * wins; it can never outlive the data it papered over.
 */

type Override = { status: OrderStatus; paidAt: string | null };

type Ctx = {
  /** Server props the override was made against, so it can be dropped once they change. */
  apply(base: string, override: Override): void;
  override: (Override & { base: string }) | null;
  /** Re-reads the page's server data; `refreshing` is true until the new tree has landed. */
  refresh(): void;
  refreshing: boolean;
};

const LiveCtx = createContext<Ctx | null>(null);

export function OrderLiveProvider({ children }: { children: ReactNode }) {
  const [override, setOverride] = useState<(Override & { base: string }) | null>(null);
  const { refresh, refreshing } = useRefreshAfterMutation();
  const value = useMemo<Ctx>(
    () => ({
      apply: (base, o) => setOverride({ ...o, base }),
      override,
      refresh,
      refreshing,
    }),
    [override, refresh, refreshing]
  );
  return <LiveCtx.Provider value={value}>{children}</LiveCtx.Provider>;
}

/** `null` outside a provider, so the panel still works wherever it is mounted without one. */
export function useOrderLive(): Ctx | null {
  return useContext(LiveCtx);
}

export const orderLiveBase = (status: string, paidAt: string | null) => `${status}|${paidAt ?? ""}`;

/**
 * `awaitingStale` is the server's `isAwaitingStale()` verdict (QA D8). It is shown only while the
 * effective status is still PENDING, so a Verify on this page drops "Awaiting > 7 days" at the
 * same instant the badge turns Paid instead of leaving the two side by side until the refresh.
 */
export function LiveOrderStatusBadge({
  status,
  paidAt,
  awaitingStale = false,
}: {
  status: OrderStatus;
  paidAt: string | null;
  awaitingStale?: boolean;
}) {
  const live = useOrderLive();
  const o = live?.override;
  const effective = o && o.base === orderLiveBase(status, paidAt) ? o.status : status;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span data-testid="order-status">
        <OrderStatusBadge status={effective} />
      </span>
      {awaitingStale && effective === "PENDING" ? (
        <Badge variant="destructive">Awaiting &gt; 7 days</Badge>
      ) : null}
    </span>
  );
}

export function LiveOrderPaidAt({ status, paidAt, timeZone }: { status: OrderStatus; paidAt: string | null; timeZone: string }) {
  const live = useOrderLive();
  const o = live?.override;
  const effective = o && o.base === orderLiveBase(status, paidAt) ? o.paidAt : paidAt;
  return (
    <span data-testid="order-paid-at">
      {effective ? formatDateTime(effective, timeZone) : "Not paid"}
    </span>
  );
}

/** "Updating…" while a refresh issued by the panel above is still in flight. */
export function OrderRefreshNote({ what }: { what: string }) {
  const live = useOrderLive();
  if (!live?.refreshing) return null;
  return (
    <p role="status" data-testid="order-refreshing" className="flex items-center gap-2 px-6 pb-3 text-sm text-[var(--ink-muted)]">
      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
      Updating {what}…
    </p>
  );
}
