/**
 * QA D9 (05/12/2026): hide test events from the public pages.
 *
 *   node --env-file=.env.local scripts/qa-2026-12-06-hide-test-events.mjs            # dry run (default)
 *   node --env-file=.env.local scripts/qa-2026-12-06-hide-test-events.mjs --execute --ids=<id>,<id>
 *
 * Dry-run by default, per the convention every script here follows. **For the owner to run.**
 * Nothing in the QA fix pack runs it against production.
 *
 * ── What it does ───────────────────────────────────────────────────────────────
 *
 * The QA pass found test events listed on the public landing page and organizer pages:
 * "Settlement-Test", "InviteByOrg", "Test Event..." and "Pooja". The dry run lists every event
 * whose title matches one of those patterns, with its organization, status, dates and how many
 * tickets it has issued, and prints the exact `--execute` command for the ones not yet hidden.
 *
 * `--execute` sets `Event.hiddenFromPublic = true` on **exactly the ids you pass**, and only if
 * each one is still a candidate (title still matches, not already hidden). It never infers the
 * list itself: "Pooja" in particular may be a real private event rather than a test, and that is
 * a call for a human reading the dry run, not for a pattern. Remove any id you want left listed.
 *
 * ── What hiding does and does not do ───────────────────────────────────────────
 *
 * Hidden = unlisted. The event leaves `/` and `/o/<orgSlug>` (within the 5-minute ISR window)
 * and its page becomes noindex. It is NOT unpublished: `/e/<slug>` still renders and still sells
 * to anyone with the link, and every issued ticket keeps working. To stop sales as well, cancel
 * or unpublish it from the dashboard. Undo with the "Hide from public pages" box on the event's
 * dashboard page.
 *
 * It writes one column on the listed Event rows and nothing else: no orders, tickets, holds,
 * counters or org rows.
 *
 * Requires migration 20261206120000_event_hidden_and_org_slug_history to be deployed first; the
 * script checks for the column and stops if it is missing.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const idsArg = args.find((a) => a.startsWith("--ids="));
const ids = idsArg
  ? idsArg
      .slice("--ids=".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : [];

/** ILIKE patterns, from the QA report. Case-insensitive; `%` is a wildcard. */
const PATTERNS = ["Settlement-Test%", "InviteByOrg%", "Test Event%", "%Pooja%"];

function heading(text) {
  console.log(`\n${text}\n${"-".repeat(text.length)}`);
}

function ist(d) {
  return d
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(d)
    : "-";
}

async function columnExists() {
  const rows = await prisma.$queryRaw`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'Event' AND column_name = 'hiddenFromPublic'`;
  return rows.length > 0;
}

async function loadCandidates(client) {
  return client.$queryRaw`
    SELECT e."id", e."title", e."slug", e."status"::text AS "status", e."startsAt", e."endsAt",
           e."hiddenFromPublic", o."slug" AS "orgSlug", o."name" AS "orgName",
           (SELECT count(*)::int FROM "Ticket" t WHERE t."eventId" = e."id" AND t."status" = 'ISSUED') AS "issued"
    FROM "Event" e
    JOIN "Organization" o ON o."id" = e."orgId"
    WHERE e."title" ILIKE ANY (${PATTERNS})
    ORDER BY o."slug", e."title", e."id"`;
}

async function main() {
  if (!(await columnExists())) {
    console.error(
      'Column "Event"."hiddenFromPublic" does not exist. Deploy migration ' +
        "20261206120000_event_hidden_and_org_slug_history first."
    );
    process.exitCode = 1;
    return;
  }

  const now = new Date();
  const candidates = await loadCandidates(prisma);

  heading(`Events whose title matches ${PATTERNS.join(" | ")}`);
  if (candidates.length === 0) console.log("  (none)");
  for (const e of candidates) {
    const live = e.status === "PUBLISHED" && e.endsAt > now;
    console.log(
      `  ${e.hiddenFromPublic ? "[hidden] " : ""}${e.id}  "${e.title}"  /e/${e.slug}\n` +
        `      org ${e.orgSlug} (${e.orgName}) · ${e.status}${live ? " (live)" : ""} · ` +
        `${ist(e.startsAt)} to ${ist(e.endsAt)} IST · ${e.issued} issued ticket(s)`
    );
  }

  const toHide = candidates.filter((e) => !e.hiddenFromPublic);

  if (!execute) {
    heading("Dry run: nothing written");
    if (toHide.length === 0) {
      console.log("  Every matching event is already hidden.");
    } else {
      console.log("  Review the list above. Remove any id that is a real event, then run:\n");
      console.log(
        `  node --env-file=.env.local scripts/qa-2026-12-06-hide-test-events.mjs --execute --ids=${toHide
          .map((e) => e.id)
          .join(",")}`
      );
    }
    return;
  }

  if (ids.length === 0) {
    console.error("--execute needs --ids=<id>,<id>: the script never decides the list itself.");
    process.exitCode = 1;
    return;
  }

  const eligible = new Set(toHide.map((e) => e.id));
  const refused = ids.filter((id) => !eligible.has(id));
  if (refused.length > 0) {
    console.error(
      `Refusing: not a current, unhidden candidate: ${refused.join(", ")}. Nothing written.`
    );
    process.exitCode = 1;
    return;
  }

  // The title filter is repeated in the UPDATE, so a row renamed between the read above and this
  // write is not hidden on the strength of a title it no longer has.
  const updated = await prisma.$executeRaw`
    UPDATE "Event" SET "hiddenFromPublic" = true, "updatedAt" = now()
    WHERE "id" = ANY (${ids}) AND "hiddenFromPublic" = false AND "title" ILIKE ANY (${PATTERNS})`;

  heading("Executed");
  console.log(`  Hidden ${updated} of ${ids.length} event(s).`);
  if (updated !== ids.length) {
    console.log("  Some rows changed since the read (renamed or already hidden); rerun the dry run.");
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
