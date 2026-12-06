/**
 * QA D5: move every Admin from the Clerk DEVELOPMENT instance to the PRODUCTION instance.
 * **For the owner to run.** See docs/qa-2026-12-05/D5-clerk-production.md for the whole cutover.
 *
 *   CLERK_PROD_SECRET_KEY=sk_live_... node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs
 *       dry run: reads Admin rows and looks each email up in the PRODUCTION Clerk instance
 *   ... --create-missing --execute
 *       creates the production Clerk users that do not exist yet (email only, no password; they
 *       sign in with Google or an email code). Writes to Clerk only.
 *   ... --execute
 *       rewrites Admin.clerkUserId to the production user ids. Writes a rollback file first.
 *   ... --rollback=<file> --execute
 *       puts the old dev ids back from that file.
 *
 * Dry-run by default, per the convention every script here follows.
 *
 * ── Why only one column ────────────────────────────────────────────────────────
 *
 * A Clerk user id is instance-scoped: the same person has a different `user_...` id in the
 * production instance. `Admin.clerkUserId` is the ONLY place this app stores a Clerk id
 * (prisma/schema.prisma). Everything else that names a person -- check-ins, UPI verifications,
 * transfers, Razorpay connections, refunds -- stores `Admin.id`, which does not change. Readers
 * of the column: `getSession()` / `requireRole()` / `requireScannerAccess()` / `getClerkIdentity*`
 * and `bootstrapOrganization()` in src/lib/auth.ts, `loadDashboard()` in
 * src/components/dashboard/data.ts, and `POST /api/org/bootstrap`. Attendees have no accounts.
 *
 * ── How a row is matched ───────────────────────────────────────────────────────
 *
 * By `Admin.email`, case-insensitively, against the production instance's users. Outcomes:
 *   MAP        exactly one production user with that email   -> rewrite on --execute
 *   DONE       Admin.clerkUserId already is that user's id   -> nothing to do
 *   MISSING    no production user yet                        -> --create-missing, or have them
 *                                                                sign up on production first
 *   AMBIGUOUS  more than one production user                 -> resolve by hand in Clerk
 *   CONFLICT   that production id is already on another Admin -> resolve by hand
 *
 * **Order matters.** An admin who signs in to production BEFORE their row is mapped has no Admin
 * row there, and the dashboard offers them "create an organization". If they do, their production
 * id is attached to a new, empty org and their real row reports CONFLICT. Run --create-missing and
 * the mapping before switching the keys in Vercel.
 *
 * The rewrite is one transaction, and each UPDATE is conditional on the old id still being there,
 * so a second run, or a row edited in between, changes nothing it should not.
 */
