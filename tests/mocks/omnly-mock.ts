import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for Omnly (panel.omnly.in), for local end-to-end runs and manual testing. Nothing here
 * can reach the real provider: it listens on loopback only, and the app reaches it because
 * `OMNLY_BASE_URL` points here (`src/lib/omnly/config.ts` allows plain http for loopback alone).
 *
 * It behaves like the provider's documentation describes, and is strict where the docs are:
 *
 *   POST /restapi/requestjson.php   — `Authorization: Basic <key>` (raw or base64, as the app's
 *                                     `OMNLY_AUTH_MODE` may send either), JSON body, single
 *                                     (`country_code`, `mobile`, `wid`, `type`, `bodyValues`,
 *                                     `headerValues`, `button_param_value`) or bulk
 *                                     (`version: "2.0"`, `data[]`, at most 200).
 *   GET  /restapi/getbalance.php    — `?authkey=` (the one endpoint that takes the key in the URL;
 *                                     only `scripts/omnly-balance.ts` may call it).
 *
 * Anything else answers 404, and a GET to the send endpoint is refused — the app must never use the
 * GET variant, which puts the authkey in the URL. Every request is recorded, including its URL, so a
 * test can assert the key never appeared in one.
 *
 * **The response body is a guess.** Omnly's docs do not define it. The mock answers
 * `{ "status": "success", "message": "...", "logid": "..." }` — one plausible shape the client's
 * tolerant parser (`readLogId()` / `bodySignalsError()` in `src/lib/omnly/client.ts`) accepts. The
 * first real send should be compared against this and the mock corrected if it differs.
 *
 * **Delivery receipts.** With `receipts` set, every accepted message is followed by POSTs to the
 * app's status webhook using Omnly's documented field names, spelled the way the panel spells them
 * (`Mobile`, `Status`, `Log ID`, `Time`), so the app's key normalisation is exercised too.
 */

export type MockReply =
  | { kind: "success" }
  /** HTTP 200 whose body says it failed — the case the docs leave open. */
  | { kind: "error-body"; message?: string }
  | { kind: "http"; status: number; message?: string }
  /** Never answers until the client gives up (the client's timeout is 10 s). */
  | { kind: "hang" };

export type ReceiptStatus = "Sent" | "Delivered" | "Read" | "Failed";

export type RecordedRequest = {
  at: string;
  method: string;
  /** Path and query, verbatim — what a proxy log would hold. */
  url: string;
  authorization: string | null;
  body: unknown;
  /** What the mock answered. */
  status: number;
  logIds: string[];
};

export type RecordedSend = {
  wid: string;
  type: string;
  countryCode: string;
  mobile: string;
  bodyValues: Record<string, string>;
  headerValues?: Record<string, string>;
  buttonParamValue?: string;
  logId: string;
};

export type ReceiptRecord = { logId: string; mobile: string; status: ReceiptStatus; httpStatus: number | null; error?: string };

export type OmnlyMockOptions = {
  /** 0 = any free port. */
  port?: number;
  /** The authkey the app is configured with. Requests with any other key are refused 401. */
  authKey: string;
  /** Per-message answer; default success. Called once per recipient. */
  reply?: (send: Omit<RecordedSend, "logId">) => MockReply;
  /** Post delivery receipts back to the app. */
  receipts?: {
    /** e.g. `http://localhost:3100/api/webhooks/omnly/status?token=…` */
    webhookUrl: string;
    /** In order, after each accepted message. Default Delivered then Read. */
    sequence?: ReceiptStatus[];
    /** Gap before the first and between receipts. Default 300 ms. */
    delayMs?: number;
  };
  /** Reported by getbalance.php. */
  balance?: number;
  /** Silence the per-request console line (the CLI turns it on). */
  log?: (line: string) => void;
};

