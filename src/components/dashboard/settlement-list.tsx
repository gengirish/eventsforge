import { formatDate, formatPaise } from "@/components/format";
import type { SettlementListItem } from "@/lib/settlements";

/**
 * The organizer's payout history on `/dashboard/billing`. Read-only, per PLAN-SETTLEMENT.md D1 —
 * cutting a batch and marking it paid are `ADMIN_SECRET` actions, because an organizer asserting
 * their own payout landed is an assertion about money they are the interested party in.
 *
 * **Rows group by `utrReference`, not by event** (D2 consequence 3). Batches are per-event, so one
 * real bank transfer routinely covers several of them; three ungrouped rows carrying the same UTR
 * read as three payments the organizer cannot find in their statement. Batches still awaiting a
 * transfer have no UTR to group by and sort first — those are the ones nobody has been paid for.
 *
 * **Two blocks per row, never one running column**, matching `order-money-card.tsx`. Under `BUYER`
 * fee bearing the platform fee sits inside gross and is then subtracted, which reads as
 * double-counting when the two appear in the same column.
 */

const IST = "Asia/Kolkata";

type Group = {
  key: string;
  utrReference: string | null;
  settledAt: Date | null;
  items: SettlementListItem[];
  netPaise: number;
};

/**
 * PENDING batches first (nothing has been transferred for them yet), then settled transfers
 * newest first. Grouped on the UTR because that is the unit an organizer sees in their bank.
 */
function groupByTransfer(rows: readonly SettlementListItem[]): Group[] {
  const groups = new Map<string, Group>();

  for (const row of rows) {
    // Unsettled batches are never merged with each other — each is its own future transfer.
    const key = row.status === "SETTLED" && row.utrReference ? `utr:${row.utrReference}` : `id:${row.id}`;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(row);
      existing.netPaise += row.netPaise;
      continue;
    }
    groups.set(key, {
      key,
      utrReference: row.status === "SETTLED" ? row.utrReference : null,
      settledAt: row.settledAt,
      items: [row],
      netPaise: row.netPaise,
    });
  }

  return [...groups.values()].sort((a, b) => {
    const aPending = a.utrReference === null;
    const bPending = b.utrReference === null;
    if (aPending !== bPending) return aPending ? -1 : 1;
    return (b.settledAt?.getTime() ?? 0) - (a.settledAt?.getTime() ?? 0);
  });
}

/**
 * A net can be negative: a period whose carried-forward refunds exceed its new sales means the
 * organizer owes money back (D3). Rendered as words rather than a minus sign a reader can miss.
 */
function NetAmount({ paise }: { paise: number }) {
  if (paise < 0) {
    return (
      <span className="font-medium text-destructive">
        {formatPaise(Math.abs(paise))} owed back
      </span>
    );
  }
  return <span className="font-medium">{formatPaise(paise)}</span>;
}

export function SettlementList({ settlements }: { settlements: readonly SettlementListItem[] }) {
  if (settlements.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No settlements yet. A payout is recorded here once your gateway sales for an event have
        been transferred to you. Events selling straight to your own UPI id are not settled here —
        that money reaches you at the moment each buyer pays.
      </p>
    );
  }

  const groups = groupByTransfer(settlements);

  return (
    <div className="space-y-6">
      {groups.map((group) => (
        <div key={group.key} className="rounded-lg border">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b px-4 py-3">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">
                {group.utrReference ? (
                  <>
                    Paid · <span className="font-mono">{group.utrReference}</span>
                  </>
                ) : (
                  "Awaiting transfer"
                )}
              </p>
              <p className="text-xs text-muted-foreground">
                {group.settledAt
                  ? `Transferred ${formatDate(group.settledAt.toISOString(), IST)}`
                  : "Not yet paid out"}
                {group.items.length > 1 ? ` · ${group.items.length} events` : null}
              </p>
            </div>
            <NetAmount paise={group.netPaise} />
          </div>

          <div className="divide-y">
            {group.items.map((s) => (
              <div key={s.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium">{s.eventTitle}</p>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-mono">{s.reference}</span> ·{" "}
                      {s.orderCount === 1 ? "1 order" : `${s.orderCount} orders`} · cut{" "}
                      {formatDate(s.createdAt.toISOString(), IST)}
                    </p>
                  </div>
                  <NetAmount paise={s.netPaise} />
                </div>

                {/* Two blocks: what buyers paid, then what came out of it. */}
                <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs sm:grid-cols-4">
                  <div>
                    <dt className="text-muted-foreground">Gross</dt>
                    <dd className="font-mono">{formatPaise(s.grossPaise)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Platform fee</dt>
                    <dd className="font-mono">−{formatPaise(s.platformFeePaise)}</dd>
                  </div>
                  {s.feeGstPaise > 0 ? (
                    <div>
                      <dt className="text-muted-foreground">GST on platform fee</dt>
                      <dd className="font-mono">−{formatPaise(s.feeGstPaise)}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt className="text-muted-foreground">Gateway fee</dt>
                    <dd className="font-mono">−{formatPaise(s.gatewayFeePaise)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Refunded</dt>
                    <dd className="font-mono">−{formatPaise(s.refundedPaise)}</dd>
                  </div>
                </dl>

                {s.notes ? <p className="text-xs text-muted-foreground">{s.notes}</p> : null}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
