import { describe, expect, it } from "vitest";
import { renderTransferOfferHtml } from "@/lib/email/transfer-offer";

/**
 * The HTML counterpart to `notifyTransferRequested()`'s plain-text body. No snapshot testing —
 * matching this codebase's convention (see `ticket-delivery.test.ts`) — because the generated
 * markup shifts with the shared shell and a snapshot would fail on changes that don't matter
 * without ever catching the ones that do.
 */

const baseInput = {
  fromName: "Asha Menon",
  toName: "Rahul Verma",
  eventTitle: "Alumni Meetup",
  eventWhen: "8 August 2026, 2:00 pm",
  eventWhere: "University of Hyderabad",
  link: "https://eventsforge.intelliforge.tech/transfer/claim_abc123",
  expiresAt: "15 August 2026, 2:00 pm",
  orgName: "Alumni Association",
  supportEmail: "support@example.com",
};

describe("renderTransferOfferHtml", () => {
  it("links the claim URL as an href", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain(`href="${baseInput.link}"`);
  });

  it("shows the CTA button text", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain("Claim your ticket");
  });

  it("escapes fromName and eventTitle when they carry HTML-shaped characters", () => {
    const html = renderTransferOfferHtml({
      ...baseInput,
      fromName: `A&B <script>alert("x")</script>`,
      eventTitle: `Fest "2026" <Launch>`,
    });

    // Raw injection-shaped substrings must never appear unescaped.
    expect(html).not.toContain("<script>alert(\"x\")</script>");
    expect(html).not.toContain('Fest "2026" <Launch>');

    // The escaped forms must be present instead.
    expect(html).toContain("A&amp;B &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("Fest &quot;2026&quot; &lt;Launch&gt;");
  });

  it("greets with a bare 'Hi,' and no stray space or 'null' when toName is null", () => {
    const html = renderTransferOfferHtml({ ...baseInput, toName: null });
    expect(html).toContain("Hi,");
    expect(html).not.toContain("Hi ,");
    expect(html).not.toContain("null");
  });

  it("omits the Questions? line when supportEmail is null", () => {
    const html = renderTransferOfferHtml({ ...baseInput, supportEmail: null });
    expect(html).not.toContain("Questions?");
  });

  it("includes the Questions? line and mailto link when supportEmail is set", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain("Questions?");
    expect(html).toContain(`mailto:${baseInput.supportEmail}`);
  });

  it("states the expiry text", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain(baseInput.expiresAt);
  });

  it("mentions fromName and eventTitle in the body", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain(baseInput.fromName);
    expect(html.match(new RegExp(baseInput.eventTitle, "g"))?.length ?? 0).toBeGreaterThan(0);
  });

  it("states the ticket stays with fromName until claimed", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toMatch(/ticket stays with\s*Asha Menon/);
  });

  it("states the privacy line about keeping the link private", () => {
    const html = renderTransferOfferHtml(baseInput);
    expect(html).toContain("Keep this link private");
  });
});
