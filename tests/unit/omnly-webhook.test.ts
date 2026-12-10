import { describe, expect, it } from "vitest";
import {
  MAX_WEBHOOK_RECORDS,
  normalizeInboundPhone,
  normalizeReceiptStatus,
  optOutKeyword,
  parseInboundMessage,
  parseStatusReceipt,
  readWebhookBody,
  webhookTokenMatches,
} from "@/lib/omnly/webhook";

/**
 * The pure half of the Omnly webhooks (`src/lib/omnly/webhook.ts`): authentication, reading a body
 * whose shape is undocumented, and deciding what a receipt or a reply means. No database. The
 * routes and the state machine are in `omnly-webhook-routes.test.ts`.
 */

const TOKEN = "tok_0123456789abcdefghijklmnopqrstuvwxyz";

function post(text: string, contentType = "application/json") {
  return readWebhookBody({ method: "POST", contentType, text, query: new URLSearchParams({ token: TOKEN }) });
}

describe("webhookTokenMatches", () => {
  it("accepts only the exact token", () => {
    expect(webhookTokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(webhookTokenMatches(`${TOKEN.slice(0, -1)}X`, TOKEN)).toBe(false);
  });

  it("refuses a different length without throwing (timingSafeEqual would)", () => {
    expect(webhookTokenMatches(TOKEN.slice(0, 10), TOKEN)).toBe(false);
    expect(webhookTokenMatches(`${TOKEN}extra`, TOKEN)).toBe(false);
  });

  it("refuses everything when no token is configured — a missing secret never means open", () => {
    expect(webhookTokenMatches("", null)).toBe(false);
    expect(webhookTokenMatches(TOKEN, null)).toBe(false);
    expect(webhookTokenMatches(null, TOKEN)).toBe(false);
    expect(webhookTokenMatches("", TOKEN)).toBe(false);
  });
});

describe("readWebhookBody", () => {
  it("normalises Omnly's spaced, capitalised keys", () => {
    const body = post(JSON.stringify({ Mobile: "919876543210", Status: "Delivered", "Log ID": "88812", Time: "2026-12-06 10:15:00" }));
    expect(body).toEqual({
      kind: "records",
      dropped: 0,
      records: [{ mobile: "919876543210", status: "Delivered", logid: "88812", time: "2026-12-06 10:15:00" }],
    });
  });

  it("reads a GET's query string and drops the token before anything else sees it", () => {
    const query = new URLSearchParams({ token: TOKEN, Status: "read", "Log ID": "5" });
    const body = readWebhookBody({ method: "GET", contentType: null, text: "", query });
    expect(body).toEqual({ kind: "records", dropped: 0, records: [{ status: "read", logid: "5" }] });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it("reads a form-encoded POST, and drops a token field there too", () => {
    const body = post(`Status=failed&Log+ID=77&token=${TOKEN}`, "application/x-www-form-urlencoded; charset=utf-8");
    expect(body).toEqual({ kind: "records", dropped: 0, records: [{ status: "failed", logid: "77" }] });
  });

  it("reads a batch, and says how many records past the cap were not processed", () => {
    const list = Array.from({ length: MAX_WEBHOOK_RECORDS + 3 }, (_, i) => ({ "Log ID": String(i), Status: "sent" }));
    const body = post(JSON.stringify(list));
    expect(body.kind).toBe("records");
    if (body.kind !== "records") return;
    expect(body.records).toHaveLength(MAX_WEBHOOK_RECORDS);
    expect(body.dropped).toBe(3);
  });

  it("calls a body malformed rather than guessing: not JSON, empty, a bare value, a GET with nothing", () => {
    expect(post("Status: delivered").kind).toBe("malformed");
    expect(post("   ").kind).toBe("malformed");
    expect(post("42").kind).toBe("malformed");
    expect(post("[1, 2]").kind).toBe("malformed");
    expect(readWebhookBody({ method: "GET", contentType: null, text: "", query: new URLSearchParams({ token: TOKEN }) }).kind).toBe(
      "malformed"
    );
  });
});

describe("parseStatusReceipt", () => {
  it("takes a numeric Log ID, keeps the provider's word, and reads the number as E.164", () => {
    const parsed = parseStatusReceipt({ logid: 4401, status: " DELIVERED ", mobile: "919876543210", time: "06/12/2026 10:15" });
    expect(parsed).toEqual({
      ok: true,
      receipt: { logId: "4401", providerStatus: "DELIVERED", status: "DELIVERED", phone: "+919876543210", providerTime: "06/12/2026 10:15" },
    });
  });

  it("accepts the Log ID under the aliases the send client already reads", () => {
    expect(parseStatusReceipt({ messageid: "m-1", status: "read" })).toMatchObject({ ok: true, receipt: { logId: "m-1" } });
    expect(parseStatusReceipt({ msgid: "m-2", status: "read" })).toMatchObject({ ok: true, receipt: { logId: "m-2" } });
  });

  it("refuses a receipt with no Log ID or no Status", () => {
    expect(parseStatusReceipt({ status: "delivered" }).ok).toBe(false);
    expect(parseStatusReceipt({ logid: "", status: "delivered" }).ok).toBe(false);
    expect(parseStatusReceipt({ logid: "1", status: "  " }).ok).toBe(false);
    expect(parseStatusReceipt({ logid: { nested: true }, status: "read" }).ok).toBe(false);
  });

  it("an unknown word parses but maps to no status, so it is recorded and never applied", () => {
    expect(parseStatusReceipt({ logid: "1", status: "queued" })).toMatchObject({ ok: true, receipt: { status: null } });
  });
});

describe("normalizeReceiptStatus", () => {
  it.each([
    ["sent", "SENT"],
    ["Submitted", "SENT"],
    ["delivered", "DELIVERED"],
    ["READ", "READ"],
    ["seen", "READ"],
    ["failed", "FAILED"],
    ["Undelivered", "FAILED"],
    ["rejected", "FAILED"],
    ["queued", null],
    ["processing", null],
    ["", null],
  ])("%s → %s", (word, status) => {
    expect(normalizeReceiptStatus(word)).toBe(status);
  });
});

describe("normalizeInboundPhone", () => {
  it.each([
    ["+919876543210", "+919876543210"],
    ["919876543210", "+919876543210"],
    ["9876543210", "+919876543210"],
    ["09876543210", "+919876543210"],
    ["+91 98765-43210", "+919876543210"],
    [919876543210, "+919876543210"],
  ])("%s → %s", (raw, e164) => {
    expect(normalizeInboundPhone(raw)).toBe(e164);
  });

  it.each([["+14155550123"], ["+914012345678"], ["12345"], ["not a number"], [""], [null]])(
    "refuses %s rather than read it as somebody",
    (raw) => {
      expect(normalizeInboundPhone(raw)).toBeNull();
    }
  );
});

describe("optOutKeyword", () => {
  it.each([
    ["STOP", "STOP"],
    ["stop", "STOP"],
    ["  Stop. ", "STOP"],
    ["STOP!", "STOP"],
    ["“Stop”", "STOP"],
    ["STOP​", "STOP"],
    ["unsubscribe", "UNSUBSCRIBE"],
    ["Cancel   messages", "CANCEL MESSAGES"],
    ["CANCEL\nMESSAGES", "CANCEL MESSAGES"],
  ])("%j is an opt-out (%s)", (text, keyword) => {
    expect(optOutKeyword(text)).toBe(keyword);
  });

  it.each([
    ["please stop"],
    ["don't stop sending me updates"],
    ["cancel"],
    ["can I cancel my booking?"],
    ["stopp"],
    ["STOP STOP"],
    [""],
    [null],
  ])("%j is not — a substring never opts anybody out", (text) => {
    expect(optOutKeyword(text)).toBeNull();
  });
});

describe("parseInboundMessage", () => {
  it("finds the sender and text under the usual keys", () => {
    expect(parseInboundMessage({ mobile: "919876543210", message: "STOP" })).toEqual({
      phone: "+919876543210",
      rawPhone: "919876543210",
      text: "STOP",
    });
  });

  it("reads Meta's nested `text.body` shape", () => {
    expect(parseInboundMessage({ from: "919876543210", text: { body: "Stop" } })).toMatchObject({ text: "Stop" });
  });

  it("keeps an unreadable sender raw, and reads no number from it", () => {
    expect(parseInboundMessage({ sender: "+14155550123", body: "STOP" })).toEqual({
      phone: null,
      rawPhone: "+14155550123",
      text: "STOP",
    });
  });
});
