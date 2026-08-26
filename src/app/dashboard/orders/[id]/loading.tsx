import { PageSkeleton, PanelSkeleton, TableSkeleton } from "@/components/dashboard/states";

export default function OrderDetailLoading() {
  return (
    <PageSkeleton label="Loading order…" headingWidth="w-72">
      <PanelSkeleton className="h-32" />
      <TableSkeleton rows={3} />
      <PanelSkeleton />
    </PageSkeleton>
  );
}
