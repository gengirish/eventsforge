import { describe, expect, it } from "vitest";
import {
  DEFAULT_REMINDER_OFFSETS,
  OMNLY_DEFAULT_BASE_URL,
  getOmnlyConfig,
  getOmnlyTemplateWid,
  getOmnlyWebhookToken,
  isOmnlyConfigured,
  isWhatsAppNotificationsEnabled,
  readOmnlyConfig,
  readOmnlyWebhookTokenIssue,
  readReminderOffsets,
  readWhatsAppFlag,
} from "@/lib/omnly/config";

/**
 * Every reader takes an explicit env, so none of these tests touches `process.env` — and none can
 * inherit a live key from `.env.local` even if `tests/setup-env.ts` stopped blanking it.
 */

const KEY = "omnly-test-authkey-0123456789";
const TOKEN = "a".repeat(32);

describe("readOmnlyConfig", () => {
  it("is NOT_CONFIGURED with no authkey, and a blank one counts as unset", () => {
    expect(readOmnlyConfig({})).toMatchObject({ ok: false, reason: "NOT_CONFIGURED" });
    expect(readOmnlyConfig({ OMNLY_AUTHKEY: "   " })).toMatchObject({ ok: false, reason: "NOT_CONFIGURED" });
    expect(isOmnlyConfigured({})).toBe(false);
    expect(getOmnlyConfig({})).toBeNull();
  });

  it("defaults the base URL to panel.omnly.in and the auth mode to raw", () => {
    expect(getOmnlyConfig({ OMNLY_AUTHKEY: KEY })).toEqual({
      baseUrl: OMNLY_DEFAULT_BASE_URL,
      authKey: KEY,
      authMode: "raw",
    });
  });

  it("accepts base64 mode, case-insensitively, and strips a trailing slash", () => {
    expect(
      getOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_AUTH_MODE: "BASE64", OMNLY_BASE_URL: "https://panel.omnly.in/" })
    ).toEqual({ baseUrl: "https://panel.omnly.in", authKey: KEY, authMode: "base64" });
  });

  it("refuses plain http except on loopback, where the mock server lives", () => {
    const remote = readOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_BASE_URL: "http://panel.omnly.in" });
    expect(remote).toMatchObject({ ok: false, reason: "INVALID" });
    expect(getOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_BASE_URL: "http://localhost:4010" })?.baseUrl).toBe(
      "http://localhost:4010"
    );
    expect(getOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_BASE_URL: "http://127.0.0.1:4010" })).not.toBeNull();
  });

  it("refuses a base URL carrying credentials or a query — the key must not ride in a URL", () => {
    for (const url of ["https://user:pw@panel.omnly.in", "https://panel.omnly.in/?authkey=x"]) {
      expect(readOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_BASE_URL: url })).toMatchObject({ ok: false });
    }
  });

  it("refuses an unknown auth mode instead of guessing one", () => {
    expect(readOmnlyConfig({ OMNLY_AUTHKEY: KEY, OMNLY_AUTH_MODE: "bearer" })).toMatchObject({
      ok: false,
      reason: "INVALID",
    });
  });

  it("never echoes the authkey in an issue", () => {
    // Under the 8-char minimum, so it is refused — and a string no validation message could
    // contain by accident. (The first draft used "short", which "is too short" contains.)
    const secret = "zq9Xk";
    const result = readOmnlyConfig({ OMNLY_AUTHKEY: secret, OMNLY_BASE_URL: "nope" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.join(" ")).not.toContain(secret);
    expect(result.issues.join(" ")).toContain("OMNLY_AUTHKEY");

    const spaced = "has whitespace-in-a-long-authkey value";
    const r2 = readOmnlyConfig({ OMNLY_AUTHKEY: spaced });
    expect(JSON.stringify(r2)).not.toContain(spaced);
  });
});

describe("WHATSAPP_NOTIFICATIONS_ENABLED", () => {
  it("is off by default", () => {
    expect(isWhatsAppNotificationsEnabled({})).toBe(false);
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "" })).toBe(false);
  });

  it("is on only for true or 1", () => {
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "true" })).toBe(true);
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "TRUE" })).toBe(true);
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "1" })).toBe(true);
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "false" })).toBe(false);
    expect(isWhatsAppNotificationsEnabled({ WHATSAPP_NOTIFICATIONS_ENABLED: "0" })).toBe(false);
  });

  it("reads an ambiguous value as OFF and says so", () => {
    for (const v of ["yes", "on", "enabled", "tru"]) {
      expect(readWhatsAppFlag({ WHATSAPP_NOTIFICATIONS_ENABLED: v })).toEqual({
        enabled: false,
        issue: expect.stringContaining("read as false"),
      });
    }
  });
});

