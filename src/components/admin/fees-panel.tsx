"use client";

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime, paiseToRupeeInput, rupeesToPaise } from "@/components/format";
import { Field, FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { FeesDto } from "@/app/api/admin/fees/route";
import type { OperatorActionPage } from "@/lib/operator-log";
import { bpsToPercentInput, feeText, percentInputToBps } from "./admin-format";
import { HistoryList, IST, LoadError, ReasonField, reasonError, useAdminResource } from "./bits";
import { GstPlatformCard } from "./gst-panel";

/**
 * The platform take rate on gateway orders, and every org that overrides it
 * (`GET/POST /api/admin/fees`). Opening an override jumps to that org's panel, where it is edited
 * beside the org's plan and limits rather than in a second form here.
 */
export function FeesPanel({ onOpenOrg }: { onOpenOrg: (orgId: string) => void }) {
  const fees = useAdminResource<FeesDto>("/api/admin/fees");
  const history = useAdminResource<OperatorActionPage>("/api/admin/actions?kind=PLATFORM_FEE_SET&kind=ORG_FEE_SET&kind=PLATFORM_GST_SET&kind=ORG_GST_SET&take=30");

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <div className="space-y-6">
        {fees.result && !fees.result.ok ? <LoadError result={fees.result} /> : null}
        {fees.result?.ok ? (
          <PlatformRateForm
            key={`${fees.result.data.platform.bps}-${fees.result.data.platform.flatPaise}`}
            dto={fees.result.data}
            onSaved={() => {
              fees.reload();
              history.reload();
            }}
          />
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>Organizations on their own rate</CardTitle>
            <CardDescription>Each of these ignores the platform rate, including any later change to it.</CardDescription>
          </CardHeader>
          <CardContent>
            {fees.result?.ok && (fees.result.data.overrides ?? []).length === 0 ? (
              <p className="text-sm text-[var(--ink-muted)]">Every organization follows the platform rate.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Organization</TableHead>
                    <TableHead>Their rate</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {fees.result?.ok
                    ? (fees.result.data.overrides ?? []).map((o) => (
                        <TableRow key={o.orgId}>
                          <TableCell>
                            <button type="button" className="font-medium underline-offset-4 hover:underline" onClick={() => onOpenOrg(o.orgId)}>
                              {o.name}
                            </button>
                            <span className="block text-xs text-[var(--ink-muted)]">{o.slug}</span>
                          </TableCell>
                          <TableCell className="numeric">{feeText(o)}</TableCell>
                        </TableRow>
                      ))
                    : null}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <GstPlatformCard onOpenOrg={onOpenOrg} onSaved={history.reload} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Fee and GST changes</CardTitle>
        </CardHeader>
        <CardContent>
          {history.result && !history.result.ok ? <LoadError result={history.result} /> : null}
          {history.result?.ok ? <HistoryList items={history.result.data.items} empty="No fee or GST changes recorded yet." /> : null}
        </CardContent>
      </Card>
    </div>
  );
}

function PlatformRateForm({ dto, onSaved }: { dto: FeesDto; onSaved: () => void }) {
  const [pct, setPct] = useState(bpsToPercentInput(dto.platform.bps));
  const [flat, setFlat] = useState(paiseToRupeeInput(dto.platform.flatPaise));
  const [reason, setReason] = useState("");
  const [errs, setErrs] = useState<{ pct?: string; flat?: string; reason?: string }>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const p = percentInputToBps(pct);
  const f = rupeesToPaise(flat);
  const dirty = !p.ok || !f.ok || p.bps !== dto.platform.bps || f.paise !== dto.platform.flatPaise;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next = {
      pct: p.ok ? undefined : p.error,
      flat: f.ok ? (f.paise > 10_000 ? "At most ₹100 per ticket" : undefined) : f.error,
      reason: reasonError(reason),
    };
    setErrs(next);
    if (next.pct || next.flat || next.reason || !p.ok || !f.ok || !dirty) return;
    setPending(true);
    setError(null);
    const res = await api.post<FeesDto>("/api/admin/fees", { scope: "PLATFORM", bps: p.bps, flatPaise: f.paise, reason });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(`Platform rate is now ${feeText(res.data.platform)}`);
    onSaved();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Platform rate</CardTitle>
        <CardDescription>
          {feeText(dto.platform)} on IntelliForge Razorpay orders, for every organization without its own rate.
          {dto.platform.updatedAt ? ` Last changed ${formatDateTime(dto.platform.updatedAt, IST)}.` : ""} A change prices
          new orders only — change it between sales, not during one.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate aria-label="Platform rate" className="space-y-3">
          <FormError message={error} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="platform-pct" label="Percent of each paid order" error={errs.pct}>
              <Input {...fieldA11y("platform-pct", false, errs.pct)} inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} />
            </Field>
            <Field id="platform-flat" label="Flat ₹ per paid ticket" error={errs.flat}>
              <Input {...fieldA11y("platform-flat", false, errs.flat)} inputMode="decimal" value={flat} onChange={(e) => setFlat(e.target.value)} />
            </Field>
          </div>
          {dirty ? (
            <>
              <ReasonField id="platform-reason" value={reason} onChange={setReason} error={errs.reason} />
              <SubmitButton pending={pending}>Change the platform rate</SubmitButton>
            </>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}
