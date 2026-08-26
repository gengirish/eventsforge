import { describe, expect, it } from "vitest";

import { renderTransferCompletedIncomingHtml } from "../../src/lib/email/transfer-completed-incoming";

/**
 * HTML for the transfer-completed email to the incoming holder — the one email in this batch
 * that actually delivers a working ticket. Assertions use `toContain`/`toMatch` rather than
 * snapshotting the whole string, matching this codebase's convention of not snapshot-testing
 * generated HTML (see `tests/unit/ticket-delivery.test.ts`).
 */

function baseInput() {
  return {
    toName: "Priya Nair",
    fromName: "Rahul Verma",
    eventTitle: "Alumni Meetup",
    eventWhen: "SAT 05 SEPT · 09:30 IST",
    eventWhere: "University of Hyderabad",
    ticketCode: "EF-TEST01-01",
    link: "https://eventsforge.example/t/tok_abcdefghijklmnop",
    orgName: "IntelliForge Events",
    supportEmail: "support@example.com" as string | null,
  };
}

describe("renderTransferCompletedIncomingHtml", () => {
  it("links the wallet URL as an href", () => {
    const html = renderTransferCompletedIncomingHtml(baseInput());
    expect(html).toContain(`href="https://eventsforge.example/t/tok_abcdefghijklmnop"`);
  });

  it("renders the primary CTA button text", () => {
    const html = renderTransferCompletedIncomingHtml(baseInput());
    expect(html).toContain("Open your ticket");
  });

  it("includes fromName, toName, eventTitle and ticketCode", () => {
    const html = renderTransferCompletedIncomingHtml(baseInput());
    expect(html).toContain("Priya Nair");
    expect(html).toContain("Rahul Verma");
    expect(html).toContain("Alumni Meetup");
    expect(html).toContain("EF-TEST01-01");
  });

  it("escapes injection-shaped characters in every interpolated value", () => {
    const html = renderTransferCompletedIncomingHtml({
      ...baseInput(),
      toName: `Priya "P" <Nair> & Co`,
      fromName: `Rahul & <script>alert(1)</script>`,
      eventTitle: `Launch <2026> & "Beyond"`,
      ticketCode: `EF-<X>-"01"&02`,
    });

    // Raw dangerous fragments must never appear unescaped.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<Nair>");
    expect(html).not.toContain("<2026>");
    expect(html).not.toContain("<X>");

    // Escaped forms must be present.
    expect(html).toContain("Priya &quot;P&quot; &lt;Nair&gt; &amp; Co");
    expect(html).toContain("Rahul &amp; &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Launch &lt;2026&gt; &amp; &quot;Beyond&quot;");
    expect(html).toContain("EF-&lt;X&gt;-&quot;01&quot;&amp;02");
  });

  it("omits the Questions line when supportEmail is null", () => {
    const withSupport = renderTransferCompletedIncomingHtml(baseInput());
    const withoutSupport = renderTransferCompletedIncomingHtml({
      ...baseInput(),
      supportEmail: null,
    });

    expect(withSupport).toContain("Questions?");
    expect(withSupport).toContain("support@example.com");
    expect(withoutSupport).not.toContain("Questions?");
  });

  it("carries no inline QR image — only the wallet link", () => {
    const html = renderTransferCompletedIncomingHtml(baseInput());
    expect(html).not.toMatch(/src="cid:/);
    expect(html).not.toMatch(/<img/);
  });

  it("names the eyebrow and title the way this transfer email should read", () => {
    const html = renderTransferCompletedIncomingHtml(baseInput());
    expect(html).toContain("Ticket transfer");
  });
});
