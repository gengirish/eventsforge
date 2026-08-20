"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/**
 * The door scanner's address for one event, with the two things an organizer does with it:
 * copy it, or open it.
 *
 * **One definition, two callers.** It started inside `ScannerPinCard` and moved here when
 * `/dashboard/scan` grew a list of the same links — a second copy would have drifted on the
 * detail that matters below (absolute vs relative), and the failure mode of getting that wrong
 * is a link pasted to door staff that does not open on their phone.
 *
 * ── The path is shown; the ABSOLUTE url is copied ─────────────────────────────
 *
 * `/scan/<id>` is what identifies the event on screen and is short enough to read out. But the
 * thing an organizer actually does is paste it into a message to staff, and a bare path is dead
 * there. `window.location.origin` rather than NEXT_PUBLIC_APP_URL because the organizer is *on*
 * an origin that works for them — which a preview deployment or a second domain would not match.
 *
 * The id is not a secret and never was: it admits nobody without the PIN, which is stored as a
 * one-way hash and is the half that genuinely cannot be shown twice.
 */
export function ScannerLink({ eventId }: { eventId: string }) {
  const [copied, setCopied] = useState(false);
  const scanUrl = `/scan/${eventId}`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${scanUrl}`);
      setCopied(true);
      toast.success("Scanner link copied");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused (insecure origin, permissions). Say so rather than
      // showing a success state for something that did not happen.
      toast.error("Could not copy — select the link and copy it by hand");
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-[var(--radius-base)] bg-[var(--surface-sunk)] px-2 py-1 font-mono text-sm">
        {scanUrl}
      </code>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {copied ? "Copied" : "Copy link"}
      </Button>
      <Button asChild variant="ghost" size="sm">
        <a href={scanUrl} target="_blank" rel="noopener noreferrer">
          Open
        </a>
      </Button>
    </div>
  );
}
