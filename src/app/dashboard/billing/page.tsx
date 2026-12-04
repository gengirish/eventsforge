import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { formatPaise } from "@/components/format";
import { NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SettlementList } from "@/components/dashboard/settlement-list";
import { loadSettlements } from "@/lib/settlements";

export const metadata: Metadata = { title: "Billing" };

/**
 * `/dashboard/billing` — OWNER only. The fee configuration the platform applies, and the payout
 * history it produced.
 *
 * **Read-only on both halves.** The fee fields are edited through the settings form; settlements
 * are cut and marked paid behind `ADMIN_SECRET` (PLAN-SETTLEMENT.md D1), because an organizer
 * asserting their own payout landed is an assertion about money they are the interested party in.
 *
 * The fee shown here is what this organization's **gateway** events charge. A `UPI_VPA` event
 * charges no platform fee at all whatever this says, and produces no settlement — the buyer pays
 * the organizer's own VPA and the money never passes through us.
 */
export default async function BillingPage() {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  const finance = state.org.finance;
  if (finance === null) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Fees, payouts and settlements are owner-only."
      />
    );
  }

  const settlements = await loadSettlements(state.session.orgId);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing"
        description="How the platform fee is calculated on every order you sell, and what has been paid out to you."
      />

      <Card>
        <CardHeader>
          <CardTitle>Platform fee</CardTitle>
          <CardDescription>
            Set by the platform, not self-serve. Each order stores a snapshot of these values,
            so changing them never alters an order that has already been placed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Percentage</dt>
              <dd className="text-lg font-semibold tabular-nums">
                {(finance.platformFeeBps / 100).toFixed(2)}%
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Flat, per order</dt>
              <dd className="text-lg font-semibold tabular-nums">
                {formatPaise(finance.platformFeeFlatPaise)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Paid by</dt>
              <dd className="text-lg font-semibold">
                {finance.feeBearer === "BUYER" ? "The buyer" : "Your organization"}
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Payout account</CardTitle>
          <CardDescription>Edit these under Settings.</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Account name</dt>
              <dd>{finance.payoutAccountName ?? "Not set"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Account</dt>
              <dd className="font-mono">
                {finance.payoutAccountLast4 ? `•••• ${finance.payoutAccountLast4}` : "Not set"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">IFSC</dt>
              <dd className="font-mono">{finance.payoutIfsc ?? "Not set"}</dd>
            </div>
            <div className="sm:col-span-3">
              <dt className="text-muted-foreground">UPI id</dt>
              <dd className="font-mono break-all">{finance.payoutVpa ?? "Not set"}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Settlements</CardTitle>
          <CardDescription>
            What has been paid out to you, one entry per bank transfer. Each transfer covers one or
            more events. Events set to &ldquo;Your Razorpay account&rdquo; are not part of
            payouts: Razorpay pays those out to you directly, so they never appear here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SettlementList settlements={settlements} />
        </CardContent>
      </Card>
    </div>
  );
}
