"use client";

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime } from "@/components/format";
import { FormError, SubmitButton } from "@/components/dashboard/form-parts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { WhatsAppAdminDto } from "@/app/api/admin/whatsapp/route";
import type { OperatorActionPage } from "@/lib/operator-log";
import { HistoryList, IST, LoadError, ReasonField, reasonError, useAdminResource } from "./bits";

/**
 * The platform WhatsApp switch, and which organizations are switched on or blocked
 * (`GET/POST /api/admin/whatsapp`). A block is set from the org's own panel, beside its plan and
 * fee, so this card only lists them — the same split the fees tab makes for fee overrides.
 */
export function WhatsAppSwitchPanel({ onOpenOrg }: { onOpenOrg: (orgId: string) => void }) {
  const dto = useAdminResource<WhatsAppAdminDto>("/api/admin/whatsapp");
  const history = useAdminResource<OperatorActionPage>(
    "/api/admin/actions?kind=WHATSAPP_PLATFORM_SET&kind=WHATSAPP_ORG_BLOCK_SET&take=20"
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <div className="space-y-6">
        {dto.result && !dto.result.ok ? <LoadError result={dto.result} /> : null}
        {dto.result?.ok ? (
          <PlatformSwitchForm
            key={String(dto.result.data.platform.enabled)}
            dto={dto.result.data}
            onSaved={() => {
              dto.reload();
              history.reload();
            }}
          />
        ) : null}
        {dto.result?.ok ? <OrgSwitchList dto={dto.result.data} onOpenOrg={onOpenOrg} /> : null}
      </div>
      <Card>
        <CardHeader>
          <CardTitle>WhatsApp switch changes</CardTitle>
        </CardHeader>
        <CardContent>
          {history.result && !history.result.ok ? <LoadError result={history.result} /> : null}
          {history.result?.ok ? <HistoryList items={history.result.data.items} empty="No WhatsApp switch changes recorded yet." /> : null}
        </CardContent>
      </Card>
    </div>
  );
}

function PlatformSwitchForm({ dto, onSaved }: { dto: WhatsAppAdminDto; onSaved: () => void }) {
  const [reason, setReason] = useState("");
  const [reasonErr, setReasonErr] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = dto.platform.enabled;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = reasonError(reason);
    setReasonErr(err);
    if (err) return;
    setPending(true);
    setError(null);
    const res = await api.post<WhatsAppAdminDto>("/api/admin/whatsapp", { scope: "PLATFORM", enabled: !on, reason });
    setPending(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(res.data.platform.enabled ? "WhatsApp resumed for every organization" : "WhatsApp paused for every organization");
    onSaved();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Platform WhatsApp
          <Badge variant={on && dto.deploymentEnabled ? "positive" : "warning"}>
            {!dto.deploymentEnabled ? "Off for this deployment" : on ? "On" : "Paused"}
          </Badge>
        </CardTitle>
        <CardDescription>
          {on
            ? "Organizations whose owner switched WhatsApp on are sending. Pausing stops every organization at the next send — queued messages included — without a redeploy."
            : "Nothing is sent for any organization. Messages that come due while paused are recorded as skipped, not held back to go out in a burst."}
          {dto.platform.updatedAt ? ` Last changed ${formatDateTime(dto.platform.updatedAt, IST)}.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!dto.deploymentEnabled ? (
          <p className="mb-3 text-sm text-[var(--ink-muted)]">
            <code>WHATSAPP_NOTIFICATIONS_ENABLED</code> is not on for this deployment, so nothing sends whatever this switch
            says. Set it in Vercel and redeploy to use this switch.
          </p>
        ) : null}
        <form onSubmit={onSubmit} noValidate aria-label="Platform WhatsApp" className="space-y-3">
          <FormError message={error} />
          <ReasonField id="platform-whatsapp-reason" value={reason} onChange={setReason} error={reasonErr} />
          <SubmitButton pending={pending}>{on ? "Pause WhatsApp for everyone" : "Resume WhatsApp"}</SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}

function OrgSwitchList({ dto, onOpenOrg }: { dto: WhatsAppAdminDto; onOpenOrg: (orgId: string) => void }) {
  const orgs = dto.orgs ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Organizations</CardTitle>
        <CardDescription>
          WhatsApp is off for an organization until its owner switches it on in Settings. Listed here: every org that has,
          and every org you blocked. Open one to block or unblock it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {orgs.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No organization has switched WhatsApp on yet, and none is blocked.</p>
        ) : (
          <ul className="divide-y divide-[var(--line)]">
            {orgs.map((o) => (
              <li key={o.orgId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  <button type="button" className="font-medium underline-offset-4 hover:underline" onClick={() => onOpenOrg(o.orgId)}>
                    {o.name}
                  </button>
                  <span className="block text-xs text-[var(--ink-muted)]">{o.slug}</span>
                </span>
                <span className="flex gap-2">
                  {o.blocked ? <Badge variant="warning">Blocked</Badge> : null}
                  <Badge variant={o.enabled && !o.blocked ? "positive" : "secondary"}>{o.enabled ? "Owner: on" : "Owner: off"}</Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
