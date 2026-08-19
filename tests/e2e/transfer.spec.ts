import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * Ticket transfer, end to end.
 *
 * CLAUDE.md's E2E gap table named this the one that mattered most, and the reason is structural:
 * `tests/unit/transfers.test.ts` has 22 tests and **not one of them crosses a page boundary**.
 * The feature is a four-hop flow —
 *
 *     /t/<token>  →  offer  →  /transfer/<claimToken>  →  claim  →  a *different* /t/<token>
 *
 * — and the interesting failures all live in the seams between those hops, where a unit test
 * cannot go:
 *
 *   - the outgoing holder's link must die at the moment the incoming holder's starts working,
 *     and nothing but a real navigation proves both halves of that at once;
 *   - a claim link opened twice is a replay, and the second attempt must explain itself rather
 *     than 500 or silently hand the ticket over again;
 *   - a ticket scanned *between* the claim page rendering and its submit must refuse — the
 *     window only exists because those are two separate requests, so only a two-request test
 *     can open it;
 *   - and a ticket already handed on once must refuse a second hand-over, which is the rule
 *     `TicketTransfer_one_claimed_per_ticket` enforces in Postgres.
 *
 * `scanner.spec.ts` is the precedent for why this is worth the wall-clock: it exists because a
 * truncated-HMAC bug passed every unit test it had and refused every genuine ticket at a real
 * door.
 *
 * The offer is raised through the UI on purpose. The claim *token* is then read from the
 * database rather than an inbox, because nothing is emailed in a test run — that is the one
 * hop this spec cannot take through the browser, and it is a property of the harness, not a
 * shortcut around the flow.
 */

// Lower-case throughout: `initiateTransfer()` stores `toEmail` lower-cased, so a tag with a
// capital in it makes every "did the offer land?" lookup miss a row that exists. Slugs are
// lower-case by convention for the same reason.
const TAG = `xfere2e-${Date.now()}`;

type Seeded = { token: string; code: string; ticketId: string; orderId: string };

let orgId: string;
let eventId: string;
let tierId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** One PAID order carrying one ISSUED ticket. Built through Prisma: the *precondition* for this
 *  spec is a ticket someone holds, not a purchase, and pushing it through checkout would make a
 *  transfer assertion fail whenever an unrelated payment input was renamed. */
