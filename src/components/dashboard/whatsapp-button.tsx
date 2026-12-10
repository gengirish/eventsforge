"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Button } from "@/components/ui/button";
import type { OrderWhatsappDto } from "@/app/api/_dto";

/**
 * "Resend ticket on WhatsApp" for one booking — `POST /api/orders/[id]/whatsapp`, which since the
 * Omnly work queues a fresh booking-confirmed message per ticket the buyer still holds.
 *
 * Same posture as `ResendButton`:
 *   1. No confirmation dialog. A misclick costs the buyer a second copy of their own ticket, and
 *      the server allows one resend per booking per 10 minutes regardless.
 *   2. **The toast names the number the server queued to (`toPhone`), never a number derived
 *      here.** A panel naming a recipient the send skipped is worse than no panel.
 *   3. **"Queued", not "sent".** Queued is all this request knows; the badge beside the button
 *      shows what happened next once the page refreshes, and the delivery receipt moves it on.
 *
 * Refusals (no consent on this booking, resent less than 10 minutes ago, WhatsApp switched off)
 * arrive as the server's own sentence and are shown verbatim.
 */
export function WhatsappButton({
  orderId,
  buyerName,
  size = "sm",
  label = "WhatsApp",
}: {
  orderId: string;
  /** Only tells one row's button from the next in its accessible name. */
  buyerName: string;
  size?: "sm" | "default";
  label?: string;
}) {
  const router = useRouter();
  const [sending, setSending] = useState(false);

  async function send() {
    if (sending) return;
    setSending(true);
    const res = await api.post<OrderWhatsappDto>(`/api/orders/${orderId}/whatsapp`, {});
    setSending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/orders");
        return;
      }
      toast.error(res.error);
      return;
    }

    if (res.data.queued > 0) {
      toast.success(
        `Ticket${res.data.queued === 1 ? "" : "s"} queued on WhatsApp to ${res.data.toPhone}`
      );
    } else {
      // A racing press already queued this resend — nothing new was written, nothing is wrong.
      toast("Already queued on WhatsApp — check the badge in a moment");
    }
    router.refresh();
  }

  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      onClick={() => void send()}
      disabled={sending}
      aria-busy={sending}
      aria-label={`Resend the ticket on WhatsApp for the booking by ${buyerName}`}
    >
      {sending ? (
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      ) : (
        <MessageCircle aria-hidden="true" className="size-3.5" />
      )}
      {label}
    </Button>
  );
}
