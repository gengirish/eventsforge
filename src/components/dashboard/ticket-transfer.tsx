"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Send, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime } from "@/components/format";
import { Field, FormError, fieldA11y } from "@/components/dashboard/form-parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { OrderTicketRow } from "@/components/dashboard/data";
import type { TransferCreateDto } from "@/app/api/transfers/route";
import type { TransferCancelDto } from "@/app/api/tickets/[id]/transfer/route";
import { HelpLink } from "@/components/help/help-link";

/**
 * The organizer half of ticket hand-over, on `/dashboard/orders/[id]`.
 *
 * The holder can do this themselves from `/t/[token]`; this exists for the ones who cannot or
 * will not — the message that arrives as "can you just put my colleague's name on it". Both
 * paths call the same `initiateTransfer()`, so the guards cannot drift; the only difference
 * recorded is that this one stamps `initiatedByAdminId`.
 *
 * Nothing here voids anything. Raising an offer leaves the ticket working until the recipient
 * claims it, which is what the confirmation copy says rather than leaving the organizer to
 * guess.
 */
export function TicketTransfer({
  ticket,
  timezone,
}: {
  ticket: OrderTicketRow;
  timezone: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scanned = ticket.checkedInAt !== null;
  const live = ticket.status === "ISSUED";
  const pending = ticket.pendingTransfer;

  async function offer() {
    if (busy) return;
    if (!email.trim()) {
      setError("Enter the new holder's email address");
      return;
    }
    setBusy(true);
    setError(null);

    const res = await api.post<TransferCreateDto>(`/api/tickets/${ticket.id}/transfer`, {
      toEmail: email.trim(),
      toName: name.trim() || undefined,
    });
    setBusy(false);

    if (!res.ok) {
      if (res.status === 401) return router.push("/sign-in?redirect_url=/dashboard");
      setError(res.error);
      return;
    }

    setOpen(false);
    setEmail("");
    setName("");
    // Reported, not swallowed: the offer exists but nobody was told, so it cannot be accepted
    // and only the organizer is in a position to chase it.
    if (res.data.emailed) toast.success(`Transfer offer sent to ${res.data.toEmail}`);
    else toast.error(`Offer created, but the email to ${res.data.toEmail} failed. ${res.data.emailError ?? ""}`);
    router.refresh();
  }

  async function withdraw() {
    if (busy) return;
    setBusy(true);
    const res = await api.del<TransferCancelDto>(`/api/tickets/${ticket.id}/transfer`);
    setBusy(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(`Offer to ${res.data.toEmail} withdrawn`);
    router.refresh();
  }

  if (pending) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" title={`Expires ${formatDateTime(pending.expiresAt, timezone)}`}>
          Offered to {pending.toEmail}
        </Badge>
        <Button type="button" variant="ghost" size="sm" onClick={() => void withdraw()} disabled={busy}>
          {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <X aria-hidden="true" className="size-4" />}
          Withdraw
        </Button>
      </div>
    );
  }

  // A scanned or voided ticket cannot be handed on. Say which, rather than render a disabled
  // button — "already scanned" is information the organizer needs, not a greyed-out control.
  if (scanned) return <span className="text-xs text-[var(--ink-muted)]">Scanned</span>;
  if (!live) return <span className="text-xs text-[var(--ink-muted)]">—</span>;

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Send aria-hidden="true" className="size-3.5" />
        Transfer
      </Button>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) {
            setOpen(v);
            setError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Transfer {ticket.code}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-[var(--ink)]">
                <p>
                  We&rsquo;ll email a claim link to the new holder. They will be asked for their
                  own name and details before the ticket moves.
                </p>
                <p className="text-[var(--ink-muted)]">
                  <strong className="text-[var(--ink)]">Nothing changes yet.</strong>{" "}
                  {ticket.attendeeName}&rsquo;s ticket keeps working until the new holder claims
                  it, and their answers are replaced rather than carried over.{" "}
                  <HelpLink to="organizers/transferring-a-ticket" />
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <Field
              id={`xfer-email-${ticket.id}`}
              label="Their email address"
              required
              error={error ?? undefined}
            >
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                maxLength={254}
                {...fieldA11y(`xfer-email-${ticket.id}`, false, error ?? undefined)}
              />
            </Field>
            <Field id={`xfer-name-${ticket.id}`} label="Their name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={120}
                {...fieldA11y(`xfer-name-${ticket.id}`)}
              />
            </Field>
            <FormError message={error} />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="button" onClick={() => void offer()} disabled={busy} aria-busy={busy}>
              {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
              {busy ? "Sending…" : "Send the offer"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
