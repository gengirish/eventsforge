// Proves the TicketType CHECK constraint rejects an oversell against the real database.
// Phase 3 gate item 2. Cleans up after itself.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const tag = `checkverify-${Date.now()}`;
let failures = 0;

function check(name, passed, detail) {
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!passed) failures++;
}

try {
  const org = await prisma.organization.create({
    data: { name: tag, slug: tag },
  });
  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug: tag,
      title: "Constraint verification",
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
    },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "GA", pricePaise: 50000, quantityTotal: 10 },
  });

  // 1. held + sold must not exceed total
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 11 WHERE id = ${tier.id}`;
    check("oversell via quantityHeld is rejected", false, "UPDATE succeeded — constraint is NOT enforcing");
  } catch (e) {
    check("oversell via quantityHeld is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 2. the combination, not just each column
  await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 6, "quantitySold" = 4 WHERE id = ${tier.id}`;
  check("held 6 + sold 4 of 10 is allowed", true, "boundary accepted");
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantitySold" = 5 WHERE id = ${tier.id}`;
    check("held 6 + sold 5 of 10 is rejected", false, "UPDATE succeeded — combination is NOT checked");
  } catch (e) {
    check("held 6 + sold 5 of 10 is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 3. negatives
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = -1 WHERE id = ${tier.id}`;
    check("negative quantityHeld is rejected", false, "UPDATE succeeded");
  } catch (e) {
    check("negative quantityHeld is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 4. the conditional-update hold pattern from BLUEPRINT 4.1 actually blocks at capacity
  await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 0, "quantitySold" = 10 WHERE id = ${tier.id}`;
  const affected = await prisma.$executeRaw`
    UPDATE "TicketType" SET "quantityHeld" = "quantityHeld" + 1
    WHERE id = ${tier.id}
      AND "quantityTotal" - "quantitySold" - "quantityHeld" >= 1`;
  check("conditional hold on a sold-out tier affects 0 rows", affected === 0, `rows affected: ${affected}`);

  // 5. tenant isolation is structural
  await prisma.organization.delete({ where: { id: org.id } });
  const orphanEvents = await prisma.event.count({ where: { orgId: org.id } });
  const orphanTiers = await prisma.ticketType.count({ where: { eventId: event.id } });
  check("deleting an org cascades events and tiers", orphanEvents === 0 && orphanTiers === 0,
    `events left: ${orphanEvents}, tiers left: ${orphanTiers}`);
} finally {
  await prisma.organization.deleteMany({ where: { slug: tag } });
  await prisma.$disconnect();
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