export type OmnlyMock = {
  /** `http://127.0.0.1:<port>` — the value for `OMNLY_BASE_URL`. */
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  sends: RecordedSend[];
  receipts: ReceiptRecord[];
  /** Replace the answer policy mid-run. */
  setReply(reply: OmnlyMockOptions["reply"]): void;
  /** Post one receipt by hand (for a status the automatic sequence does not cover). */
  sendReceipt(logId: string, mobile: string, status: ReceiptStatus): Promise<ReceiptRecord>;
  /** Resolves once every scheduled receipt has been posted. */
  settled(): Promise<void>;
  close(): Promise<void>;
};

export const OMNLY_MOCK_SEND_PATH = "/restapi/requestjson.php";
export const OMNLY_MOCK_BALANCE_PATH = "/restapi/getbalance.php";

/** Meta's rule, which Omnly passes on: no newlines, no more than four consecutive spaces. */
function badTemplateValue(v: unknown): string | null {
  if (typeof v !== "string" || v.trim() === "") return "must be a non-empty string";
  if (/[\r\n\t]/.test(v)) return "must not contain newlines or tabs";
  if (/ {5,}/.test(v)) return "must not contain more than four consecutive spaces";
  return null;
}

function validateRecipient(
  r: Record<string, unknown>,
  shared: { wid: unknown; type: unknown; country_code: unknown }
): { ok: true; send: Omit<RecordedSend, "logId"> } | { ok: false; error: string } {
  const wid = shared.wid;
  const type = shared.type;
  const cc = shared.country_code;
  if (typeof wid !== "string" || !/^\d+$/.test(wid)) return { ok: false, error: "wid must be a numeric string" };
  if (type !== "text" && type !== "media") return { ok: false, error: "type must be text or media" };
  if (typeof cc !== "string" || !/^\d{1,3}$/.test(cc)) return { ok: false, error: "country_code must be digits, without +" };
  const mobile = r.mobile;
  if (typeof mobile !== "string" || !/^\d{6,14}$/.test(mobile)) return { ok: false, error: "mobile must be the national number, digits only" };
  const bodyValues = (r.bodyValues ?? {}) as Record<string, unknown>;
  if (typeof bodyValues !== "object" || Array.isArray(bodyValues)) return { ok: false, error: "bodyValues must be an object" };
  for (const [k, v] of Object.entries(bodyValues)) {
    if (!/^\d+$/.test(k)) return { ok: false, error: `bodyValues key ${k} must be a number` };
    const bad = badTemplateValue(v);
    if (bad) return { ok: false, error: `bodyValues.${k} ${bad}` };
  }
  const headerValues = r.headerValues as Record<string, string> | undefined;
  if (type === "media") {
    const data = headerValues?.headerData;
    if (typeof data !== "string" || !/^https:\/\//.test(data)) {
      return { ok: false, error: "media templates need headerValues.headerData, a public https URL" };
    }
  }
  const button = r.button_param_value;
  if (button !== undefined && (typeof button !== "string" || button === "")) {
    return { ok: false, error: "button_param_value must be a non-empty string" };
  }
  return {
    ok: true,
    send: {
      wid,
      type,
      countryCode: cc,
      mobile,
      bodyValues: bodyValues as Record<string, string>,
      ...(headerValues ? { headerValues } : {}),
      ...(typeof button === "string" ? { buttonParamValue: button } : {}),
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (raw += c));
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

function istStamp(d: Date): string {
  // "2026-12-07 15:04:05" in IST — a guess at the panel's format; the app stores it verbatim.
  const ist = new Date(d.getTime() + 5.5 * 3_600_000);
  return ist.toISOString().replace("T", " ").slice(0, 19);
}

export async function startOmnlyMock(opts: OmnlyMockOptions): Promise<OmnlyMock> {
  const requests: RecordedRequest[] = [];
  const sends: RecordedSend[] = [];
  const receipts: ReceiptRecord[] = [];
  const pending = new Set<Promise<unknown>>();
  let reply = opts.reply;
  let seq = 0;
  const log = opts.log ?? (() => {});
  const accepted = new Set([`Basic ${opts.authKey}`, `Basic ${Buffer.from(opts.authKey).toString("base64")}`]);

  async function postReceipt(logId: string, mobile: string, status: ReceiptStatus): Promise<ReceiptRecord> {
    const record: ReceiptRecord = { logId, mobile, status, httpStatus: null };
    try {
      const res = await fetch(opts.receipts!.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ Mobile: mobile, Status: status, "Log ID": logId, Time: istStamp(new Date()) }),
      });
      record.httpStatus = res.status;
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
    }
    receipts.push(record);
    log(`receipt ${status} ${logId} → ${record.httpStatus ?? record.error}`);
    return record;
  }

  function scheduleReceipts(logId: string, mobile: string) {
    if (!opts.receipts) return;
    const sequence = opts.receipts.sequence ?? ["Delivered", "Read"];
    const gap = opts.receipts.delayMs ?? 300;
    const run = (async () => {
      for (const status of sequence) {
        await new Promise((r) => setTimeout(r, gap));
        await postReceipt(logId, mobile, status);
      }
    })();
    pending.add(run);
    void run.finally(() => pending.delete(run));
  }

  const server: Server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const path = url.split("?")[0];
    const record: RecordedRequest = {
      at: new Date().toISOString(),
      method: req.method ?? "",
      url,
      authorization: req.headers.authorization ?? null,
      body: null,
      status: 0,
      logIds: [],
    };
    requests.push(record);
    const answer = (status: number, body: unknown) => {
      record.status = status;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      log(`${record.method} ${path} → ${status}`);
    };

    if (path === OMNLY_MOCK_BALANCE_PATH && req.method === "GET") {
      const key = new URL(url, "http://mock").searchParams.get("authkey");
      if (key !== opts.authKey) return answer(401, { status: "error", message: "Invalid authkey" });
      return answer(200, { status: "success", balance: String(opts.balance ?? 1000) });
    }
    if (path !== OMNLY_MOCK_SEND_PATH) return answer(404, { status: "error", message: "Not found" });
    if (req.method !== "POST") {
      return answer(405, { status: "error", message: "Use the POST JSON endpoint" });
    }
    if (!accepted.has(record.authorization ?? "")) {
      return answer(401, { status: "error", message: "Invalid authkey" });
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readBody(req));
      record.body = body;
    } catch {
      return answer(400, { status: "error", message: "Body is not JSON" });
    }

    const bulk = body.version === "2.0";
    const recipients = bulk ? (body.data as Record<string, unknown>[] | undefined) : [body];
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return answer(400, { status: "error", message: "data must be a non-empty array" });
    }
    if (recipients.length > 200) return answer(400, { status: "error", message: "At most 200 recipients per call" });

    const results: { mobile: string; logid?: string; status: string; message?: string }[] = [];
    for (const r of recipients) {
      const checked = validateRecipient(r, { wid: body.wid, type: body.type, country_code: body.country_code });
      if (!checked.ok) return answer(400, { status: "error", message: checked.error });

      const policy = reply ? reply(checked.send) : { kind: "success" as const };
      if (policy.kind === "hang") return; // never answers; the client times out
      if (policy.kind === "http") {
        return answer(policy.status, { status: "error", message: policy.message ?? `HTTP ${policy.status}` });
      }
      if (policy.kind === "error-body") {
        if (!bulk) return answer(200, { status: "error", message: policy.message ?? "Template not approved" });
        results.push({ mobile: checked.send.mobile, status: "error", message: policy.message });
        continue;
      }
      seq += 1;
      const logId = `MOCK${Date.now().toString(36).toUpperCase()}${String(seq).padStart(4, "0")}`;
      sends.push({ ...checked.send, logId });
      record.logIds.push(logId);
      results.push({ mobile: checked.send.mobile, logid: logId, status: "success" });
      scheduleReceipts(logId, `${checked.send.countryCode}${checked.send.mobile}`);
    }

    if (!bulk) return answer(200, { status: "success", message: "Message queued", logid: results[0].logid });
    return answer(200, { status: "success", message: "Messages queued", data: results });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    sends,
    receipts,
    setReply(next) {
      reply = next;
    },
    sendReceipt(logId, mobile, status) {
      if (!opts.receipts) throw new Error("receipts.webhookUrl is not configured");
      return postReceipt(logId, mobile, status);
    },
    async settled() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
