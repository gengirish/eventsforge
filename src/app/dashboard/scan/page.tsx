import type { Metadata } from "next";
import Link from "next/link";
import { Plus } from "lucide-react";
import { loadDashboard, loadScannerEvents } from "@/components/dashboard/data";
import { ScannerEventList } from "@/components/dashboard/scanner-event-list";
import { EmptyState, PageHeader } from "@/components/dashboard/states";
import { HelpLink } from "@/components/help/help-link";
import { Button } from "@/components/ui/button";

/**
 * `/dashboard/scan` — where the door starts.
 *
 * The scanner has always existed and has never been reachable without already knowing an event
 * id. `/scan` asks for one; nothing offered it. The address lived on the event detail page's
 * Door PIN card, which is three navigations deep and only findable by someone who already knows
 * the feature exists — so in practice the door was discoverable only to whoever set the PIN, on
 * the day they set it.
 *
 * This is the nav-level entry the capability never had: every event, its PIN state, and its
 * scanner link in one place, at a URL an organizer can be told over the phone.
 *
 * **No `requireRole` gate, unlike every other dashboard page.** A SCANNER account is precisely
 * who this screen is for, and it discloses nothing they are not entitled to: their own
 * organization's event titles, and event ids that admit nobody without a PIN. The "set a PIN"
 * affordance is the one thing hidden below MANAGER, and only because the page behind it would
 * refuse them.
 */
export const metadata: Metadata = {
  title: "Scan",
};

export default async function DashboardScanPage() {
  const state = await loadDashboard();
  // The layout has already redirected or rendered the bootstrap form; this is belt and braces.
  if (state.kind !== "ready") return null;

  const { current, past } = await loadScannerEvents(state.session);
  const now = new Date();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Scan"
        description="Open a scanner on the door phone, or send its link to venue staff. They enter the event's PIN — no account, no dashboard access."
        action={
          state.canManage && current.length > 0 ? (
            <Button asChild variant="outline">
              <Link href="/scan">Enter an event id by hand</Link>
            </Button>
          ) : undefined
        }
      />

      {current.length === 0 && past.length === 0 ? (
        <EmptyState
          title="No events to scan"
          description="A scanner exists for every event you create. Create one, set its door PIN, and its link appears here."
          helpTo="organizers/setting-the-door-pin"
          action={
            state.canManage ? (
              <Button asChild variant="default">
                <Link href="/dashboard/events/new">
                  <Plus aria-hidden="true" className="size-4" />
                  Create your first event
                </Link>
              </Button>
            ) : undefined
          }
        />
      ) : null}

      {current.length > 0 ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[19px] tracking-[-0.01em]">Live and upcoming</h2>
            <HelpLink to="organizers/setting-the-door-pin" />
          </div>
          <ScannerEventList events={current} canManage={state.canManage} now={now} />
        </section>
      ) : null}

      {past.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-[19px] tracking-[-0.01em]">Finished</h2>
          {/*
            Kept rather than filtered out. A door reopens for the wrong reasons — a session that
            ran late, a re-entry desk, an attendee disputing a check-in the next morning — and a
            PIN keeps working after the last guest leaves, because the scanner is keyed on the
            event id and not on status. Hiding these would only mean an organizer could not find
            a link that still works.
          */}
          <ScannerEventList events={past} canManage={state.canManage} now={now} muted />
        </section>
      ) : null}
    </div>
  );
}
