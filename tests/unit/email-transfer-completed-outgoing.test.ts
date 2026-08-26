import { describe, expect, it } from "vitest";

import { renderTransferCompletedOutgoingHtml } from "../../src/lib/email/transfer-completed-outgoing";

/**
 * HTML for the transfer-completed email to the *outgoing* holder — the person who gave their
 * ticket away. This is, verbatim, the email a real user screenshotted and complained about
 * (plain-text, mid-sentence line wrap, no hierarchy), so the security-relevant "if this was not
 * you" instruction and the absence of a dead-end CTA are both asserted directly below.
 *
 * No snapshot testing, matching this codebase's convention (see `tests/unit/ticket-delivery.test.ts`):
 * assertions use `toContain`/`toMatch` against the generated markup.
 */

function baseInput() {
  return {
    fromName: "Asha Menon",
    toName: "Rahul Verma",
    eventTitle: "Alumni Meetup",
    orgName: "IntelliForge Events",
    supportEmail: "support@example.com" as string | null,
  };
}

describe("renderTransferCompletedOutgoingHtml", () => {
  it("includes fromName, toName and eventTitle", () => {
    const html = renderTransferCompletedOutgoingHtml(baseInput());
    expect(html).toContain("Asha Menon");
    expect(html).toContain("Rahul Verma");
    expect(html).toContain("Alumni Meetup");
  });

  it("escapes injection-shaped characters in every interpolated value", () => {
    const html = renderTransferCompletedOutgoingHtml({
      ...baseInput(),
      fromName: `Asha "A" <Menon> & Co`,
      toName: `Rahul & <script>alert(1)</script>`,
      eventTitle: `Fest <2026> & "Launch"`,
    });

    // Raw injection-shaped substrings must never appear unescaped.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<Menon>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<2026>");

    // Escaped forms must be present instead.
    expect(html).toContain("Asha &quot;A&quot; &lt;Menon&gt; &amp; Co");
    expect(html).toContain("Rahul &amp; &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Fest &lt;2026&gt; &amp; &quot;Launch&quot;");
  });

  it("states the old link no longer works and toName will be admitted instead", () => {
    const html = renderTransferCompletedOutgoingHtml(baseInput());
    expect(html).toMatch(/old ticket link no longer works/i);
    expect(html).toContain("Rahul Verma");
    expect(html).toMatch(/admitted in your\s*place/i);
  });

  it("gives the 'if this was not you' instruction its own clear presence", () => {
    const html = renderTransferCompletedOutgoingHtml(baseInput());
    expect(html).toMatch(/if this was not you, reply to this email straight away/i);
  });

  it("carries no CTA / button — no pill-styled link and nothing but a possible mailto href", () => {
    const html = renderTransferCompletedOutgoingHtml(baseInput());

    // emailCta()'s pill button is uniquely identified by this radius.
    expect(html).not.toContain("border-radius:999px");

    // Every href in the body must be a mailto: link (the support address), never a bare URL CTA.
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs) {
      expect(href.startsWith("mailto:")).toBe(true);
    }
  });

  it("omits the Questions line when supportEmail is null", () => {
    const withSupport = renderTransferCompletedOutgoingHtml(baseInput());
    const withoutSupport = renderTransferCompletedOutgoingHtml({
      ...baseInput(),
      supportEmail: null,
    });

    expect(withSupport).toContain("Questions?");
    expect(withSupport).toContain("support@example.com");
    expect(withoutSupport).not.toContain("Questions?");
    expect(withoutSupport).not.toContain("mailto:");
  });

  it("names the eyebrow and title the way this transfer email should read", () => {
    const html = renderTransferCompletedOutgoingHtml(baseInput());
    expect(html).toContain("Ticket transfer");
  });
});
