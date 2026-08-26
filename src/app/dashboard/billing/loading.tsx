import { PageSkeleton, PanelSkeleton } from "@/components/dashboard/states";

export default function BillingLoading() {
  return (
    <PageSkeleton label="Loading billing…">
      <PanelSkeleton className="h-48" />
      <PanelSkeleton className="h-56" />
      <PanelSkeleton className="h-40" />
    </PageSkeleton>
  );
}
