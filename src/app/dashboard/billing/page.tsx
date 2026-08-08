import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { formatPaise } from "@/components/format";
import { NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const metadata: Metadata = { title: "Billing" };

/**
 * `/dashboard/billing` — OWNER only.
 *
 * Phase 1 shows the fee configuration the platform will apply. Settlement history and net
 * payable arrive in phase 9, once orders exist; there is deliberately nothing fabricated here
 * in the meantime.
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

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing"
        description="How the platform fee is calculated on every order you sell."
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
            Net payable and settlement history land in phase 9, alongside refunds. There are no
            orders to settle until checkout ships.
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