async function seedTicket(suffix: string, attendeeName: string): Promise<Seeded> {
  const reference = `${TAG}-${suffix}`.toUpperCase().slice(0, 40);
  const order = await db().order.create({
    data: {
      orgId,
      eventId,
      reference,
      status: "PAID",
      buyerName: "Original Buyer",
      buyerEmail: `buyer-${suffix}@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
    },
    select: { id: true },
  });

  const token = randomBytes(32).toString("base64url");
  const ticket = await db().ticket.create({
    data: {
      orgId,
      eventId,
      orderId: order.id,
      ticketTypeId: tierId,
      token,
      code: `${reference}-01`,
      attendeeName,
      attendeeEmail: `holder-${suffix}@${TAG}.test`,
      status: "ISSUED",
    },
    select: { id: true, code: true },
  });

  return { token, code: ticket.code, ticketId: ticket.id, orderId: order.id };
}

/** Raise an offer the way a holder does: from their own wallet page, through the form. */
async function offerThroughTheUi(page: Page, token: string, toEmail: string): Promise<string> {
  await page.goto(`/t/${token}`);
  await page.getByRole("button", { name: "Transfer this ticket" }).click();
  await page.getByLabel("Their email address").fill(toEmail);
  await page.getByRole("button", { name: "Send the offer" }).click();

  // The claim token is a bearer credential and is deliberately never rendered — it is mailed to
  // the incoming holder and nowhere else. Read it from the row the UI just created.
  const stored = toEmail.toLowerCase();
  await expect
    .poll(
      async () =>
        db().ticketTransfer.count({ where: { toEmail: stored, status: "PENDING" } }),
      { message: "the offer never reached the database" }
    )
    .toBe(1);

  const row = await db().ticketTransfer.findFirstOrThrow({
    where: { toEmail: stored, status: "PENDING" },
    select: { claimToken: true },
  });
  return row.claimToken;
}

test.beforeAll(async () => {
  if (!hasDatabase) return;
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Transfer Org ${TAG}`,
    events: [
      {
        slug: "xfer",
        title: `Transfer Event ${TAG}`,
        venueName: "Fixture Hall",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });
  orgId = seeded.orgId;
  eventId = seeded.eventIds.xfer;
  tierId = (
    await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })
  ).id;
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

test("hands the ticket over, and the old link dies as the new one starts working", async ({
  page,
}) => {
  const seeded = await seedTicket("happy", "Asha Menon");
  const claimToken = await offerThroughTheUi(page, seeded.token, `bhavna-${TAG}@fixture.test`);

  // Raising an offer must change NOTHING about the ticket. Until somebody claims it, the
  // original holder can still walk in — the opposite ordering strands a paid seat that nobody
  // can use and nobody notices.
  await expect(page.goto(`/t/${seeded.token}`).then((r) => r?.status())).resolves.toBe(200);
  await expect(page.getByText("Asha Menon").first()).toBeVisible();

  // The incoming holder claims.
  await page.goto(`/transfer/${claimToken}`);
  await expect(page.getByText("Asha Menon").first()).toBeVisible();
  await page.getByLabel("Your full name").fill("Bhavna Rao");
  await page.getByRole("button", { name: "Claim this ticket" }).click();

  // The token rotated, so the new holder's link is a different URL than the one we started with.
  await expect
    .poll(async () =>
      db().ticket.findUniqueOrThrow({
        where: { id: seeded.ticketId },
        select: { token: true },
      }).then((t) => t.token)
    )
    .not.toBe(seeded.token);

  const after = await db().ticket.findUniqueOrThrow({
    where: { id: seeded.ticketId },
    select: { token: true, attendeeName: true, status: true, code: true },
  });

  // BOTH halves, in one navigation each — this pair is the whole point of the spec.
  expect((await page.goto(`/t/${seeded.token}`))?.status()).toBe(404);

  const fresh = await page.goto(`/t/${after.token}`);
  expect(fresh?.status()).toBe(200);
  await expect(page.getByText("Bhavna Rao").first()).toBeVisible();
  // Same ticket, same code: the QR payload is keyed on the ticket id, so an already-downloaded
  // offline manifest still recognises it. A void-and-reissue would have minted a new id here and
  // the scanner would refuse a legitimate attendee, at the door, with no signal.
  expect(after.code).toBe(seeded.code);
  expect(after.status).toBe("ISSUED");
  expect(after.attendeeName).toBe("Bhavna Rao");
});

test("refuses a replayed claim link instead of handing the ticket over twice", async ({
  page,
}) => {
  const seeded = await seedTicket("replay", "Original Holder");
  const claimToken = await offerThroughTheUi(page, seeded.token, `first-${TAG}@fixture.test`);

  await page.goto(`/transfer/${claimToken}`);
  await page.getByLabel("Your full name").fill("First Claimer");
  await page.getByRole("button", { name: "Claim this ticket" }).click();
  await expect
    .poll(async () =>
      db().ticketTransfer.count({ where: { claimToken, status: "CLAIMED" } })
    )
    .toBe(1);

  // Somebody opens the same link again — a forwarded email, a back button, a second device.
  await page.goto(`/transfer/${claimToken}`);
  // It explains itself rather than 404ing or offering the form again. Claimed, withdrawn and
  // expired are three different conversations for the person holding the link.
  await expect(page.getByText(/already been claimed/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Claim this ticket" })).toHaveCount(0);

  // And the ticket still belongs to the first claimer.
  const after = await db().ticket.findUniqueOrThrow({
    where: { id: seeded.ticketId },
    select: { attendeeName: true },
  });
  expect(after.attendeeName).toBe("First Claimer");
});

test("refuses a claim on a ticket scanned between the page loading and its submit", async ({
  page,
}) => {
  const seeded = await seedTicket("scanned", "Walks In Anyway");
  const claimToken = await offerThroughTheUi(page, seeded.token, `late-${TAG}@fixture.test`);

  // The incoming holder opens the claim page — at this instant the offer is perfectly valid.
  await page.goto(`/transfer/${claimToken}`);
  await page.getByLabel("Your full name").fill("Too Late");

  // …and the original holder walks through the door before they press the button. This window
  // exists only because the page render and the submit are two separate requests, which is
  // exactly why no unit test can open it.
  await db().ticket.update({
    where: { id: seeded.ticketId },
    data: { checkedInAt: new Date(), checkInSource: "scanner" },
  });

  await page.getByRole("button", { name: "Claim this ticket" }).click();

  // The move is re-checked INSIDE the transaction, so a scanned ticket is not handed on.
  await expect(page.getByText(/no longer available|already been scanned|scanned at the door/i))
    .toBeVisible();

  const after = await db().ticket.findUniqueOrThrow({
    where: { id: seeded.ticketId },
    select: { attendeeName: true, token: true },
  });
  expect(after.attendeeName).toBe("Walks In Anyway");
  // The token did NOT rotate — the original holder's link still works, which matters because
  // they are standing at the door holding it.
  expect(after.token).toBe(seeded.token);
});

test("lets a ticket be handed on once, and refuses a second hand-over from the new holder", async ({
  page,
}) => {
  const seeded = await seedTicket("once", "First Owner");
  const claimToken = await offerThroughTheUi(page, seeded.token, `second-${TAG}@fixture.test`);

  await page.goto(`/transfer/${claimToken}`);
  await page.getByLabel("Your full name").fill("Second Owner");
  await page.getByRole("button", { name: "Claim this ticket" }).click();
  await expect
    .poll(async () =>
      db().ticket.findUniqueOrThrow({
        where: { id: seeded.ticketId },
        select: { attendeeName: true },
      }).then((t) => t.attendeeName)
    )
    .toBe("Second Owner");

  const moved = await db().ticket.findUniqueOrThrow({
    where: { id: seeded.ticketId },
    select: { token: true },
  });

  // The new holder now tries to pass it on again. One transfer per ticket, for ever —
  // `TicketTransfer_one_claimed_per_ticket` is the guarantee and `initiateTransfer()` is the
  // sentence the holder actually reads.
  await page.goto(`/t/${moved.token}`);
  await page.getByRole("button", { name: "Transfer this ticket" }).click();
  await page.getByLabel("Their email address").fill(`third-${TAG}@fixture.test`);
  await page.getByRole("button", { name: "Send the offer" }).click();

  await expect(page.getByText(/transferred once|cannot be passed on again/i)).toBeVisible();

  // Nothing was raised, and the second owner still holds a working link.
  expect(
    await db().ticketTransfer.count({ where: { ticketId: seeded.ticketId, status: "PENDING" } })
  ).toBe(0);
  expect((await page.goto(`/t/${moved.token}`))?.status()).toBe(200);
});
