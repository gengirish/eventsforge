"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime } from "@/components/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { OrderResendDto } from "@/app/api/_dto";
import type { OrderDetail } from "@/components/dashboard/data";
import { WhatsappButton } from "@/components/dashboard/whatsapp-button";
import { WhatsappForwardButton } from "@/components/dashboard/whatsapp-forward-button";
import { groupByCurrentHolder } from "@/lib/delivery-recipients";
import { HelpLink } from "@/components/help/help-link";

/**
 * Ticket delivery for one order, and the button that re-sends it.
 *
 * The panel deliberately shows *state before action*. "Resend" on its own invites a blind retry;
 * the useful question is almost always "which address did it go to, and did it ever leave?" —
 * which is why the recipients and the last failure are on screen next to the button rather than
 * behind it.
 *
 * **"Sent to" is computed with the same function the sender uses**, not read off `buyerEmail`.
 * Once a ticket has been handed on it is mailed to its new holder and not to the buyer, so a panel
 * hard-coded to the buyer would name someone who receives nothing — and the organizer chasing "she
 * says it never arrived" would be looking at the wrong inbox.
 *
 * Only rendered for a PAID order: there is nothing to send before tickets exist, and a disabled
 * button with an explanation is more noise than an absent one.
 */

const IST = "Asia/Kolkata";

export function DeliveryPanel({ order }: { order: OrderDetail }) {
  const router = useRouter();
  const [sending, setSending] = useState(false);

  if (order.status !== "PAID") return null;

  const delivered = order.deliveredAt !== null;
  const failed = order.deliveryError !== null;

  const { groups } = groupByCurrentHolder(
    order.tickets.map((t) => ({
      id: t.id,
      attendeeName: t.attendeeName,
      attendeeEmail: t.attendeeEmail,
      transferred: t.transferred,
    })),
    { name: order.buyerName, email: order.buyerEmail }
  );

  async function resend() {
    setSending(true);
    const res = await api.post<OrderResendDto>(`/api/orders/${order.id}/resend`, {});
    setSending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in");
        return;
      }
      // 409 / 429 / 502 all carry a sentence the organizer can act on. Shown verbatim, the same
      // posture `api-client.ts` documents for every other dashboard mutation.
      toast.error(res.error);
      return;
    }

    toast.success(`Ticket email sent to ${res.data.toEmails.join(", ")}`);
    // Brings `deliveredAt` / `deliveryError` on the server-rendered page back in step.
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Ticket delivery</CardTitle>
        <CardDescription>
          Re-sends the email for the tickets on this order. It does not issue a new ticket, take
          another seat, or change what was paid.{" "}
          <HelpLink to="organizers/sending-and-resending-tickets" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-[var(--ink-muted)]">Sent to</dt>
            <dd className="break-all">
              {groups.length === 0 ? (
                order.buyerEmail
              ) : (
                <ul className="space-y-1">
                  {groups.map((g) => (
                    <li key={g.email}>
                      {g.email}
                      {g.isBuyer ? null : (
                        <span className="text-[var(--ink-muted)]"> · new holder</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--ink-muted)]">Last delivered</dt>
            <dd className="flex items-center gap-2">
              {delivered ? (
                <>
                  <CheckCircle2
                    aria-hidden="true"
                    className="size-4 shrink-0 text-[var(--positive)]"
                  />
                  {formatDateTime(order.deliveredAt!, IST)}
                </>
              ) : (
                <Badge variant="destructive">Never sent</Badge>
              )}
            </dd>
          </div>
        </dl>

        {failed ? (
          <div
            className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
            role="status"
          >
            <AlertTriangle
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-[var(--critical)]"
            />
            <div className="space-y-1">
              <p className="font-semibold text-[var(--critical)]">Last attempt failed</p>
              <p className="break-words text-[var(--ink-muted)]">{order.deliveryError}</p>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={resend} disabled={sending}>
            {sending ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Send className="size-4" aria-hidden />
            )}
            {sending ? "Sending…" : delivered ? "Resend ticket email" : "Send ticket email"}
          </Button>
          <WhatsappButton orderId={order.id} buyerName={order.buyerName} />
          {/*
            The manual rail beside the hub one. `WhatsappButton` sends from the platform's number
            and needs a hub key, an opt-in row and an approved template; this one composes the
            message and lets the organizer send it from their own WhatsApp, which works today with
            none of that configured. It reveals one link per current holder rather than jumping
            straight out — see the component for both reasons.
          */}
          <WhatsappForwardButton orderId={order.id} />
          <p className="text-xs text-[var(--ink-muted)]">
            The tickets stay valid whether or not the email arrives — every one of them is already
            live on its own link.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
