"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Button } from "@/components/ui/button";
import type { OrderResendDto } from "@/app/api/_dto";

/**
 * Row-level resend, for `/dashboard/orders`.
 *
 * The same `POST /api/orders/[id]/resend` the detail panel uses, reduced to one control. Two
 * things keep a one-click send in a list of a hundred rows from being reckless:
 *
 *   1. **The row shows delivery state next to it.** A resend is a response to something visible
 *      (never sent, or failed), not a guess.
 *   2. **The toast names the recipients the server actually sent to.** A misclick on the
 *      neighbouring row is caught by reading the confirmation rather than by a modal on every
 *      legitimate send — and the cost of that misclick is bounded anyway: someone gets a second
 *      copy of their own ticket, and the per-order rate limit stops it becoming a stream. The
 *      addresses come back in the response rather than being assumed to be `buyerEmail`, because
 *      a ticket that has changed hands is mailed to its new holder instead.
 *
 * No confirmation dialog on purpose. Clearing a backlog of failed deliveries is the whole use
 * case, and a modal per row would make the screen worse at the one job it has.
 */
export function ResendButton({
  orderId,
  buyerEmail,
  delivered,
}: {
  orderId: string;
  buyerEmail: string;
  /** Only changes the label — the action is identical either way. */
  delivered: boolean;
}) {
  const router = useRouter();
  const [sending, setSending] = useState(false);

  async function resend() {
    if (sending) return;
    setSending(true);
    const res = await api.post<OrderResendDto>(`/api/orders/${orderId}/resend`, {});
    setSending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/orders");
        return;
      }
      // 409 / 429 / 502 each carry a sentence worth reading verbatim.
      toast.error(res.error);
      return;
    }

    // Named from the response, not from `buyerEmail`: a transferred ticket goes to its new holder,
    // so the address that received it is not always the one on the row.
    toast.success(`Ticket email sent to ${res.data.toEmails.join(", ")}`);
    // Refreshes the Delivery column for this row.
    router.refresh();
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void resend()}
      disabled={sending}
      aria-busy={sending}
      /* Names the buyer to tell one row from the next, not the recipient — a transferred ticket
         is mailed to its new holder, and the toast is what reports where it actually went. */
      aria-label={`${delivered ? "Resend" : "Send"} the ticket email for the order bought by ${buyerEmail}`}
    >
      {sending ? (
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      ) : (
        <Send aria-hidden="true" className="size-3.5" />
      )}
      {delivered ? "Resend" : "Send"}
    </Button>
  );
}
