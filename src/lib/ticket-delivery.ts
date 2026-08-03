import {
  setOrderDeliveryHandler,
  type DeliveryOutcome,
  type OrderDeliveryContext,
} from "@/lib/checkout";
import { formatPaise } from "@/components/format";
import { notify } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";

/**
 * The delivery implementation `fulfillOrder()` calls after a payment commits — the seam
 * `setOrderDeliveryHandler` exists for.
 *
 * **Everything here runs after the transaction, and none of it may fail a paid order.** The
 * handler returns a `DeliveryOutcome`; `fulfillOrder` writes a failure to `Order.deliveryError`
 * and leaves the tickets valid regardless. A ticket is valid at `/t/[token]` whether or not the
 * email ever arrived, which is the property that lets `POST /api/admin/retry-delivery` be a
 * safe operation rather than a risky one.
 *
 * Registration is a side effect of importing this module, which is why it is imported from
 * `src/instrumentation.ts` rather than from `checkout.ts`. The money path must never depend on
 * the email stack — a checkout unit test that transitively imported an SDK would be paying for
 * a network client it does not use.
 */

/** The base the ticket links are built on. Same variable the canonical URLs use. */
function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/**
 * Send the buyer their tickets.
 *
 * One email per order, not per ticket. A family of four buying together wants one message with
 * four links, and four separate emails to the same address is how a transactional sender earns
 * a spam complaint.
 */
