import { test, expect, type APIRequestContext } from "@playwright/test";
import {
  db,
  disconnect,
  hasDatabase,
  identity,
  loadEnvLocal,
  purge,
  seedOrg,
  seedTicket,
  signQr,
  type SeededTicket,
} from "./helpers";

/**
 * The door. `/api/scan/[eventId]/auth`, `/api/events/[id]/manifest`,
 * `/api/tickets/[id]/checkin`, and the `/scan` PWA shell.
 *
 * ── Why this file exists ──────────────────────────────────────────────────────
 *
 * The scanner shipped refusing **every genuine ticket**. The manifest carries a *truncated*
 * 24-character HMAC and a QR carries the full 43-character digest, and the client compared
 * them with `!==`. Its unit test passed the whole time because the fixture used the same
 * string on both sides — self-consistent, and therefore blind to the one thing that mattered.
 *
 * So the first assertion below is not a behaviour, it is that **truncation exists**: the
 * manifest digest must be a strict prefix of the QR digest, and the two must not be equal.
 * A change that makes them equal would make every other test here pass while the real door
 * broke, which is precisely what happened.
 *
 * Everything else asserts the contract in BLUEPRINT §5.2: green / amber-with-attribution /
 * red-with-a-reason, and never a generic error.
 */

const TAG = `scan-${Date.now().toString(36)}`;
const PIN = "445566";

let orgId = "";
let eventId = "";
let otherEventId = "";
let ownerId = "";
let issued: SeededTicket;
let secondIssued: SeededTicket;
let refunded: SeededTicket;
let alreadyIn: SeededTicket;
let foreign: SeededTicket;

test.describe.configure({ mode: "serial" });

/**
 * Its own rate-limit bucket. `/api/scan/[eventId]/auth` allows 10 exchanges per IP per minute
 * — deliberately tight, because a 4-8 digit PIN is brute-forceable — and every spec otherwise
 * arrives from the same local address. Sharing a bucket made this file fail with 429 only when
 * run alongside `refunds.spec.ts`, which is the worst kind of failure: real, deterministic,
 * and invisible in isolation. Same device the checkout specs use (see checkout.spec.ts).
 */
test.use({ extraHTTPHeaders: { "x-forwarded-for": "203.0.113.90" } });

/**
 * One exchange, reused. A scanner at a door signs in once a shift and holds a ~12h token; a
 * fresh exchange per assertion is neither realistic nor free.
 */
let sharedToken = "";