import { writeFileSync, readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const createMissing = args.includes("--create-missing");
const rollbackArg = args.find((a) => a.startsWith("--rollback="));
const key = process.env.CLERK_PROD_SECRET_KEY ?? "";

const prisma = new PrismaClient();

async function clerk(path, init = {}) {
  const res = await fetch(`https://api.clerk.com/v1${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body?.errors?.[0]?.long_message ?? body?.errors?.[0]?.message ?? res.statusText;
    throw new Error(`Clerk ${init.method ?? "GET"} ${path.split("?")[0]} -> ${res.status}: ${msg}`);
  }
  return body;
}

async function rollback(file) {
  const rows = JSON.parse(readFileSync(file, "utf8"));
  console.log(`Rollback file ${file}: ${rows.length} row(s)`);
  for (const r of rows) console.log(`  ${r.email}  ${r.to} -> ${r.from}`);
  if (!execute) {
    console.log("\nDry run: nothing written. Add --execute to restore the old ids.");
    return;
  }
  const n = await prisma.$transaction(async (tx) => {
    let count = 0;
    for (const r of rows) {
      count += await tx.$executeRaw`
        UPDATE "Admin" SET "clerkUserId" = ${r.from} WHERE "id" = ${r.adminId} AND "clerkUserId" = ${r.to}`;
    }
    return count;
  });
  console.log(`Restored ${n} of ${rows.length}.`);
}

async function main() {
  if (rollbackArg) return rollback(rollbackArg.slice("--rollback=".length));

  if (!key.startsWith("sk_live_")) {
    console.error(
      "Set CLERK_PROD_SECRET_KEY to the PRODUCTION instance's secret key (sk_live_...). " +
        "A development key would map admins onto the instance they are already on."
    );
    process.exitCode = 1;
    return;
  }

  const admins = await prisma.admin.findMany({
    select: { id: true, email: true, clerkUserId: true, role: true, org: { select: { slug: true } } },
    orderBy: [{ orgId: "asc" }, { email: "asc" }],
  });
  const byClerkId = new Map(admins.map((a) => [a.clerkUserId, a.id]));

  const plan = [];
  for (const a of admins) {
    const email = a.email.trim().toLowerCase();
    const users = await clerk(`/users?email_address=${encodeURIComponent(email)}&limit=10`);
    let status;
    let prodId = null;
    if (!Array.isArray(users) || users.length === 0) status = "MISSING";
    else if (users.length > 1) status = "AMBIGUOUS";
    else {
      prodId = users[0].id;
      if (prodId === a.clerkUserId) status = "DONE";
      else if (byClerkId.has(prodId) && byClerkId.get(prodId) !== a.id) status = "CONFLICT";
      else status = "MAP";
    }
    plan.push({ adminId: a.id, org: a.org.slug, role: a.role, email, from: a.clerkUserId, prodId, status });
  }

  for (const p of plan) {
    console.log(
      `  ${p.status.padEnd(9)} ${p.org.padEnd(28)} ${p.role.padEnd(7)} ${p.email}  ${p.from}${p.prodId ? ` -> ${p.prodId}` : ""}`
    );
  }
  const count = (s) => plan.filter((p) => p.status === s).length;
  console.log(
    `\n${plan.length} admin(s): ${count("MAP")} to map, ${count("DONE")} done, ${count("MISSING")} missing, ` +
      `${count("AMBIGUOUS")} ambiguous, ${count("CONFLICT")} conflict.`
  );

  if (createMissing) {
    const missing = plan.filter((p) => p.status === "MISSING");
    if (!execute) {
      console.log(`\nDry run: would create ${missing.length} production Clerk user(s). Add --execute.`);
      return;
    }
    for (const p of missing) {
      // external_id keeps the dev id on the production user, for traceability.
      const u = await clerk("/users", {
        method: "POST",
        body: JSON.stringify({ email_address: [p.email], external_id: p.from, skip_password_requirement: true }),
      });
      console.log(`  created ${u.id} for ${p.email}`);
    }
    console.log("\nCreated. Run again without --create-missing to map them.");
    return;
  }

  const toMap = plan.filter((p) => p.status === "MAP");
  if (!execute) {
    console.log(`\nDry run: nothing written. --execute would rewrite ${toMap.length} Admin.clerkUserId value(s).`);
    return;
  }
  if (count("AMBIGUOUS") + count("CONFLICT") > 0) {
    console.error("Refusing to write while any row is AMBIGUOUS or CONFLICT. Resolve those in Clerk first.");
    process.exitCode = 1;
    return;
  }

  const file = `clerk-admin-map-rollback-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(
    file,
    JSON.stringify(toMap.map((p) => ({ adminId: p.adminId, email: p.email, from: p.from, to: p.prodId })), null, 2)
  );
  console.log(`\nRollback file written first: ${file}`);

  const n = await prisma.$transaction(async (tx) => {
    let total = 0;
    for (const p of toMap) {
      total += await tx.$executeRaw`
        UPDATE "Admin" SET "clerkUserId" = ${p.prodId} WHERE "id" = ${p.adminId} AND "clerkUserId" = ${p.from}`;
    }
    return total;
  });
  console.log(`Mapped ${n} of ${toMap.length}.`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
