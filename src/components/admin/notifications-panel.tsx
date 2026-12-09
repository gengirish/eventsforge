"use client";

import { useEffect, useState } from "react";
import { formatDateTime } from "@/components/format";
import { SelectInput } from "@/components/dashboard/form-parts";
import { WhatsAppStateBadge } from "@/components/dashboard/whatsapp-badge";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { NotificationListResult } from "@/lib/whatsapp-dashboard";
import { NOTIFICATION_FILTER_STATES, NOTIFICATION_FILTER_TYPES } from "@/lib/validations";
import { IST, LoadError, Pager, useAdminResource } from "./bits";

export type NotificationFilters = { state: string; type: string; orgSlug: string; page: number };

const TYPE_LABELS: Record<(typeof NOTIFICATION_FILTER_TYPES)[number], string> = {
  TICKET_ISSUED: "Ticket issued",
  EVENT_REMINDER_24H: "Reminder 24h",
  EVENT_REMINDER_2H: "Reminder 2h",
  EVENT_UPDATED: "Event updated",
  EVENT_CANCELLED: "Event cancelled",
  ORGANIZER_NEW_ORDER: "Organizer: new order",
};

/**
 * WhatsApp notifications across every organization, read-only (`GET /api/admin/notifications`).
 * Carries the recipient number and the already-redacted failure reason — never the payload,
 * which holds a ticket's bearer token; the loader does not select it.
 */
export function NotificationsPanel({
  filters,
  onFilters,
}: {
  filters: NotificationFilters;
  onFilters: (f: Partial<NotificationFilters>) => void;
}) {
  const [org, setOrg] = useState(filters.orgSlug);
  useEffect(() => {
    if (org === filters.orgSlug) return;
    const t = setTimeout(() => onFilters({ orgSlug: org.trim(), page: 1 }), 300);
    return () => clearTimeout(t);
  }, [org, filters.orgSlug, onFilters]);

  const params = new URLSearchParams({ page: String(filters.page) });
  if (filters.state) params.set("state", filters.state);
  if (filters.type) params.set("type", filters.type);
  if (filters.orgSlug) params.set("orgSlug", filters.orgSlug);
  const { result, loading } = useAdminResource<NotificationListResult>(`/api/admin/notifications?${params}`);
  const data = result?.ok ? result.data : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <SelectInput aria-label="State" className="w-auto" value={filters.state} onChange={(e) => onFilters({ state: e.target.value, page: 1 })}>
          <option value="">Any state</option>
          {NOTIFICATION_FILTER_STATES.map((s) => (
            <option key={s} value={s}>
              {s.replace("_", " ").toLowerCase()}
            </option>
          ))}
        </SelectInput>
        <SelectInput aria-label="Type" className="w-auto" value={filters.type} onChange={(e) => onFilters({ type: e.target.value, page: 1 })}>
          <option value="">Any message</option>
          {NOTIFICATION_FILTER_TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_LABELS[t]}
            </option>
          ))}
        </SelectInput>
        <Input aria-label="Organization slug" placeholder="Organization slug" className="max-w-xs" value={org} onChange={(e) => setOrg(e.target.value)} />
      </div>

      {result && !result.ok ? <LoadError result={result} /> : null}

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line)]">
        <Table aria-busy={loading}>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Organization</TableHead>
              <TableHead>Message</TableHead>
              <TableHead>To</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Event · order</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!data && !(result && !result.ok) ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-[var(--ink-muted)]">
                  Loading…
                </TableCell>
              </TableRow>
            ) : null}
            {data?.items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-[var(--ink-muted)]">
                  No WhatsApp notification matches these filters.
                </TableCell>
              </TableRow>
            ) : null}
            {data?.items.map((n) => (
              <TableRow key={n.id}>
                <TableCell className="text-sm whitespace-nowrap">{formatDateTime(n.createdAt, IST)}</TableCell>
                <TableCell className="text-sm">{n.orgSlug ?? "—"}</TableCell>
                <TableCell className="text-sm">
                  {TYPE_LABELS[n.type as keyof typeof TYPE_LABELS] ?? n.type}
                  {n.attempts > 1 ? <span className="block text-xs text-[var(--ink-muted)]">{n.attempts} attempts</span> : null}
                </TableCell>
                <TableCell className="font-mono text-sm">{n.toPhone ?? "—"}</TableCell>
                <TableCell>
                  <WhatsAppStateBadge state={n.state} detail={n.reason ?? undefined} />
                  {n.reason ? <span className="block max-w-56 text-xs text-[var(--ink-muted)]">{n.reason}</span> : null}
                </TableCell>
                <TableCell className="text-sm">
                  {n.eventTitle ?? "—"}
                  {n.orderReference ? <span className="block font-mono text-xs text-[var(--ink-muted)]">{n.orderReference}</span> : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {data ? (
        <Pager page={data.page} pageSize={data.pageSize} total={data.total} noun="notifications" onPage={(page) => onFilters({ page })} />
      ) : null}
    </div>
  );
}
