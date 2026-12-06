"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { FormError } from "@/components/dashboard/form-parts";
import { Checkbox } from "@/components/ui/checkbox";
import type { EventDto } from "@/app/api/_dto";

/**
 * "Hide from public pages" — `PATCH /api/events/[id] { hiddenFromPublic }` (QA D9).
 *
 * It is a listing switch, not a sales gate, and the hint says so: an organizer who ticks it to
 * "close" an event would otherwise believe sales had stopped while the link still sells. To stop
 * selling, unpublish or cancel. The public pages are cached (the landing page and org page for
 * up to five minutes), which the hint also states, so a quick reload that still shows the event
 * is not read as "it did not work".
 */
export function ListingToggle({ event }: { event: EventDto }) {
  const router = useRouter();
  const id = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onChange(next: boolean) {
    if (pending) return;
    setError(null);
    setPending(true);
    const res = await api.patch<EventDto>(`/api/events/${event.id}`, { hiddenFromPublic: next });
    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }
    toast.success(next ? "Hidden from the public pages" : "Listed on the public pages again");
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <Checkbox
          id={id}
          checked={event.hiddenFromPublic}
          disabled={pending}
          aria-busy={pending}
          aria-describedby={`${id}-hint`}
          onCheckedChange={(v) => void onChange(v === true)}
        />
        <div className="space-y-1">
          <label htmlFor={id} className="text-sm font-medium">
            Hide from public pages
          </label>
          <p id={`${id}-hint`} className="text-xs text-[var(--ink-muted)]">
            Keeps this event off the EventsForge home page and your organizer page, and asks
            search engines not to list it. Anyone with the link can still open it and buy, so
            to stop sales, unpublish or cancel instead. Listings refresh within about five
            minutes.
          </p>
        </div>
      </div>
      {error ? <FormError message={error} /> : null}
    </div>
  );
}