async function deliverOrder(ctx: OrderDeliveryContext): Promise<DeliveryOutcome> {
  try {
    // Read the tickets by the ids the caller already resolved, so this cannot pick up a
    // ticket minted by some other order in a race.
    const tickets = await prisma.ticket.findMany({
      where: { id: { in: ctx.ticketIds } },
      select: {
        token: true,
        code: true,
        attendeeName: true,
        ticketType: { select: { name: true } },
      },
      orderBy: { code: "asc" },
    });

    if (tickets.length === 0) {
      return { ok: false, error: "No tickets found for this order" };
    }

    const event = await prisma.event.findUnique({
      where: { id: ctx.eventId },
      select: { title: true, slug: true, startsAt: true, timezone: true, venueName: true, isOnline: true },
    });
    if (!event) return { ok: false, error: "Event not found" };

    const org = await prisma.organization.findUnique({
      where: { id: ctx.orgId },
      select: { name: true, supportEmail: true },
    });

    const when = new Intl.DateTimeFormat("en-IN", {
      timeZone: event.timezone,
      dateStyle: "full",
      timeStyle: "short",
    }).format(event.startsAt);

    const where = event.isOnline ? "Online" : (event.venueName ?? "Venue to be announced");
    const base = siteUrl();

    const links = tickets.map((t) => ({
      url: `${base}/t/${t.token}`,
      label: `${t.attendeeName} · ${t.ticketType.name} · ${t.code}`,
    }));

    const subject =
      tickets.length === 1
        ? `Your ticket for ${event.title}`
        : `Your ${tickets.length} tickets for ${event.title}`;

    const text = [
      `Hi ${ctx.buyerName},`,
      ``,
      `Your ${tickets.length === 1 ? "ticket is" : "tickets are"} confirmed for ${event.title}.`,
      ``,
      `When: ${when}`,
      `Where: ${where}`,
      `Order: ${ctx.reference}`,
      ctx.totalPaise > 0 ? `Paid: ${formatPaise(ctx.totalPaise)}` : `Free event`,
      ``,
      tickets.length === 1 ? `Your ticket:` : `Your tickets:`,
      ...links.map((l) => `  ${l.label}\n  ${l.url}`),
      ``,
      `Open the link on your phone and show the QR code at the door. Screenshot it — it works`,
      `without a connection.`,
      ``,
      `Keep these links private; each one is a ticket.`,
      org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
      ``,
      `— ${org?.name ?? "EventsForge"}`,
    ].join("\n");

    const html = renderHtml({
      buyerName: ctx.buyerName,
      eventTitle: event.title,
      when,
      where,
      reference: ctx.reference,
      totalPaise: ctx.totalPaise,
      links,
      orgName: org?.name ?? "EventsForge",
      supportEmail: org?.supportEmail ?? null,
    });

    const result = await notify(
      {
        orgId: ctx.orgId,
        name: ctx.buyerName,
        email: ctx.buyerEmail,
        phone: ctx.buyerPhone,
        // WhatsApp stays off until the hub is wired and the buyer has opted in. There is no
        // opt-in column on Order yet, so this is explicitly false rather than assumed.
        whatsappOptIn: false,
      },
      "TICKET_ISSUED",
      {
        subject,
        text,
        html,
        // Stable per order: a retry after a timeout returns the original message and sends no
        // second email. Keyed on the order, not the attempt.
        idempotencyKey: `order-${ctx.orderId}-tickets`,
      },
      { orderId: ctx.orderId }
    );

    if (!result.delivered) {
      const reason = result.outcomes.map((o) => `${o.channel}: ${o.error ?? "failed"}`).join("; ");
      return { ok: false, error: reason || "No channel delivered" };
    }

    return { ok: true };
  } catch (err) {
    // Belt and braces. fulfillOrder catches too, but a handler that throws would lose the
    // specific reason on its way up.
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Deliberately plain HTML: tables, inline styles, no external CSS and no images.
 *
 * Email clients are not browsers — Gmail strips `<style>` blocks, Outlook renders through Word,
 * and a remote image is blocked by default and would make the ticket link look like a tracking
 * pixel to a spam filter. The one job is that the link is obvious and tappable on a phone.
 */
function renderHtml(v: {
  buyerName: string;
  eventTitle: string;
  when: string;
  where: string;
  reference: string;
  totalPaise: number;
  links: { url: string; label: string }[];
  orgName: string;
  supportEmail: string | null;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const ticketBlocks = v.links
    .map(
      (l) => `
      <tr><td style="padding:12px 0;border-bottom:1px solid #ddd9d0;">
        <div style="font:600 14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;color:#56524c;">${esc(l.label)}</div>
        <a href="${esc(l.url)}" style="display:inline-block;margin-top:8px;padding:12px 20px;background:#c6f24e;color:#0c0b0a;font:700 15px/1 -apple-system,Segoe UI,Roboto,sans-serif;text-decoration:none;border:2px solid #0c0b0a;border-radius:10px;">View ticket &amp; QR</a>
      </td></tr>`
    )
    .join("");

  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f5f1;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:2px solid #0c0b0a;border-radius:16px;">
    <tr><td style="padding:28px;">
      <p style="margin:0 0 4px;font:700 11px/1.2 -apple-system,Segoe UI,Roboto,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#56524c;">Your tickets</p>
      <h1 style="margin:0 0 16px;font:700 24px/1.2 -apple-system,Segoe UI,Roboto,sans-serif;color:#0c0b0a;">${esc(v.eventTitle)}</h1>
      <p style="margin:0 0 20px;font:400 15px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:#56524c;">
        Hi ${esc(v.buyerName)}, your ${v.links.length === 1 ? "ticket is" : "tickets are"} confirmed.
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font:400 14px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:#0c0b0a;">
        <tr><td style="padding:2px 0;color:#56524c;width:80px;">When</td><td>${esc(v.when)}</td></tr>
        <tr><td style="padding:2px 0;color:#56524c;">Where</td><td>${esc(v.where)}</td></tr>
        <tr><td style="padding:2px 0;color:#56524c;">Order</td><td>${esc(v.reference)}</td></tr>
        ${v.totalPaise > 0 ? `<tr><td style="padding:2px 0;color:#56524c;">Paid</td><td>${esc(formatPaise(v.totalPaise))}</td></tr>` : ""}
      </table>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-top:20px;">${ticketBlocks}</table>
      <p style="margin:20px 0 0;font:400 13px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:#56524c;">
        Open the link on your phone and show the QR code at the door. Screenshot it — it works without a connection.
        Keep these links private; each one is a ticket.
      </p>
      ${v.supportEmail ? `<p style="margin:12px 0 0;font:400 13px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:#56524c;">Questions? <a href="mailto:${esc(v.supportEmail)}" style="color:#0c0b0a;">${esc(v.supportEmail)}</a></p>` : ""}
      <p style="margin:20px 0 0;font:600 13px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:#0c0b0a;">— ${esc(v.orgName)}</p>
    </td></tr>
  </table>
</body></html>`;
}

/** Registered on import. `src/instrumentation.ts` is what pulls this module in. */
setOrderDeliveryHandler(deliverOrder);

export { deliverOrder };
