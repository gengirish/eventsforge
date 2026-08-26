"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useErrorFocus } from "@/components/use-error-focus";
import { Input } from "@/components/ui/input";
import { Labelled } from "@/components/public/registration-fields";
import type { ApiResponse } from "@/lib/api-response";
import type { TransferCreateDto } from "@/app/api/transfers/route";
import type { TransferWithdrawDto } from "@/app/api/transfers/withdraw/route";
import { HelpLink } from "@/components/help/help-link";

/**
 * "I can't go — here, have my ticket."
 *
 * Lives on `/t/[token]`, so the ticket's own bearer token is the authorization. Attendees have
 * no accounts (BLUEPRINT §2) and this adds none.
 *
 * The copy leads with the thing people get wrong about transfers: **nothing happens yet.** The
 * ticket stays valid and usable until the other person actually claims it, so offering it is not
 * a commitment the holder can accidentally strand themselves with.
 */

type Pending = {
  toEmail: string;
  expiresAt: string;
  byOrganizer: boolean;
};

export function TransferPanel({
  ticketToken,
  pending,
  disabledReason,
}: {
  ticketToken: string;
  pending: Pending | null;
  /** Set when the ticket cannot be transferred at all — scanned, refunded, event over. */
  disabledReason: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Announced *and* focused — see `useErrorFocus`. */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  async function post<T>(path: string, body: unknown): Promise<
    { ok: true; data: T } | { ok: false; error: string }
  > {
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const parsed = (await res.json().catch(() => null)) as ApiResponse<T> | null;
      if (parsed && parsed.success) return { ok: true, data: parsed.data };
      return {
        ok: false,
        error: parsed && !parsed.success ? parsed.error : `Something went wrong (${res.status})`,
      };
    } catch {
      return { ok: false, error: "Could not reach the server. Check your connection." };
    }
  }

  async function offer(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setWarning(null);

    const res = await post<TransferCreateDto>("/api/transfers", {
      ticketToken,
      toEmail: email,
      toName: name.trim() || undefined,
    });
    setBusy(false);
    if (!res.ok) return setError(res.error);

    setSentTo(res.data.toEmail);
    // An offer nobody was told about is an offer nobody can accept. The row exists either way,
    // so this is surfaced rather than swallowed — otherwise the holder waits for a reply to an
    // email that was never sent.
    if (!res.data.emailed) {
      setWarning(
        `The transfer is set up, but we could not email ${res.data.toEmail}. Ask the organiser to resend it.`
      );
    }
    setOpen(false);
    setEmail("");
    setName("");
    router.refresh();
  }

  async function withdraw() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await post<TransferWithdrawDto>("/api/transfers/withdraw", { ticketToken });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setSentTo(null);
    router.refresh();
  }

  if (disabledReason) {
    return (
      <section className="rounded-[var(--radius-base)] border border-[var(--line)] p-4 text-sm text-[var(--ink-muted)]">
        {disabledReason}
      </section>
    );
  }

  return (
    <section className="space-y-3 rounded-[var(--radius-base)] border border-[var(--line)] p-4">
      <h2 className="flex flex-wrap items-center gap-x-3 text-sm font-semibold">
        Can&rsquo;t make it?
        <HelpLink to="attendees/passing-your-ticket-on" className="font-semibold" />
      </h2>

      {pending ? (
        <>
          <p className="text-sm text-[var(--ink-muted)]">
            Waiting for <strong className="text-[var(--ink)]">{pending.toEmail}</strong> to claim
            this ticket
            {pending.byOrganizer ? " (set up by the organiser)" : ""}. Until they do,{" "}
            <strong className="text-[var(--ink)]">this ticket is still yours</strong> and the QR
            above still works.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void withdraw()} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <X aria-hidden="true" className="size-4" />}
            Withdraw the offer
          </Button>
        </>
      ) : sentTo ? (
        <p className="text-sm text-[var(--ink-muted)]">
          We&rsquo;ve emailed {sentTo} a link to claim it. This ticket stays yours until they do.
        </p>
      ) : !open ? (
        <>
          <p className="text-sm text-[var(--ink-muted)]">
            Pass this ticket to someone else. They&rsquo;ll be asked for their own details, and
            your ticket keeps working until they claim it.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Send aria-hidden="true" className="size-4" />
            Transfer this ticket
          </Button>
        </>
      ) : (
        <form onSubmit={offer} className="space-y-3" noValidate>
          <Labelled id="transfer-email" label="Their email address" required>
            <Input
              id="transfer-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
              maxLength={254}
            />
          </Labelled>
          <Labelled id="transfer-name" label="Their name" help="Optional.">
            <Input
              id="transfer-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
            />
          </Labelled>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy} aria-busy={busy}>
              {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
              Send the offer
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {warning ? <p className="text-sm text-[var(--warning)]">{warning}</p> : null}
      {error ? (
        <p
          ref={errorRef}
          role="alert"
          tabIndex={-1}
          className="text-sm font-medium text-[var(--critical)] focus-visible:outline-none"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
