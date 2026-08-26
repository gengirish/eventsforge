import { PageSkeleton, TableSkeleton } from "@/components/dashboard/states";

export default function OrdersLoading() {
  return (
    <PageSkeleton label="Loading orders…">
      <TableSkeleton rows={6} />
    </PageSkeleton>
  );
}
