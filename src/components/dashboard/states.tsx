import type { ReactNode } from "react";
import Link from "next/link";
import { CircleAlert, Lock } from "lucide-react";
import type { AdminRole, OrderStatus, RefundStatus, TicketStatus } from "@prisma/client";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { HelpLink } from "@/components/help/help-link";
import type { DisplayEventStatus } from "@/lib/event-display-status";
import type { HelpArticleId } from "@/lib/help/registry";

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
  helpTo,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  /**
   * The guide that explains how to fill this collection. An empty state is the one moment a
   * reader is guaranteed to be looking for instructions, so it is the highest-value place in
   * the dashboard to offer them.
   */
  helpTo?: HelpArticleId;
}) {
  return (
    <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--line)] px-6 py-14 text-center">
      <h2 className="text-[19px] tracking-[-0.01em]">{title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-[var(--ink-muted)]">{description}</p>
      {action || helpTo ? (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-4">
          {action}
          {helpTo ? <HelpLink to={helpTo} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A server-rendered error box. Client forms use the inline `role="alert"` in FormError. */
export function ErrorPanel({ title, detail }: { title: string; detail?: string }) {
  return (
    <div
      role="alert"
      className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--critical)]" />
      <div>
        <p className="font-semibold">{title}</p>
        {detail ? <p className="mt-1 text-[var(--ink-muted)]">{detail}</p> : null}
      </div>
    </div>
  );
}

/**
 * The frame every `loading.tsx` shares.
 *
 * Extracted because there were four of these and each had improvised its own heading bar,
 * status wording and rounding — a fifth copy is how the set drifts. The status line is the
 * only part assistive tech sees: the bars themselves are `aria-hidden`, because announcing
 * six grey rectangles is worse than announcing nothing.
 *
 * `role="status"` rather than `role="alert"` — a page that is loading is not a problem, and a
 * polite live region does not interrupt what the reader is already hearing.
 */
export function PageSkeleton({
  label,
  headingWidth = "w-48",
  children,
}: {
  /** What is loading, in the reader's words: "Loading orders…", not "Loading…". */
  label: string;
  /** Roughly the width of the `PageHeader` title this stands in for, so the swap does not jump. */
  headingWidth?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-6">
      <p className="sr-only" role="status">
        {label}
      </p>
      <div
        aria-hidden="true"
        className={`h-9 animate-pulse rounded-[var(--radius-base)] bg-[var(--surface-sunk)] ${headingWidth}`}
      />
      {children}
    </div>
  );
}

/**
 * A rectangular stand-in for a card or panel. Sized by the caller, because the whole point is
 * to reserve the space the real thing will take — a placeholder of the wrong height trades one
 * layout shift for another (Core Web Vitals: CLS).
 */
export function PanelSkeleton({ className = "h-64" }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`animate-pulse rounded-[var(--radius-lg)] bg-[var(--surface-sunk)] ${className}`}
    />
  );
}

/** Skeleton for a `loading.tsx`. Purely decorative, so it is hidden from assistive tech. */
export function TableSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="space-y-2">
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="h-14 animate-pulse rounded-[var(--radius-base)] bg-[var(--surface-sunk)]"
        />
      ))}
    </div>
  );
}

/**
 * Status maps onto the semantic tokens rather than raw Tailwind palette colours. The old
 * `emerald-600` had no relationship to anything else in the product and drifted from
 * `--positive` the moment either changed.
 */
const STATUS_VARIANT: Record<
  DisplayEventStatus,
  { label: string; variant: "secondary" | "positive" | "destructive" | "outline" }
> = {
  DRAFT: { label: "Draft", variant: "secondary" },
  PUBLISHED: { label: "Published", variant: "positive" },
  CANCELLED: { label: "Cancelled", variant: "destructive" },
  COMPLETED: { label: "Completed", variant: "outline" },
  // Derived, never stored — see `displayEventStatus()`.
  ENDED: { label: "Ended", variant: "outline" },
};

/**
 * Status as a word plus a colour, never a colour alone — a bare green dot is unreadable to a
 * colour-blind organizer and invisible in a printed manifest.
 */
export function EventStatusBadge({ status }: { status: DisplayEventStatus }) {
  const { label, variant } = STATUS_VARIANT[status];
  return <Badge variant={variant}>{label}</Badge>;
}

/**
 * `Order.status` — DESIGN.md's semantic tokens, never a bare colour. `PARTIALLY_REFUNDED` gets
 * its own `warning` colour rather than reusing `REFUNDED`'s — a partly-refunded order still has
 * live tickets and is a different fact for an organizer scanning the list.
 */
const ORDER_STATUS_VARIANT: Record<
  OrderStatus,
  { label: string; variant: "secondary" | "positive" | "destructive" | "outline" | "warning" }
> = {
  PENDING: { label: "Pending", variant: "secondary" },
  PAID: { label: "Paid", variant: "positive" },
  FAILED: { label: "Failed", variant: "destructive" },
  CANCELLED: { label: "Cancelled", variant: "outline" },
  REFUNDED: { label: "Refunded", variant: "destructive" },
  PARTIALLY_REFUNDED: { label: "Partially refunded", variant: "warning" },
};

export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  const { label, variant } = ORDER_STATUS_VARIANT[status];
  return <Badge variant={variant}>{label}</Badge>;
}

/** `Ticket.status` — the per-ticket voidable state a refund ticket-picker has to show. */
const TICKET_STATUS_VARIANT: Record<
  TicketStatus,
  { label: string; variant: "secondary" | "positive" | "destructive" | "outline" }
> = {
  ISSUED: { label: "Issued", variant: "positive" },
  REFUNDED: { label: "Refunded", variant: "destructive" },
  VOIDED: { label: "Voided", variant: "outline" },
};

export function TicketStatusBadge({ status }: { status: TicketStatus }) {
  const { label, variant } = TICKET_STATUS_VARIANT[status];
  return <Badge variant={variant}>{label}</Badge>;
}

/** `Refund.status` — PENDING is the gateway-in-flight state, not a failure. */
const REFUND_STATUS_VARIANT: Record<
  RefundStatus,
  { label: string; variant: "secondary" | "positive" | "destructive" | "outline" | "warning" }
> = {
  PENDING: { label: "Pending", variant: "warning" },
  PROCESSED: { label: "Processed", variant: "positive" },
  FAILED: { label: "Failed", variant: "destructive" },
};

export function RefundStatusBadge({ status }: { status: RefundStatus }) {
  const { label, variant } = REFUND_STATUS_VARIANT[status];
  return <Badge variant={variant}>{label}</Badge>;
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
        {/* Dashboard headings sit a full step below the public display scale — this is a
            working surface, and a 68px hero over a table is the "dashboard built like a
            marketing page" failure DESIGN.md §7.8 rules out. */}
        <h1 className="text-[clamp(1.5rem,3vw,2rem)] leading-[1.1] tracking-[-0.028em] text-balance [overflow-wrap:anywhere]">
          {title}
        </h1>
        {description ? (
          <p className="max-w-[68ch] text-sm text-[var(--ink-muted)] text-pretty">{description}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
