"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectInput } from "@/components/dashboard/form-parts";
import { formatDate } from "@/components/format";
import type { AdminOrgList } from "@/lib/admin-console";
import { PLAN_LABELS } from "@/lib/plan-limits";
import { LIMIT_LABELS, feeText } from "./admin-format";
import { IST, LoadError, Pager, useAdminResource } from "./bits";

export type OrgFilters = { q: string; plan: string; custom: string; page: number };

/**
 * Every organization, filtered and paged by the server (`GET /api/admin/orgs`). The KPI tiles
 * are filters: pressing one narrows the table to what it counts, pressing it again clears it.
 */
export function OrgBrowser({
  filters,
  onFilters,
  selected,
  onSelect,
  reloadToken,
}: {
  filters: OrgFilters;
  onFilters: (f: Partial<OrgFilters>) => void;
  selected: string | null;
  onSelect: (orgId: string) => void;
  reloadToken: number;
}) {
  // The search box is local and debounced; the URL (and the request) follow it 300ms later.
  const [q, setQ] = useState(filters.q);
  useEffect(() => {
    if (q === filters.q) return;
    const t = setTimeout(() => onFilters({ q, page: 1 }), 300);
    return () => clearTimeout(t);
  }, [q, filters.q, onFilters]);

  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.plan) params.set("plan", filters.plan);
  if (filters.custom) params.set("custom", filters.custom);
  params.set("page", String(filters.page));
  params.set("r", String(reloadToken));
  const { result, loading } = useAdminResource<AdminOrgList>(`/api/admin/orgs?${params}`);
  const data = result?.ok ? result.data : null;

  const tile = (label: string, value: number | undefined, active: boolean, apply: Partial<OrgFilters>) => (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => onFilters(active ? { plan: "", custom: "", page: 1 } : { plan: "", custom: "", page: 1, ...apply })}
      className={`rounded-[var(--radius-base)] border px-4 py-3 text-left transition-colors ${
        active ? "border-[var(--violet-text)] bg-[var(--surface-raised)]" : "border-[var(--line)] hover:border-[var(--line-strong)]"
      }`}
    >
      <span className="block text-xs text-[var(--ink-muted)]">{label}</span>
      <span className="numeric text-xl font-semibold">{value ?? "–"}</span>
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2 lg:grid-cols-6">
        {tile("All organizations", data?.totals.orgs, !filters.plan && !filters.custom, {})}
        {tile("Free", data?.totals.byPlan.FREE, filters.plan === "FREE", { plan: "FREE" })}
        {tile("Partner", data?.totals.byPlan.PARTNER, filters.plan === "PARTNER", { plan: "PARTNER" })}
        {tile("Pro", data?.totals.byPlan.PRO, filters.plan === "PRO", { plan: "PRO" })}
        {tile("Custom limits", data?.totals.customLimits, filters.custom === "limits", { custom: "limits" })}
        {tile("Custom fee", data?.totals.feeOverrides, filters.custom === "fee", { custom: "fee" })}
      </div>

      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="Search organizations"
          placeholder="Search name, slug or owner email"
          className="max-w-sm"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <SelectInput
          aria-label="Plan"
          className="w-auto"
          value={filters.plan}
          onChange={(e) => onFilters({ plan: e.target.value, page: 1 })}
        >
          <option value="">Any plan</option>
          <option value="FREE">Free</option>
          <option value="PARTNER">Partner</option>
          <option value="PRO">Pro</option>
        </SelectInput>
        <SelectInput
          aria-label="Overrides"
          className="w-auto"
          value={filters.custom}
          onChange={(e) => onFilters({ custom: e.target.value, page: 1 })}
        >
          <option value="">With or without overrides</option>
          <option value="any">Any override</option>
          <option value="limits">Custom limits</option>
          <option value="fee">Custom fee</option>
        </SelectInput>
      </div>

      {result && !result.ok ? <LoadError result={result} /> : null}

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line)]">
        <Table aria-busy={loading}>
          <TableHeader>
            <TableRow>
              <TableHead>Organization</TableHead>
              <TableHead>Plan</TableHead>
              <TableHead className="text-right">Live</TableHead>
              <TableHead>Overrides</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>Created</TableHead>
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
                  No organization matches these filters.
                </TableCell>
              </TableRow>
            ) : null}
            {data?.items.map((o) => (
              <TableRow
                key={o.id}
                data-state={selected === o.id ? "selected" : undefined}
                className="cursor-pointer"
                onClick={() => onSelect(o.id)}
              >
                <TableCell>
                  {/* The row is clickable for the mouse; this button is the keyboard and screen-reader way in. */}
                  <button type="button" className="text-left font-medium underline-offset-4 hover:underline" onClick={() => onSelect(o.id)}>
                    {o.name}
                  </button>
                  <span className="block text-xs text-[var(--ink-muted)]">{o.slug}</span>
                </TableCell>
                <TableCell>{PLAN_LABELS[o.plan]}</TableCell>
                <TableCell className="numeric text-right">{o.liveEvents}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {o.overriddenLimits.map((k) => (
                      <Badge key={k} variant="warning" title={LIMIT_LABELS[k]}>
                        {LIMIT_LABELS[k]}
                      </Badge>
                    ))}
                    {o.feeOverride ? (
                      <Badge variant="warning" title="Custom platform fee">
                        Fee {feeText(o.feeOverride)}
                      </Badge>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-sm">{o.ownerEmail ?? "—"}</TableCell>
                <TableCell className="text-sm">{formatDate(o.createdAt, IST)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {data ? (
        <Pager page={data.page} pageSize={data.pageSize} total={data.total} noun="organizations" onPage={(page) => onFilters({ page })} />
      ) : null}
    </div>
  );
}
