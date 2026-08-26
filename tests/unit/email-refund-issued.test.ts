import { describe, expect, it } from "vitest";
import { renderRefundIssuedHtml } from "@/lib/email/refund-issued";

/**
 * The HTML counterpart to `notifyRefundIssued()`'s plain-text body (search "We've refunded" in
 * `src/lib/notifications.ts`). No snapshot testing — matching this codebase's convention (see
 * `ticket-delivery.test.ts`) — because the generated markup shifts with the shared shell and a
 * snapshot would fail on changes that don't matter without ever catching the ones that do.
 */

const baseInput = {
  buyerName: "Asha Menon",
  amount: "₹1,499.00",
  orderReference: "EF-TEST01",
  orgName: "Alumni Association",
  supportEmail: "support@example.com",
};

describe("renderRefundIssuedHtml", () => {
  it("mentions buyerName, amount, and orderReference", () => {
    const html = renderRefundIssuedHtml(baseInput);
    expect(html).toContain(baseInput.buyerName);
    expect(html).toContain(baseInput.amount);
    expect(html.match(new RegExp(baseInput.orderReference, "g"))?.length ?? 0).toBeGreaterThan(0);
  });

  it("escapes buyerName when it carries HTML-shaped characters", () => {
    const html = renderRefundIssuedHtml({
      ...baseInput,
      buyerName: `A&B <script>alert("x")</script>`,
    });

    // Raw injection-shaped substrings must never appear unescaped.
    expect(html).not.toContain(`A&B <script>alert("x")</script>`);
    expect(html).not.toContain("<script>alert(\"x\")</script>");

    // The escaped form must be present instead.
    expect(html).toContain("A&amp;B &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });

  it("has no anchor tags other than a possible mailto: for support", () => {
    const html = renderRefundIssuedHtml(baseInput);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs) {
      expect(href.startsWith("mailto:")).toBe(true);
    }
  });

  it("does not use the CTA pill button styling", () => {
    const html = renderRefundIssuedHtml(baseInput);
    expect(html).not.toContain("border-radius:999px");
  });

  it("omits the Questions? line when supportEmail is null", () => {
    const html = renderRefundIssuedHtml({ ...baseInput, supportEmail: null });
    expect(html).not.toContain("Questions?");
  });

  it("includes the Questions? line and mailto link when supportEmail is set", () => {
    const html = renderRefundIssuedHtml(baseInput);
    expect(html).toContain("Questions?");
    expect(html).toContain(`mailto:${baseInput.supportEmail}`);
  });

  it("states the refund will reach the original payment method within a few business days", () => {
    const html = renderRefundIssuedHtml(baseInput);
    expect(html).toMatch(/original payment method within a few business days/);
  });

  it("uses the order reference in the title", () => {
    const html = renderRefundIssuedHtml(baseInput);
    expect(html).toContain(`Order ${baseInput.orderReference}`);
  });
});
