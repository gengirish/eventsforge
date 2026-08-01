import type { ReactNode } from "react";
import Link from "next/link";
import { CircleAlert, Lock } from "lucide-react";
import type { AdminRole, EventStatus } from "@prisma/client";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * The shared non-happy-path surfaces. Loading and error states are required, not optional
 * (`.claude/agents/ef-ui.md`), so they are components rather than something each page
 * improvises.
 */

/**
 * Human labels for `AdminRole`. Keyed by the Prisma enum, so a role added without a label here
 * is a type error rather than a blank line in the nav.
 *
 * These would sit in `src/lib/constants.ts` with the city and category labels, but that file
 * belongs to another agent this phase (BUILD-PLAN.md §1) — see the handoff note.
 */
export const ROLE_LABELS: Record<AdminRole, string> = {
  OWNER: "Owner",
  MANAGER: "Manager",
  SCANNER: "Scanner",
};

/**
 * Signed in, but the role is below what the route needs — the UI half of the API's 403
 * "You do not have access to this action". A dead end, not a crash, and it names the role the
 * account actually has so the person knows what to ask their owner for.
 */
export function NoAccessPanel({
  role,
  needs,
}: {
  role: string;
  needs: string;
}) {
  return (
    <Card className="mx-auto max-w-lg">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Lock aria-hidden="true" className="size-5 text-muted-foreground" />
          <CardTitle>You do not have access to this page</CardTitle>
        </div>
        <CardDescription>
          This account is a <strong>{role}</strong>. {needs}
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-muted-foreground">
        Ask an owner of your organization to change your role, then reload this page.
      </CardContent>
    </Card>
  );
}

/** An empty collection with the action that fills it. Never a bare "No results". */
export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">{description}</p>
      {action ? <div className="mt-5 flex justify-center">{action}</div> : null}
    </div>
  );
}

/** A server-rendered error box. Client forms use the inline `role="alert"` in FormError. */
export function ErrorPanel({ title, detail }: { title: string; detail?: string }) {
  return (
    <div
      role="alert"
      className="flex gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div>
        <p className="font-medium">{title}</p>
        {detail ? <p className="mt-1 text-muted-foreground">{detail}</p> : null}
      </div>
    </div>
  );
}

/** Skeleton for a `loading.tsx`. Purely decorative, so it is hidden from assistive tech. */
export function TableSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="space-y-2">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-14 animate-pulse rounded-lg bg-muted" />
      ))}
    </div>
  );
}

const STATUS_COPY: Record<EventStatus, { label: string; className: string }> = {
  DRAFT: { label: "Draft", className: "border-border bg-muted text-muted-foreground" },
  PUBLISHED: {
    label: "Published",
    className: "border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400",
  },
  CANCELLED: {
    label: "Cancelled",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  COMPLETED: { label: "Completed", className: "border-border bg-muted text-foreground" },
};

/**
 * Status as a word plus a colour, never a colour alone — a bare green dot is unreadable to a
 * colour-blind organizer and invisible in a printed manifest.
 */
export function EventStatusBadge({ status }: { status: EventStatus }) {
  const { label, className } = STATUS_COPY[status];
  return (
    <Badge variant="outline" className={cn("font-medium", className)}>
      {label}
    </Badge>
  );
}

/** A page heading with an optional action on the right. */
export function PageHeader({
  title,
  description,
  backHref,
  backLabel,
  action,
}: {
  title: string;
  description?: string;
  backHref?: string;
  backLabel?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 space-y-1">
        {backHref ? (
          <Link
            href={backHref}
            className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            ← {backLabel ?? "Back"}
          </Link>
        ) : null}
        <h1 className="text-2xl font-semibold tracking-tight text-balance">{title}</h1>
        {description ? (
          <p className="text-sm text-muted-foreground text-pretty">{description}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
