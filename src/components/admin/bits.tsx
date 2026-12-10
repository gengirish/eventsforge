"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type ApiResult } from "@/components/api-client";
import { formatDateTime } from "@/components/format";
import { Field, fieldA11y } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { OperatorActionDto } from "@/lib/operator-log";
import { actorText, describeAction } from "./admin-format";

export const IST = "Asia/Kolkata";
export const MIN_REASON = 5;

/**
 * GET a console resource and keep it fresh. `reload` re-reads after a write, so what a panel
 * shows is what the server stored, never an optimistic guess.
 */
export function useAdminResource<T>(path: string | null) {
  const [state, setState] = useState<{ path: string | null; result: ApiResult<T> | null }>({ path: null, result: null });
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!path) return;
    let live = true;
    api.get<T>(path).then((result) => {
      if (live) setState({ path, result });
    });
    return () => {
      live = false;
    };
  }, [path, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  // A result for a previous path is stale the moment the path changes.
  const result = state.path === path ? state.result : null;
  return { result, loading: path !== null && result === null, reload };
}

/** The "why" every console write asks for. It lands in the change log verbatim. */
export function ReasonField({
  id,
  value,
  onChange,
  error,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
}) {
  return (
    <Field id={id} label="Reason" hint="Recorded in the change log with your name. Who asked, and why." error={error} required>
      <Textarea
        {...fieldA11y(id, true, error)}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        maxLength={500}
        placeholder="e.g. Agreed with the organizer on a call, 09/12"
      />
    </Field>
  );
}

export function reasonError(reason: string): string | undefined {
  return reason.trim().length < MIN_REASON ? `Say why (at least ${MIN_REASON} characters)` : undefined;
}

export function HistoryList({ items, empty = "No operator changes yet." }: { items: OperatorActionDto[]; empty?: string }) {
  if (items.length === 0) return <p className="text-sm text-[var(--ink-muted)]">{empty}</p>;
  return (
    <ol className="space-y-3">
      {items.map((a) => (
        <li key={a.id} className="border-l-2 border-[var(--line)] pl-3 text-sm">
          <p className="font-medium">{describeAction(a)}</p>
          <p className="text-xs text-[var(--ink-muted)]">
            {formatDateTime(a.createdAt, IST)} · {actorText(a)}
            {a.orgSlug && a.orgId === null ? ` · ${a.orgSlug} (deleted)` : ""}
          </p>
          {a.reason ? <p className="mt-0.5 text-xs italic text-[var(--ink-muted)]">“{a.reason}”</p> : null}
        </li>
      ))}
    </ol>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  onPage,
  noun,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  noun: string;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-[var(--ink-muted)]">
      <p>
        Showing {from}–{to} of {total.toLocaleString("en-IN")} {noun}
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}

/** A failed console read. 401/403 get their own words, because the fix is different. */
export function LoadError({ result }: { result: Extract<ApiResult<unknown>, { ok: false }> }) {
  const text =
    result.status === 401
      ? "Your session ended. Sign in again."
      : result.status === 403
        ? "This account is not on the operator allowlist."
        : result.error;
  return (
    <p role="alert" className="rounded-[var(--radius-base)] border border-[var(--critical)] px-3 py-2 text-sm">
      {text}
    </p>
  );
}
