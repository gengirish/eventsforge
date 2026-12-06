"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, RotateCcw, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime, formatPaise } from "@/components/format";
import { FormError } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { EventDto } from "@/app/api/_dto";
import type { EventDeleteDto } from "@/app/api/events/[id]/route";
import { HelpLink } from "@/components/help/help-link";

/**
 * The two ways an event ends: **cancel** it, or **delete** it. One card, because the whole
 * decision is choosing between them and splitting it across two panels makes that choice
 * invisible.
 *
 * ── Cancel — `PATCH /api/events/[id] { status: "CANCELLED" }` ─────────────────
 *
 * Cancelling is not a quieter unpublish. Unpublishing takes the listing down and leaves every
 * ticket working; cancelling **changes what the people holding tickets see** — `/t/[token]`
 * computes `valid = status === "ISSUED" && !event.cancelled`, so the QR disappears from every
 * holder's wallet page and a "This event was cancelled" banner takes its place. The dialog says
 * so, because that is the consequence an organizer cannot take back by pressing the button
 * again: the reopen restores the page, not the message everyone already read.
 *
 * What it does *not* do is the other half of the copy, and it is the half that costs money if it
 * is assumed: **nothing is emailed and nothing is refunded.** No `notify()` call is on this path
 * and no `Refund` row is written. Refunds stay per order, from Orders.
 *
 * **Reopening returns the event to DRAFT, never straight to PUBLISHED.** Publishing has its own
 * guards — at least one live ticket type, and a collection UPI id on the direct rail — and a
 * reopen that skipped them would put an unsellable event back in front of buyers. So the
 * organizer presses Publish afterwards, deliberately, and meets those checks.
 *
 * ── Delete — `DELETE /api/events/[id]` ───────────────────────────────────────
 *
 * `Event -> Order/Ticket` is ON DELETE CASCADE, so a delete on an event that has sold anything
 * would take paid orders and issued tickets with it. The route counts them and 409s. This card
 * reads the same two counts from the page's own load and, when either is non-zero, renders the
 * reason **instead of** the button and points at cancelling: a control whose only possible
 * outcome is a refusal is worse than no control, because the organizer has to press it to find
 * out. Same posture as `DeliveryPanel` naming the addresses a resend will reach before anything
 * is sent.
 *
 * The counts are not the guard. An order can be created between this render and the click — the
 * buyer is on `/e/[slug]` and nobody told the dashboard — so the route's own count decides, and a
 * 409 here refreshes the page so the card flips to the blocked state the organizer should have
 * been looking at.
 */
