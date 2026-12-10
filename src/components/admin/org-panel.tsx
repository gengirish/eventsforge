"use client";

import { useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { OrgPlan } from "@prisma/client";
import { api } from "@/components/api-client";
import { formatDate, paiseToRupeeInput, rupeesToPaise } from "@/components/format";
import { Field, FormError, SelectInput, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { AdminOrgDetail } from "@/lib/admin-console";
import {
  MAX_LIVE_EVENTS_OVERRIDE,
  MAX_SEATS_PER_EVENT_OVERRIDE,
  PLAN_LABELS,
  PLAN_LIMIT_KEYS,
  type PlanLimitKey,
} from "@/lib/plan-limits";
import {
  LIMIT_LABELS,
  bpsToPercentInput,
  draftFromOverrides,
  feeText,
  limitValueText,
  patchFromDraft,
  percentInputToBps,
  type LimitDraft,
  type LimitsDraft,
} from "./admin-format";
import { HistoryList, IST, LoadError, ReasonField, reasonError, useAdminResource } from "./bits";
import { OrgGstForm } from "./gst-panel";

/**
 * One organization: what it is on, what it uses, and the four things an operator changes —
 * plan, limit overrides, fee, WhatsApp block. Every save goes to the existing admin route for that thing and
 * then re-reads the org, so the panel shows what the server stored and enforces.
 *
 * Each form keeps its own reason. A shared one would let a reason typed for a fee change be
 * spent on a plan change — the mistake the markdown-to-pdf console made and then undid.
 *
 * Mount with `key={orgId}`: a different org is a different set of forms.
 */
export function OrgPanel({ orgId, onClose, onChanged }: { orgId: string; onClose: () => void; onChanged: () => void }) {
  const { result, loading, reload } = useAdminResource<AdminOrgDetail>(`/api/admin/orgs/${orgId}`);

  const saved = () => {
    reload();
    onChanged();
  };

  return (
    <Card className="h-full overflow-y-auto" aria-label="Organization">
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="truncate">{result?.ok ? result.data.org.name : "Organization"}</CardTitle>
          {result?.ok ? (
            <CardDescription>
              <a href={`/o/${result.data.org.slug}`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                /o/{result.data.org.slug}
              </a>
              {result.data.org.owner ? ` · ${result.data.org.owner.email}` : " · no owner"}
            </CardDescription>
          ) : null}
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close organization panel">
          <X aria-hidden="true" className="size-4" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-8">
        {loading ? <p className="text-sm text-[var(--ink-muted)]" role="status">Loading…</p> : null}
        {result && !result.ok ? <LoadError result={result} /> : null}
        {result?.ok ? (
          <>
            <Summary d={result.data} />
            <PlanForm key={`plan-${result.data.org.plan}`} d={result.data} onSaved={saved} />
            <LimitsForm key={`limits-${result.data.limits.overridesUpdatedAt}`} d={result.data} onSaved={saved} />
            <FeeForm key={`fee-${JSON.stringify(result.data.fee.override)}`} d={result.data} onSaved={saved} />
            <OrgGstForm orgId={result.data.org.id} orgSlug={result.data.org.slug} onSaved={saved} />
            <WhatsAppForm key={`whatsapp-${result.data.whatsapp.orgBlocked}`} d={result.data} onSaved={saved} />
            <section aria-labelledby="org-history" className="space-y-3">
              <h3 id="org-history" className="text-sm font-semibold">Change log</h3>
              <HistoryList items={result.data.history} />
            </section>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Summary({ d }: { d: AdminOrgDetail }) {
  const { effective } = d.limits;
  const cap = (n: number | null) => (n === null ? "unlimited" : n.toLocaleString("en-IN"));
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      <dt className="text-[var(--ink-muted)]">Plan</dt>
      <dd className="flex flex-wrap items-center gap-2">
        {PLAN_LABELS[d.org.plan]}
        {effective.overridden.length > 0 ? <Badge variant="warning">Custom limits</Badge> : null}
        {d.fee.override ? <Badge variant="warning">Custom fee</Badge> : null}
        {d.whatsapp.orgBlocked ? <Badge variant="warning">WhatsApp blocked</Badge> : null}
      </dd>
      <dt className="text-[var(--ink-muted)]">Live events</dt>
      <dd className="tabular-nums">
        {d.usage.liveEvents} of {cap(effective.maxLiveEvents)}
        <span className="text-[var(--ink-muted)]"> · {d.usage.endedPublishedEvents} ended</span>
      </dd>
      <dt className="text-[var(--ink-muted)]">Largest live event</dt>
      <dd className="tabular-nums">
        {d.usage.largestLiveEventSeats.toLocaleString("en-IN")} seats of {cap(effective.maxSeatsPerEvent)}
      </dd>
      <dt className="text-[var(--ink-muted)]">Events / paid orders</dt>
      <dd className="tabular-nums">
        {d.org.eventCount} / {d.org.paidOrderCount}
      </dd>
      <dt className="text-[var(--ink-muted)]">Created</dt>
      <dd>{formatDate(d.org.createdAt, IST)}</dd>
      {d.usage.grandfatheredEvents.length > 0 ? (
        <>
          <dt className="text-[var(--ink-muted)]">Over the seat cap</dt>
          <dd>
            {d.usage.grandfatheredEvents.map((e) => `${e.title} (${e.seats.toLocaleString("en-IN")})`).join(", ")}
            <span className="block text-xs text-[var(--ink-muted)]">Still selling: limits apply at the next change, never at checkout.</span>
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function useSave(onSaved: () => void) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(path: string, body: unknown, success: (data: unknown) => string) {
    setPending(true);
    setError(null);
    const res = await api.post<unknown>(path, body);
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return false;
    }
    toast.success(success(res.data));
    onSaved();
    return true;
  }
  return { pending, error, setError, run };
}

function PlanForm({ d, onSaved }: { d: AdminOrgDetail; onSaved: () => void }) {
  const [plan, setPlan] = useState<OrgPlan>(d.org.plan);
  const [reason, setReason] = useState("");
  const [reasonErr, setReasonErr] = useState<string>();
  const save = useSave(onSaved);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = reasonError(reason);
    setReasonErr(err);
    if (err || plan === d.org.plan) return;
    await save.run("/api/admin/orgs/plan", { orgId: d.org.id, plan, reason }, () => `${d.org.slug} is now on ${PLAN_LABELS[plan]}`);
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby="plan-form" className="space-y-3">
      <h3 id="plan-form" className="text-sm font-semibold">Plan</h3>
      <FormError message={save.error} />
      <Field
        id="org-plan"
        label="Plan"
        hint={
          d.limits.effective.overridden.length > 0
            ? "Limit overrides stay in place across a plan change; they sit on top of whichever plan this is."
            : "A downgrade unpublishes nothing; it refuses the organizer's next change that would exceed the plan."
        }
      >
        <SelectInput {...fieldA11y("org-plan", true)} value={plan} onChange={(e) => setPlan(e.target.value as OrgPlan)}>
          {(["FREE", "PARTNER", "PRO"] as const).map((p) => (
            <option key={p} value={p}>
              {PLAN_LABELS[p]}
            </option>
          ))}
        </SelectInput>
      </Field>
      {plan !== d.org.plan ? (
        <>
          <ReasonField id="plan-reason" value={reason} onChange={setReason} error={reasonErr} />
          <SubmitButton pending={save.pending}>
            Move to {PLAN_LABELS[plan]}
          </SubmitButton>
        </>
      ) : null}
    </form>
  );
}

const MAX = { maxLiveEvents: MAX_LIVE_EVENTS_OVERRIDE, maxSeatsPerEvent: MAX_SEATS_PER_EVENT_OVERRIDE };

function draftSelectValue(d: LimitDraft): string {
  if (d.mode === "bool") return d.value ? "true" : "false";
  return d.mode;
}

function LimitsForm({ d, onSaved }: { d: AdminOrgDetail; onSaved: () => void }) {
  const { overrides, planLimits, effective } = d.limits;
  const [draft, setDraft] = useState<LimitsDraft>(() => draftFromOverrides(overrides));
  const [reason, setReason] = useState("");
  const [reasonErr, setReasonErr] = useState<string>();
  const [fieldErr, setFieldErr] = useState<{ key: PlanLimitKey; error: string } | null>(null);
  const save = useSave(onSaved);

  const parsed = patchFromDraft(draft, overrides, MAX);
  const dirty = parsed.ok ? Object.keys(parsed.patch).length > 0 : true;
  const hasOverrides = Object.keys(overrides).length > 0;

  function setRow(key: PlanLimitKey, selected: string) {
    setFieldErr(null);
    setDraft((cur) => {
      const next = { ...cur };
      if (selected === "plan") next[key] = { mode: "plan" };
      else if (selected === "unlimited") next[key] = { mode: "unlimited" };
      else if (selected === "true" || selected === "false") next[key] = { mode: "bool", value: selected === "true" };
      else {
        const base = effective[key];
        next[key] = { mode: "number", value: typeof base === "number" ? String(base) : "" };
      }
      return next;
    });
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = reasonError(reason);
    setReasonErr(err);
    const p = patchFromDraft(draft, overrides, MAX);
    if (!p.ok) {
      setFieldErr({ key: p.field, error: p.error });
      return;
    }
    if (err || Object.keys(p.patch).length === 0) return;
    await save.run("/api/admin/orgs/limits", { orgId: d.org.id, limits: p.patch, reason }, () => `Limits saved for ${d.org.slug}`);
  }

  async function clearAll() {
    const err = reasonError(reason);
    setReasonErr(err);
    if (err) return;
    await save.run("/api/admin/orgs/limits", { orgId: d.org.id, inherit: true, reason }, () => `${d.org.slug} follows the ${PLAN_LABELS[d.org.plan]} plan again`);
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby="limits-form" className="space-y-3">
      <div>
        <h3 id="limits-form" className="text-sm font-semibold">Limits</h3>
        <p className="text-xs text-[var(--ink-muted)]">
          An override wins over the plan in both directions and survives a plan change. It applies at the organizer&apos;s next
          change, never at checkout.
        </p>
      </div>
      <FormError message={save.error} />
      <div className="space-y-3">
        {PLAN_LIMIT_KEYS.map((key) => {
          const row = draft[key];
          const numeric = key === "maxLiveEvents" || key === "maxSeatsPerEvent";
          const id = `limit-${key}`;
          const err = fieldErr?.key === key ? fieldErr.error : undefined;
          return (
            <Field
              key={key}
              id={id}
              label={LIMIT_LABELS[key]}
              hint={`${PLAN_LABELS[d.org.plan]} plan: ${limitValueText(key, planLimits[key])}`}
              error={err}
            >
              <div className="flex flex-wrap gap-2">
                <SelectInput
                  {...fieldA11y(id, true, err)}
                  className="w-auto min-w-44"
                  value={draftSelectValue(row)}
                  onChange={(e) => setRow(key, e.target.value)}
                >
                  <option value="plan">Plan default</option>
                  {numeric ? (
                    <>
                      <option value="number">Custom number</option>
                      <option value="unlimited">Unlimited</option>
                    </>
                  ) : (
                    <>
                      <option value="true">Allowed</option>
                      <option value="false">Not allowed</option>
                    </>
                  )}
                </SelectInput>
                {row.mode === "number" ? (
                  <Input
                    aria-label={`${LIMIT_LABELS[key]} value`}
                    inputMode="numeric"
                    className="w-36"
                    value={row.value}
                    onChange={(e) => {
                      setFieldErr(null);
                      setDraft((cur) => ({ ...cur, [key]: { mode: "number", value: e.target.value } }));
                    }}
                  />
                ) : null}
              </div>
            </Field>
          );
        })}
      </div>
      {dirty || hasOverrides ? <ReasonField id="limits-reason" value={reason} onChange={setReason} error={reasonErr} /> : null}
      <div className="flex flex-wrap gap-2">
        {dirty ? <SubmitButton pending={save.pending}>Save limits</SubmitButton> : null}
        {hasOverrides ? (
          <Button type="button" variant="outline" disabled={save.pending} onClick={clearAll}>
            Clear all overrides
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function FeeForm({ d, onSaved }: { d: AdminOrgDetail; onSaved: () => void }) {
  const [custom, setCustom] = useState(d.fee.override !== null);
  const [pct, setPct] = useState(bpsToPercentInput(d.fee.override?.bps ?? d.fee.platform.bps));
  const [flat, setFlat] = useState(paiseToRupeeInput(d.fee.override?.flatPaise ?? d.fee.platform.flatPaise));
  const [reason, setReason] = useState("");
  const [errs, setErrs] = useState<{ pct?: string; flat?: string; reason?: string }>({});
  const save = useSave(onSaved);

  const parsedPct = percentInputToBps(pct);
  const parsedFlat = rupeesToPaise(flat);
  const dirty = custom
    ? d.fee.override === null ||
      !parsedPct.ok ||
      !parsedFlat.ok ||
      parsedPct.bps !== d.fee.override.bps ||
      parsedFlat.paise !== d.fee.override.flatPaise
    : d.fee.override !== null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next = {
      reason: reasonError(reason),
      pct: custom && !parsedPct.ok ? parsedPct.error : undefined,
      flat: custom && !parsedFlat.ok ? parsedFlat.error : undefined,
    };
    if (custom && parsedFlat.ok && parsedFlat.paise > 10_000) next.flat = "At most ₹100 per ticket";
    setErrs(next);
    if (next.reason || next.pct || next.flat || !dirty) return;
    const body = custom
      ? { scope: "ORG", orgId: d.org.id, bps: parsedPct.ok ? parsedPct.bps : 0, flatPaise: parsedFlat.ok ? parsedFlat.paise : 0, reason }
      : { scope: "ORG", orgId: d.org.id, inherit: true, reason };
    await save.run("/api/admin/fees", body, () => (custom ? `Fee saved for ${d.org.slug}` : `${d.org.slug} follows the platform rate again`));
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby="fee-form" className="space-y-3">
      <div>
        <h3 id="fee-form" className="text-sm font-semibold">Platform fee</h3>
        <p className="text-xs text-[var(--ink-muted)]">
          Charged on IntelliForge Razorpay (gateway) orders only. Now: {feeText(d.fee)}. A change prices new orders only.
        </p>
      </div>
      <FormError message={save.error} />
      <Field id="fee-mode" label="Rate">
        <SelectInput id="fee-mode" value={custom ? "custom" : "platform"} onChange={(e) => setCustom(e.target.value === "custom")}>
          <option value="platform">Platform rate ({feeText(d.fee.platform)})</option>
          <option value="custom">Custom rate for this organization</option>
        </SelectInput>
      </Field>
      {custom ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="fee-pct" label="Percent of each paid order" error={errs.pct}>
            <Input {...fieldA11y("fee-pct", false, errs.pct)} inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} />
          </Field>
          <Field id="fee-flat" label="Flat ₹ per paid ticket" error={errs.flat}>
            <Input {...fieldA11y("fee-flat", false, errs.flat)} inputMode="decimal" value={flat} onChange={(e) => setFlat(e.target.value)} />
          </Field>
        </div>
      ) : null}
      {dirty ? (
        <>
          <ReasonField id="fee-reason" value={reason} onChange={setReason} error={errs.reason} />
          <SubmitButton pending={save.pending}>{custom ? "Save fee" : "Use the platform rate"}</SubmitButton>
        </>
      ) : null}
    </form>
  );
}

/** What the organization's WhatsApp verdict is, in one line, naming the gate that decides it. */
function whatsappVerdict(w: AdminOrgDetail["whatsapp"]): string {
  switch (w.offBy) {
    case null:
      return "Sending — the owner switched it on.";
    case "DEPLOYMENT":
      return "Not sending — WHATSAPP_NOTIFICATIONS_ENABLED is off for this deployment.";
    case "PLATFORM":
      return "Not sending — WhatsApp is paused for every organization (WhatsApp tab).";
    case "BLOCKED":
      return `Not sending — blocked here. The owner has it ${w.orgEnabled ? "on" : "off"}; lifting the block returns to that.`;
    case "ORGANIZER":
      return "Not sending — the owner has not switched it on in Settings.";
  }
}

/**
 * The operator's block on this org's WhatsApp (`POST /api/admin/whatsapp {scope:"ORG"}`). There is
 * no "turn on" here: the organization's own switch is the owner's, in their Settings.
 */
function WhatsAppForm({ d, onSaved }: { d: AdminOrgDetail; onSaved: () => void }) {
  const [blocked, setBlocked] = useState(d.whatsapp.orgBlocked);
  const [reason, setReason] = useState("");
  const [reasonErr, setReasonErr] = useState<string | undefined>();
  const save = useSave(onSaved);
  const dirty = blocked !== d.whatsapp.orgBlocked;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = reasonError(reason);
    setReasonErr(err);
    if (err || !dirty) return;
    await save.run("/api/admin/whatsapp", { scope: "ORG", orgId: d.org.id, blocked, reason }, () =>
      blocked ? `WhatsApp blocked for ${d.org.slug}` : `WhatsApp block lifted for ${d.org.slug}`
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby="whatsapp-form" className="space-y-3">
      <div>
        <h3 id="whatsapp-form" className="text-sm font-semibold">WhatsApp</h3>
        <p className="text-xs text-[var(--ink-muted)]">{whatsappVerdict(d.whatsapp)}</p>
      </div>
      <FormError message={save.error} />
      <Field id="whatsapp-block" label="Operator block">
        <SelectInput id="whatsapp-block" value={blocked ? "blocked" : "open"} onChange={(e) => setBlocked(e.target.value === "blocked")}>
          <option value="open">Not blocked — the owner decides</option>
          <option value="blocked">Blocked — nothing is sent, whatever the owner chooses</option>
        </SelectInput>
      </Field>
      {dirty ? (
        <>
          <ReasonField id="whatsapp-reason" value={reason} onChange={setReason} error={reasonErr} />
          <SubmitButton pending={save.pending}>{blocked ? "Block WhatsApp" : "Lift the block"}</SubmitButton>
        </>
      ) : null}
    </form>
  );
}
