import { createHash } from "node:crypto";
import QRCode from "qrcode";
import type { DeliveryOutcome, OrderDeliveryContext } from "@/lib/checkout";
import { formatPaise, formatStampLine } from "@/components/format";
import { getCity } from "@/lib/constants";
import { groupByCurrentHolder } from "@/lib/delivery-recipients";
import { EMAIL_FONT, emailShell, escHtml } from "@/lib/email-shell";
import { mapsDirectionsUrl } from "@/lib/maps";
import { signMealCouponQr } from "@/lib/meal-coupons";
import { notify } from "@/lib/notifications";
import type { EmailAttachment } from "@/lib/agentmail";
import { prisma } from "@/lib/prisma";
import { renderLabelledQrPng, type TicketLabel } from "@/lib/qr-label";
import { ensureReceiptToken } from "@/lib/receipts";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import { isTicketSigningConfigured, signTicketQr } from "@/lib/tickets";
import { scheduleOrderWhatsApp } from "@/lib/whatsapp-outbox";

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

/**
 * Send each current holder their tickets.
 *
 * One email per **holder**, not per ticket and not per order. A family of four buying together
 * wants one message with four links, and four separate emails to the same address is how a
 * transactional sender earns a spam complaint — so an attendee address collected at checkout does
 * not split the send. Only a claimed hand-over does; see `groupByCurrentHolder`.
 *
 * **A transferred ticket must never appear in the buyer's copy.** `claimTransfer()` rotates
 * `Ticket.token` for the express purpose of killing the previous holder's link, and this email is
 * built out of `/t/{token}` — so mailing the whole order to the buyer after a hand-over would post
 * the new holder's live bearer credential straight back to the person it was just taken from, and
 * do it again on every resend. Grouping is what stops that.
 */