export function EventDangerZone({
  event,
  orderCount,
  ticketCount,
  refundsPending,
}: {
  event: EventDto;
  orderCount: number;
  ticketCount: number;
  /** Paid orders with no refund started for the full amount (`loadEventSeatStats`). */
  refundsPending?: { count: number; outstandingPaise: number };
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<"cancel" | "delete" | null>(null);
  const [pending, setPending] = useState<"cancel" | "reopen" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const busy = pending !== null;
  const cancelled = event.status === "CANCELLED";
  const sold = orderCount > 0 || ticketCount > 0;
  const published = event.status === "PUBLISHED";

  /** A refusal from either action lands in the same place, and 401 always means the session. */
  function fail(status: number, message: string): void {
    if (status === 401) {
      router.push("/sign-in?redirect_url=/dashboard");
      return;
    }
    setError(message);
  }

  async function setStatus(next: "CANCELLED" | "DRAFT") {
    if (busy) return;
    setError(null);
    setPending(next === "CANCELLED" ? "cancel" : "reopen");

    const res = await api.patch<EventDto>(`/api/events/${event.id}`, { status: next });
    setPending(null);

    if (!res.ok) {
      fail(res.status, res.error);
      return;
    }

    setConfirming(null);
    toast.success(next === "CANCELLED" ? "Event cancelled" : "Event reopened as a draft");
    router.refresh();
  }

  async function onDelete() {
    if (busy) return;
    setError(null);
    setPending("delete");

    const res = await api.del<EventDeleteDto>(`/api/events/${event.id}`);

    if (!res.ok) {
      setPending(null);
      fail(res.status, res.error);
      // A 409 means an order landed since this page was rendered. Re-read, so the card stops
      // offering a delete that can no longer succeed.
      if (res.status === 409) router.refresh();
      return;
    }

    // Deliberately not clearing `pending`: this page is about to stop existing, and re-enabling
    // the button during the navigation invites a second DELETE against a deleted id (a 404 the
    // organizer would read as an error).
    toast.success(`"${event.title}" deleted`);
    router.replace("/dashboard");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <TriangleAlert aria-hidden="true" className="size-4 text-[var(--critical)]" />
          Cancel or delete this event
        </CardTitle>
      </CardHeader>

      <CardContent className="space-y-6">
        {/* ── Cancel ─────────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <h3 className="text-sm font-semibold">
            {cancelled ? "This event is cancelled" : "Cancel the event"}
          </h3>

          {cancelled ? (
            <>
              <p className="text-sm text-[var(--ink-muted)]">
                Cancelled
                {event.cancelledAt
                  ? ` on ${formatDateTime(event.cancelledAt, event.timezone)}`
                  : ""}
                . The public page is down, and everyone holding a ticket sees a cancellation
                notice where their entry code used to be.
              </p>
              <p className="text-sm text-[var(--ink-muted)]">
                Reopening puts it back to a draft — it does not go back on sale until you press
                Publish.
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => void setStatus("DRAFT")}
                disabled={busy}
                aria-busy={pending === "reopen"}
              >
                {pending === "reopen" ? (
                  <>
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                    Reopening…
                  </>
                ) : (
                  <>
                    <RotateCcw aria-hidden="true" className="size-4" />
                    Reopen as draft
                  </>
                )}
              </Button>
            </>
          ) : (
            <>
              <p className="text-sm text-[var(--ink-muted)]">
                This is what to do when an event that has sold tickets is not going ahead. The
                public page comes down, no new tickets can be bought, and everyone holding one is
                told on their ticket page that the event was cancelled.
              </p>
              <p className="text-sm text-[var(--ink-muted)]">
                It does not email anyone and it does not refund anyone — that is still one refund
                per order, from Orders. You can reopen the event afterwards.
              </p>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  setError(null);
                  setConfirming("cancel");
                }}
                disabled={busy}
              >
                Cancel event
              </Button>
            </>
          )}
        </section>

        <Separator />

        {/* ── Delete ─────────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <h3 className="text-sm font-semibold">Delete the event</h3>

          {sold ? (
            <p className="text-sm text-[var(--ink-muted)]">
              This event has {countLabel(orderCount, "order")} and{" "}
              {countLabel(ticketCount, "ticket")}, so it cannot be deleted — deleting it would
              take those records with it, and someone is holding a ticket that would stop
              working.{" "}
              {cancelled
                ? "It is already cancelled, which is as far as it goes."
                : "Cancel it instead, above."}
            </p>
          ) : (
            <>
              <p className="text-sm text-[var(--ink-muted)]">
                Nothing has been sold on this event, so it can still be removed. This deletes the
                event and its {countLabel(event.tiers.length, "ticket type")} permanently and
                cannot be undone.
              </p>
              {published ? (
                <p className="text-sm text-[var(--ink-muted)]">
                  It is live right now at{" "}
                  <span className="font-mono break-all">/e/{event.slug}</span>. Anyone holding
                  that link — including a share card already posted — will get a not-found page.
                </p>
              ) : null}
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  setError(null);
                  setConfirming("delete");
                }}
                disabled={busy}
              >
                <Trash2 aria-hidden="true" className="size-4" />
                Delete event
              </Button>
            </>
          )}
        </section>

        <FormError message={error} />

        <p>
          <HelpLink
            to="organizers/create-and-publish-an-event"
            label="Publishing, cancelling and deleting"
          />
        </p>
      </CardContent>

      {/*
        One dialog element, two confirmations. `confirming` is the discriminator rather than two
        pieces of open state, so the two can never be open at once — which is the state where a
        stray Enter presses the wrong destructive button.
      */}
      <Dialog
        open={confirming !== null}
        onOpenChange={(next) => {
          if (busy) return;
          if (!next) setConfirming(null);
        }}
      >
        <DialogContent>
          {confirming === "cancel" ? (
            <>
              <DialogHeader>
                <DialogTitle>Cancel “{event.title}”?</DialogTitle>
                <DialogDescription>
                  The public page comes down and no more tickets can be sold. Everyone holding a
                  ticket loses their entry code and sees a cancellation notice instead — so do
                  this only if the event is really not happening. Nobody is emailed and nothing is
                  refunded.
                </DialogDescription>
                {refundsPending && refundsPending.count > 0 ? (
                  <p className="text-sm font-medium" role="note">
                    {refundsPending.count} paid order{refundsPending.count === 1 ? "" : "s"} ·{" "}
                    {formatPaise(refundsPending.outstandingPaise)} not yet refunded — refunds are
                    not automatic.{" "}
                    <Link
                      href={`/dashboard/orders?eventId=${event.id}&refund=outstanding`}
                      className="underline underline-offset-4 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                    >
                      View these orders
                    </Link>
                  </p>
                ) : null}
              </DialogHeader>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfirming(null)}
                  disabled={busy}
                >
                  Keep it running
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => void setStatus("CANCELLED")}
                  disabled={busy}
                  aria-busy={pending === "cancel"}
                >
                  {pending === "cancel" ? (
                    <>
                      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                      Cancelling…
                    </>
                  ) : (
                    "Cancel the event"
                  )}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>Delete “{event.title}”?</DialogTitle>
                <DialogDescription>
                  This removes the event and its {countLabel(event.tiers.length, "ticket type")}
                  {published ? `, and takes /e/${event.slug} offline` : ""}. It cannot be undone.
                </DialogDescription>
              </DialogHeader>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfirming(null)}
                  disabled={busy}
                >
                  Keep it
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => void onDelete()}
                  disabled={busy}
                  aria-busy={pending === "delete"}
                >
                  {pending === "delete" ? (
                    <>
                      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                      Deleting…
                    </>
                  ) : (
                    "Delete permanently"
                  )}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/** "1 order" / "3 orders" — the copy above reads as a sentence either way. */
function countLabel(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
