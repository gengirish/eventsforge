import { createHash } from "node:crypto";
import type { DeliveryOutcome, OrderDeliveryContext } from "@/lib/checkout";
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
 * The default is resolved by `fulfillOrder()` via a lazy import of `deliverOrder`, not by
 * self-registration — see the note on `resolveDeliveryHandler()`. The money path must not depend on
 * the email stack — a checkout unit test that transitively imported an SDK would be paying for
 * a network client it does not use.
 */

/** The base the ticket links are built on. Same variable the canonical URLs use. */
function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/**
 * A ticket email is the one artefact a buyer keeps, and its only content of value is a link.
 * A link to `localhost` is not a degraded email — it is a dead one, and the buyer has no way
 * to tell it apart from a real one until they tap it.
 *
 * `NEXT_PUBLIC_APP_URL` falls back to `http://localhost:3000` for local development, which is
 * right for rendering pages and catastrophic for sending mail. This turns that into a visible
 * delivery failure instead of a silent bad send.
 *
 * Not hypothetical: a manual `fulfillOrder()` retry run from a laptop mailed a real buyer a
 * `http://localhost:3000/t/…` link. Nothing in the system objected, because from its point of
 * view the send succeeded. The order was marked delivered and the log row said SENT.
 *
 * Deliberately not gated on NODE_ENV. The machine that made that mistake was in development;
 * the recipient was not.
 */