async function deliverOrder(ctx: OrderDeliveryContext): Promise<DeliveryOutcome> {
  try {
    // Read the tickets by the ids the caller already resolved, so this cannot pick up a
    // ticket minted by some other order in a race.
    const tickets = await prisma.ticket.findMany({
      where: { id: { in: ctx.ticketIds } },
      select: {
        id: true,
        token: true,
        code: true,
        attendeeName: true,
        // The current holder's address, kept live by claimTransfer(). Only consulted for a ticket
        // that actually changed hands — see groupByCurrentHolder.
        attendeeEmail: true,
        ticketType: { select: { name: true } },
        // Has this ticket ever changed hands? One row is enough to know.
        transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } },
      },
      orderBy: { code: "asc" },
    });

    if (tickets.length === 0) {
      return { ok: false, error: "No tickets found for this order" };
    }

    /*
     * Meal coupons, for the tickets whose tier included one.
     *
     * Read by ticket id, exactly like the tickets themselves, so a coupon minted against some
     * other order can never be attached to this email. Minted in the same transaction as the
     * tickets, so by the time delivery runs they either exist or the tier did not include a
     * meal — there is no third state to wait for.
     *
     * `MealCoupon_ticketId_key` guarantees at most one per ticket, which is what lets this be a
     * flat map rather than a list per ticket. A second coupon on one ticket is a second dinner.
     */
    const coupons = await prisma.mealCoupon.findMany({
      where: { ticketId: { in: ctx.ticketIds } },
      select: { id: true, code: true, ticketId: true },
    });
    const couponByTicket = new Map(coupons.map((c) => [c.ticketId, c]));

    const event = await prisma.event.findUnique({
      where: { id: ctx.eventId },
      select: {
        title: true,
        slug: true,
        startsAt: true,
        timezone: true,
        venueName: true,
        isOnline: true,
        // Everything `MapPlace` needs for `mapsDirectionsUrl()` — the same keyless "Get
        // directions" link `/e/[slug]` and `/t/[token]` already build, so a URL that opens
        // Google Maps and hands off to a phone's Maps app is available here too, at the
        // moment an attendee is most likely to need it and least likely to be sitting at a
        // laptop.
        venueAddress: true,
        city: true,
        state: true,
        pincode: true,
        latitude: true,
        longitude: true,
        // Ticket holders only — and every recipient of this email is one, which is the only
        // reason it may be read here. See the schema note on `Event.attendeeGroupUrl`.
        attendeeGroupUrl: true,
      },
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

    /*
     * "Get directions", keyless — the same `mapsDirectionsUrl()` used on `/e/[slug]` and
     * `/t/[token]`. Not reimplemented here: `venueQuery()` inside it already prefers
     * coordinates over address text and treats latitude/longitude 0 as real, so this call is
     * the whole of the logic rather than a second copy of it.
     *
     * `city` on `Event` is a lowercase slug ("bengaluru"), not a display label — `getCity()`
     * resolves it the same way `Where()` on the event page does. An unrecognised or missing
     * slug degrades to `cityLabel: undefined` rather than leaking the slug into the geocoder
     * query, which is a worse input than simply omitting it.
     *
     * `mapsDirectionsUrl()` returns null for an online event and for one with nothing
     * locatable at all (no coordinates, no venue name, no address, no city) — in both cases
     * this stays null and no directions line is ever printed. A URL with an empty
     * `destination=` opens Maps on nothing and looks like it worked, which is worse than
     * printing nothing.
     */
    const cityLabel = event.city ? getCity(event.city)?.label : undefined;
    const directionsUrl = mapsDirectionsUrl({
      isOnline: event.isOnline,
      venueName: event.venueName,
      venueAddress: event.venueAddress,
      cityLabel,
      state: event.state,
      pincode: event.pincode,
      latitude: event.latitude,
      longitude: event.longitude,
    });

    // Before composing anything: a link the recipient cannot open is worse than no email,
    // because `deliveredAt` would be set and nobody would ever look again.
    const base = siteUrl();
    const unusable = unusableBaseUrl(base);
    if (unusable) return { ok: false, error: unusable };

    /*
     * WhatsApp, through the Omnly outbox (`src/lib/whatsapp-outbox.ts`). One synchronous call that
     * returns at once: the enqueue and the send both run after the response has gone out
     * (`after()`), so a payment webhook never waits on — or fails because of — WhatsApp. Each row is
     * keyed, so a replayed webhook, a reconcile retry and a dashboard resend all land on the rows
     * the first call wrote. Placed after the link guard above for the same reason that guard
     * exists: a ticket button pointing at a token this deployment cannot serve is a dead link.
     */
    scheduleOrderWhatsApp(ctx.orderId);

    /*
     * The QR travels IN the email, as an inline `cid:` image.
     *
     * The link below still ships and is still the durable ticket — it shows check-in state,
     * it survives a transfer, and it is what a blocked or stripped image degrades to. But at a
     * door with no signal the attendee should not have to load a web page at all, and every tap
     * between them and the code is one more thing to fail in a queue.
     *
     * `renderQrAttachments` returns an empty list when signing is unconfigured; the email then
     * degrades to exactly what it sent before rather than failing.
     */
    /*
     * A ticket that has changed hands gets NO inline QR — link only.
     *
     * The QR is keyed on the ticket id and survives a transfer, which is what keeps offline
     * manifests working. The cost is that a QR sitting in an inbox keeps scanning after its
     * owner has passed the ticket on. Emailing another copy to the new holder would add a second
     * permanently-valid image, and every later resend would add another.
     *
     * This does NOT retract the copy the original holder already has — that email was sent
     * before the transfer and cannot be recalled. It caps the blast radius rather than closing
     * it; check-in is single-use and the door shows the *current* holder's name (kept fresh by
     * the manifest delta), which remain the actual defences. PRODUCTION-HARDENING §1.7.
     */
    /*
     * The meal coupon follows the same rule, and for a sharper reason. A coupon that has changed
     * hands and is still sitting as an image in the previous holder's inbox is a free dinner for
     * somebody who is not coming — and unlike admission, nobody at a buffet is checking a name.
     * The redemption latch is single-use either way, but the person who redeems first wins, so
     * the fewer permanently-valid copies exist, the better. Link-only for a transferred ticket
     * covers both credentials because both are keyed off the same filter.
     */
    const transferred = new Set(tickets.filter((t) => t.transfers.length > 0).map((t) => t.id));
    const qrs = await renderQrAttachments(
      tickets.filter((t) => !transferred.has(t.id)),
      event,
      couponByTicket
    );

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

    const byId = new Map(tickets.map((t) => [t.id, t]));
    const { groups, orphans } = groupByCurrentHolder(
      tickets.map((t) => ({
        id: t.id,
        attendeeName: t.attendeeName,
        attendeeEmail: t.attendeeEmail,
        transferred: transferred.has(t.id),
      })),
      { name: ctx.buyerName, email: ctx.buyerEmail }
    );

    /*
     * The payment receipt, for the buyer's copy only. Never a new holder's: the receipt says what
     * the buyer paid, which is why it has its own token instead of reusing `Ticket.token`.
     * `ensureReceiptToken()` never throws — a null here costs the link, not the email — and the
     * token is stable once minted, so a retry composes the same body and keeps its idempotency key.
     */
    const receiptToken =
      ctx.totalPaise > 0 && groups.some((g) => g.isBuyer)
        ? await ensureReceiptToken(ctx.orderId)
        : null;
    const receiptUrl = receiptToken ? `${base}/receipt/${receiptToken}` : null;

    const failures: string[] = [];
    const recipients: string[] = [];

    for (const group of groups) {
      const mine = group.ticketIds.map((id) => byId.get(id)!);

      const links = mine.map((t) => {
        const rendered = qrs.get(t.id);
        const qr = rendered?.ticket ?? null;
        const meal = rendered?.meal ?? null;
        const coupon = couponByTicket.get(t.id) ?? null;
        return {
          url: `${base}/t/${t.token}`,
          label: `${t.attendeeName} · ${t.ticketType.name} · ${t.code}`,
          cid: qr?.contentId ?? null,
          // The rendered PNG's own dimensions — labelled (360×456) or the square fallback
          // (315×315 at today's module count) — so `renderHtml` can scale the `<img>`
          // correctly instead of assuming one fixed shape for both branches.
          qrWidth: qr?.width ?? null,
          qrHeight: qr?.height ?? null,
          /*
           * The second credential. `mealCode` is present whenever the tier included a meal, even
           * if the image could not be rendered or the ticket was transferred — the printed code
           * is the typable fallback a counter uses when a camera will not focus, so it must not
           * disappear along with the picture.
           */
          mealCode: coupon?.code ?? null,
          mealCid: meal?.contentId ?? null,
          mealWidth: meal?.width ?? null,
          mealHeight: meal?.height ?? null,
          transferred: transferred.has(t.id),
        };
      });

      const subject =
        mine.length === 1
          ? `Your ticket for ${event.title}`
          : `Your ${mine.length} tickets for ${event.title}`;

      // Both credentials for every ticket in this group, in one flat list. A ticket with a meal
      // contributes two parts with two distinct content ids — sharing one would resolve every
      // `<img>` to whichever part the client saw last, which is how somebody ends up showing
      // their dinner coupon at the door.
      const attachments = mine.flatMap((t) => {
        const rendered = qrs.get(t.id);
        if (!rendered) return [];
        return rendered.meal
          ? [rendered.ticket.attachment, rendered.meal.attachment]
          : [rendered.ticket.attachment];
      });

      /*
       * The QR sentence is conditional because a hand-over group has no QR at all — every ticket
       * in it changed hands, and a transferred ticket is link-only by the rule above. Telling
       * somebody their code is in an email that does not contain one sends them looking for a
       * missing image instead of tapping the link that works.
       */
      /*
       * Two QR codes in one email is a usability hazard: at a food counter someone will hold up
       * the entry code, be refused, and conclude the system is broken. Three things guard
       * against that and all three are needed — the caption baked into each image (line 1 of the
       * meal one reads "Meal coupon · …"), the `-M` suffix on the coupon's printed code, and
       * this sentence saying plainly that the two are not interchangeable.
       */
      const hasMeal = links.some((l) => l.mealCid !== null);

      const qrLines =
        attachments.length > 0
          ? [
              `Your QR code is in this email — show it at the door. If your email app is not showing`,
              `images, open the link above instead.`,
              ...(hasMeal
                ? [
                    ``,
                    `A meal is included with some of these tickets. Those carry a SECOND code,`,
                    `captioned "Meal coupon" and ending in -M. Show that one at the food counter —`,
                    `the entry code will not work there, and the meal code will not open the door.`,
                  ]
                : []),
            ]
          : [`Open the link above to show your QR code at the door.`];

      const text = [
        `Hi ${group.name},`,
        ``,
        `Your ${mine.length === 1 ? "ticket is" : "tickets are"} confirmed for ${event.title}.`,
        ``,
        `When: ${when}`,
        `Where: ${where}`,
        ...(directionsUrl ? [`Get directions: ${directionsUrl}`] : []),
        `Order: ${ctx.reference}`,
        // Only the buyer paid. Quoting the order total to somebody who was handed a ticket tells
        // them what a stranger spent, and invites "but I paid nothing" on a refund request.
        ...(group.isBuyer ? [ctx.totalPaise > 0 ? `Paid: ${formatPaise(ctx.totalPaise)}` : `Free event`] : []),
        ...(group.isBuyer && receiptUrl ? [`Payment receipt: ${receiptUrl}`] : []),
        ``,
        mine.length === 1 ? `Your ticket:` : `Your tickets:`,
        ...links.map((l) =>
          l.mealCode
            ? `  ${l.label}\n  ${l.url}\n  Meal coupon: ${l.mealCode}`
            : `  ${l.label}\n  ${l.url}`
        ),
        ``,
        ...qrLines,
        // After the QR instructions: getting in is what this email is for, the group is the
        // follow-up. Absent entirely when the organizer set no link.
        ...(event.attendeeGroupUrl
          ? [``, `Join the attendees' group for updates:`, `  ${event.attendeeGroupUrl}`]
          : []),
        ``,
        `Keep your ticket links private; each one is a ticket.`,
        ...(resendNotice ? [``, resendNotice] : []),
        org?.supportEmail ? `\nQuestions? ${org.supportEmail}` : ``,
        ``,
        `— ${org?.name ?? "EventsForge"}`,
      ].join("\n");

      const html = renderHtml({
        buyerName: group.name,
        eventTitle: event.title,
        when,
        where,
        directionsUrl,
        groupUrl: event.attendeeGroupUrl,
        reference: ctx.reference,
        totalPaise: group.isBuyer ? ctx.totalPaise : 0,
        receiptUrl: group.isBuyer ? receiptUrl : null,
        links,
        hasQr: attachments.length > 0,
        hasMeal,
        orgName: org?.name ?? "EventsForge",
        supportEmail: org?.supportEmail ?? null,
        resendNotice,
      });

      const result = await notify(
        {
          orgId: ctx.orgId,
          name: group.name,
          email: group.email,
          // The buyer's phone belongs to the buyer. A new holder has no phone on this order, and
          // WhatsApp is off either way — but passing the buyer's number under someone else's name
          // is the kind of thing that becomes a real message the day the hub is wired.
          phone: group.isBuyer ? ctx.buyerPhone : null,
          // Off for `notify()`'s WhatsApp channel (the IntelliForge hub) — but no longer off for
          // WhatsApp. Automatic WhatsApp on payment was reversed on purpose (2026-12-06, the Omnly
          // brief): it now goes through `scheduleOrderWhatsApp()` above, which sends approved
          // per-type templates to a buyer who ticked the checkout box
          // (`NotificationPreference.whatsappOptIn`, with its date), only while
          // `WHATSAPP_NOTIFICATIONS_ENABLED` is on. Turning this flag on as well would send a
          // second, hub-routed copy of the same ticket.
          whatsappOptIn: false,
        },
        "TICKET_ISSUED",
        {
          subject,
          text,
          html,
          /*
           * Keyed on the order, the recipient **and the content**.
           *
           * The order id alone dedupes a retry-after-timeout correctly — same message, no second
           * email — but it also blocks a *corrective* resend for the full 24h key lifetime, which
           * is exactly wrong when the first send went out with a broken link. That happened: a
           * buyer received localhost ticket URLs and the fix could not be mailed to them.
           *
           * Hashing the body makes the distinction the right one. Identical content is the same
           * message and stays deduped; content that genuinely differs is a different message and
           * sends. Nothing here can produce a duplicate of an email the recipient already has.
           *
           * The address is hashed in as well as the body. Two holders' emails already differ by
           * their links, so this changes nothing today — but it means a future body that happens
           * to render identically for two recipients cannot have one of them silently swallowed
           * as a duplicate of the other.
           *
           * Adding the "Get directions" line changed `text`/`html` for every venue that has one,
           * which changed this hash for every such order. That is expected, not a regression: a
           * key derived from the body must move when the body genuinely does, and a stale key
           * pinned to the pre-directions copy would just re-deliver the old email forever. Nobody
           * had received the new copy yet, so there is nothing to dedupe against.
           */
          idempotencyKey: `order-${ctx.orderId}-${createHash("sha256")
            .update(`${group.email.trim().toLowerCase()}\n${text}`)
            .digest("hex")
            .slice(0, 16)}`,
          attachments,
        },
        { orderId: ctx.orderId }
      );

      if (result.delivered) {
        recipients.push(group.email);
      } else {
        const reason = result.outcomes.map((o) => `${o.channel}: ${o.error ?? "failed"}`).join("; ");
        failures.push(`${group.email}: ${reason || "no channel delivered"}`);
      }
    }

    for (const orphan of orphans) {
      failures.push(`ticket ${orphan.id}: transferred, but the new holder has no email on record`);
    }

    /*
     * Partial success is reported as failure, and the successful copies still went.
     *
     * `fulfillOrder()` records one `deliveryError` for the order, so a send that reached two of
     * three holders must not read as delivered — the third is the one somebody has to chase. The
     * error names the addresses that failed so the organizer knows which. A retry re-sends to
     * everyone, and the holders who already have the mail are protected by the idempotency key
     * rather than by bookkeeping.
     */
    if (failures.length > 0) {
      return { ok: false, error: failures.join("; "), recipients };
    }

    return { ok: true, recipients };
  } catch (err) {
    // Belt and braces. fulfillOrder catches too, but a handler that throws would lose the
    // specific reason on its way up.
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}


/** One rendered inline image: the bytes, the cid the `<img>` points at, and its true size. */
type RenderedQr = {
  contentId: string;
  attachment: EmailAttachment;
  width: number;
  height: number;
};

/**
 * Render one signed payload into one inline PNG attachment.
 *
 * **One renderer, two credentials.** The entry ticket and the meal coupon differ only in the
 * payload handed in and the caption baked on top; everything below — the labelled render, the
 * plain-QR fallback, the quiet zone, the integer px-per-module, the size arithmetic — is
 * identical and must stay that way. A second copy of it for coupons would drift, and the way it
 * would drift is precisely the way this codebase has already been bitten: a `width:` instead of
 * a `scale:`, a `margin: 1` instead of a 4-module quiet zone, and a code that decodes on the
 * developer's screen and not on a caterer's phone in a dim hall.
 *
 * Throws only what the caller catches — see `renderQrAttachments`.
 */
async function renderQrPart(
  payload: string,
  label: TicketLabel,
  ids: { contentId: string; filename: string }
): Promise<RenderedQr> {
  const labelled = await renderLabelledQrPng(payload, label);

  let png: Buffer;
  let width: number;
  let height: number;
  if (labelled) {
    ({ png, width, height } = labelled);
  } else {
    // Fallback: today's plain, unlabelled QR — reached when the label cannot be drawn
    // (`renderLabelledQrPng` already reported why). An unlabelled QR scans; a missing one
    // does not, so this must not throw either. This is the *degraded* path, so it must not
    // also be the sloppier one.
    //
    // It degrades worse for a meal coupon than for a ticket, and knowingly: with no caption
    // the two images are two anonymous squares. The printed `-M` code in the body is what
    // still distinguishes them, which is why `mealCode` is threaded through independently of
    // whether the picture rendered.
    const margin = 4;
    // `scale` (px per module), never `width`. A fixed pixel width divides evenly into an
    // exact module grid for exactly one lucky symbol version — the old `width: 320` was
    // 320/45 = 7.11px/module, which `qrcode` resolves by nearest-neighbour into modules
    // unevenly 7 or 8px wide. `scale` *is* px-per-module, so it is exact at any version by
    // construction, the same reasoning `qr-label/geometry.ts` used to ban `width:` there.
    const scale = 7;
    png = await QRCode.toBuffer(payload, {
      type: "png",
      errorCorrectionLevel: "M",
      // 4, not 1: ISO/IEC 18004 requires four modules of light quiet zone, and `margin: 1`
      // only ever survived because the white tile's `padding:12px` supplied the rest
      // optically. Now that the labelled renderer draws its own correct quiet zone, leaving
      // this fallback at 1 would make the *degraded* image the less scannable of the two.
      margin,
      scale,
      // Pure black on pure white — maximum luminance separation is the only thing a cheap
      // camera in bad light cares about. Deliberately not the brand ink.
      color: { dark: "#000000FF", light: "#FFFFFFFF" },
    });
    // The true rendered size, not an assumption — `renderHtml`'s `<img>` arithmetic scales
    // off whatever is returned here. Computed the same way `qr-label/svg.ts` sizes its own
    // canvas: `QRCode.create` gives the symbol's module count `N`; total side length is
    // `(N + 2×margin) modules`, times `scale` px/module. At today's 37-module payload that
    // is (37+8)×7 = 315px square — smaller than the old hardcoded 320, and exact.
    const modules = QRCode.create(payload, { errorCorrectionLevel: "M" }).modules.size;
    width = (modules + margin * 2) * scale;
    height = width;
  }

  return {
    contentId: ids.contentId,
    attachment: {
      filename: ids.filename,
      contentType: "image/png",
      content: png.toString("base64"),
      contentId: ids.contentId,
      disposition: "inline",
    },
    width,
    height,
  };
}

/**
 * The inline images for a ticket: its entry QR, and its meal coupon QR when the tier included
 * one. Keyed by ticket id.
 *
 * **Never throws and never fails the send.** A missing QR degrades the email to the link-only
 * version it was before — which still works — whereas an exception here would fail delivery of a
 * ticket that is otherwise perfectly valid. Same posture as `renderQr()` on `/t/[token]`, which
 * returns null rather than 500-ing a page someone is holding up at a door.
 *
 * Returns an empty map when `TICKET_SIGNING_SECRET` is unset: `signTicketQr()` answers null, and
 * an email carrying an unverifiable code would be worse than one carrying none.
 *
 * The label lives one level up — `renderLabelledQrPng()` bakes a three-line caption (title,
 * date, `{attendee} · {tier} · {code}`) plus the platform credit into the PNG bytes, so a
 * forwarded or saved image still identifies itself and still says who issued it. This module builds the `TicketLabel` from data the caller already has (no
 * Prisma select widening needed) and never sees `TICKET_SIGNING_SECRET` itself — it hands the
 * already-signed payload to `qr-label`, which only ever sees the finished string.
 *
 * ── Two codes in one email, and how a human tells them apart ─────────────────
 *
 * The caption's first line is the discriminator: the entry ticket's is the event title, the
 * coupon's is `Meal coupon · {title}`. Line 1 is the largest text on the plate and truncation
 * cuts the *tail*, so the words "Meal coupon" survive on any title length — which is what makes
 * this work on a saved screenshot with no email around it. Line 3 differs too, by the `-M` on
 * the code, but a two-character difference is not something anyone reads in a queue.
 */
async function renderQrAttachments(
  tickets: readonly { id: string; code: string; attendeeName: string; ticketType: { name: string } }[],
  event: { title: string; startsAt: Date; timezone: string },
  couponByTicket: ReadonlyMap<string, { id: string; code: string }>
): Promise<Map<string, { ticket: RenderedQr; meal: RenderedQr | null }>> {
  const out = new Map<string, { ticket: RenderedQr; meal: RenderedQr | null }>();
  if (!isTicketSigningConfigured()) return out;

  // One event, one stamp line — computed once rather than per ticket.
  const stamp = formatStampLine(event.startsAt.toISOString(), event.timezone);

  for (const ticket of tickets) {
    try {
      const payload = signTicketQr(ticket.id);
      if (!payload) continue;

      const label: TicketLabel = {
        title: event.title,
        stamp,
        // The " · " separator (space, U+00B7, space) is the exact string the library's
        // Unicode coverage gate splits on to degrade a non-Latin attendee name to
        // "{tier} · {code}" — the same separator `l.label` already uses above, so this is a
        // no-op with it, not a second definition that could drift out of sync.
        ident: `${ticket.attendeeName} · ${ticket.ticketType.name} · ${ticket.code}`,
      };

      /*
       * A content id unique per message. Two tickets in one order must not share one, or every
       * `<img>` resolves to whichever part the client saw last and a family of four gets four
       * copies of one person's code. The meal coupon is a *third* such collision waiting to
       * happen, so it is namespaced by its own id rather than by the ticket's.
       *
       * Derived from the ids rather than randomised so a resend of identical content produces
       * an identical body — the AgentMail idempotency key hashes the text, and a randomised cid
       * would still be stable there, but keeping the HTML deterministic too means "the same
       * email" really is the same email.
       */
      const rendered = await renderQrPart(payload, label, {
        contentId: `qr-${ticket.id}@eventsforge`,
        filename: `ticket-${ticket.id}.png`,
      });

      let meal: RenderedQr | null = null;
      const coupon = couponByTicket.get(ticket.id);
      if (coupon) {
        try {
          /*
           * A *separate* payload over a namespaced subject — `meal:{couponId}`, with the
           * namespace inside the MAC. Never the ticket's payload with a different caption: an
           * image is a picture of a credential, and drawing "Meal coupon" over an entry QR
           * would put a code that opens the door into the hands of a caterer's scanner.
           */
          const mealPayload = signMealCouponQr(coupon.id);
          if (mealPayload) {
            meal = await renderQrPart(
              mealPayload,
              {
                // Prefixed, not suffixed: `fitToWidth` truncates the tail, so a long event
                // title eats the words that identify the plate if they trail it.
                title: `Meal coupon · ${event.title}`,
                stamp,
                /*
                 * Code FIRST — the one place this caption deliberately departs from the
                 * ticket's `{attendee} · {tier} · {code}` order.
                 *
                 * Truncation cuts the tail, and at the email scale a real name plus a real
                 * tier name already overflows the plate: the ticket image above genuinely
                 * renders `… · EF-9QF2M…`. On a ticket that is survivable, because a door
                 * operator scans and the code is only the fallback. At a food counter the code
                 * *is* the fallback and there is nothing else to type — so it goes where the
                 * ellipsis cannot reach. The " · " separator is unchanged, because it is the
                 * split point the per-segment coverage filter uses.
                 */
                ident: `${coupon.code} · ${ticket.attendeeName} · ${ticket.ticketType.name}`,
              },
              {
                contentId: `meal-${coupon.id}@eventsforge`,
                filename: `meal-${coupon.id}.png`,
              }
            );
          }
        } catch (err) {
          // A coupon that will not render must not cost this attendee their entry QR. The
          // printed `-M` code still ships in the body, and the counter can type it.
          console.error(`[ticket-delivery] meal QR render failed for ${coupon.id}`, err);
        }
      }

      out.set(ticket.id, { ticket: rendered, meal });
    } catch (err) {
      // One unrenderable QR must not cost the other three their email.
      console.error(`[ticket-delivery] QR render failed for ${ticket.id}`, err);
    }
  }
  return out;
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
  /** null for an online event, or one with nothing locatable — omit the row entirely then. */
  directionsUrl: string | null;
  /** `Event.attendeeGroupUrl`, or null — omit the block entirely then. */
  groupUrl: string | null;
  reference: string;
  totalPaise: number;
  /** The buyer's receipt, or null — always null in a new holder's copy. */
  receiptUrl: string | null;
  links: {
    url: string;
    label: string;
    cid: string | null;
    /** The rendered PNG's own dimensions — null when there is no QR (`cid` is also null). */
    qrWidth: number | null;
    qrHeight: number | null;
    /** The coupon's printed code — present whenever the tier included a meal, image or not. */
    mealCode: string | null;
    mealCid: string | null;
    mealWidth: number | null;
    mealHeight: number | null;
    transferred: boolean;
  }[];
  /** False for a hand-over group, whose tickets are link-only. Changes what the closing copy says. */
  hasQr: boolean;
  /** True when any ticket in this group carries a meal coupon image. Adds the "two codes" note. */
  hasMeal: boolean;
  orgName: string;
  supportEmail: string | null;
  resendNotice: string | null;
}): string {
  // `esc`/`FONT` used to be defined here. Both now live in `email-shell.ts`, imported as
  // `escHtml`/`EMAIL_FONT` — this was the only HTML email in the product when they were written
  // locally, and is not any more. Aliased rather than renamed at every call site below, so this
  // diff is the import plus the outer-chrome swap, not a rewrite of every QR tile.
  const esc = escHtml;
  const FONT = EMAIL_FONT;

  /*
   * The QR sits on a WHITE tile, not the dark card.
   *
   * The email is dark-themed and a scanner needs light modules on a dark ground or the reverse —
   * a transparent PNG dropped onto #111827 would be black-on-near-black and unscannable. The tile
   * is an explicit white background behind an opaque white-backed PNG, so it survives a client
   * that ignores one or the other.
   *
   * `alt` text carries the ticket code, which is what the operator types when the image is
   * blocked and the manual-entry fallback is the way in.
   */
  const ticketBlocks = v.links
    .map((l) => {
      /*
       * The `<img>` box, scaled from the PNG's *actual* rendered dimensions rather than
       * hardcoded — the labelled renderer's canvas (360×456 at email scale) is not square, and
       * the plain-QR fallback (315×315 at today's module count) is. A fixed
       * `width="200" height="200")` would either
       * squash the labelled image's caption band or, left at the old 200px square, shrink the
       * *symbol* itself: at N=45 modules (37 symbol + 2×4 quiet zone) canvas width, 200px would
       * put the scannable square at 200×37/45 ≈ 164px — 14% smaller than the pre-caption image
       * (37/39 modules × 200 ⇒ 190px) in the one surface that matters most. Fixing the target
       * *width* at 232 and deriving height from the real aspect ratio keeps the symbol at
       * ~232×37/45 ≈ 191px — a wash versus before — for the labelled branch, and produces a
       * clean 232×232 square for the fallback, in both cases from one formula rather than two
       * constants that can drift apart.
       */
      const boxWidth = 232;
      const boxHeight =
        l.qrWidth && l.qrHeight ? Math.round((l.qrHeight * boxWidth) / l.qrWidth) : boxWidth;
      /*
       * The meal tile, sized by the same formula off its own PNG's dimensions. Two codes in one
       * message is the usability risk this whole block is built around, so the tiles are
       * **captioned in the HTML as well as in the pixels**: an eyebrow above each ("Entry
       * ticket" / "Meal coupon"), the coupon's `-M` code spelled out, and `alt` text that says
       * which is which for the client that blocks images entirely. The baked-in caption is what
       * survives a screenshot; this is what survives a glance.
       */
      const mealBoxHeight =
        l.mealWidth && l.mealHeight
          ? Math.round((l.mealHeight * boxWidth) / l.mealWidth)
          : boxWidth;
      const eyebrow = (text: string) =>
        `<div style="margin-top:12px;font:700 11px/1.2 ${FONT};letter-spacing:.09em;text-transform:uppercase;color:#f59e0b;">${esc(text)}</div>`;
      return `
      <tr><td style="padding:18px 0;border-bottom:1px solid #23263a;">
        <div style="font:600 14px/1.4 ${FONT};color:#a8b0c0;">${esc(l.label)}</div>
        ${
          l.cid
            ? `${l.mealCid ? eyebrow("Entry ticket — show at the door") : ""}
        <div style="margin-top:12px;background:#ffffff;border-radius:12px;padding:12px;display:inline-block;">
          <img src="cid:${esc(l.cid)}" width="${boxWidth}" height="${boxHeight}" alt="Entry QR code for ${esc(l.label)}" style="display:block;width:${boxWidth}px;height:${boxHeight}px;border:0;outline:none;text-decoration:none;" />
        </div>`
            : ""
        }
        ${
          l.mealCid
            ? `${eyebrow("Meal coupon — show at the food counter")}
        <div style="margin-top:12px;background:#ffffff;border-radius:12px;padding:12px;display:inline-block;">
          <img src="cid:${esc(l.mealCid)}" width="${boxWidth}" height="${mealBoxHeight}" alt="Meal coupon QR code ${esc(l.mealCode ?? "")}" style="display:block;width:${boxWidth}px;height:${mealBoxHeight}px;border:0;outline:none;text-decoration:none;" />
        </div>
        <div style="font:400 12px/1.5 ${FONT};color:#a8b0c0;">Coupon code ${esc(l.mealCode ?? "")} — this one is for food only; it will not open the door.</div>`
            : // No image — either the tier's coupon could not be rendered, or the ticket changed
              // hands and is link-only. The printed code still ships: it is what a counter types
              // when the camera will not focus, and losing it with the picture would leave a
              // transferred holder with no way to prove a meal they are entitled to.
              l.mealCode
              ? `<div style="margin-top:12px;font:400 12px/1.5 ${FONT};color:#a8b0c0;">Meal included. Coupon code ${esc(l.mealCode)} — show it, or the code on your ticket page, at the food counter.</div>`
              : ""
        }
        <div style="margin-top:12px;">
          <a href="${esc(l.url)}" style="display:inline-block;padding:13px 24px;background:#6d28d9;color:#ffffff;font:700 15px/1 ${FONT};text-decoration:none;border-radius:999px;">${l.cid ? "Open ticket" : "View ticket &amp; QR"}</a>
        </div>
        ${
          l.transferred
            ? `<p style="margin:8px 0 0;font:400 12px/1.5 ${FONT};color:#a8b0c0;">This ticket was transferred to you, so its code lives on the ticket page rather than in this email.</p>`
            : ""
        }
      </td></tr>`;
    })
    .join("");

  /*
   * Solid violet on the button, not the brand's gradient. Outlook renders through Word and
   * drops CSS gradients entirely, which would leave white text on a transparent background —
   * an invisible call to action on the one email that matters. #6d28d9 is 7.10:1 with white.
   *
   * The outer chrome (doctype, `color-scheme` meta tags, the card, the wordmark, the closing
   * support/sign-off lines) is `emailShell()` — see `email-shell.ts`. Everything below is the
   * ticket-specific body: the greeting, the when/where/order table, the QR tiles, and the
   * resend notice, none of which the shell knows anything about.
   */
  const bodyHtml = `
      <p style="margin:0 0 20px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Hi ${esc(v.buyerName)}, your ${v.links.length === 1 ? "ticket is" : "tickets are"} confirmed.
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font:400 14px/1.6 ${FONT};color:#e5e7eb;">
        <tr><td style="padding:2px 0;color:#a8b0c0;width:80px;">When</td><td>${esc(v.when)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Where</td><td>${esc(v.where)}${
          v.directionsUrl
            ? ` — <a href="${esc(v.directionsUrl)}" style="color:#a685ff;">Get directions</a>`
            : ""
        }</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Order</td><td>${esc(v.reference)}</td></tr>
        ${v.totalPaise > 0 ? `<tr><td style="padding:2px 0;color:#a8b0c0;">Paid</td><td>${esc(formatPaise(v.totalPaise))}${
          v.receiptUrl
            ? ` — <a href="${esc(v.receiptUrl)}" style="color:#a685ff;">View receipt</a>`
            : ""
        }</td></tr>` : ""}
      </table>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-top:20px;">${ticketBlocks}</table>
      <p style="margin:20px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">
        ${
          v.hasQr
            ? `Show the QR code above at the door — no need to open anything. If your email app hides
        images, use the button instead. Keep this email private; the code is the ticket.${
          v.hasMeal
            ? ` Your meal has its own separate code, captioned “Meal coupon” and ending in -M —
        the entry code will not work at the food counter.`
            : ""
        }`
            : `Open your ticket with the button above to show its QR code at the door. Keep this email
        private; the link is the ticket.`
        }
      </p>
      ${
        v.groupUrl
          ? `<p style="margin:16px 0 0;padding:12px 14px;background:#0a0b1e;border:1px solid #23263a;border-radius:10px;font:400 13px/1.6 ${FONT};color:#a8b0c0;">The organizer has a group for ticket holders. <a href="${esc(v.groupUrl)}" style="color:#a685ff;font-weight:700;">Join the attendees&rsquo; group</a> for updates — please keep the link to yourself.</p>`
          : ""
      }
      ${v.resendNotice ? `<p style="margin:16px 0 0;padding:12px 14px;background:#0a0b1e;border:1px solid #23263a;border-radius:10px;font:400 13px/1.6 ${FONT};color:#a8b0c0;">${esc(v.resendNotice)}</p>` : ""}`;

  return emailShell({
    eyebrow: "Your tickets",
    title: v.eventTitle,
    bodyHtml,
    orgName: v.orgName,
    supportEmail: v.supportEmail,
  });
}

/**
 * Exported, not self-registered. `fulfillOrder()` imports this module lazily and calls
 * `deliverOrder` directly — registration by side effect does not survive per-route bundling,
 * where the writer and the reader end up holding different module instances. See the note on
 * `resolveDeliveryHandler()` in src/lib/checkout.ts.
 */
export { deliverOrder };
