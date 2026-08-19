"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Button } from "@/components/ui/button";
import type { OrderWhatsappDto } from "@/app/api/_dto";

/**
 * Send-to-WhatsApp for one order — `POST /api/orders/[id]/whatsapp`, mirroring
 * `ResendButton`'s posture exactly:
 *
 *   1. No confirmation dialog. The cost of a misclick is bounded (someone gets a second copy
 *      of their own ticket link) and a modal on every legitimate send would make the screen
 *      worse at the one job it has.
 *   2. **The toast names the numbers the server actually sent to (`toPhones`), never
 *      re-derived.** CLAUDE.md is explicit that a panel naming a recipient the send skipped is
 *      worse than no panel — the organizer chasing "she never got it" checks the wrong phone.
 *      This component has nothing to derive from anyway: which number is WhatsApp-reachable,
 *      and which ticket's number that even is once a ticket has changed hands, is decided
 *      server-side, the same as `groupByCurrentHolder()` already decides for email.
 *
 * `POST /api/orders/[id]/whatsapp`'s own doc comment is explicit that an empty `toPhones` is a
 * normal outcome, not a failure — nobody on the order may be WhatsApp-reachable (no opt-in, no
 * number on file, or the hub itself unconfigured) and that is still a 2xx. This button matches:
 * an empty list gets a neutral toast, never a red error one, for exactly that reason.
 */
export function WhatsappButton({
  orderId,
  buyerName,
  size = "sm",
}: {
  orderId: string;
  /** Only used to tell one row's button from the next in its accessible name — never assumed
   *  to be the number the message actually reaches, which the toast reports separately. */
  buyerName: string;
  size?: "sm" | "default";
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

    // A 2xx with an empty `toPhones` is a real, ordinary outcome (route's own doc comment) —
    // not styled as an error, but not styled as a success either, since nobody actually
    // received anything.
    if (res.data.toPhones.length > 0) {
      toast.success(`WhatsApp message sent to ${res.data.toPhones.join(", ")}`);
    } else {
      toast("No WhatsApp-reachable number is on file for this order");
    }
    // Brings any server-rendered delivery state on the page back in step, the same as
    // ResendButton / DeliveryPanel do after a ticket-email send.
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
      aria-label={`Send the ticket link over WhatsApp for the order bought by ${buyerName}`}
    >
      {sending ? (
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      ) : (
        <MessageCircle aria-hidden="true" className="size-3.5" />
      )}
      WhatsApp
    </Button>
  );
}
