import { describe, expect, it } from "vitest";

import { renderTransferCancelledHtml } from "../../src/lib/email/transfer-cancelled";

/**
 * The transfer-cancelled email — the plainest of the batch. It has nothing to click, because
 * the claim link it describes is already dead, so the one thing worth pinning beyond escaping
 * and the null-name greeting is that no CTA button ever sneaks in here.
 */

describe("renderTransferCancelledHtml", () => {
  it("includes the withdrawing holder's name and the event title", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: "help@acme.example",
    });

    expect(html).toContain("Rahul Gupta");
    expect(html).toContain("Alumni Meetup");
  });

  it("escapes HTML-significant characters in interpolated names", () => {
    const html = renderTransferCancelledHtml({
      toName: null,
      fromName: `R&D "Team" <script>`,
      eventTitle: `Fest & <Games>`,
      orgName: "Acme Events",
      supportEmail: null,
    });

    // The raw dangerous substrings must never appear unescaped.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain(`"Team"`);
    expect(html).not.toContain("Fest & <Games>");

    // And the escaped forms must be present instead.
    expect(html).toContain("R&amp;D &quot;Team&quot; &lt;script&gt;");
    expect(html).toContain("Fest &amp; &lt;Games&gt;");
  });

  it("renders a bare 'Hi,' greeting with no stray space or literal null when toName is null", () => {
    const html = renderTransferCancelledHtml({
      toName: null,
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: null,
    });

    expect(html).toMatch(/>Hi,</);
    expect(html).not.toMatch(/>Hi\s+,</);
    expect(html).not.toContain(">Hi ,<");
    expect(html.toLowerCase()).not.toContain("null");
  });

  it("keeps the name when toName is set, with a single space before the comma", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: null,
    });

    expect(html).toMatch(/>Hi Priya Nair,</);
  });

  it("states that the claim link no longer works", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: null,
    });

    expect(html).toMatch(/claim link no longer works/i);
  });

  it("never renders a CTA button — no pill-shaped link anywhere in the output", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: "help@acme.example",
    });

    // border-radius:999px is unique to emailCta()'s pill button in this codebase; its absence
    // proves no CTA was accidentally added.
    expect(html).not.toContain("border-radius:999px");

    // The only <a href> allowed is the mailto: support link the shell itself adds.
    const hrefs = [...html.matchAll(/<a\s+href="([^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs) {
      expect(href.startsWith("mailto:")).toBe(true);
    }
  });

  it("omits the 'Questions?' line when supportEmail is null", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: null,
    });

    expect(html).not.toContain("Questions?");
  });

  it("includes the 'Questions?' line and mailto link when supportEmail is set", () => {
    const html = renderTransferCancelledHtml({
      toName: "Priya Nair",
      fromName: "Rahul Gupta",
      eventTitle: "Alumni Meetup",
      orgName: "Acme Events",
      supportEmail: "help@acme.example",
    });

    expect(html).toContain("Questions?");
    expect(html).toContain('href="mailto:help@acme.example"');
  });
});
