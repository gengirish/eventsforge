import { TableSkeleton } from "@/components/dashboard/states";

export default function OrdersLoading() {
  return (
    <div className="space-y-6">
      <p className="sr-only" role="status">
        Loading orders…
      </p>
      <div aria-hidden="true" className="h-9 w-48 animate-pulse rounded-lg bg-muted" />
      <TableSkeleton rows={6} />
    </div>
  );
}
