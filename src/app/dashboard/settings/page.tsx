import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { OrgForm } from "@/components/dashboard/org-form";
import { OrgSlugCard } from "@/components/dashboard/org-slug-card";
import { RazorpayConnectCard } from "@/components/dashboard/razorpay-connect-card";
import { parseRazorpayOutcome, reconnectDue } from "@/components/dashboard/razorpay-outcome";
import { NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { loadOrganiserWhatsAppStatus } from "@/lib/whatsapp-dashboard";

export const metadata: Metadata = { title: "Settings" };

/**
 * `/dashboard/settings` — OWNER only, matching `requireRole("OWNER")` on `PUT /api/org`.
 *
 * The OWNER test is `org.finance !== null`: the finance block is present in the DTO only for an
 * owner, so it is the same allowlist the API applies rather than a second role check that could
 * disagree with it.
 */
export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ razorpay?: string | string[] }>;
}) {
  const { razorpay } = await searchParams;
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (state.org.finance === null) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Organization settings and payout details are owner-only."
      />
    );
  }

  const organiserWhatsApp = await loadOrganiserWhatsAppStatus(state.session.orgId);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Your organization's public profile, fee handling and payout account."
      />
      <RazorpayConnectCard
        connect={state.org.razorpayConnect}
        outcome={parseRazorpayOutcome(razorpay)}
        reconnectDue={reconnectDue(state.org.razorpayConnect)}
        connectedByYou={state.org.razorpayConnect.connectedByAdminId === state.session.adminId}
      />
      <OrgForm org={state.org} organiserWhatsApp={organiserWhatsApp} />
      <OrgSlugCard slug={state.org.slug} />
    </div>
  );
}
