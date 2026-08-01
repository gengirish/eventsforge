// Phase 1 gate, proven against the live database and the real route handlers.
//
//   BUILD-PLAN.md §4 Phase 1:
//     "create an org, create an event with two tiers, publish it. Role guard verified:
//      a SCANNER admin gets 403 on POST /api/events"
//
// This boots `next dev` and speaks HTTP to it, so what runs is the actual handler stack —
// middleware, requireRole(), Zod, Prisma — not a re-implementation of it.
//
// Authentication in the harness uses the same E2E_BYPASS_CLERK switch phase 0 shipped for
// Playwright (BLUEPRINT.md §8). src/lib/auth.ts honours `x-e2e-clerk-user-id` only when
// NODE_ENV is not "production" AND that flag is "1", and still requires a real Admin row —
// so the bypass supplies an identity, never a role.
//
// Dry run by default. `--execute` writes. Every row is tagged `p1verify-<timestamp>` and
// removed in the finally block.
//
//   node --env-file=.env.local scripts/verify-phase1.mjs
//   node --env-file=.env.local scripts/verify-phase1.mjs --execute

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";

const EXECUTE = process.argv.includes("--execute");
const PORT = Number(process.env.VERIFY_PORT ?? 3117);
const BASE = `http://127.0.0.1:${PORT}`;
const TAG = `p1verify-${Date.now()}`;

const OWNER = {
  clerkUserId: `${TAG}-owner`,
  email: `owner@${TAG}.test`,
  name: "Phase One Owner",
};
const SCANNER = { clerkUserId: `${TAG}-scanner`, email: `scanner@${TAG}.test` };
const OUTSIDER = {
  clerkUserId: `${TAG}-outsider`,
  email: `outsider@${TAG}.test`,
  name: "Other Org Owner",
};

let failures = 0;
let checks = 0;

function check(name, passed, detail) {
  checks++;
  if (!passed) failures++;
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────────────────────

function authHeaders(identity) {
  if (!identity) return {};
  return {
    "x-e2e-clerk-user-id": identity.clerkUserId,
    "x-e2e-clerk-email": identity.email ?? "",
    "x-e2e-clerk-name": identity.name ?? "",
  };
}

async function call(method, path, { as, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...authHeaders(as),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dev server
// ─────────────────────────────────────────────────────────────────────────────

async function startServer() {
  const child = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "dev", "--turbopack", "--port", String(PORT)],
    {
      cwd: process.cwd(),
      env: { ...process.env, E2E_BYPASS_CLERK: "1", NODE_ENV: "development" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  child.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(`[next] ${d}`));
  child.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(`[next] ${d}`));

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      // Any HTTP status means the server is up and the route compiled.
      const res = await fetch(`${BASE}/api/org`, { method: "GET" });
      if (res.status > 0) {
        await res.text();
        return child;
      }
    } catch {
      /* not listening yet */
    }
    await sleep(1000);
  }
  throw new Error(`next dev did not become ready on ${BASE} within 180s`);
}

