import { PageSkeleton, PanelSkeleton, TableSkeleton } from "@/components/dashboard/states";

export default function EventLoading() {
  return (
    <PageSkeleton label="Loading event…" headingWidth="w-72">
      <TableSkeleton rows={2} />
      <PanelSkeleton />
    </PageSkeleton>
  );
}
