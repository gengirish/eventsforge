"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { FormError } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import type { EventDto } from "@/app/api/_dto";
import { HelpLink } from "@/components/help/help-link";

/**
 * Publish and unpublish. `PATCH /api/events/[id] { status }` — publishing is a status
 * transition, not a separate route.
 *
 * The failure that matters: publishing an event with no active ticket type is a 409 carrying
 * "Add at least one ticket type before publishing". That sentence tells the organizer exactly
 * what to do next, so it is rendered instead of a generic error, and it stays on screen rather
 * than only appearing as a toast that vanishes.
 */

export function PublishToggle({ event }: { event: EventDto }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const published = event.status === "PUBLISHED";
  const nextStatus = published ? "DRAFT" : "PUBLISHED";

  async function onClick() {
    if (pending) return;
    setError(null);
    setPending(true);

    const res = await api.patch<EventDto>(`/api/events/${event.id}`, { status: nextStatus });
    setPending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }

    toast.success(published ? "Event unpublished" : "Event published");
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <Button
        type="button"
        onClick={() => void onClick()}
        disabled={pending || event.status === "CANCELLED"}
        aria-busy={pending}
        variant={published ? "outline" : "default"}
      >
        {pending ? (
          <>
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            {published ? "Unpublishing…" : "Publishing…"}
          </>
        ) : published ? (
          "Unpublish"
        ) : (
          "Publish event"
        )}
      </Button>
      {/*
        A disabled control with no reason attached is the thing this codebase keeps refusing to
        ship, and until the danger zone grew a Cancel button this state was unreachable, so the
        omission cost nothing. It is reachable now: say what happened and where the way back is.
      */}
      {event.status === "CANCELLED" ? (
        <p className="text-xs text-[var(--ink-muted)]">
          A cancelled event cannot be published. Reopen it as a draft first — at the bottom of
          this page.
        </p>
      ) : null}
      <FormError message={error} />
      {/*
        Shown only alongside a refusal. The two things that block a publish — no ticket type, and
        no collection UPI id on the direct rail — are each a whole article, and this is the exact
        moment somebody wants one.
      */}
      {error ? (
        <p className="flex flex-wrap gap-3">
          <HelpLink to="organizers/create-and-publish-an-event" label="How publishing works" />
          <HelpLink to="organizers/getting-paid-to-your-upi-id" label="Direct UPI setup" />
          <HelpLink to="organizers/connect-razorpay" label="Connecting Razorpay" />
        </p>
      ) : null}
    </div>
  );
}
