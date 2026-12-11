import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  loadDashboard,
  loadOfflineRefundState,
  loadOrder,
  loadOrderRegistrationAnswers,
  loadOrderVerificationHistory,
} from "@/components/dashboard/data";
import { formatDateTime, formatPaise } from "@/components/format";
import { DeliveryPanel } from "@/components/dashboard/delivery-panel";
import { WhatsAppPanel } from "@/components/dashboard/whatsapp-panel";
import { TicketTransfer } from "@/components/dashboard/ticket-transfer";
import { RefundPanel } from "@/components/dashboard/refund-panel";
import { formatAttribution } from "@/lib/attribution";
import { isAwaitingStale } from "@/lib/order-staleness";
import { OrderMoneyCard } from "@/components/dashboard/order-money-card";
import { UpiVerifyPanel } from "@/components/dashboard/upi-verify-panel";
import { RegistrationAnswersCard } from "@/components/dashboard/registration-answers";
import {
  LiveOrderPaidAt,
  LiveOrderStatusBadge,
  OrderLiveProvider,
  OrderRefreshNote,
} from "@/components/dashboard/order-live-state";
import {
  NoAccessPanel,
  PageHeader,
  ROLE_LABELS,
  TicketStatusBadge,
} from "@/components/dashboard/states";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type Props = { params: Promise<{ id: string }> };

/** Orders are an internal ops surface with no per-event reader, so timestamps here render in
 * IST rather than the event's own timezone — unlike `EventTable`, which does the opposite for
 * good reason (an attendee-facing time must match the venue clock). Check-in times on the
 * attendee table below are the one exception: `formatDateTime(t.checkedInAt, order.eventTimezone)`
 * matches what door staff saw on the scanner. */
const IST = "Asia/Kolkata";

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const state = await loadDashboard();
  if (state.kind !== "ready" || !state.canManage) return { title: "Order" };
  const { id } = await params;
  const order = await loadOrder(state.session, id);
  return { title: order ? `Order ${order.reference}` : "Order" };
}

/**
 * `/dashboard/orders/[id]` — one order, its attendees, and the refund surface.
 *
 * An id belonging to another organization does not match `orgId: session.orgId` in
 * `loadOrder()`, so this 404s rather than 403ing and thereby confirming the order exists — the
 * same posture `/dashboard/events/[id]` already takes.
 *
 * `RefundPanel` is a client component so a refund can be issued without a full navigation;
 * everything server-rendered here (order status, ticket status) is brought current again with
 * `router.refresh()` inside that component once a refund actually lands.
 */
export default async function OrderDetailPage({ params }: Props) {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Orders are visible to managers and owners."
      />
    );
  }

  const { id } = await params;
  const order = await loadOrder(state.session, id);
  if (!order) notFound();

  const isOwner = state.session.role === "OWNER";
  // Skipped entirely for anyone below OWNER — `RefundPanel` shows nothing but a "not your role"
  // card to them anyway, and `GET /api/refunds` (the money-and-status half of the same surface)
  // enforces the identical floor.
  const offlineRefunds = isOwner ? await loadOfflineRefundState(state.session, id) : {};
  const answersState = await loadOrderRegistrationAnswers(state.session, id);
  const verificationHistory = await loadOrderVerificationHistory(state.session, id);
  // Null (a comp invite, an import, an untagged visit) renders nothing at all — never a
  // made-up "direct" or "invite" that would read as link data.
  const cameFrom = formatAttribution(order.attribution);

  return (
    <OrderLiveProvider>
    <div className="space-y-6">
      <PageHeader
        title={`Order ${order.reference}`}
        description={order.eventTitle}
        backHref="/dashboard/orders"
        backLabel="Orders"
        action={
          <LiveOrderStatusBadge
            status={order.status}
            paidAt={order.paidAt}
            awaitingStale={isAwaitingStale(order, new Date())}
          />
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>Order details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-[var(--ink-muted)]">Buyer</dt>
              <dd>
                {order.buyerName}
                <span className="block text-xs text-[var(--ink-muted)]">{order.buyerEmail}</span>
                {order.buyerPhone ? (
                  <span className="block text-xs text-[var(--ink-muted)]">{order.buyerPhone}</span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Placed</dt>
              <dd>{formatDateTime(order.createdAt, IST)}</dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Paid</dt>
              <dd>
                <LiveOrderPaidAt status={order.status} paidAt={order.paidAt} timeZone={IST} />
              </dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Total</dt>
              <dd className="numeric font-medium">{formatPaise(order.totalPaise)}</dd>
            </div>
            {cameFrom ? (
              <div className="sm:col-span-2 lg:col-span-4">
                <dt className="text-[var(--ink-muted)]">Came from</dt>
                <dd className="break-words">{cameFrom}</dd>
              </div>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      <OrderMoneyCard order={order} />

      <UpiVerifyPanel order={order} history={verificationHistory} />

      <Card>
        <CardHeader>
          <CardTitle>Attendees</CardTitle>
        </CardHeader>
        <OrderRefreshNote what="tickets" />
        <CardContent className="px-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Attendee</TableHead>
                  <TableHead>Ticket</TableHead>
                  <TableHead>Tier</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Checked in</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead>Transfer</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.tickets.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell>
                      <span className="block font-medium">{t.attendeeName}</span>
                      {t.attendeeEmail ? (
                        <span className="block text-xs text-[var(--ink-muted)]">{t.attendeeEmail}</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{t.code}</TableCell>
                    <TableCell>{t.tierName}</TableCell>
                    <TableCell>
                      <TicketStatusBadge status={t.status} />
                    </TableCell>
                    <TableCell className="text-sm text-[var(--ink-muted)]">
                      {t.checkedInAt ? formatDateTime(t.checkedInAt, order.eventTimezone) : "—"}
                    </TableCell>
                    <TableCell className="numeric text-right">{formatPaise(t.unitPricePaise)}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      <TicketTransfer ticket={t} timezone={order.eventTimezone} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <RegistrationAnswersCard
        orderId={order.id}
        state={answersState}
        tickets={order.tickets.map((t) => ({ id: t.id, attendeeName: t.attendeeName, code: t.code }))}
      />

      <DeliveryPanel order={order} />
      <WhatsAppPanel order={order} />

      {/* A refund needs money taken; the API refuses the rest, and showing the panel there only
          renders a refusal. Server-side checks are untouched. */}
      {order.status === "PAID" || order.refundedPaise > 0 ? (
        <RefundPanel order={order} isOwner={isOwner} offlineRefunds={offlineRefunds} />
      ) : null}
    </div>
    </OrderLiveProvider>
  );
}
