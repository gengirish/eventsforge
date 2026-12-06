import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OMNLY_BULK_LIMIT,
  OMNLY_MAX_ATTEMPTS,
  interpretOmnlyBody,
  omnlyAuthorizationHeader,
  sendBulk,
  sendTemplate,
  type OmnlyDeps,
} from "@/lib/omnly/client";
import type { OmnlyConfig } from "@/lib/omnly/config";
import { splitE164 } from "@/lib/omnly/phone";
import { REDACTED, redactValue, secretVariants } from "@/lib/omnly/redact";

/**
 * Every test passes an explicit config and a mocked `fetch`. Nothing here can reach Omnly: the
 * only `fetch` any call sees is the `vi.fn()` handed to it, and the global is never consulted.
 */

const KEY = "omnly-AUTHKEY-9f8e7d6c5b4a";
const CONFIG: OmnlyConfig = { baseUrl: "https://omnly.test", authKey: KEY, authMode: "raw" };
const TO = "+919876543210";

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

function mockFetch(...responses: Array<Response | Error | (() => Promise<Response>)>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) });
    const next = responses.length > 1 ? responses.shift()! : responses[0];
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    return next.clone();
  });
  return { fn: fn as unknown as typeof fetch, calls, mock: fn };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function deps(fetchImpl: typeof fetch, extra: Partial<OmnlyDeps> = {}): OmnlyDeps & { sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    config: CONFIG,
    fetch: fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...extra,
    sleeps,
  };
}

const BASIC = { to: TO, wid: "1234", type: "text" as const, bodyValues: { "1": "Asha", "2": "Sunburn Hyderabad" } };

afterEach(() => vi.restoreAllMocks());

// ── splitE164 ────────────────────────────────────────────────────────────────────────────────────

describe("splitE164", () => {
  it("splits an Indian mobile into country code and national number", () => {
    expect(splitE164("+919876543210")).toEqual({ ok: true, countryCode: "91", mobile: "9876543210" });
    expect(splitE164("+916000000000")).toMatchObject({ ok: true, mobile: "6000000000" });
  });

  it("refuses anything that is not normalised E.164", () => {
    for (const raw of ["9876543210", "919876543210", "+91 98765 43210", "+91-9876543210", "", "+0123456789"]) {
      expect(splitE164(raw)).toMatchObject({ ok: false, reason: "INVALID_PHONE" });
    }
  });

  it("refuses an Indian number that is not a mobile", () => {
    expect(splitE164("+915876543210")).toMatchObject({ ok: false, reason: "INVALID_PHONE" }); // leading 5
    expect(splitE164("+91987654321")).toMatchObject({ ok: false, reason: "INVALID_PHONE" }); // 9 digits
    expect(splitE164("+9198765432100")).toMatchObject({ ok: false, reason: "INVALID_PHONE" }); // 11 digits
  });

  it("refuses other countries rather than guessing where the country code ends", () => {
    for (const raw of ["+14155550123", "+971501234567", "+447911123456"]) {
      expect(splitE164(raw)).toMatchObject({ ok: false, reason: "UNSUPPORTED_COUNTRY" });
    }
  });
});

// ── sendTemplate: success and payload ────────────────────────────────────────────────────────────