describe("getOmnlyWebhookToken", () => {
  it("is null when unset — the receiver then refuses everything", () => {
    expect(getOmnlyWebhookToken({})).toBeNull();
    expect(readOmnlyWebhookTokenIssue({})).toContain("not set");
  });

  it("refuses a token shorter than 32 characters", () => {
    expect(getOmnlyWebhookToken({ OMNLY_WEBHOOK_TOKEN: "a".repeat(31) })).toBeNull();
    expect(readOmnlyWebhookTokenIssue({ OMNLY_WEBHOOK_TOKEN: "a".repeat(31) })).toContain("32");
  });

  it("refuses characters that would need escaping in a URL", () => {
    expect(getOmnlyWebhookToken({ OMNLY_WEBHOOK_TOKEN: `${TOKEN}/x` })).toBeNull();
    expect(getOmnlyWebhookToken({ OMNLY_WEBHOOK_TOKEN: `${TOKEN}?x` })).toBeNull();
  });

  it("accepts a base64url token", () => {
    const t = "Zk3_x-9QmT2vYb8LcN1pR4sW6uE0hJ7aGdKfIoAzXy";
    expect(getOmnlyWebhookToken({ OMNLY_WEBHOOK_TOKEN: t })).toBe(t);
    expect(readOmnlyWebhookTokenIssue({ OMNLY_WEBHOOK_TOKEN: t })).toBeNull();
  });
});

describe("getOmnlyTemplateWid", () => {
  it("reads each type from its own variable, sharing one reminder template", () => {
    const env = {
      OMNLY_WID_BOOKING_CONFIRMED: "101",
      OMNLY_WID_EVENT_REMINDER: "102",
      OMNLY_WID_EVENT_UPDATED: "103",
      OMNLY_WID_EVENT_CANCELLED: "104",
      OMNLY_WID_ORGANISER_NEW_BOOKING: "105",
    };
    expect(getOmnlyTemplateWid("TICKET_ISSUED", env)).toBe("101");
    expect(getOmnlyTemplateWid("EVENT_REMINDER_24H", env)).toBe("102");
    expect(getOmnlyTemplateWid("EVENT_REMINDER_2H", env)).toBe("102");
    expect(getOmnlyTemplateWid("EVENT_UPDATED", env)).toBe("103");
    expect(getOmnlyTemplateWid("EVENT_CANCELLED", env)).toBe("104");
    expect(getOmnlyTemplateWid("ORGANIZER_NEW_ORDER", env)).toBe("105");
  });

  it("is null when unset or malformed, so nothing is sent with an empty wid", () => {
    expect(getOmnlyTemplateWid("TICKET_ISSUED", {})).toBeNull();
    expect(getOmnlyTemplateWid("TICKET_ISSUED", { OMNLY_WID_BOOKING_CONFIRMED: "12 34" })).toBeNull();
  });
});

describe("readReminderOffsets", () => {
  it("defaults to 24 alone — a 2h reminder cannot be on time from a daily tick", () => {
    expect(DEFAULT_REMINDER_OFFSETS).toEqual([24]);
    expect(readReminderOffsets({})).toEqual({ offsets: [24], issue: null });
  });

  it("parses, de-duplicates and orders the brief's 24,2", () => {
    expect(readReminderOffsets({ WHATSAPP_REMINDER_OFFSETS_HOURS: "2, 24,24" })).toEqual({
      offsets: [24, 2],
      issue: null,
    });
  });

  it("falls back to the default on an offset with no reminder type, and reports it", () => {
    for (const v of ["12", "24,abc", ",", "-2"]) {
      const r = readReminderOffsets({ WHATSAPP_REMINDER_OFFSETS_HOURS: v });
      expect(r.offsets).toEqual([24]);
      expect(r.issue).toContain("WHATSAPP_REMINDER_OFFSETS_HOURS");
    }
  });
});
