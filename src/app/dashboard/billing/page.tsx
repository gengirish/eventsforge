import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SettlementList } from "@/components/dashboard/settlement-list";
import { loadSettlements } from "@/lib/settlements";
import Link from "next/link";
import { formatCapacity } from "@/components/format";
import { Badge } from "@/components/ui/badge";
import {
  gatewayFeeBearerText,
  gatewayFeeRateText,
  gatewayFeeSourceText,
} from "@/components/dashboard/gateway-fee-text";
import {
  PLAN_LABELS,
  getPlanEntitlements,
  loadPlanUsage,
  type PlanEntitlements,
  type PlanLimitKey,
  type PlanUsage,
} from "@/lib/plans";

export const metadata: Metadata = { title: "Billing" };

/**
 * `/dashboard/billing` — OWNER only. The fee configuration the platform applies, and the payout
 * history it produced.
 *
 * **Read-only on both halves**, and both for the same reason: the organizer is the interested
 * party. The fee rate is set by the operator at platform or org level (`POST /api/admin/fees`,
 * src/lib/platform-fees.ts); settlements are cut and marked paid behind `ADMIN_SECRET`
 * (PLAN-SETTLEMENT.md D1).
 *
 * Only the IntelliForge Razorpay gateway (GATEWAY) charges a platform fee and produces
 * settlements. It was retired for new choices on 2026-12-04 and re-opened on 2026-12-06.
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

  const [settlements, usage] = await Promise.all([
    loadSettlements(state.session.orgId),
    loadPlanUsage(state.session.orgId),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing"
        description="Your plan, the platform fee on IntelliForge Razorpay events, and what has been paid out to you for them."
      />

      <PlanCard
        usage={usage}
        entitlements={getPlanEntitlements(usage.limits, {
          // The flag Settings and the new-event screen read — see `getPlanEntitlements()`.
          razorpayConnectConfigured: state.org.razorpayConnect.configured,
        })}
      />

      <Card>
        <CardHeader>
          <CardTitle>Platform fee</CardTitle>
          <CardDescription>
            Charged only on events that sell through IntelliForge Razorpay. Direct UPI and Your
            Razorpay account events carry no platform fee.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {finance.gatewayFee ? (
            <dl className="grid gap-2 sm:grid-cols-[12rem_1fr]">
              <dt className="text-[var(--ink-muted)]">IntelliForge Razorpay</dt>
              <dd className="numeric font-medium">{gatewayFeeRateText(finance.gatewayFee)}</dd>
              <dt className="text-[var(--ink-muted)]">Who pays it</dt>
              <dd>{gatewayFeeBearerText(finance.feeBearer)}</dd>
              <dt className="text-[var(--ink-muted)]">Rate</dt>
              <dd>{gatewayFeeSourceText(finance.gatewayFee.source)}, set by IntelliForge</dd>
            </dl>
          ) : null}
          <p className="text-[var(--ink-muted)]">
            A rate change applies to new orders only. Every order keeps the fee it was priced at.
          </p>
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
            Payout history for events that sold through IntelliForge Razorpay,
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

/** Billing's wording for each `RazorpayConnectAvailability` — the same state Settings shows. */
const CONNECT_LABEL: Record<PlanEntitlements["razorpayConnectAvailability"], string> = {
  AVAILABLE: "Included",
  COMING_SOON: "Included in your plan · coming soon",
  NOT_IN_PLAN: "Not included",
};

/**
 * The org's plan and how much of each limit is in use. Read-only: the plan is changed by the
 * platform operator (`POST /api/admin/orgs/plan`), never from here — an OWNER-editable plan is a
 * self-granted upgrade. Limits are enforced where an organizer configures (publish, tier
 * capacity, question type, connecting Razorpay), so a live event is never cut off by this card's
 * numbers.
 *
 * QA D3 (05/12/2026): every row here must agree with what the rest of the dashboard shows. So the
 * live-event row says what it counts (published *and not yet ended*) and how many published
 * events have ended; an event over the seat cap is named as grandfathered rather than sitting
 * silently beside "Up to 100"; and the Razorpay row reads the same availability Settings does.
 */
