import { TableSkeleton } from "@/components/dashboard/states";

export default function OrderDetailLoading() {
  return (
    <div className="space-y-6">
      <p className="sr-only" role="status">
        Loading order…
      </p>
      <div aria-hidden="true" className="h-9 w-72 animate-pulse rounded-lg bg-muted" />
      <div aria-hidden="true" className="h-32 animate-pulse rounded-xl bg-muted" />
      <TableSkeleton rows={3} />
      <div aria-hidden="true" className="h-64 animate-pulse rounded-xl bg-muted" />
    </div>
  );
}
