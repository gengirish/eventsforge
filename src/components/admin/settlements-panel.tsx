"use client";

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDate, formatDateTime, formatPaise } from "@/components/format";
import { Field, FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { AdminSettlementRow, SettlementCandidate, SettlementQueue } from "@/lib/admin-console";
import type { SettlementCutDto } from "@/app/api/admin/settlements/route";
import type { SettlementSettleDto } from "@/app/api/admin/settlements/settle/route";
import { IST, LoadError, ReasonField, reasonError, useAdminResource } from "./bits";

/**
 * Paying organizers on the gateway rail: cut a batch for an event, then record the bank transfer
 * against one or more batches. **Nothing here moves money** — the transfer is a human at a bank
 * app, and these are the record of it (src/lib/settlements.ts). Both writes go to the existing
 * `/api/admin/settlements` routes, which keep every guard the ledger depends on.
 */
export function SettlementsPanel({ onOpenOrg }: { onOpenOrg: (orgId: string) => void }) {
  const queue = useAdminResource<SettlementQueue>("/api/admin/settlements");
  const data = queue.result?.ok ? queue.result.data : null;

  return (
    <div className="space-y-6">
      {queue.result && !queue.result.ok ? <LoadError result={queue.result} /> : null}
      {queue.loading ? <p className="text-sm text-[var(--ink-muted)]" role="status">Loading…</p> : null}
      {data ? (
        <>
          <Candidates data={data} onOpenOrg={onOpenOrg} onCut={queue.reload} />
          <Pending rows={data.pending} onSettled={queue.reload} />
          <Recent rows={data.recent} />
        </>
      ) : null}
    </div>
  );
}

function Candidates({ data, onOpenOrg, onCut }: { data: SettlementQueue; onOpenOrg: (id: string) => void; onCut: () => void }) {
  const [cutting, setCutting] = useState<SettlementCandidate | null>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ready to settle</CardTitle>
        <CardDescription>
          Events with paid gateway orders no batch has claimed. &ldquo;Past hold&rdquo; counts orders paid more than{" "}
          {data.holdHours}h ago — an upper bound: the cut also waits for Razorpay&apos;s fee and for refunds in flight, and its answer
          is the truth.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.candidates.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No unsettled gateway orders.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Event</TableHead>
                  <TableHead>Organization</TableHead>
                  <TableHead className="text-right">Unsettled</TableHead>
                  <TableHead className="text-right">Past hold</TableHead>
                  <TableHead>Oldest payment</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.candidates.map((c) => (
                  <TableRow key={c.eventId}>
                    <TableCell className="font-medium">{c.eventTitle}</TableCell>
                    <TableCell>
                      <button type="button" className="underline-offset-4 hover:underline" onClick={() => onOpenOrg(c.orgId)}>
                        {c.orgName}
                      </button>
                    </TableCell>
                    <TableCell className="numeric text-right">{c.unsettledOrders}</TableCell>
                    <TableCell className="numeric text-right">{c.pastHold}</TableCell>
                    <TableCell className="text-sm">{c.oldestPaidAt ? formatDate(c.oldestPaidAt, IST) : "—"}</TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="outline" disabled={c.pastHold === 0} onClick={() => setCutting(c)}>
                        Cut batch
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {cutting ? (
          <CutForm
            key={cutting.eventId}
            candidate={cutting}
            onCancel={() => setCutting(null)}
            onDone={() => {
              setCutting(null);
              onCut();
            }}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function CutForm({ candidate, onCancel, onDone }: { candidate: SettlementCandidate; onCancel: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [reasonErr, setReasonErr] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = reasonError(reason);
    setReasonErr(err);
    if (err) return;
    setPending(true);
    setError(null);
    const res = await api.post<SettlementCutDto>("/api/admin/settlements", { eventId: candidate.eventId, reason });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(`Cut ${res.data.reference}: ${formatPaise(res.data.netPaise)} net across ${res.data.orderCount} orders`);
    onDone();
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Cut a settlement batch" className="space-y-3 rounded-[var(--radius-base)] border border-[var(--line)] p-4">
      <p className="text-sm">
        Cut a batch for <strong>{candidate.eventTitle}</strong> ({candidate.orgName}). It claims every eligible order and carries
        forward refunds against earlier batches. Once cut, its net is frozen.
      </p>
      <FormError message={error} />
      <ReasonField id="cut-reason" value={reason} onChange={setReason} error={reasonErr} />
      <div className="flex gap-2">
        <SubmitButton pending={pending} pendingLabel="Cutting…">
          Cut batch
        </SubmitButton>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Pending({ rows, onSettled }: { rows: AdminSettlementRow[]; onSettled: () => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [utr, setUtr] = useState("");
  const [notes, setNotes] = useState("");
  const [reason, setReason] = useState("");
  const [errs, setErrs] = useState<{ utr?: string; reason?: string }>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // One transfer pays one organizer: once a batch is picked, other orgs' batches are disabled
  // (the server refuses a mixed list too, as MIXED_ORGS).
  const pickedOrg = rows.find((r) => r.id === picked[0])?.orgId ?? null;
  const total = rows.filter((r) => picked.includes(r.id)).reduce((sum, r) => sum + r.netPaise, 0);

  function toggle(id: string, on: boolean) {
    setPicked((cur) => (on ? [...cur, id] : cur.filter((x) => x !== id)));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next = { utr: utr.trim() ? undefined : "Enter the reference your bank gave you", reason: reasonError(reason) };
    setErrs(next);
    if (next.utr || next.reason || picked.length === 0) return;
    setPending(true);
    setError(null);
    const res = await api.post<SettlementSettleDto>("/api/admin/settlements/settle", {
      ids: picked,
      utrReference: utr,
      ...(notes.trim() ? { notes } : {}),
      reason,
    });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(
      res.data.settled.length > 0
        ? `Marked ${res.data.settled.length} batch${res.data.settled.length === 1 ? "" : "es"} paid`
        : "Those batches were already marked paid; nothing changed"
    );
    setPicked([]);
    setUtr("");
    setNotes("");
    setReason("");
    onSettled();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Cut, awaiting payment</CardTitle>
        <CardDescription>
          Make the bank transfer first, then pick the batches it covers and record its reference. One transfer may cover several
          events of the same organization.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {rows.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No batch is waiting to be paid.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <span className="sr-only">Pick</span>
                  </TableHead>
                  <TableHead>Batch</TableHead>
                  <TableHead>Organization · event</TableHead>
                  <TableHead className="text-right">Orders</TableHead>
                  <TableHead className="text-right">Net to pay</TableHead>
                  <TableHead>Cut</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const disabled = pickedOrg !== null && r.orgId !== pickedOrg;
                  return (
                    <TableRow key={r.id} data-state={picked.includes(r.id) ? "selected" : undefined}>
                      <TableCell>
                        <Checkbox
                          aria-label={`Pick ${r.reference}`}
                          checked={picked.includes(r.id)}
                          disabled={disabled}
                          onCheckedChange={(v) => toggle(r.id, v === true)}
                        />
                      </TableCell>
                      <TableCell className="font-mono text-sm">{r.reference}</TableCell>
                      <TableCell className="text-sm">
                        {r.orgName} · {r.eventTitle}
                      </TableCell>
                      <TableCell className="numeric text-right">{r.orderCount}</TableCell>
                      <TableCell className={`numeric text-right ${r.netPaise < 0 ? "text-[var(--critical)]" : ""}`}>
                        {formatPaise(r.netPaise)}
                      </TableCell>
                      <TableCell className="text-sm">{formatDate(r.createdAt, IST)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        {picked.length > 0 ? (
          <form onSubmit={onSubmit} noValidate aria-label="Record a payout" className="space-y-3 rounded-[var(--radius-base)] border border-[var(--line)] p-4">
            <p className="text-sm">
              {picked.length} batch{picked.length === 1 ? "" : "es"} · <span className="numeric font-semibold">{formatPaise(total)}</span>
              {total < 0 ? " — the organizer owes this back; record how it was recovered." : ""}
            </p>
            <FormError message={error} />
            <Field id="settle-utr" label="Bank reference (UTR / NEFT / IMPS)" error={errs.utr} required>
              <Input {...fieldA11y("settle-utr", false, errs.utr)} value={utr} onChange={(e) => setUtr(e.target.value)} maxLength={128} />
            </Field>
            <Field id="settle-notes" label="Notes (optional)">
              <Textarea id="settle-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={2000} />
            </Field>
            <ReasonField id="settle-reason" value={reason} onChange={setReason} error={errs.reason} />
            <SubmitButton pending={pending} pendingLabel="Recording…">
              Mark paid
            </SubmitButton>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Recent({ rows }: { rows: AdminSettlementRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Recently paid</CardTitle>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">Nothing paid yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Batch</TableHead>
                  <TableHead>Organization · event</TableHead>
                  <TableHead className="text-right">Net</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead>Paid</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-mono text-sm">{r.reference}</TableCell>
                    <TableCell className="text-sm">
                      {r.orgName} · {r.eventTitle}
                    </TableCell>
                    <TableCell className="numeric text-right">{formatPaise(r.netPaise)}</TableCell>
                    <TableCell className="font-mono text-sm">{r.utrReference ?? "—"}</TableCell>
                    <TableCell className="text-sm">{r.settledAt ? formatDateTime(r.settledAt, IST) : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