function PlanCard({ usage, entitlements }: { usage: PlanUsage; entitlements: PlanEntitlements }) {
  const limits = entitlements;
  const unlimited = limits.maxLiveEvents === null && limits.maxSeatsPerEvent === null;
  // An operator override (`POST /api/admin/orgs/limits`) replaces the plan's number for this org
  // alone. Said by name, so the card never quotes "Free" beside a limit the Free plan does not have.
  const custom = limits.overridden.length > 0;
  const isCustom = (key: PlanLimitKey) => limits.overridden.includes(key);
  const overLive = limits.maxLiveEvents !== null && usage.liveEvents > limits.maxLiveEvents;
  const ended =
    usage.endedPublishedEvents > 0
      ? `${usage.endedPublishedEvents} published event${usage.endedPublishedEvents === 1 ? " has" : "s have"} already ended and ${usage.endedPublishedEvents === 1 ? "does" : "do"} not count.`
      : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Plan: {PLAN_LABELS[usage.plan]}
          {custom ? <Badge variant="secondary">Custom limits</Badge> : null}
        </CardTitle>
        <CardDescription>
          {unlimited
            ? "No limits apply to your organization."
            : custom
              ? "Some of these limits were set for your organization by IntelliForge. Events already live keep selling whatever they say. To change them, ask IntelliForge."
              : "Events already live keep selling whatever these limits say. To raise them, ask IntelliForge to move you to a larger plan."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">
              Live events (published, not yet ended)
              {isCustom("maxLiveEvents") ? <CustomMark /> : null}
            </dt>
            <dd className="flex flex-wrap items-center gap-2">
              <span className="tabular-nums">
                {limits.maxLiveEvents === null
                  ? `${usage.liveEvents} · unlimited`
                  : `${usage.liveEvents} of ${limits.maxLiveEvents}`}
              </span>
              {overLive ? <Badge variant="warning">Grandfathered</Badge> : null}
            </dd>
            {ended ? <dd className="text-muted-foreground mt-1 text-xs">{ended}</dd> : null}
            {overLive ? (
              <dd className="text-muted-foreground mt-1 text-xs">
                These were published before the limit applied and keep selling. Publishing another
                is refused until fewer than {limits.maxLiveEvents} are live.
              </dd>
            ) : null}
          </div>

          <div>
            <dt className="text-muted-foreground">
              Seats per event
              {isCustom("maxSeatsPerEvent") ? <CustomMark /> : null}
            </dt>
            <dd>
              {limits.maxSeatsPerEvent === null
                ? "Unlimited"
                : `Up to ${formatCapacity(limits.maxSeatsPerEvent)}, across all ticket types`}
            </dd>
            {usage.grandfatheredEvents.length > 0 ? (
              <dd className="mt-2 space-y-1">
                {usage.grandfatheredEvents.map((e) => (
                  <div key={e.id} className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="warning">Grandfathered</Badge>
                    <Link href={`/dashboard/events/${e.id}`} className="underline underline-offset-2">
                      {e.title}
                    </Link>
                    <span className="text-muted-foreground tabular-nums">
                      {formatCapacity(e.seats)} seats
                    </span>
                  </div>
                ))}
                <p className="text-muted-foreground text-xs">
                  Sized before the limit applied, so {usage.grandfatheredEvents.length === 1 ? "it keeps" : "they keep"} selling.
                  Capacity can be lowered but not raised, and if {usage.grandfatheredEvents.length === 1 ? "it is" : "one is"}{" "}
                  unpublished it can only be published again at {formatCapacity(limits.maxSeatsPerEvent ?? 0)} seats
                  or fewer.
                </p>
              </dd>
            ) : null}
          </div>

          <div>
            <dt className="text-muted-foreground">
              File-upload questions
              {isCustom("fileQuestions") ? <CustomMark /> : null}
            </dt>
            <dd>{limits.fileQuestions ? "Included" : "Not included"}</dd>
          </div>

          <div>
            <dt className="text-muted-foreground">
              Your own Razorpay account
              {isCustom("razorpayConnect") ? <CustomMark /> : null}
            </dt>
            <dd>{CONNECT_LABEL[limits.razorpayConnectAvailability]}</dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}

/** Beside a limit that comes from this org's override rather than its plan. */
function CustomMark() {
  return <span className="ml-1 text-xs">· set for your organization</span>;
}