describe("sendTemplate — success", () => {
  it("POSTs JSON to requestjson.php with the documented single-recipient shape", async () => {
    const f = mockFetch(json(200, { status: "success", logid: "L-1" }));
    const res = await sendTemplate({ ...BASIC, buttonParamValue: "tok_abc" }, deps(f.fn));

    expect(res).toMatchObject({ ok: true, providerLogId: "L-1", attempts: 1 });
    expect(f.calls).toHaveLength(1);
    const [call] = f.calls;
    expect(call.url).toBe("https://omnly.test/restapi/requestjson.php");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("manual");
    expect((call.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({
      country_code: "91",
      mobile: "9876543210",
      wid: "1234",
      type: "text",
      bodyValues: { "1": "Asha", "2": "Sunburn Hyderabad" },
      button_param_value: "tok_abc",
    });
  });

  it("never puts the authkey in the URL or the body — only in Authorization", async () => {
    const f = mockFetch(json(200, { status: "success" }));
    await sendTemplate(BASIC, deps(f.fn));
    const [call] = f.calls;
    expect(call.url).not.toContain(KEY);
    expect(JSON.stringify(call.body)).not.toContain(KEY);
    expect((call.init.headers as Record<string, string>).Authorization).toBe(`Basic ${KEY}`);
  });

  it("base64-encodes the key in base64 mode", () => {
    expect(omnlyAuthorizationHeader({ ...CONFIG, authMode: "base64" })).toBe(
      `Basic ${Buffer.from(KEY).toString("base64")}`
    );
    expect(omnlyAuthorizationHeader(CONFIG)).toBe(`Basic ${KEY}`);
  });

  it("sends a media header and accepts a response with no recognisable id", async () => {
    const f = mockFetch(json(200, { status: "submitted" }));
    const res = await sendTemplate(
      {
        to: TO,
        wid: "77",
        type: "media",
        bodyValues: { "1": "Asha" },
        headerValues: { headerFileName: "Ticket-EF123", headerData: "https://cdn.example/t.pdf" },
      },
      deps(f.fn)
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.providerLogId).toBeUndefined();
    expect(f.calls[0].body.headerValues).toEqual({ headerFileName: "Ticket-EF123", headerData: "https://cdn.example/t.pdf" });
  });

  it("stores the raw body, and reads a plain-text body", async () => {
    const f = mockFetch(new Response("Message submitted successfully. LogID: 98765abc", { status: 200 }));
    const res = await sendTemplate(BASIC, deps(f.fn));
    expect(res).toMatchObject({
      ok: true,
      providerLogId: "98765abc",
      raw: { status: 200, body: "Message submitted successfully. LogID: 98765abc" },
    });
  });
});

// ── Failures and retries ─────────────────────────────────────────────────────────────────────────

describe("sendTemplate — failures and retries", () => {
  it("does not retry a 4xx", async () => {
    const f = mockFetch(json(400, { type: "error", message: "Invalid template id" }));
    const d = deps(f.fn);
    const res = await sendTemplate(BASIC, d);
    expect(res).toMatchObject({ ok: false, reason: "REJECTED", retryable: false, attempts: 1 });
    if (!res.ok) expect(res.error).toContain("Invalid template id");
    expect(f.calls).toHaveLength(1);
    expect(d.sleeps).toHaveLength(0);
  });

  it("retries a 5xx with backoff and succeeds", async () => {
    const f = mockFetch(json(503, { error: "busy" }), json(502, "bad gateway"), json(200, { logid: "L-9" }));
    const d = deps(f.fn);
    const res = await sendTemplate(BASIC, d);
    expect(res).toMatchObject({ ok: true, providerLogId: "L-9", attempts: 3 });
    expect(f.calls).toHaveLength(3);
    // full jitter with random() = 0.5: 0.5 × 500, then 0.5 × 1000
    expect(d.sleeps).toEqual([250, 500]);
  });

  it(`gives up after ${OMNLY_MAX_ATTEMPTS} attempts and reports the failure as retryable`, async () => {
    const f = mockFetch(json(500, { error: "down" }));
    const d = deps(f.fn);
    const res = await sendTemplate(BASIC, d);
    expect(res).toMatchObject({ ok: false, reason: "SERVER_ERROR", retryable: true, attempts: OMNLY_MAX_ATTEMPTS });
    expect(f.calls).toHaveLength(OMNLY_MAX_ATTEMPTS);
    expect(d.sleeps).toHaveLength(OMNLY_MAX_ATTEMPTS - 1);
  });

  it("retries a 429 and honours a short Retry-After", async () => {
    const f = mockFetch(json(429, { message: "slow down" }, { "retry-after": "3" }), json(200, { logid: "L-2" }));
    const d = deps(f.fn);
    const res = await sendTemplate(BASIC, d);
    expect(res).toMatchObject({ ok: true, attempts: 2 });
    expect(d.sleeps).toEqual([3000]);
  });

  it("caps a long Retry-After instead of stalling the caller", async () => {
    const f = mockFetch(json(429, {}, { "retry-after": "3600" }), json(200, {}));
    const d = deps(f.fn);
    await sendTemplate(BASIC, d);
    expect(d.sleeps[0]).toBeLessThanOrEqual(10_000);
  });

  it("retries a connection failure", async () => {
    const f = mockFetch(new TypeError("fetch failed: ECONNRESET"), json(200, { logid: "L-3" }));
    const res = await sendTemplate(BASIC, deps(f.fn));
    expect(res).toMatchObject({ ok: true, providerLogId: "L-3", attempts: 2 });
  });

  it("does NOT retry a timeout — the message may already have been sent", async () => {
    const hang = () =>
      new Promise<Response>((_, reject) => {
        // resolves only when the client aborts
        const signal = f.calls.at(-1)!.init.signal!;
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const f = mockFetch(hang);
    const res = await sendTemplate(BASIC, deps(f.fn, { timeoutMs: 20 }));
    expect(res).toMatchObject({ ok: false, reason: "TIMEOUT", retryable: false, attempts: 1 });
    expect(f.calls).toHaveLength(1);
  });

  it("treats a 2xx whose body reports an error as a failure, without retrying", async () => {
    for (const body of [
      { status: "error", message: "Insufficient balance" },
      { success: false, msg: "Template not approved" },
      { type: "failed", reason: "x" },
      { error: "Invalid mobile" },
    ]) {
      const f = mockFetch(json(200, body));
      const res = await sendTemplate(BASIC, deps(f.fn));
      expect(res).toMatchObject({ ok: false, reason: "PROVIDER_ERROR", retryable: false });
      expect(f.calls).toHaveLength(1);
    }
  });

  it("does not follow a redirect", async () => {
    const f = mockFetch(new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }));
    const res = await sendTemplate(BASIC, deps(f.fn));
    expect(res).toMatchObject({ ok: false, reason: "REDIRECT", retryable: false });
    expect(f.calls).toHaveLength(1);
  });

  it("makes no call at all when Omnly is not configured", async () => {
    const f = mockFetch(json(200, {}));
    const res = await sendTemplate(BASIC, { config: null, fetch: f.fn });
    expect(res).toMatchObject({ ok: false, reason: "NOT_CONFIGURED", retryable: false, attempts: 0 });
    expect(f.calls).toHaveLength(0);
  });
});

// ── Input validation ─────────────────────────────────────────────────────────────────────────────

describe("sendTemplate — input validation (refused before any call)", () => {
  async function refused(input: Parameters<typeof sendTemplate>[0]) {
    const f = mockFetch(json(200, {}));
    const res = await sendTemplate(input, deps(f.fn));
    expect(f.calls).toHaveLength(0);
    expect(res.ok).toBe(false);
    return res;
  }

  it.each([
    ["an empty variable", ""],
    ["a whitespace-only variable", "   "],
    ["a newline", "line one\nline two"],
    ["a carriage return", "a\rb"],
    ["a tab", "a\tb"],
    ["five consecutive spaces", "a     b"],
  ])("refuses %s (Meta rule)", async (_label, value) => {
    const res = await refused({ ...BASIC, bodyValues: { "1": value } });
    expect(res).toMatchObject({ reason: "INVALID_INPUT" });
  });

  it("allows exactly four consecutive spaces", async () => {
    const f = mockFetch(json(200, {}));
    const res = await sendTemplate({ ...BASIC, bodyValues: { "1": "a    b" } }, deps(f.fn));
    expect(res.ok).toBe(true);
  });

  it("refuses body value keys that skip a number or are not numbers", async () => {
    await refused({ ...BASIC, bodyValues: { "1": "a", "3": "c" } });
    await refused({ ...BASIC, bodyValues: { "0": "a" } });
    await refused({ ...BASIC, bodyValues: { name: "a" } });
  });

  it("requires headerData on media and refuses a header on text", async () => {
    await refused({ to: TO, wid: "1", type: "media", bodyValues: { "1": "a" } });
    await refused({ ...BASIC, headerValues: { headerData: "https://x.test/a.pdf" } });
  });

  it("refuses an http media URL — WhatsApp fetches it publicly", async () => {
    await refused({ to: TO, wid: "1", type: "media", headerValues: { headerData: "http://x.test/a.pdf" } });
  });

  it("refuses a malformed wid, a bad button suffix and unknown fields", async () => {
    await refused({ ...BASIC, wid: "12 34" });
    await refused({ ...BASIC, buttonParamValue: "has space" });
    await refused({ ...BASIC, extra: true } as never);
  });

  it("reports an unsupported or invalid phone without calling", async () => {
    expect(await refused({ ...BASIC, to: "+14155550123" })).toMatchObject({ reason: "UNSUPPORTED_COUNTRY" });
    expect(await refused({ ...BASIC, to: "9876543210" })).toMatchObject({ reason: "INVALID_PHONE" });
  });
});

// ── sendBulk ─────────────────────────────────────────────────────────────────────────────────────

describe("sendBulk", () => {
  const mobile = (i: number) => `+9190000${String(i).padStart(5, "0")}`;

  it(`chunks 450 recipients into 3 calls of at most ${OMNLY_BULK_LIMIT}`, async () => {
    const f = mockFetch(json(200, { status: "success" }));
    const recipients = Array.from({ length: 450 }, (_, i) => ({ to: mobile(i), bodyValues: { "1": `P${i}` } }));
    const res = await sendBulk({ wid: "55", type: "text", recipients }, deps(f.fn));

    expect(res.ok).toBe(true);
    expect(f.calls).toHaveLength(3);
    expect(f.calls.map((c) => (c.body.data as unknown[]).length)).toEqual([200, 200, 50]);
    expect(res.chunks.map((c) => c.recipients.length)).toEqual([200, 200, 50]);
    for (const c of f.calls) {
      expect(c.body).toMatchObject({ version: "2.0", country_code: "91", wid: "55", type: "text" });
    }
    expect((f.calls[0].body.data as Record<string, unknown>[])[0]).toEqual({
      mobile: "9000000000",
      bodyValues: { "1": "P0" },
    });
    // every recipient sent exactly once, in order
    expect(res.chunks.flatMap((c) => c.recipients)).toEqual(recipients.map((r) => r.to));
  });

  it("refuses a bad number individually and still sends the rest", async () => {
    const f = mockFetch(json(200, {}));
    const res = await sendBulk(
      {
        wid: "55",
        type: "text",
        recipients: [{ to: mobile(1) }, { to: "+14155550123" }, { to: "not-a-phone" }, { to: mobile(2) }],
      },
      deps(f.fn)
    );
    expect(res.ok).toBe(false);
    expect(res.rejected.map((r) => r.reason)).toEqual(["UNSUPPORTED_COUNTRY", "INVALID_PHONE"]);
    expect(f.calls).toHaveLength(1);
    expect(res.chunks[0].recipients).toEqual([mobile(1), mobile(2)]);
  });

  it("reports each chunk's own result", async () => {
    const f = mockFetch(json(200, { logid: "A" }), json(400, { error: "bad" }));
    const recipients = Array.from({ length: 201 }, (_, i) => ({ to: mobile(i) }));
    const res = await sendBulk({ wid: "55", type: "text", recipients }, deps(f.fn));
    expect(res.ok).toBe(false);
    expect(res.chunks[0].result).toMatchObject({ ok: true, providerLogId: "A" });
    expect(res.chunks[1].result).toMatchObject({ ok: false, reason: "REJECTED" });
  });

  it("makes no call for an empty or malformed batch", async () => {
    const f = mockFetch(json(200, {}));
    expect((await sendBulk({ wid: "55", type: "text", recipients: [] }, deps(f.fn))).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
});

// ── Redaction ────────────────────────────────────────────────────────────────────────────────────

describe("the authkey never leaves the client", () => {
  const b64 = Buffer.from(KEY).toString("base64");

  /** Run a call with every console method spied, and return everything it could have leaked. */
  async function everythingVisible(run: () => Promise<unknown>) {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    let thrown: unknown = null;
    let result: unknown = null;
    try {
      result = await run();
    } catch (err) {
      thrown = err;
    }
    const logged = spies.flatMap((s) => s.mock.calls.flat()).map((a) => (typeof a === "string" ? a : JSON.stringify(a)));
    return { text: [JSON.stringify(result), String(thrown), ...logged].join("\n"), thrown };
  }

  it("redacts a key the provider echoes back in the body, in raw and base64 form", async () => {
    const f = mockFetch(
      json(200, { status: "success", logid: "L", echo: { authorization: `Basic ${KEY}`, note: `key=${KEY} b64=${b64}` } })
    );
    const { text, thrown } = await everythingVisible(() => sendTemplate(BASIC, deps(f.fn)));
    expect(thrown).toBeNull();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(b64);
    expect(text).toContain(REDACTED);
  });

  it("redacts the key from error messages — 4xx, 5xx, network and provider errors", async () => {
    const scenarios = [
      () => mockFetch(json(401, { message: `Authentication failed for key ${KEY}` })),
      () => mockFetch(json(500, { error: `upstream rejected ${b64}` })),
      () => mockFetch(new TypeError(`connect failed while sending ${KEY}`)),
      () => mockFetch(json(200, { status: "error", message: `bad key ${KEY}` })),
      () => mockFetch(new Response(`ERROR: invalid authkey ${KEY}`, { status: 200 })),
    ];
    for (const make of scenarios) {
      const f = make();
      const { text, thrown } = await everythingVisible(() => sendTemplate(BASIC, deps(f.fn)));
      expect(thrown).toBeNull();
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(b64);
    }
  });

  it("redacts under base64 mode too, and in bulk results", async () => {
    const f = mockFetch(json(500, { error: `got ${b64}` }));
    const { text } = await everythingVisible(() =>
      sendBulk(
        { wid: "1", type: "text", recipients: [{ to: TO }] },
        deps(f.fn, { config: { ...CONFIG, authMode: "base64" } })
      )
    );
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(b64);
  });

  it("redacts secret-named fields whatever they hold, and never mutates its input", () => {
    const input = { authkey: "something-else", nested: { "Auth Key": "x", token: "t-123456", ok: "fine" } };
    const copy = structuredClone(input);
    expect(redactValue(input, secretVariants(KEY))).toEqual({
      authkey: REDACTED,
      nested: { "Auth Key": REDACTED, token: REDACTED, ok: "fine" },
    });
    expect(input).toEqual(copy);
  });

  it("does not shred text over a trivially short secret", () => {
    expect(secretVariants("abc")).toEqual([]);
  });
});

// ── Response interpretation ──────────────────────────────────────────────────────────────────────

describe("interpretOmnlyBody", () => {
  it("finds a Log ID under any spelling, including nested", () => {
    expect(interpretOmnlyBody({ "Log ID": "A1" }).providerLogId).toBe("A1");
    expect(interpretOmnlyBody({ log_id: 42 }).providerLogId).toBe("42");
    expect(interpretOmnlyBody({ MessageId: "m-1" }).providerLogId).toBe("m-1");
    expect(interpretOmnlyBody({ data: { logid: "N1" } }).providerLogId).toBe("N1");
    expect(interpretOmnlyBody({ data: [{ msgid: "N2" }] }).providerLogId).toBe("N2");
  });

  it("treats an unrecognised success body as success with no id", () => {
    expect(interpretOmnlyBody({ status: "success" })).toEqual({ providerLogId: undefined });
    expect(interpretOmnlyBody("")).toEqual({ providerLogId: undefined });
    expect(interpretOmnlyBody("OK")).toEqual({ providerLogId: undefined });
  });

  it("recognises common error shapes", () => {
    expect(interpretOmnlyBody({ status: "FAILED", message: "x" }).error).toBe("x");
    expect(interpretOmnlyBody({ success: "false" }).error).toBeTruthy();
    expect(interpretOmnlyBody({ errors: ["a"] }).error).toBeTruthy();
    expect(interpretOmnlyBody("Error: unauthorized").error).toContain("unauthorized");
  });
});
