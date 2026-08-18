"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A copy-to-clipboard control, shared by the public UPI checkout panel and the dashboard
 * verification panel — both hand someone a string they need to paste verbatim into another
 * app (a UPI id into their banking app, a UTR into a bank statement search) and a typo there
 * is the buyer's money going to the wrong place or a verifier failing to find a real payment.
 *
 * Falls back to a hidden-textarea `execCommand("copy")` when `navigator.clipboard` is
 * unavailable — a non-HTTPS preview or an older in-app WebView still gets a working button
 * rather than a silently broken one. A failed copy never throws: the value is already visible
 * as text next to the button, so losing the shortcut loses convenience, not information.
 */
export function CopyButton({
  value,
  label,
  className,
}: {
  value: string;
  /** Accessible name, e.g. "Copy UPI id" — the visible label is just "Copy". */
  label: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const el = document.createElement("textarea");
        el.value = value;
        el.setAttribute("readonly", "");
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.focus();
        el.select();
        document.execCommand("copy");
        document.body.removeChild(el);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Nothing to recover — the value is on screen either way.
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void copy()}
      className={cn("shrink-0", className)}
      aria-label={label}
    >
      {copied ? (
        <>
          <Check aria-hidden="true" className="size-3.5" />
          Copied
        </>
      ) : (
        <>
          <Copy aria-hidden="true" className="size-3.5" />
          Copy
        </>
      )}
    </Button>
  );
}
