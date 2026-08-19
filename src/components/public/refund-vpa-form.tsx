"use client";

import { useState } from "react";
import { formatPaise } from "@/components/format";
import { HelpLink } from "@/components/help/help-link";

/**
 * The buyer names the UPI address their refund should go to.
 *
 * The whole component writes one string. It cannot settle the refund, and deliberately says so on
 * screen: the money arrives when a person at the organization sends it, and a form that implies
 * otherwise generates a "where is my money" message an hour later.
 *
 * Submit-once is enforced by the server (`submitBuyerVpa()` is a conditional UPDATE on
 * `buyerVpa IS NULL`), not by this component's state. The disabled button is a courtesy; the
 * guarantee is in Postgres.
 */

type Props = {
  claimToken: string;
  amountPaise: number;
  organizationName: string;
};

export function RefundVpaForm({ claimToken, amountPaise, organizationName }: Props) {
  const [vpa, setVpa] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);

    try {
      // Not `/api/refunds/*` — that prefix requires a Clerk session and attendees have no
      // accounts. See the route's own header.
      const res = await fetch("/api/refund-claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken, vpa }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        setError(body?.error ?? "Something went wrong. Try again.");
        return;
      }
      setSaved(body.data.buyerVpa as string);
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (saved) {
    return (
      <div
        className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] p-4"
        role="status"
      >
        <p className="font-semibold">Thanks — we have your UPI ID.</p>
        <p className="font-mono text-sm">{saved}</p>
        <p className="text-sm text-[var(--ink-muted)]">
          {organizationName} will send {formatPaise(amountPaise)} to this address. It is a manual
          transfer, so allow a few working days. You do not need to do anything else.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="space-y-1">
        <label htmlFor="refund-vpa" className="block text-sm font-medium">
          Your UPI ID
        </label>
        <input
          id="refund-vpa"
          name="vpa"
          value={vpa}
          onChange={(e) => setVpa(e.target.value)}
          placeholder="name@bank"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "refund-vpa-error" : "refund-vpa-hint"}
          className="w-full rounded-[var(--radius-base)] border border-[var(--line)] bg-transparent px-3 py-2 font-mono"
        />
        <p id="refund-vpa-hint" className="text-sm text-[var(--ink-muted)]">
          The UPI ID you use to receive money — it looks like <code>name@bank</code>. Check it
          carefully: UPI transfers cannot be recalled once sent.
        </p>
        {error ? (
          <p id="refund-vpa-error" role="alert" className="text-sm text-[var(--danger,#f87171)]">
            {error}
          </p>
        ) : null}
      </div>

      <button
        type="submit"
        disabled={busy || vpa.trim() === ""}
        className="w-full rounded-[var(--radius-base)] bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--on-accent,#0b0f19)] disabled:opacity-50"
      >
        {busy ? "Saving…" : "Send this to the organizer"}
      </button>

      <p className="text-sm text-[var(--ink-muted)]">
        This tells {organizationName} where to send your money. It does not transfer anything on
        its own — a person there makes the payment.{" "}
        <HelpLink to="attendees/getting-a-refund" label="How refunds work" />
      </p>
    </form>
  );
}
