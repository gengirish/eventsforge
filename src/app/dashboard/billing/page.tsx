import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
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
 * No rail charges a platform fee any more (GATEWAY, which did, was retired 2026-12-04); the
 * settlement list below is history for events that sold through the old gateway.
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
        description="Platform fee status, and what has been paid out to you for older gateway events."
      />

      <Card>
        <CardHeader>
          <CardTitle>Platform fee</CardTitle>
          <CardDescription>
            No platform fee applies to events sold through Direct UPI or Your Razorpay account.
            Orders from older events that sold through the IntelliForge Razorpay gateway keep the
            fee they were priced at.
          </CardDescription>
        </CardHeader>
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
            Payout history for older events that sold through the IntelliForge Razorpay gateway,
            one entry per bank transfer. Each transfer covers one or more events. Events set to &ldquo;Your Razorpay account&rdquo; are not part of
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
