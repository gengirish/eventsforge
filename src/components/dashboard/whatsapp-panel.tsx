import Link from "next/link";
import { formatDateTime12 } from "@/components/format";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BookingWhatsAppBadge, WhatsAppStateBadge } from "@/components/dashboard/whatsapp-badge";
import { WhatsappButton } from "@/components/dashboard/whatsapp-button";
import type { OrderDetail } from "@/components/dashboard/data";
import { WHATSAPP_TYPE_LABEL } from "@/lib/whatsapp-status";

/**
 * WhatsApp for one booking, sent through Omnly: the badge, the consent record, Resend, and every
 * message written for the booking with its failure reason.
 *
 * A server component: everything here is read-only except `WhatsappButton`, which is the one
 * client island. The message list never carries a payload — `whatsappMessages` comes from
 * `loadNotificationList()`, which does not select it (a payload holds the ticket's bearer token).
 *
 * Times are IST, DD/MM/YYYY (CLAUDE.md conventions) — this is an internal ops surface.
 */

const IST = "Asia/Kolkata";

export function WhatsAppPanel({ order }: { order: OrderDetail }) {
  const canResend =
    (order.status === "PAID" || order.status === "PARTIALLY_REFUNDED") &&
    order.buyerPhone !== null &&
    order.whatsappOptIn;

  return (
    <Card>
      <CardHeader>
        <CardTitle>WhatsApp</CardTitle>
        <CardDescription>
          Ticket messages sent from the platform&apos;s WhatsApp number, only to buyers who ticked
          the WhatsApp box at checkout. Email is sent either way.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-[var(--ink-muted)]">Status</dt>
            <dd className="mt-1">
              <BookingWhatsAppBadge whatsapp={order.whatsapp} />
            </dd>
          </div>
          <div>
            <dt className="text-[var(--ink-muted)]">Consent</dt>
            <dd className="mt-1">
              {order.whatsappOptIn && order.whatsappOptInAt ? (
                <>
                  Asked for at checkout, {formatDateTime12(order.whatsappOptInAt, IST)}
                  {order.buyerPhone ? (
                    <>
                      {" "}
                      to <span className="numeric">{order.buyerPhone}</span>
                    </>
                  ) : null}
                </>
              ) : order.buyerPhone ? (
                "Not asked for on this booking"
              ) : (
                "No phone number on this booking"
              )}
            </dd>
          </div>
        </dl>

        {canResend ? (
          <div className="flex flex-wrap items-center gap-3">
            <WhatsappButton
              orderId={order.id}
              buyerName={order.buyerName}
              size="default"
              label="Resend ticket on WhatsApp"
            />
            <p className="text-xs text-[var(--ink-muted)]">
              Once per booking every 10 minutes. Goes to the buyer for the tickets they still hold.
            </p>
          </div>
        ) : null}

        {order.whatsappMessages.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">WhatsApp messages for this booking, newest first</caption>
              <thead>
                <tr className="border-b border-[var(--line)] text-left text-[var(--ink-muted)]">
                  <th scope="col" className="py-2 pr-4 font-medium">Message</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Status</th>
                  <th scope="col" className="py-2 pr-4 font-medium">When</th>
                  <th scope="col" className="py-2 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {order.whatsappMessages.map((m) => (
                  <tr key={m.id} className="border-b border-[var(--line)] align-top last:border-0">
                    <td className="py-2 pr-4">
                      {WHATSAPP_TYPE_LABEL[m.type] ?? m.type}
                      {m.recipientRole === "ORGANIZER" ? (
                        <span className="block text-xs text-[var(--ink-muted)]">to you</span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-4">
                      <WhatsAppStateBadge state={m.state} />
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap text-[var(--ink-muted)]">
                      {formatDateTime12(m.readAt ?? m.deliveredAt ?? m.sentAt ?? m.scheduledFor ?? m.createdAt, IST)}
                    </td>
                    <td className="py-2 break-words text-[var(--ink-muted)]">{m.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        <p className="text-xs text-[var(--ink-muted)]">
          <Link
            href={`/dashboard/notifications?eventId=${order.eventId}`}
            className="underline underline-offset-4 hover:text-[var(--ink)]"
          >
            All WhatsApp messages for this event
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
