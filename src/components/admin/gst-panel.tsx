"use client";

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime } from "@/components/format";
import { Field, FormError, SelectInput, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { GstDto } from "@/app/api/admin/gst/route";
import { gstPercentText } from "@/lib/gst-rules";
import { MAX_GST_BPS } from "@/lib/validations";
import { bpsToPercentInput, percentInputToBps } from "./admin-format";
import { IST, LoadError, ReasonField, reasonError, useAdminResource } from "./bits";

/**
 * GST in /admin (`GET/POST /api/admin/gst`): the platform rates, on the Fees tab, and one org's
 * overrides, in its panel. Two rates, always named apart, because they belong to different
 * people — GST on tickets is the organizer's tax, GST on the platform fee is IntelliForge's.
 */

const parseGst = (input: string) => percentInputToBps(input, MAX_GST_BPS, "GST");

/** The Fees tab card: platform GST rates, plus every org that overrides one of them. */
export function GstPlatformCard({ onOpenOrg, onSaved }: { onOpenOrg: (orgId: string) => void; onSaved: () => void }) {
  const gst = useAdminResource<GstDto>("/api/admin/gst");
  const d = gst.result?.ok ? gst.result.data : null;

  return (
    <div className="space-y-6">
      {gst.result && !gst.result.ok ? <LoadError result={gst.result} /> : null}
      {d ? (
        <PlatformGstForm
          key={`${d.platform.ticketGstBps}-${d.platform.feeGstBps}`}
          dto={d}
          onSaved={() => {
            gst.reload();
            onSaved();
          }}
        />
      ) : null}
      {d && (d.overrides ?? []).length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Organizations with their own GST</CardTitle>
            <CardDescription>A dash follows the platform rate, including any later change to it.</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Organization</TableHead>
                  <TableHead>On tickets</TableHead>
                  <TableHead>On fee</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(d.overrides ?? []).map((o) => (
                  <TableRow key={o.orgId}>
                    <TableCell>
                      <button type="button" className="font-medium underline-offset-4 hover:underline" onClick={() => onOpenOrg(o.orgId)}>
                        {o.name}
                      </button>
                      <span className="block text-xs text-[var(--ink-muted)]">{o.slug}</span>
                    </TableCell>
                    <TableCell className="numeric">{o.ticketGstBps === null ? "—" : gstPercentText(o.ticketGstBps)}</TableCell>
                    <TableCell className="numeric">{o.feeGstBps === null ? "—" : gstPercentText(o.feeGstBps)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function PlatformGstForm({ dto, onSaved }: { dto: GstDto; onSaved: () => void }) {
  const [ticket, setTicket] = useState(bpsToPercentInput(dto.platform.ticketGstBps));
  const [fee, setFee] = useState(bpsToPercentInput(dto.platform.feeGstBps));
  const [reason, setReason] = useState("");
  const [errs, setErrs] = useState<{ ticket?: string; fee?: string; reason?: string }>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const t = parseGst(ticket);
  const f = parseGst(fee);
  const dirty = !t.ok || !f.ok || t.bps !== dto.platform.ticketGstBps || f.bps !== dto.platform.feeGstBps;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next = { ticket: t.ok ? undefined : t.error, fee: f.ok ? undefined : f.error, reason: reasonError(reason) };
    setErrs(next);
    if (next.ticket || next.fee || next.reason || !t.ok || !f.ok || !dirty) return;
    setPending(true);
    setError(null);
    const res = await api.post<GstDto>("/api/admin/gst", { scope: "PLATFORM", ticketGstBps: t.bps, feeGstBps: f.bps, reason });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(
      `GST is now ${gstPercentText(res.data.platform.ticketGstBps)} on tickets, ${gstPercentText(res.data.platform.feeGstBps)} on the platform fee`
    );
    onSaved();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>GST</CardTitle>
        <CardDescription>
          Added on top of the price and shown to buyers line by line before they pay. GST on tickets applies to every
          order on every payment method; GST on the platform fee applies wherever a fee is charged, and is paid by whoever
          bears the fee. {dto.platform.updatedAt ? `Settings last changed ${formatDateTime(dto.platform.updatedAt, IST)}. ` : ""}
          A change prices new orders only — change it between sales, not during one.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate aria-label="Platform GST" className="space-y-3">
          <FormError message={error} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="gst-ticket" label="GST % on tickets" error={errs.ticket}>
              <Input {...fieldA11y("gst-ticket", false, errs.ticket)} inputMode="decimal" value={ticket} onChange={(e) => setTicket(e.target.value)} />
            </Field>
            <Field id="gst-fee" label="GST % on the platform fee" error={errs.fee}>
              <Input {...fieldA11y("gst-fee", false, errs.fee)} inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
            </Field>
          </div>
          {dirty ? (
            <>
              <ReasonField id="gst-reason" value={reason} onChange={setReason} error={errs.reason} />
              <SubmitButton pending={pending}>Change platform GST</SubmitButton>
            </>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

/** One org's GST overrides, in its panel. Each rate is independent: platform, or a custom value. */
export function OrgGstForm({ orgId, orgSlug, onSaved }: { orgId: string; orgSlug: string; onSaved: () => void }) {
  const gst = useAdminResource<GstDto>(`/api/admin/gst?orgId=${encodeURIComponent(orgId)}`);
  if (gst.result && !gst.result.ok) return <LoadError result={gst.result} />;
  const d = gst.result?.ok ? gst.result.data : null;
  if (!d?.org) return null;
  return (
    <OrgGstFields
      key={`${d.org.override.ticketGstBps}-${d.org.override.feeGstBps}`}
      d={d as GstDto & { org: NonNullable<GstDto["org"]> }}
      orgSlug={orgSlug}
      onSaved={() => {
        gst.reload();
        onSaved();
      }}
    />
  );
}

function OrgGstFields({ d, orgSlug, onSaved }: { d: GstDto & { org: NonNullable<GstDto["org"]> }; orgSlug: string; onSaved: () => void }) {
  const o = d.org.override;
  const [ticketCustom, setTicketCustom] = useState(o.ticketGstBps !== null);
  const [feeCustom, setFeeCustom] = useState(o.feeGstBps !== null);
  const [ticket, setTicket] = useState(bpsToPercentInput(o.ticketGstBps ?? d.platform.ticketGstBps));
  const [fee, setFee] = useState(bpsToPercentInput(o.feeGstBps ?? d.platform.feeGstBps));
  const [reason, setReason] = useState("");
  const [errs, setErrs] = useState<{ ticket?: string; fee?: string; reason?: string }>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const t = parseGst(ticket);
  const f = parseGst(fee);
  // What each column would become: null inherits.
  const nextTicket = ticketCustom ? (t.ok ? t.bps : undefined) : null;
  const nextFee = feeCustom ? (f.ok ? f.bps : undefined) : null;
  const dirty = nextTicket !== o.ticketGstBps || nextFee !== o.feeGstBps;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next = {
      ticket: ticketCustom && !t.ok ? t.error : undefined,
      fee: feeCustom && !f.ok ? f.error : undefined,
      reason: reasonError(reason),
    };
    setErrs(next);
    if (next.ticket || next.fee || next.reason || !dirty) return;
    setPending(true);
    setError(null);
    const res = await api.post<GstDto>("/api/admin/gst", {
      scope: "ORG",
      orgId: d.org.orgId,
      ticketGstBps: nextTicket,
      feeGstBps: nextFee,
      reason,
    });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(`GST saved for ${orgSlug}`);
    onSaved();
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby="gst-form" className="space-y-3">
      <div>
        <h3 id="gst-form" className="text-sm font-semibold">GST</h3>
        <p className="text-xs text-[var(--ink-muted)]">
          Now: {gstPercentText(d.org.ticketGstBps)} on tickets, {gstPercentText(d.org.feeGstBps)} on the platform fee. Set
          tickets to 0 for an organizer who is not GST-registered. A change prices new orders only.
        </p>
      </div>
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Field id="gst-ticket-mode" label="GST on tickets">
            <SelectInput id="gst-ticket-mode" value={ticketCustom ? "custom" : "platform"} onChange={(e) => setTicketCustom(e.target.value === "custom")}>
              <option value="platform">Platform rate ({gstPercentText(d.platform.ticketGstBps)})</option>
              <option value="custom">Custom for this organization</option>
            </SelectInput>
          </Field>
          {ticketCustom ? (
            <Field id="gst-ticket-org" label="GST % on tickets" error={errs.ticket}>
              <Input {...fieldA11y("gst-ticket-org", false, errs.ticket)} inputMode="decimal" value={ticket} onChange={(e) => setTicket(e.target.value)} />
            </Field>
          ) : null}
        </div>
        <div className="space-y-2">
          <Field id="gst-fee-mode" label="GST on platform fee">
            <SelectInput id="gst-fee-mode" value={feeCustom ? "custom" : "platform"} onChange={(e) => setFeeCustom(e.target.value === "custom")}>
              <option value="platform">Platform rate ({gstPercentText(d.platform.feeGstBps)})</option>
              <option value="custom">Custom for this organization</option>
            </SelectInput>
          </Field>
          {feeCustom ? (
            <Field id="gst-fee-org" label="GST % on the platform fee" error={errs.fee}>
              <Input {...fieldA11y("gst-fee-org", false, errs.fee)} inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
            </Field>
          ) : null}
        </div>
      </div>
      {dirty ? (
        <>
          <ReasonField id="gst-org-reason" value={reason} onChange={setReason} error={errs.reason} />
          <SubmitButton pending={pending}>Save GST</SubmitButton>
        </>
      ) : null}
    </form>
  );
}
