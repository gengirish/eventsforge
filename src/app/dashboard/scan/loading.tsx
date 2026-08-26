import { PageSkeleton, PanelSkeleton } from "@/components/dashboard/states";

/**
 * This one reads twice — `loadDashboard()` then `loadScannerEvents()` — and it is the screen a
 * door operator opens at a venue, often on a slow connection minutes before people arrive.
 */
export default function ScanLoading() {
  return (
    <PageSkeleton label="Loading events to scan…">
      <PanelSkeleton className="h-32" />
      <PanelSkeleton className="h-32" />
    </PageSkeleton>
  );
}