function unusableBaseUrl(base: string): string | null {
  let host: string;
  try {
    host = new URL(base).hostname.toLowerCase();
  } catch {
    return `NEXT_PUBLIC_APP_URL is not a valid URL (${base})`;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return `refusing to email ticket links pointing at ${base} — set NEXT_PUBLIC_APP_URL to the public origin`;
  }
  return null;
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

    // Before composing anything: a link the recipient cannot open is worse than no email,
    // because `deliveredAt` would be set and nobody would ever look again.
    const base = siteUrl();
    const unusable = unusableBaseUrl(base);
    if (unusable) return { ok: false, error: unusable };

    const links = tickets.map((t) => ({
      url: `${base}/t/${t.token}`,
      label: `${t.attendeeName} · ${t.ticketType.name} · ${t.code}`,
    }));

    const subject =
      tickets.length === 1
        ? `Your ticket for ${event.title}`
        : `Your ${tickets.length} tickets for ${event.title}`;

    /*
     * The resend notice. Two jobs, and the second is the load-bearing one.
     *
     * For the recipient: a second copy of a ticket email is confusing, and this says why it
     * arrived and that the earlier one is equally valid — the links are identical.
     *
     * For the system: this line is what makes `idempotencyKey` below differ from the key of the
     * email already delivered. AgentMail dedupes on that key for 24h, so without a body change a
     * resend inside a day is accepted, silently dropped, and still reported as delivered. See
     * `OrderDeliveryContext.resendAt` for why the stamp carries seconds.
     */
    const resendNotice = ctx.resendAt
      ? `Resent on ${new Intl.DateTimeFormat("en-IN", {
          timeZone: event.timezone,
          dateStyle: "medium",
          timeStyle: "medium",
        }).format(ctx.resendAt)} at your organiser's request. If you already have this email, either copy works — it is the same ticket.`
      : null;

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
      ...(resendNotice ? [``, resendNotice] : []),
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
      resendNotice,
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
        /*
         * Keyed on the order **and the content**.
         *
         * The order id alone dedupes a retry-after-timeout correctly — same message, no second
         * email — but it also blocks a *corrective* resend for the full 24h key lifetime, which
         * is exactly wrong when the first send went out with a broken link. That happened: a
         * buyer received localhost ticket URLs and the fix could not be mailed to them.
         *
         * Hashing the body makes the distinction the right one. Identical content is the same
         * message and stays deduped; content that genuinely differs is a different message and
         * sends. Nothing here can produce a duplicate of an email the buyer already has.
         */
        idempotencyKey: `order-${ctx.orderId}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`,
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
  resendNotice: string | null;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  // The brand palette, hard-coded. An email cannot read CSS custom properties, so these are
  // the DESIGN.md values written out — canvas #0a0b1e, surface #111827, ink #e5e7eb,
  // muted #a8b0c0, forge #f59e0b.
  const FONT = "-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif";

  const ticketBlocks = v.links
    .map(
      (l) => `
      <tr><td style="padding:14px 0;border-bottom:1px solid #23263a;">
        <div style="font:600 14px/1.4 ${FONT};color:#a8b0c0;">${esc(l.label)}</div>
        <a href="${esc(l.url)}" style="display:inline-block;margin-top:10px;padding:13px 24px;background:#6d28d9;color:#ffffff;font:700 15px/1 ${FONT};text-decoration:none;border-radius:999px;">View ticket &amp; QR</a>
      </td></tr>`
    )
    .join("");

  /*
   * Solid violet on the button, not the brand's gradient. Outlook renders through Word and
   * drops CSS gradients entirely, which would leave white text on a transparent background —
   * an invisible call to action on the one email that matters. #6d28d9 is 7.10:1 with white.
   *
   * `color-scheme`/`supported-color-schemes` tell clients this design is already dark so they
   * do not "helpfully" invert it into something unreadable.
   */
  return `<!doctype html>
<html><head><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:24px;background:#0a0b1e;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#111827;border:1px solid #23263a;border-radius:16px;">
    <tr><td style="padding:28px;">
      <p style="margin:0 0 14px;font:800 18px/1.2 ${FONT};color:#e5e7eb;">Events<span style="color:#f59e0b;">Forge</span></p>
      <p style="margin:0 0 4px;font:700 11px/1.2 ${FONT};letter-spacing:.1em;text-transform:uppercase;color:#a8b0c0;">Your tickets</p>
      <h1 style="margin:0 0 16px;font:700 24px/1.25 ${FONT};color:#e5e7eb;">${esc(v.eventTitle)}</h1>
      <p style="margin:0 0 20px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Hi ${esc(v.buyerName)}, your ${v.links.length === 1 ? "ticket is" : "tickets are"} confirmed.
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font:400 14px/1.6 ${FONT};color:#e5e7eb;">
        <tr><td style="padding:2px 0;color:#a8b0c0;width:80px;">When</td><td>${esc(v.when)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Where</td><td>${esc(v.where)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Order</td><td>${esc(v.reference)}</td></tr>
        ${v.totalPaise > 0 ? `<tr><td style="padding:2px 0;color:#a8b0c0;">Paid</td><td>${esc(formatPaise(v.totalPaise))}</td></tr>` : ""}
      </table>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-top:20px;">${ticketBlocks}</table>
      <p style="margin:20px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">
        Open the link on your phone and show the QR code at the door. Screenshot it — it works without a connection.
        Keep these links private; each one is a ticket.
      </p>
      ${v.resendNotice ? `<p style="margin:16px 0 0;padding:12px 14px;background:#0a0b1e;border:1px solid #23263a;border-radius:10px;font:400 13px/1.6 ${FONT};color:#a8b0c0;">${esc(v.resendNotice)}</p>` : ""}
      ${v.supportEmail ? `<p style="margin:12px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">Questions? <a href="mailto:${esc(v.supportEmail)}" style="color:#a685ff;">${esc(v.supportEmail)}</a></p>` : ""}
      <p style="margin:20px 0 0;font:600 13px/1.6 ${FONT};color:#e5e7eb;">— ${esc(v.orgName)}</p>
    </td></tr>
  </table>
</body></html>`;
}

/**
 * Exported, not self-registered. `fulfillOrder()` imports this module lazily and calls
 * `deliverOrder` directly — registration by side effect does not survive per-route bundling,
 * where the writer and the reader end up holding different module instances. See the note on
 * `resolveDeliveryHandler()` in src/lib/checkout.ts.
 */
export { deliverOrder };
