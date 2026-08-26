"use client";

import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { formatPaise } from "@/components/format";
import { HelpLink } from "@/components/help/help-link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useErrorFocus } from "@/components/use-error-focus";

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
 *
 * **This file was the last one left on the pre-rework design system, and it did not fail
 * loudly.** It addressed `--accent`, `--on-accent` and `--danger`, none of which exist in
 * `globals.css` — an undefined custom property in `background-color` is invalid at
 * computed-value time, so the submit button resolved to a *transparent* fill with the
 * near-black `#0b0f19` fallback as its label. About 1.05:1 against the canvas: the only
 * control on a page where a buyer types where their money should go was, in effect, not drawn.
 * Neither control carried a focus ring either, and both sat under the 44px minimum.
 *
 * It is built out of `Button` and `Input` now rather than restyled by hand, which is the point:
 * the primitives carry the geometry, the focus ring and the iOS `text-base` rule, so this
 * screen cannot drift off the system again on its own.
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

  /** Announced *and* focused — `role="alert"` reaches a screen reader and reaches nobody else. */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);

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
      <div className="space-y-1.5">
        <label htmlFor="refund-vpa" className="block text-sm font-semibold">
          Your UPI ID
        </label>
        <Input
          id="refund-vpa"
          name="vpa"
          value={vpa}
          onChange={(e) => setVpa(e.target.value)}
          placeholder="name@bank"
          // A VPA is typed once, from memory, on a phone. Autocorrect and autocapitalisation
          // are the two things most likely to silently corrupt it.
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "refund-vpa-hint refund-vpa-error" : "refund-vpa-hint"}
          className="font-mono"
        />
        <p id="refund-vpa-hint" className="text-sm text-[var(--ink-muted)]">
          The UPI ID you use to receive money — it looks like <code>name@bank</code>. Check it
          carefully: UPI transfers cannot be recalled once sent.
        </p>
        {error ? (
          <p
            ref={errorRef}
            id="refund-vpa-error"
            role="alert"
            tabIndex={-1}
            className="text-sm font-medium text-[var(--critical)] focus-visible:outline-none"
          >
            {error}
          </p>
        ) : null}
      </div>

      <Button
        type="submit"
        variant="default"
        size="lg"
        className="w-full"
        disabled={busy || vpa.trim() === ""}
        aria-busy={busy}
      >
        {busy ? (
          <>
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            Saving&hellip;
          </>
        ) : (
          "Send this to the organizer"
        )}
      </Button>

      <p className="text-sm text-[var(--ink-muted)]">
        This tells {organizationName} where to send your money. It does not transfer anything on
        its own — a person there makes the payment.{" "}
        <HelpLink to="attendees/getting-a-refund" label="How refunds work" />
      </p>
    </form>
  );
}