test.beforeAll(async ({ request }) => {
  loadEnvLocal();
  test.skip(!hasDatabase, "needs DATABASE_URL");

  const seeded = await seedOrg({
    tag: TAG,
    events: [
      { slug: "door", title: "Door Event", tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 50 }] },
      { slug: "other", title: "Other Event", tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 50 }] },
    ],
  });

  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.door;
  otherEventId = seeded.eventIds.other;

  const tiers = await db().ticketType.findMany({
    where: { eventId: { in: [eventId, otherEventId] } },
    select: { id: true, eventId: true },
  });
  const tierFor = (e: string) => tiers.find((t) => t.eventId === e)!.id;

  const common = { tag: TAG, orgId, eventId, ticketTypeId: tierFor(eventId) };
  issued = await seedTicket({ ...common, attendeeName: "Asha Valid", suffix: "valid" });
  secondIssued = await seedTicket({ ...common, attendeeName: "Bala Manual", suffix: "manual" });
  refunded = await seedTicket({ ...common, attendeeName: "Chit Refunded", suffix: "refunded", status: "REFUNDED" });
  alreadyIn = await seedTicket({
    ...common,
    attendeeName: "Dev Alreadyin",
    suffix: "alreadyin",
    checkedInAt: new Date("2026-08-08T14:12:00Z"),
    checkInSource: "pin:gate-2",
  });
  foreign = await seedTicket({
    tag: TAG,
    orgId,
    eventId: otherEventId,
    ticketTypeId: tierFor(otherEventId),
    attendeeName: "Eve Foreign",
    suffix: "foreign",
  });

  // Set the door PIN through the real endpoint rather than hashing by hand — it is the
  // fixture *and* a test that MANAGER+ can set one.
  const res = await request.put(`/api/events/${eventId}/scanner-pin`, {
    headers: identity(ownerId),
    data: { pin: PIN },
  });
  expect(res.status(), "seeding the door PIN").toBe(200);

  sharedToken = await pinToken(request);
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/** Exchange the PIN for the bearer token every scanner request carries. */
async function pinToken(request: APIRequestContext, pin = PIN, event = eventId): Promise<string> {
  const res = await request.post(`/api/scan/${event}/auth`, { data: { pin } });
  expect(res.status()).toBe(200);
  return (await res.json()).data.token as string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// ─────────────────────────────────────────────────────────────────────────────
// PIN exchange
// ─────────────────────────────────────────────────────────────────────────────

test("a wrong PIN is refused and mints no token", async ({ request }) => {
  const res = await request.post(`/api/scan/${eventId}/auth`, { data: { pin: "999999" } });
  expect(res.status()).toBe(401);
  expect(JSON.stringify(await res.json())).not.toContain("token");
});

test("a PIN token is scoped to its own event", async ({ request }) => {
  const token = sharedToken;
  // Same token, different event: the manifest for an event it was not minted for must refuse.
  const res = await request.get(`/api/events/${otherEventId}/manifest`, { headers: bearer(token) });
  expect(res.status()).toBe(401);
});

test("the scanner endpoints refuse an anonymous caller at the handler, not the edge", async ({ request }) => {
  const res = await request.get(`/api/events/${eventId}/manifest`);
  expect(res.status()).toBe(401);
  // "Scanner access required" is requireScannerAccess()'s message; "Sign in to continue" is
  // middleware's. Getting the latter would mean the manifest had slipped back behind the
  // Clerk-only matcher, making the PIN branch dead code — a bug that has occurred twice.
  expect((await res.json()).error).toContain("Scanner access required");
});

// ─────────────────────────────────────────────────────────────────────────────
// Manifest
// ─────────────────────────────────────────────────────────────────────────────

test("the manifest lists ISSUED tickets only, and its HMAC is a TRUNCATION of the QR digest", async ({
  request,
}) => {
  const token = sharedToken;
  const res = await request.get(`/api/events/${eventId}/manifest`, { headers: bearer(token) });
  expect(res.status()).toBe(200);
  const manifest = (await res.json()).data;

  const ids: string[] = manifest.tickets.map((t: { id: string }) => t.id);
  expect(ids).toContain(issued.ticketId);
  expect(ids, "a refunded ticket must never reach the door's cache").not.toContain(refunded.ticketId);
  expect(ids, "another event's ticket must not appear").not.toContain(foreign.ticketId);

  // ── The regression guard. See the file header. ──
  const entry = manifest.tickets.find((t: { id: string }) => t.id === issued.ticketId);
  const full = signQr(issued.ticketId).split(".")[2];
  expect(entry.hmac.length, "manifest digest should be truncated").toBeLessThan(full.length);
  expect(full.startsWith(entry.hmac), "manifest digest must prefix the QR digest").toBe(true);
  expect(entry.hmac).not.toBe(full);

  // No PII beyond what a door needs.
  expect(Object.keys(entry).sort()).toEqual(["code", "hmac", "id", "name", "tierName"]);
});

test("the delta reports a ticket refunded after the manifest was issued", async ({ request }) => {
  const token = sharedToken;
  const since = new Date().toISOString();

  const victim = await seedTicket({
    tag: TAG,
    orgId,
    eventId,
    ticketTypeId: (await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })).id,
    attendeeName: "Fay Revoked",
    suffix: "revoked",
  });
  await db().ticket.update({ where: { id: victim.ticketId }, data: { status: "REFUNDED" } });

  const res = await request.get(`/api/events/${eventId}/manifest/delta?since=${encodeURIComponent(since)}`, {
    headers: bearer(token),
  });
  expect(res.status()).toBe(200);
  const revoked: { id: string }[] = (await res.json()).data.revoked;
  expect(revoked.map((r) => r.id)).toContain(victim.ticketId);
});

// ─────────────────────────────────────────────────────────────────────────────
// Check-in — the three outcomes
// ─────────────────────────────────────────────────────────────────────────────