function stopServer(child) {
  if (!child || child.killed) return;
  if (process.platform === "win32") {
    // child.kill() leaves the Next worker processes running on Windows.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Dry run
// ─────────────────────────────────────────────────────────────────────────────

if (!EXECUTE) {
  console.log(`DRY RUN — nothing will be written. Re-run with --execute.

Would boot:   next dev --turbopack --port ${PORT}   (E2E_BYPASS_CLERK=1)
Would tag:    ${TAG}
Would create: 2 Organizations, 3 Admins, 1 Event, 2 TicketTypes — all removed afterwards.

Checks:
   1  POST   /api/events                 no session            -> 401
   2  POST   /api/org/bootstrap          new Clerk user        -> 201, becomes OWNER
   3  POST   /api/org/bootstrap          same user again       -> 409 (idempotent refusal)
   4  GET    /api/org                    OWNER                 -> 200 with finance block
   5  GET    /api/org                    SCANNER               -> 200, finance null
   6  PUT    /api/org                    SCANNER               -> 403 (OWNER-only)
   7  POST   /api/events                 OWNER                 -> 201 DRAFT
   8  POST   /api/events/[id]/tiers      x2                    -> 201 each
   9  PATCH  /api/events/[id] PUBLISHED                        -> 200, publishedAt set
  10  POST   /api/events                 SCANNER               -> 403   << THE GATE
  11  GET    /api/events                 SCANNER               -> 403
  12  GET    /api/events/[id]            other org's OWNER     -> 404 (tenant isolation)
  13  PATCH  tier quantityTotal below sold+held                -> 409 with the real numbers
  14  PATCH  tier body carrying quantitySold                   -> ignored, counter unchanged
  15  POST   /api/events                 orgId in the body     -> ignored, session org wins
`);
  process.exit(0);
}

// ─────────────────────────────────────────────────────────────────────────────
// Execute
// ─────────────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient();
let server = null;

try {
  console.log(`tag: ${TAG}`);
  console.log("booting next dev …");
  server = await startServer();
  console.log(`ready on ${BASE}\n`);

  // 1 — fail closed with no session. Middleware is a pass-through in bypass mode, so this
  //     proves the handler itself denies rather than the matcher.
  {
    const r = await call("POST", "/api/events", { body: { title: "nope" } });
    check("unauthenticated POST /api/events is 401", r.status === 401, JSON.stringify(r.body));
  }

  // 1b — a Clerk user with no Admin row is denied, not defaulted to some org.
  {
    const r = await call("GET", "/api/events", {
      as: { clerkUserId: `${TAG}-ghost`, email: `ghost@${TAG}.test` },
    });
    check(
      "Clerk user with no Admin row is 403 NO_ADMIN",
      r.status === 403,
      JSON.stringify(r.body)
    );
  }

  // 2 — bootstrap
  let orgId;
  {
    const r = await call("POST", "/api/org/bootstrap", {
      as: OWNER,
      body: { name: `Phase One Co ${TAG}`, slug: TAG },
    });
    orgId = r.body?.data?.orgId;
    check(
      "POST /api/org/bootstrap creates an org and an OWNER",
      r.status === 201 && r.body?.success === true && r.body.data.role === "OWNER",
      `${r.status} ${JSON.stringify(r.body)}`
    );
  }

  // 3 — idempotent refusal
  {
    const r = await call("POST", "/api/org/bootstrap", {
      as: OWNER,
      body: { name: "Second attempt", slug: `${TAG}-again` },
    });
    const orgCount = await prisma.organization.count({
      where: { slug: { startsWith: TAG } },
    });
    check(
      "second bootstrap by the same user is 409 and creates nothing",
      r.status === 409 && orgCount === 1,
      `${r.status}, orgs with tag: ${orgCount}`
    );
  }

  // Seed the SCANNER directly — AdminInvite acceptance is phase 9, not phase 1.
  await prisma.admin.create({
    data: {
      orgId,
      clerkUserId: SCANNER.clerkUserId,
      email: SCANNER.email,
      name: "Door Staff",
      role: "SCANNER",
    },
  });

  // 4 / 5 — org read, and finance visibility by role
  {
    const owner = await call("GET", "/api/org", { as: OWNER });
    const scanner = await call("GET", "/api/org", { as: SCANNER });
    check(
      "GET /api/org exposes finance to OWNER only",
      owner.status === 200 &&
        owner.body.data.finance !== null &&
        scanner.status === 200 &&
        scanner.body.data.finance === null,
      `owner finance: ${JSON.stringify(owner.body?.data?.finance)}, scanner finance: ${JSON.stringify(
        scanner.body?.data?.finance
      )}`
    );
  }

  // 6 — PUT is OWNER-only
  {
    const r = await call("PUT", "/api/org", {
      as: SCANNER,
      body: { name: "Renamed by a scanner" },
    });
    const still = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true },
    });
    check(
      "PUT /api/org by SCANNER is 403 and does not write",
      r.status === 403 && still.name === `Phase One Co ${TAG}`,
      `${r.status}, name still ${JSON.stringify(still.name)}`
    );
  }

  // 7 — create the event
  let eventId;
  {
    const startsAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const endsAt = new Date(Date.now() + 14 * 86_400_000 + 3 * 3_600_000).toISOString();
    const r = await call("POST", "/api/events", {
      as: OWNER,
      body: {
        title: `Phase One Summit ${TAG}`,
        slug: `${TAG}-summit`,
        summary: "Gate verification event",
        category: "TECH",
        startsAt,
        endsAt,
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        venueName: "Verification Hall",
        // 15 — a client-supplied org id must be ignored, not honoured.
        orgId: "org_supplied_by_the_client",
      },
    });
    eventId = r.body?.data?.id;
    const row = eventId
      ? await prisma.event.findUnique({ where: { id: eventId }, select: { orgId: true } })
      : null;
    check(
      "POST /api/events creates a DRAFT event",
      r.status === 201 && r.body.data.status === "DRAFT",
      `${r.status} status=${r.body?.data?.status}`
    );
    check(
      "orgId in the request body is ignored — session org wins",
      row?.orgId === orgId,
      `stored orgId ${row?.orgId === orgId ? "matches session" : row?.orgId}`
    );
  }

  // 8 — two tiers
  let earlyBirdId;
  {
    const a = await call("POST", `/api/events/${eventId}/tiers`, {
      as: OWNER,
      body: {
        name: "Early Bird",
        pricePaise: 149900,
        quantityTotal: 100,
        sortOrder: 0,
        maxPerOrder: 4,
        // never writable from a route — must be stripped
        quantitySold: 999,
        quantityHeld: 999,
      },
    });
    const b = await call("POST", `/api/events/${eventId}/tiers`, {
      as: OWNER,
      body: { name: "General", pricePaise: 249900, quantityTotal: 250, sortOrder: 1 },
    });
    earlyBirdId = a.body?.data?.id;
    check(
      "POST /api/events/[id]/tiers creates two tiers",
      a.status === 201 && b.status === 201,
      `${a.status} / ${b.status}`
    );
    check(
      "counters ignore quantitySold/quantityHeld from the body",
      a.body?.data?.quantitySold === 0 && a.body?.data?.quantityHeld === 0,
      `sold=${a.body?.data?.quantitySold} held=${a.body?.data?.quantityHeld}`
    );
  }

  // 9 — publish
  {
    const r = await call("PATCH", `/api/events/${eventId}`, {
      as: OWNER,
      body: { status: "PUBLISHED" },
    });
    check(
      "PATCH /api/events/[id] { status: PUBLISHED } publishes",
      r.status === 200 &&
        r.body.data.status === "PUBLISHED" &&
        r.body.data.publishedAt !== null &&
        r.body.data.tiers.length === 2,
      `${r.status} status=${r.body?.data?.status} publishedAt=${r.body?.data?.publishedAt} tiers=${r.body?.data?.tiers?.length}`
    );
  }

  // 10 — THE GATE
  {
    const before = await prisma.event.count({ where: { orgId } });
    const r = await call("POST", "/api/events", {
      as: SCANNER,
      body: {
        title: "Scanner should not be able to create this",
        startsAt: new Date(Date.now() + 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 90_000_000).toISOString(),
      },
    });
    const after = await prisma.event.count({ where: { orgId } });
    check(
      "SCANNER gets 403 on POST /api/events  << PHASE 1 GATE",
      r.status === 403 && before === after,
      `${r.status} ${JSON.stringify(r.body)}; events ${before} -> ${after}`
    );
  }

  // 11 — the same guard on the read side
  {
    const r = await call("GET", "/api/events", { as: SCANNER });
    check("SCANNER gets 403 on GET /api/events", r.status === 403, `${r.status}`);
  }

  // 12 — tenant isolation: a different org's OWNER cannot read this event
  {
    const boot = await call("POST", "/api/org/bootstrap", {
      as: OUTSIDER,
      body: { name: `Other Co ${TAG}`, slug: `${TAG}-other` },
    });
    const r = await call("GET", `/api/events/${eventId}`, { as: OUTSIDER });
    const list = await call("GET", "/api/events", { as: OUTSIDER });
    check(
      "another org's OWNER gets 404 for this event and an empty list",
      boot.status === 201 && r.status === 404 && list.body?.data?.total === 0,
      `bootstrap ${boot.status}, GET by id ${r.status}, their list total ${list.body?.data?.total}`
    );
  }

  // 13 — capacity floor. Simulates phase 3 having sold/held stock by writing the counters
  //      with raw SQL, which is the only place in this repo outside inventory.ts that does.
  {
    await prisma.$executeRaw`
      UPDATE "TicketType" SET "quantitySold" = 30, "quantityHeld" = 5 WHERE id = ${earlyBirdId}`;

    const r = await call("PATCH", `/api/events/${eventId}/tiers`, {
      as: OWNER,
      body: { id: earlyBirdId, quantityTotal: 20 },
    });
    const row = await prisma.ticketType.findUnique({
      where: { id: earlyBirdId },
      select: { quantityTotal: true },
    });
    const msg = r.body?.error ?? "";
    check(
      "reducing quantityTotal below sold+held is 409 with the real numbers, not a 500",
      r.status === 409 && msg.includes("35") && msg.includes("30") && msg.includes("5"),
      `${r.status} ${JSON.stringify(msg)}`
    );
    check(
      "the refused reduction left quantityTotal untouched",
      row.quantityTotal === 100,
      `quantityTotal=${row.quantityTotal}`
    );

    const ok = await call("PATCH", `/api/events/${eventId}/tiers`, {
      as: OWNER,
      body: { id: earlyBirdId, quantityTotal: 40, name: "Early Bird (extended)" },
    });
    check(
      "a reduction that respects the floor succeeds",
      ok.status === 200 && ok.body.data.quantityTotal === 40 && ok.body.data.quantitySold === 30,
      `${ok.status} total=${ok.body?.data?.quantityTotal} sold=${ok.body?.data?.quantitySold}`
    );
  }

  // 14 — a PATCH cannot move the counters
  {
    await call("PATCH", `/api/events/${eventId}/tiers`, {
      as: OWNER,
      body: { id: earlyBirdId, quantitySold: 0, quantityHeld: 0, name: "Early Bird" },
    });
    const row = await prisma.ticketType.findUnique({
      where: { id: earlyBirdId },
      select: { quantitySold: true, quantityHeld: true, name: true },
    });
    check(
      "PATCH carrying quantitySold/quantityHeld leaves both unchanged",
      row.quantitySold === 30 && row.quantityHeld === 5 && row.name === "Early Bird",
      `sold=${row.quantitySold} held=${row.quantityHeld} name=${JSON.stringify(row.name)}`
    );
  }

  // 15 — a malformed body is a 400, never a 500
  {
    const bad = await fetch(`${BASE}/api/events`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders(OWNER) },
      body: "{not json",
    });
    const short = await call("POST", "/api/events", { as: OWNER, body: { title: "x" } });
    check(
      "malformed and invalid bodies are 400, not 500",
      bad.status === 400 && short.status === 400,
      `malformed ${bad.status}, invalid ${short.status}`
    );
  }
} catch (err) {
  failures++;
  console.error("\nHARNESS ERROR", err);
} finally {
  stopServer(server);
  const removed = await prisma.organization.deleteMany({
    where: { slug: { startsWith: TAG } },
  });
  console.log(`\ncleanup: removed ${removed.count} organization(s) tagged ${TAG}`);
  const leftoverAdmins = await prisma.admin.count({
    where: { clerkUserId: { startsWith: TAG } },
  });
  const leftoverEvents = await prisma.event.count({ where: { slug: { startsWith: TAG } } });
  console.log(`cleanup: leftover admins ${leftoverAdmins}, leftover events ${leftoverEvents}`);
  await prisma.$disconnect();
}

console.log(
  failures === 0
    ? `\nALL ${checks} CHECKS PASSED`
    : `\n${failures} of ${checks} CHECK(S) FAILED`
);
process.exit(failures === 0 ? 0 : 1);
