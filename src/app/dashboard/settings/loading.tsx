import { PageSkeleton, PanelSkeleton } from "@/components/dashboard/states";

/**
 * Settings waits on `loadDashboard()` like every other console route, and it is the longest
 * form in the product — so without this the organizer got a blank `<main>` for the whole round
 * trip and no signal that anything was happening.
 */
export default function SettingsLoading() {
  return (
    <PageSkeleton label="Loading settings…">
      <PanelSkeleton className="h-96" />
      <PanelSkeleton className="h-64" />
    </PageSkeleton>
  );
}