test("a valid scan checks in once, and the rescan says WHEN and BY WHOM", async ({ request }) => {
  const token = sharedToken;

  const first = await request.post(`/api/tickets/${issued.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: signQr(issued.ticketId) },
  });
  expect(first.status()).toBe(200);
  const green = (await first.json()).data;
  expect(green.name).toBe("Asha Valid");
  expect(green.checkedInAt).toBeTruthy();

  const second = await request.post(`/api/tickets/${issued.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: signQr(issued.ticketId) },
  });
  expect(second.status()).toBe(409);
  const amber = await second.json();
  // The whole replay defence is that door staff can settle a dispute. A generic error is the
  // failure mode being guarded against — it is what makes staff wave someone through.
  expect(amber.alreadyCheckedInAt).toBeTruthy();
  expect(amber.by, "the amber screen must be able to name who scanned it").toBeTruthy();
  expect(new Date(amber.alreadyCheckedInAt).getTime()).toBe(new Date(green.checkedInAt).getTime());

  const row = await db().ticket.findUniqueOrThrow({
    where: { id: issued.ticketId },
    select: { checkedInAt: true },
  });
  expect(row.checkedInAt).not.toBeNull();
});

test("a replayed offline-queue entry is the same 409, never a second check-in", async ({ request }) => {
  const token = sharedToken;
  // Three flushes of the same queued entry, as a scanner reconnecting repeatedly would send.
  for (let i = 0; i < 3; i++) {
    const res = await request.post(`/api/tickets/${issued.ticketId}/checkin`, {
      headers: bearer(token),
      data: { eventId, qr: signQr(issued.ticketId) },
    });
    expect(res.status()).toBe(409);
  }
  const count = await db().ticket.count({
    where: { id: issued.ticketId, checkedInAt: { not: null } },
  });
  expect(count).toBe(1);
});

test("manual code entry works — the camera-denial fallback", async ({ request }) => {
  const token = sharedToken;
  const res = await request.post(`/api/tickets/${secondIssued.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, code: secondIssued.code },
  });
  expect(res.status()).toBe(200);
  expect((await res.json()).data.name).toBe("Bala Manual");
});

test("red paths each carry their own reason", async ({ request }) => {
  const token = sharedToken;

  const refundedRes = await request.post(`/api/tickets/${refunded.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: signQr(refunded.ticketId) },
  });
  expect(refundedRes.status()).toBe(403);
  expect((await refundedRes.json()).reason).toBe("REFUNDED");

  const wrongEvent = await request.post(`/api/tickets/${foreign.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: signQr(foreign.ticketId) },
  });
  expect(wrongEvent.status()).toBe(403);
  expect((await wrongEvent.json()).reason).toBe("WRONG_EVENT");

  const tampered = signQr(issued.ticketId).slice(0, -4) + "AAAA";
  const badSig = await request.post(`/api/tickets/${issued.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: tampered },
  });
  expect(badSig.status()).toBe(403);
  expect((await badSig.json()).reason).toBe("BAD_SIGNATURE");
});

test("a ticket already checked in by someone else reports that scanner", async ({ request }) => {
  const token = sharedToken;
  const res = await request.post(`/api/tickets/${alreadyIn.ticketId}/checkin`, {
    headers: bearer(token),
    data: { eventId, qr: signQr(alreadyIn.ticketId) },
  });
  expect(res.status()).toBe(409);
  const body = await res.json();
  expect(new Date(body.alreadyCheckedInAt).toISOString()).toBe("2026-08-08T14:12:00.000Z");
  expect(String(body.by)).not.toBe("");
});

// ─────────────────────────────────────────────────────────────────────────────
// The PWA shell
// ─────────────────────────────────────────────────────────────────────────────

test("the scanner page is reachable without a Clerk account and asks for the PIN", async ({ page }) => {
  await page.goto(`/scan/${eventId}`);
  // No redirect to /sign-in: venue staff have no account by design.
  expect(page.url()).toContain(`/scan/${eventId}`);
  await expect(page.getByRole("heading").first()).toBeVisible();
  await expect(page.locator('input[inputmode="numeric"], input[type="password"], input[type="tel"]').first())
    .toBeVisible();
});

test("the PWA manifest and offline shell are served without auth", async ({ request }) => {
  for (const path of ["/manifest.webmanifest", "/offline"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
  }
});
