import crypto from "node:crypto";
import type { PaymentMode, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  computeOrderMoney,
  isGatewayRefundable,
  MANUAL_PAYMENT_PREFIX,
  organizerNetPaise,
  ticketCodeFor,
  type CartLine,
  type FeeSettings,
} from "@/lib/checkout";
import {
  isRazorpayConfigured,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from "@/lib/razorpay";

/**
 * Checkout tests. Phase 5's actual deliverable.
 *
 * The database sections run against a **real Postgres** with real `Promise.all` calls, for the
 * reason BUILD-PLAN.md §6 gives: a mocked idempotency test passes instantly against an
 * implementation that double-issues, because the thing under test is Postgres serializing two
 * writers on the `Order` row. The webhook-versus-client-fallback race below is the single most
 * important test in this file and it is worthless as a mock.
 *
 * No `DATABASE_URL` → those sections skip (CLAUDE.md). The pure sections — fee arithmetic and
 * signature verification — always run, including on a fresh clone with no secrets. Run the
 * whole thing for real with:
 *
 *   npx dotenv -e .env.local -- vitest run tests/unit/checkout.test.ts
 *
 * ── The invariant most tests end on ───────────────────────────────────────────
 *
 *   tickets minted for an order === Σ OrderItem.quantity   (one batch, never two)
 *   TicketType.quantitySold      === tickets minted        (the ledger closes)
 *   TicketType.quantityHeld      === 0 once the hold is consumed
 *
 * Asserting the counters against the rows that justify them catches a double mint, a missed
 * mint and a hold that converted without minting, whether or not the specific interleaving the
 * test was written for actually fired on this run.
 *
 * ── Razorpay ──────────────────────────────────────────────────────────────────
 *
 * There are no Razorpay credentials in this project. That is asserted rather than worked
 * around: `isRazorpayConfigured()` is false throughout, so the ₹0 tests below prove a free
 * order mints tickets *while the gateway is provably unreachable*, which is a stronger
 * statement than "we did not observe a call". Signature verification is exercised with a local
 * secret, which is why those functions take the secret as an argument.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `checkout-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "25");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let inv: typeof import("@/lib/inventory");
let forms: typeof import("@/lib/registration-forms");
let orgId: string;

// ─────────────────────────────────────────────────────────────────────────────
// 1. Fee arithmetic — pure, no database
// ─────────────────────────────────────────────────────────────────────────────

const FEES_BUYER: FeeSettings = {
  platformFeeBps: 300,
  platformFeeFlatPaise: 300,
  feeBearer: "BUYER",
  // Stated, never inherited. `FeeSettings.paymentMode` is required precisely because a default
  // is how a UPI order silently acquired a fee it cannot collect — and a fixture that omits the
  // rail is the same class of bug as the one `SeedEvent.paymentMode` records in the e2e helpers.
  paymentMode: "GATEWAY",
  // Stated for the same reason: no GST here, so every pre-GST assertion keeps its numbers. The
  // GST cases below set their own rates.
  ticketGstBps: 0,
  feeGstBps: 0,
};
const FEES_ORGANIZER: FeeSettings = { ...FEES_BUYER, feeBearer: "ORGANIZER" };
/** The direct-UPI rail, where no platform fee can be collected at all. */
const FEES_UPI: FeeSettings = { ...FEES_BUYER, paymentMode: "UPI_VPA" };

function line(over: Partial<CartLine> = {}): CartLine {
  return {
    ticketTypeId: "tier-1",
    quantity: 1,
    unitPricePaise: 100_000,
    tierNameSnapshot: "General",
    ...over,
  };
}

describe("isGatewayRefundable — what a refund can be issued against", () => {
  /*
   * The guard behind `GATEWAY_UNREFUNDABLE`, and the reason it exists.
   *
   * An externally-settled order carries a synthesized `manual_…` reference. It is deliberately
   * indistinguishable from a webhook-confirmed order everywhere else — nothing downstream may
   * branch on `MarkPaidReason` — but a refund is the one operation that must hand money back
   * through the rail it arrived on, and Razorpay has no payment object for a `manual_…` id.
   *
   * Getting this wrong is not a caught error. It voids the ticket, frees the seat, marks the
   * order REFUNDED, and only then 404s at the gateway — leaving a real person with no ticket and
   * no money, and nothing to alert on. That happened before this function existed.
   */

  it("accepts a real Razorpay payment id", () => {
    expect(isGatewayRefundable("pay_R1a2B3c4D5e6F7")).toBe(true);
  });

  it("rejects the synthesized id an externally-settled order carries", () => {
    expect(isGatewayRefundable("manual_msfnqii5")).toBe(false);
    // The prefix is exported precisely so this test cannot drift from the minting site.
    expect(isGatewayRefundable(`${MANUAL_PAYMENT_PREFIX}anything`)).toBe(false);
  });

  it("rejects a missing reference rather than assuming the gateway can help", () => {
    expect(isGatewayRefundable(null)).toBe(false);
    expect(isGatewayRefundable(undefined)).toBe(false);
    expect(isGatewayRefundable("")).toBe(false);
    expect(isGatewayRefundable("   ")).toBe(false);
  });

  it("is not fooled by a lookalike", () => {
    // Substring, wrong case and wrong position all have to fail — a false positive here is the
    // expensive direction, because it re-enables the exact silent failure.
    expect(isGatewayRefundable("notapay_123")).toBe(false);
    expect(isGatewayRefundable("PAY_123")).toBe(false);
    expect(isGatewayRefundable("refund_pay_123")).toBe(false);
  });

  it("tolerates surrounding whitespace on a genuine id", () => {
    expect(isGatewayRefundable("  pay_R1a2B3c4  ")).toBe(true);
  });
});

/**
 * The direct-UPI rail cannot collect a platform fee — the buyer pays the organizer's own VPA and
 * the money never touches the IntelliForge merchant account, so there is no point at which a take
 * rate could be deducted.
 *
 * CLAUDE.md called this "silently ineffective if [the fee] is ever restored". It turned out to be
 * worse than ineffective. Restoring 300 bps / ₹300 on 2026-08-27 took a live ₹699 ticket to
 * ₹722.97 and a ₹1 early-bird to ₹4.03, and under `feeBearer: BUYER` every rupee of that surplus
 * went to the organizer rather than to the platform: an overcharge routed to somebody who never
 * asked for it.
 *
 * These tests are what stops it coming back. They are about the *rail*, not about the
 * organization's configuration — an org may legitimately carry 300/300 and still sell a UPI event.
 */
describe("the UPI rail carries no platform fee", () => {
  it("charges the buyer exactly the ticket price, whatever the org is configured to", () => {
    const money = computeOrderMoney([line({ quantity: 2 })], FEES_UPI);
    expect(money.subtotalPaise).toBe(200_000);
    expect(money.platformFeePaise).toBe(0);
    expect(money.platformFeeFlatPaise).toBe(0);
    // The whole point: the buyer pays the ticket price and nothing more.
    expect(money.totalPaise).toBe(200_000);
  });

  it("zeroes the snapshot too, so the order card cannot claim a fee it never charged", () => {
    const money = computeOrderMoney([line()], FEES_UPI);
    // `platformFeeBpsSnapshot` means "what this order was actually charged". Recording 300 while
    // charging nothing would make `order-money-card.tsx` render a fee that does not exist.
    expect(money.platformFeeBpsSnapshot).toBe(0);
  });

  it("is decided by the rail, not by the fee bearer", () => {
    for (const bearer of ["BUYER", "ORGANIZER"] as const) {
      const money = computeOrderMoney([line()], { ...FEES_UPI, feeBearer: bearer });
      expect(money.platformFeePaise, bearer).toBe(0);
      expect(money.totalPaise, bearer).toBe(100_000);
    }
  });

  it("leaves the gateway rail untouched", () => {
    // The guard must be narrow. A change that zeroed the fee everywhere would pass every
    // assertion above and quietly stop the platform earning anything at all.
    const gateway = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER);
    expect(gateway.platformFeePaise).toBe(6_600);
    expect(gateway.totalPaise).toBe(206_600);
  });

  /*
   * Validation still runs on the raw configuration. A corrupt fee must throw on a UPI event as
   * loudly as it would on a gateway one — masking it behind the rail that ignores it would let a
   * broken org config sit undetected until its first gateway sale.
   */
  it("still rejects a corrupt fee configuration", () => {
    expect(() =>
      computeOrderMoney([line()], { ...FEES_UPI, platformFeeBps: -1 })
    ).toThrow();
    expect(() =>
      computeOrderMoney([line()], { ...FEES_UPI, platformFeeFlatPaise: 1.5 })
    ).toThrow();
  });

  it("reproduces the exact production overcharge, now at the right price", () => {
    // d-j-evening, 2026-08-27: ₹699 Regular and ₹1 Early Bird on a UPI_VPA event whose org had
    // just been moved to 300/300.
    const regular = computeOrderMoney(
      [line({ unitPricePaise: 69_900 })],
      FEES_UPI
    );
    expect(regular.totalPaise).toBe(69_900);

    const earlyBird = computeOrderMoney([line({ unitPricePaise: 100 })], FEES_UPI);
    expect(earlyBird.totalPaise).toBe(100);
  });
});

/*
 * PLAN-RAZORPAY-CONNECT.md, trap 1. `computeOrderMoney()` used to say `!== "UPI_VPA"`, which made a
 * third rail fee-collectible by default: a buyer on an event paid into the host's own Razorpay
 * account would have been charged 3% + ₹3 under BUYER bearing, all of it landing with the host —
 * the 2026-08-27 UPI overcharge again. The rule is now an allowlist of one rail.
 */
describe("only the GATEWAY rail collects a platform fee", () => {
  const RAILS: readonly PaymentMode[] = ["GATEWAY", "UPI_VPA", "RAZORPAY_CONNECT"];

  it("charges the fee on GATEWAY and zeroes it on UPI_VPA and RAZORPAY_CONNECT, under both bearers", () => {
    for (const rail of RAILS) {
      for (const bearer of ["BUYER", "ORGANIZER"] as const) {
        const money = computeOrderMoney([line({ quantity: 2 })], {
          ...FEES_BUYER,
          feeBearer: bearer,
          paymentMode: rail,
        });
        const label = `${rail}/${bearer}`;
        if (rail === "GATEWAY") {
          expect(money.platformFeePaise, label).toBe(6_600);
          expect(money.platformFeeBpsSnapshot, label).toBe(300);
          expect(money.totalPaise, label).toBe(bearer === "BUYER" ? 206_600 : 200_000);
        } else {
          expect(money.platformFeePaise, label).toBe(0);
          expect(money.platformFeeFlatPaise, label).toBe(0);
          // The snapshot is zeroed with the charge: "what this order was actually charged".
          expect(money.platformFeeBpsSnapshot, label).toBe(0);
          expect(money.totalPaise, label).toBe(200_000);
        }
      }
    }
  });

  it("still rejects a corrupt fee configuration on a connected event", () => {
    // Validated before zeroing, so a broken org config cannot hide behind the rail that ignores it.
    const connected: FeeSettings = { ...FEES_BUYER, paymentMode: "RAZORPAY_CONNECT" };
    expect(() => computeOrderMoney([line()], { ...connected, platformFeeBps: -1 })).toThrow();
    expect(() => computeOrderMoney([line()], { ...connected, platformFeeFlatPaise: 2.5 })).toThrow();
  });

  it("a ₹0 connected cart is free like any other", () => {
    const money = computeOrderMoney([line({ unitPricePaise: 0, quantity: 3 })], {
      ...FEES_BUYER,
      paymentMode: "RAZORPAY_CONNECT",
    });
    expect(money.totalPaise).toBe(0);
    expect(money.platformFeePaise).toBe(0);
  });
});

describe("fee arithmetic (BLUEPRINT §4.6)", () => {
  it("BUYER bearing adds the fee on top of the discounted subtotal", () => {
    const money = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER);
    expect(money.subtotalPaise).toBe(200_000);
    expect(money.discountPaise).toBe(0);
    // 3% of 200000 = 6000, plus ₹3 × 2 tickets.
    expect(money.platformFeePaise).toBe(6_000 + 600);
    expect(money.totalPaise).toBe(200_000 + 6_600);
    expect(money.gatewayFeePaise).toBe(0);
  });

  it("ORGANIZER bearing records the same fee and leaves the buyer's total alone", () => {
    const buyer = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER);
    const organizer = computeOrderMoney([line({ quantity: 2 })], FEES_ORGANIZER);
    expect(organizer.platformFeePaise).toBe(buyer.platformFeePaise);
    expect(organizer.totalPaise).toBe(200_000);
    expect(organizer.feeBearerSnapshot).toBe("ORGANIZER");
  });

  it("charges the percentage on the discounted subtotal, not the gross", () => {
    const money = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER, 50_000);
    expect(money.discountPaise).toBe(50_000);
    // 3% of 150000, not of 200000.
    expect(money.platformFeePaise).toBe(4_500 + 600);
    expect(money.totalPaise).toBe(150_000 + 5_100);
  });

  it("a discount can never exceed the subtotal or produce a negative total", () => {
    const money = computeOrderMoney([line()], FEES_BUYER, 999_999_999);
    expect(money.discountPaise).toBe(100_000);
    expect(money.totalPaise).toBe(0);
    expect(money.platformFeePaise).toBe(0);

    const negative = computeOrderMoney([line()], FEES_BUYER, -5_000);
    expect(negative.discountPaise).toBe(0);
    expect(negative.totalPaise).toBeGreaterThan(0);
  });

  it("a ₹0 cart carries no platform fee at all (§4.7)", () => {
    const money = computeOrderMoney(
      [line({ unitPricePaise: 0, quantity: 3 })],
      FEES_BUYER
    );
    expect(money.subtotalPaise).toBe(0);
    expect(money.platformFeePaise).toBe(0);
    expect(money.totalPaise).toBe(0);
  });

  it("a 100% promo reduces a paid cart to a genuinely free order", () => {
    const money = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER, 200_000);
    expect(money.totalPaise).toBe(0);
    // Without the net===0 rule this would be ₹6 and the buyer would be sent to a gateway.
    expect(money.platformFeePaise).toBe(0);
  });

  it("the flat per-ticket component applies only to tickets on paid tiers", () => {
    const money = computeOrderMoney(
      [
        line({ ticketTypeId: "paid", quantity: 2, unitPricePaise: 100_000 }),
        line({ ticketTypeId: "free", quantity: 3, unitPricePaise: 0 }),
      ],
      FEES_BUYER
    );
    expect(money.ticketCount).toBe(5);
    expect(money.paidTicketCount).toBe(2);
    expect(money.platformFeeFlatPaise).toBe(600);
    expect(money.platformFeePaise).toBe(6_000 + 600);
  });

  it("a mixed cart above zero still requires payment (§4.7)", () => {
    const money = computeOrderMoney(
      [
        line({ ticketTypeId: "paid", quantity: 1, unitPricePaise: 50_000 }),
        line({ ticketTypeId: "free", quantity: 1, unitPricePaise: 0 }),
      ],
      FEES_BUYER
    );
    expect(money.totalPaise).toBeGreaterThan(0);
  });

  it("rounds the bps component half up and never produces a float", () => {
    // 3% of 1 paise = 0.03 → 0.  3% of 17 paise = 0.51 → 1.
    expect(
      computeOrderMoney([line({ unitPricePaise: 1 })], {
        ...FEES_BUYER,
        platformFeeFlatPaise: 0,
      }).platformFeePaise
    ).toBe(0);
    expect(
      computeOrderMoney([line({ unitPricePaise: 17 })], {
        ...FEES_BUYER,
        platformFeeFlatPaise: 0,
      }).platformFeePaise
    ).toBe(1);

    for (let price = 1; price <= 500; price++) {
      const money = computeOrderMoney([line({ unitPricePaise: price })], FEES_BUYER);
      expect(Number.isInteger(money.platformFeePaise)).toBe(true);
      expect(Number.isInteger(money.totalPaise)).toBe(true);
    }
  });

  it("refuses a non-integer amount rather than rounding it silently", () => {
    expect(() => computeOrderMoney([line({ unitPricePaise: 100.5 })], FEES_BUYER)).toThrow();
    expect(() => computeOrderMoney([line({ quantity: 1.5 })], FEES_BUYER)).toThrow();
    expect(() =>
      computeOrderMoney([line()], { ...FEES_BUYER, platformFeeBps: -1 })
    ).toThrow();
  });

  it("organizerNetPaise reads only stored columns", () => {
    const money = computeOrderMoney([line({ quantity: 2 })], FEES_BUYER);
    expect(
      organizerNetPaise({
        totalPaise: money.totalPaise,
        platformFeePaise: money.platformFeePaise,
        feeGstPaise: money.feeGstPaise,
        gatewayFeePaise: 4_000,
        refundedPaise: 0,
      })
    ).toBe(money.totalPaise - money.platformFeePaise - 4_000);
  });

  it("ticket codes are deterministic and ordered", () => {
    expect(ticketCodeFor("EF-8KQ2M4", 0)).toBe("EF-8KQ2M4-01");
    expect(ticketCodeFor("EF-8KQ2M4", 11)).toBe("EF-8KQ2M4-12");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Signature verification — pure, exercised with a local secret
// ─────────────────────────────────────────────────────────────────────────────

describe("razorpay signature verification", () => {
  const SECRET = "test_secret_not_a_real_key";
  const OTHER_SECRET = "test_secret_not_a_real_key_either";

  function signPayment(orderId: string, paymentId: string, secret = SECRET): string {
    return crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  }
  function signBody(body: string, secret = SECRET): string {
    return crypto.createHmac("sha256", secret).update(body).digest("hex");
  }

  it("has no credentials configured in this project", () => {
    // Asserted, not assumed: every "never touches Razorpay" claim below rests on it.
    expect(isRazorpayConfigured()).toBe(false);
  });

  it("accepts a correctly signed payment", () => {
    const sig = signPayment("order_ABC", "pay_XYZ");
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", sig, SECRET)).toBe(true);
  });

  it("rejects a tampered order id, payment id or signature", () => {
    const sig = signPayment("order_ABC", "pay_XYZ");
    expect(verifyPaymentSignature("order_ABD", "pay_XYZ", sig, SECRET)).toBe(false);
    expect(verifyPaymentSignature("order_ABC", "pay_XYZZ", sig, SECRET)).toBe(false);
    // One hex digit flipped.
    const flipped = `${sig.slice(0, -1)}${sig.at(-1) === "a" ? "b" : "a"}`;
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", flipped, SECRET)).toBe(false);
  });

  it("rejects a signature made with a different secret", () => {
    const sig = signPayment("order_ABC", "pay_XYZ", OTHER_SECRET);
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", sig, SECRET)).toBe(false);
  });

  it("rejects malformed input without throwing", () => {
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", "", SECRET)).toBe(false);
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", "not-hex-at-all", SECRET)).toBe(false);
    expect(verifyPaymentSignature("order_ABC", "pay_XYZ", "ab".repeat(40), SECRET)).toBe(false);
    expect(verifyPaymentSignature("", "", "", "")).toBe(false);
  });

  it("accepts an untampered webhook body and rejects a tampered one", () => {
    const body = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_XYZ", order_id: "order_ABC", amount: 250_000 } } },
    });
    expect(verifyWebhookSignature(body, signBody(body), SECRET)).toBe(true);

    // The amount edited in flight — the attack this signature exists to stop.
    const tampered = body.replace("250000", "100");
    expect(verifyWebhookSignature(tampered, signBody(body), SECRET)).toBe(false);
    // Re-serialized with different whitespace: still a different byte string.
    expect(verifyWebhookSignature(`${body} `, signBody(body), SECRET)).toBe(false);
    // Signed with the API key secret instead of the webhook secret.
    expect(verifyWebhookSignature(body, signBody(body, OTHER_SECRET), SECRET)).toBe(false);
  });

  it("reads no secret from the environment", () => {
    // The point of the explicit-secret signature: these are exercisable with no env at all.
    const saved = process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_KEY_SECRET;
    try {
      const sig = signPayment("order_ABC", "pay_XYZ");
      expect(verifyPaymentSignature("order_ABC", "pay_XYZ", sig, SECRET)).toBe(true);
    } finally {
      if (saved !== undefined) process.env.RAZORPAY_KEY_SECRET = saved;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

type TierSpec = { quantityTotal: number; pricePaise?: number; maxPerOrder?: number };

/**
 * A collection VPA for the direct-UPI fixtures. Shaped to pass `isValidVpa` and belonging to
 * nobody — `@okhdfcbank` is a real handle suffix but this local part is not a real account, and
 * nothing in the suite ever builds a payment from it beyond a string.
 */
const FIXTURE_VPA = "eventsforge.test@okhdfcbank";

/**
 * **Every fixture states its rail; none inherits one.**
 *
 * `Event.paymentMode` and `Organization.defaultPaymentMode` both default to `UPI_VPA` in the
 * schema, while `Order.paymentModeSnapshot` defaults to `GATEWAY` — the disagreement is
 * deliberate (it backfills existing history in one pass) but it means a fixture event created
 * without an explicit `paymentMode` is born on the direct-UPI rail. Every gateway test in this
 * file was written before that column existed, so all 28 of them silently moved onto a rail
 * they never meant to exercise and `createPendingOrder()` refused each one with
 * `UPI_NOT_CONFIGURED` — correctly, since the fixture org has no `collectionVpa`.
 *
 * So the rail is written explicitly on both sides here: the event always gets a `paymentMode`,
 * and a `UPI_VPA` fixture always gets an org that can actually collect. Depending on a column
 * default is what broke this, and defaulting the *helper* silently would only move the same
 * trap one file further away.
 */
async function makeEvent(
  tiers: TierSpec[],
  opts: {
    fees?: Partial<FeeSettings>;
    /**
     * Which rail. `GATEWAY` is the default because it is what the overwhelming majority of
     * this file exercises, but it is written to the row as a real value — never left to the
     * schema default.
     */
    paymentMode?: PaymentMode;
    /**
     * The org's collection VPA. Defaults to a usable one for `UPI_VPA` fixtures and to `null`
     * for gateway ones; pass `null` explicitly to build the "organizer has not set up UPI yet"
     * case that `UPI_NOT_CONFIGURED` exists for.
     */
    collectionVpa?: string | null;
    fields?: {
      label: string;
      type: "TEXT" | "SELECT";
      scope: "PER_ORDER" | "PER_TICKET";
      required?: boolean;
      options?: string[];
    }[];
  } = {}
) {
  const paymentMode: PaymentMode = opts.paymentMode ?? "GATEWAY";
  const collectionVpa =
    opts.collectionVpa !== undefined
      ? opts.collectionVpa
      : paymentMode === "UPI_VPA"
        ? FIXTURE_VPA
        : null;
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;

  // A dedicated org per event, so a fee-settings change in one test cannot reach another.
  const org = await prisma.organization.create({
    data: {
      name: slug,
      slug,
      platformFeeBps: opts.fees?.platformFeeBps ?? 300,
      platformFeeFlatPaise: opts.fees?.platformFeeFlatPaise ?? 300,
      feeBearer: opts.fees?.feeBearer ?? "BUYER",
      collectionVpa,
      collectionVpaName: collectionVpa ? "Fixture Events" : null,
      defaultPaymentMode: paymentMode,
    },
    select: { id: true },
  });

  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug,
      title: `Checkout fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode,
    },
    select: { id: true },
  });

  const tierIds: string[] = [];
  for (const [i, spec] of tiers.entries()) {
    const tier = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: `Tier ${i + 1}`,
        pricePaise: spec.pricePaise ?? 100_000,
        sortOrder: i,
        quantityTotal: spec.quantityTotal,
        maxPerOrder: spec.maxPerOrder ?? 10,
      },
      select: { id: true },
    });
    tierIds.push(tier.id);
  }

  const fieldIds: string[] = [];
  for (const [i, field] of (opts.fields ?? []).entries()) {
    const created = await prisma.registrationField.create({
      data: {
        eventId: event.id,
        label: field.label,
        type: field.type,
        scope: field.scope,
        required: field.required ?? false,
        sortOrder: i,
        options: field.options ?? undefined,
      },
      select: { id: true },
    });
    fieldIds.push(created.id);
  }

  return { orgId: org.id, eventId: event.id, tierIds, fieldIds, paymentMode, collectionVpa };
}

/** Track every org this file creates so `afterAll` is one cascade delete per org. */
const createdOrgIds: string[] = [];

async function makeEventTracked(...args: Parameters<typeof makeEvent>) {
  const made = await makeEvent(...args);
  createdOrgIds.push(made.orgId);
  return made;
}

async function counters(ticketTypeId: string) {
  return prisma.ticketType.findUniqueOrThrow({
    where: { id: ticketTypeId },
    select: { quantityTotal: true, quantityHeld: true, quantitySold: true },
  });
}

/** One ticket batch, and a ledger that agrees with it. */
async function expectOneBatch(orderId: string, expectedTickets: number, tierIds: string[]) {
  const tickets = await prisma.ticket.findMany({
    where: { orderId },
    select: { id: true, code: true, ticketTypeId: true, status: true },
  });
  expect(tickets, "exactly one ticket batch").toHaveLength(expectedTickets);
  expect(new Set(tickets.map((t) => t.code)).size).toBe(expectedTickets);
  for (const t of tickets) expect(t.status).toBe("ISSUED");

  for (const tierId of tierIds) {
    const tier = await counters(tierId);
    const minted = tickets.filter((t) => t.ticketTypeId === tierId).length;
    expect(tier.quantitySold, "quantitySold must equal the tickets minted").toBe(minted);
    expect(tier.quantityHeld, "the hold must be fully consumed").toBe(0);
    expect(tier.quantityHeld + tier.quantitySold).toBeLessThanOrEqual(tier.quantityTotal);
  }
  return tickets;
}

/** Expire the order's hold and reap it, so `consumeHold` will return HOLD_EXPIRED. */
async function expireAndReap(orderId: string, eventId: string) {
  await prisma.hold.updateMany({
    where: { orderId, status: "ACTIVE" },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  await inv.reapExpiredHolds({ eventIds: [eventId] });
  const hold = await prisma.hold.findFirstOrThrow({
    where: { orderId },
    select: { status: true },
  });
  expect(hold.status, "fixture must leave the hold EXPIRED").toBe("EXPIRED");
}

const BUYER = { name: "Asha Menon", email: "Asha@Example.COM", phone: "9876543210" };

/** A promise plus its resolver, for pinning a transaction open from outside it. */
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
}

/**
 * Hold the **next** interactive transaction open after its body finishes, until `release`
 * resolves, and signal (`entered`) once the body is done but the transaction is still open.
 *
 * This is the only way to produce the interleaving that matters deterministically: caller A
 * inside an uncommitted payment transaction while caller B reads the order and sees PENDING.
 * Timing two `Promise.all` calls cannot guarantee it — this can. Hand-rolled rather than
 * `vi.spyOn` for the reason `tests/unit/inventory.test.ts` gives: the Prisma client is a Proxy
 * and `mockRestore()` leaves the method undefined rather than restoring it.
 */
function pinNextTransaction(release: Promise<void>) {
  type Callable = (...args: unknown[]) => unknown;
  const patchable = prisma as unknown as Record<string, Callable>;
  const original = patchable.$transaction;
  const entered = gate();
  let armed = true;

  patchable.$transaction = (...args: unknown[]) => {
    if (armed && typeof args[0] === "function") {
      armed = false;
      const fn = args[0] as (tx: unknown) => Promise<unknown>;
      const wrapped = async (tx: unknown) => {
        const value = await fn(tx);
        entered.open();
        await release;
        return value;
      };
      return original.apply(prisma, [wrapped, ...args.slice(1)]);
    }
    return original.apply(prisma, args);
  };

  return {
    entered: entered.closed,
    restore: () => {
      patchable.$transaction = original;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Real Postgres
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("checkout (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    inv = await import("@/lib/inventory");
    forms = await import("@/lib/registration-forms");

    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
    createdOrgIds.push(orgId);
  }, 120_000);

  afterAll(async () => {
    // Every fixture row hangs off an org by an ON DELETE CASCADE FK.
    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.1 Order creation
  // ───────────────────────────────────────────────────────────────────────────

  it("createPendingOrder prices the cart, holds the seats and snapshots the fees", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);

    const result = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.order.money.subtotalPaise).toBe(200_000);
    expect(result.order.money.platformFeePaise).toBe(6_600);
    expect(result.order.money.totalPaise).toBe(206_600);
    expect(result.requiresPayment).toBe(true);
    expect(result.order.reference).toMatch(/^EF-[2-9A-HJ-NP-Z]{6}$/);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: result.order.id },
      select: {
        status: true,
        subtotalPaise: true,
        discountPaise: true,
        platformFeePaise: true,
        gatewayFeePaise: true,
        totalPaise: true,
        feeBearerSnapshot: true,
        platformFeeBpsSnapshot: true,
        buyerEmail: true,
        buyerPhone: true,
        items: { select: { quantity: true, unitPricePaise: true, tierNameSnapshot: true } },
      },
    });
    expect(stored.status).toBe("PENDING");
    expect(stored.totalPaise).toBe(206_600);
    expect(stored.feeBearerSnapshot).toBe("BUYER");
    expect(stored.platformFeeBpsSnapshot).toBe(300);
    expect(stored.gatewayFeePaise).toBe(0);
    expect(stored.buyerEmail).toBe("asha@example.com");
    expect(stored.buyerPhone).toBe("+919876543210");
    expect(stored.items[0].unitPricePaise).toBe(100_000);

    const tier = await counters(tierIds[0]);
    expect(tier.quantityHeld).toBe(2);
    expect(tier.quantitySold).toBe(0);

    const hold = await prisma.hold.findUniqueOrThrow({
      where: { orderId: result.order.id },
      select: { status: true, id: true },
    });
    expect(hold.status).toBe("ACTIVE");
    expect(hold.id).toBe(result.hold.id);
  }, 60_000);

  it("a sold-out cart creates no order row (BLUEPRINT §5.1)", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 1 }]);

    const first = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(first.ok).toBe(true);

    const second = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe("SOLD_OUT");
    expect(second.availability?.[0].quantityAvailable).toBe(0);

    const orders = await prisma.order.count({ where: { eventId } });
    expect(orders, "the refused cart must not have written an order").toBe(1);
  }, 60_000);

  it("the checkout envelope on formSnapshot stays readable by restoreForm()", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }], {
      fields: [
        { label: "Company", type: "TEXT", scope: "PER_ORDER", required: true },
        { label: "T-shirt", type: "SELECT", scope: "PER_TICKET", required: true, options: ["S", "M", "L"] },
      ],
    });

    const [companyId, shirtId] = await liveFieldIds(eventId);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      form: {
        order: { [companyId]: "IntelliForge" },
        tickets: [{ [shirtId]: "M" }, { [shirtId]: "L" }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { formSnapshot: true },
    });

    // The extension is additive: restoreForm strips it and returns the same snapshot it would
    // have returned without it.
    const restored = forms.restoreForm(stored.formSnapshot);
    expect(restored.version).toBe(forms.FORM_SNAPSHOT_VERSION);
    expect(restored.fields).toHaveLength(2);
    expect(restored.fields.map((f) => f.label).sort()).toEqual(["Company", "T-shirt"]);
  }, 60_000);

  it("an invalid registration form is refused before any seat is reserved", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }], {
      fields: [{ label: "Company", type: "TEXT", scope: "PER_ORDER", required: true }],
    });

    const result = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      form: { order: {} },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("FORM_INVALID");
    expect(result.issues?.length).toBeGreaterThan(0);

    const tier = await counters(tierIds[0]);
    expect(tier.quantityHeld, "a form error must not consume inventory").toBe(0);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.2 Idempotency — the phase gate
  // ───────────────────────────────────────────────────────────────────────────

  it("markOrderPaid twice sequentially issues exactly one ticket batch", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 3 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const first = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_TEST_1", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });
    const second = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_TEST_1", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });

    expect(first.ok && first.alreadyPaid).toBe(false);
    expect(second.ok && second.alreadyPaid).toBe(true);
    expect(first.ok && first.ticketCount).toBe(3);
    expect(second.ok && second.ticketCount).toBe(3);

    await expectOneBatch(created.order.id, 3, tierIds);
  }, 120_000);

  it(
    "the webhook and the client fallback racing issue exactly one ticket batch",
    async () => {
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 20 }]);
      const created = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierIds[0], quantity: 4 }],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const payment = {
        razorpayPaymentId: "pay_TEST_RACE",
        amountPaise: created.order.money.totalPaise,
      };

      // The real race: two independent confirmation paths, dispatched together.
      const [webhook, client] = await Promise.all([
        checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "WEBHOOK",
          payment,
          fulfill: false,
        }),
        checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "CLIENT",
          payment,
          fulfill: false,
        }),
      ]);

      expect(webhook.ok).toBe(true);
      expect(client.ok).toBe(true);
      const winners = [webhook, client].filter((r) => r.ok && !r.alreadyPaid);
      expect(winners, "exactly one caller may claim the order").toHaveLength(1);

      await expectOneBatch(created.order.id, 4, tierIds);
    },
    120_000
  );

  it(
    "five concurrent confirmations from every path still issue one batch",
    async () => {
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 20 }]);
      const created = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const reasons = ["WEBHOOK", "CLIENT", "RECONCILE", "WEBHOOK", "CLIENT"] as const;
      const results = await Promise.all(
        reasons.map((reason) =>
          checkout.markOrderPaid({
            orderId: created.order.id,
            reason,
            payment: { razorpayPaymentId: "pay_TEST_5WAY" },
            fulfill: false,
          })
        )
      );

      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.filter((r) => r.ok && !r.alreadyPaid)).toHaveLength(1);
      await expectOneBatch(created.order.id, 2, tierIds);
    },
    120_000
  );

  it(
    "a caller that provably read PENDING mid-payment still issues no second batch",
    async () => {
      // The interleaving the `status === 'PAID'` read cannot survive, forced deterministically:
      // B reads the order *while A's payment transaction is open*, so B sees PENDING and passes
      // every check the fast path makes. Only the conditional claim stops it.
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
      const created = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierIds[0], quantity: 3 }],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const release = gate();
      const pin = pinNextTransaction(release.closed);
      let winner: Awaited<ReturnType<typeof checkout.markOrderPaid>>;
      let loser: Awaited<ReturnType<typeof checkout.markOrderPaid>>;

      try {
        const a = checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "WEBHOOK",
          payment: { razorpayPaymentId: "pay_PINNED" },
          fulfill: false,
        });

        // A has claimed, minted, written answers and consumed the hold — and has not committed.
        await pin.entered;
        pin.restore();

        // The proof: from outside that transaction the order is still PENDING, which is exactly
        // what B's own pre-read is about to see.
        const midFlight = await prisma.order.findUniqueOrThrow({
          where: { id: created.order.id },
          select: { status: true },
        });
        expect(midFlight.status, "B must see PENDING for this test to mean anything").toBe(
          "PENDING"
        );
        expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);

        const b = checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "CLIENT",
          payment: { razorpayPaymentId: "pay_PINNED" },
          fulfill: false,
        });

        // B is now blocked on the claim UPDATE, waiting for A's row lock.
        setTimeout(release.open, 250);
        [winner, loser] = await Promise.all([a, b]);
      } finally {
        pin.restore();
        release.open();
      }

      expect(winner.ok && winner.alreadyPaid).toBe(false);
      expect(loser.ok, "the loser must report success, not an error").toBe(true);
      expect(loser.ok && loser.alreadyPaid).toBe(true);
      expect(loser.ok && loser.ticketCount).toBe(3);

      await expectOneBatch(created.order.id, 3, tierIds);
    },
    180_000
  );

  it("the webhook can confirm by razorpayOrderId without knowing the internal id", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Razorpay is unconfigured here, so the gateway id is attached directly — the route would
    // have got it from attachRazorpayOrder().
    await prisma.order.update({
      where: { id: created.order.id },
      data: { razorpayOrderId: `order_${created.order.reference}` },
    });

    const result = await checkout.markOrderPaid({
      razorpayOrderId: `order_${created.order.reference}`,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_BY_GATEWAY_ID", gatewayFeePaise: 2_360 },
      fulfill: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.orderId).toBe(created.order.id);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { gatewayFeePaise: true, razorpayPaymentId: true, paidAt: true, totalPaise: true },
    });
    expect(stored.gatewayFeePaise).toBe(2_360);
    expect(stored.razorpayPaymentId).toBe("pay_BY_GATEWAY_ID");
    expect(stored.paidAt).not.toBeNull();
    // The gateway fee is recorded, never added to what the buyer paid.
    expect(stored.totalPaise).toBe(created.order.money.totalPaise);
  }, 60_000);

  it("Ticket.code is unique, so a second batch cannot be inserted even directly", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_CODE_GUARD" },
      fulfill: false,
    });

    // The backstop under the claim guard: the same deterministic code cannot be minted twice.
    await expect(
      prisma.ticket.create({
        data: {
          orgId: created.order.orgId,
          eventId,
          orderId: created.order.id,
          ticketTypeId: tierIds[0],
          token: crypto.randomBytes(32).toString("base64url"),
          code: ticketCodeFor(created.order.reference, 0),
          attendeeName: "Duplicate",
        },
      })
    ).rejects.toThrow();
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.3 Free orders (§4.7)
  // ───────────────────────────────────────────────────────────────────────────

  it("a ₹0 order never touches Razorpay and still mints tickets", async () => {
    expect(isRazorpayConfigured(), "this test is only meaningful unconfigured").toBe(false);

    const { eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10, pricePaise: 0 },
    ]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.totalPaise).toBe(0);
    expect(created.order.money.platformFeePaise).toBe(0);
    expect(created.requiresPayment).toBe(false);

    // The gateway is not merely unused — it is unreachable, and asked for it refuses.
    const attach = await checkout.attachRazorpayOrder(created.order.id);
    expect(attach.ok).toBe(false);
    if (!attach.ok) expect(attach.reason).toBe("FREE_ORDER");

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.ticketCount).toBe(2);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { status: true, totalPaise: true, razorpayOrderId: true, razorpayPaymentId: true, paidAt: true },
    });
    // §4.7: indistinguishable from a paid order downstream, with no Razorpay ids.
    expect(stored.status).toBe("PAID");
    expect(stored.totalPaise).toBe(0);
    expect(stored.razorpayOrderId).toBeNull();
    expect(stored.razorpayPaymentId).toBeNull();
    expect(stored.paidAt).not.toBeNull();

    await expectOneBatch(created.order.id, 2, tierIds);
  }, 60_000);

  it("a free confirmation is refused on an order with a balance", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("FREE_REASON_ON_PAID_ORDER");
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
  }, 60_000);

  it("a mixed cart above zero still requires payment", async () => {
    const { eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10, pricePaise: 50_000 },
      { quantityTotal: 10, pricePaise: 0 },
    ]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: tierIds[0], quantity: 1 },
        { ticketTypeId: tierIds[1], quantity: 2 },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.requiresPayment).toBe(true);
    expect(created.order.money.totalPaise).toBeGreaterThan(0);

    const free = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(free.ok).toBe(false);
  }, 60_000);

  it("a paid order without a payment reference is refused", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      fulfill: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("PAYMENT_ID_REQUIRED");
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
  }, 60_000);

  it("a captured amount that disagrees with the order mints nothing", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_WRONG_AMOUNT", amountPaise: 100 },
      fulfill: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("AMOUNT_MISMATCH");

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { status: true },
    });
    expect(stored.status).toBe("PENDING");
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.4 The HOLD_EXPIRED policy
  // ───────────────────────────────────────────────────────────────────────────

  it("a paid order whose hold expired mints nothing and queues a refund", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await expireAndReap(created.order.id, eventId);
    expect((await counters(tierIds[0])).quantityHeld, "seats went back on sale").toBe(0);

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_EXPIRED_HOLD", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });

    expect(result.ok, "a paid order with no inventory must not report success").toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("HOLD_EXPIRED");
    expect(result.escalation?.recorded).toBe(true);
    expect(result.escalation?.refundId).toBeTruthy();

    // Nothing was minted and nothing moved.
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
    const tier = await counters(tierIds[0]);
    expect(tier.quantitySold).toBe(0);
    expect(tier.quantityHeld).toBe(0);

    // The order is not PAID — a PAID order with no tickets would be a lie every aggregate
    // downstream would have to special-case.
    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { status: true, deliveryError: true, razorpayPaymentId: true, totalPaise: true },
    });
    expect(stored.status).toBe("PENDING");
    expect(stored.deliveryError).toContain(checkout.PAYMENT_ESCALATION_PREFIX);
    expect(stored.razorpayPaymentId, "the payment must be recorded so it can be refunded").toBe(
      "pay_EXPIRED_HOLD"
    );

    const refunds = await prisma.refund.findMany({
      where: { orderId: created.order.id },
      select: { amountPaise: true, status: true, ticketIds: true },
    });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].amountPaise).toBe(stored.totalPaise);
    expect(refunds[0].status).toBe("PENDING");
  }, 120_000);

  it("a retried confirmation on an expired hold does not queue a second refund", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await expireAndReap(created.order.id, eventId);

    const first = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_RETRY_EXPIRED" },
      fulfill: false,
    });
    const second = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "CLIENT",
      payment: { razorpayPaymentId: "pay_RETRY_EXPIRED" },
      fulfill: false,
    });

    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    if (!first.ok) expect(first.escalation?.recorded).toBe(true);
    if (!second.ok) expect(second.escalation?.recorded).toBe(false);

    expect(await prisma.refund.count({ where: { orderId: created.order.id } })).toBe(1);
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
  }, 120_000);

  it(
    "two confirmations racing on an expired hold queue exactly one refund",
    async () => {
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
      const created = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      await expireAndReap(created.order.id, eventId);

      const results = await Promise.all([
        checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "WEBHOOK",
          payment: { razorpayPaymentId: "pay_RACE_EXPIRED" },
          fulfill: false,
        }),
        checkout.markOrderPaid({
          orderId: created.order.id,
          reason: "CLIENT",
          payment: { razorpayPaymentId: "pay_RACE_EXPIRED" },
          fulfill: false,
        }),
      ]);

      expect(results.every((r) => !r.ok)).toBe(true);
      expect(await prisma.refund.count({ where: { orderId: created.order.id } })).toBe(1);
      expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
    },
    120_000
  );

  it("a released hold is escalated, never minted", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await inv.releaseHoldForOrder(created.order.id);

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_RELEASED_HOLD" },
      fulfill: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("HOLD_RELEASED");
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
    expect((await counters(tierIds[0])).quantitySold).toBe(0);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.5 Fee reproducibility
  // ───────────────────────────────────────────────────────────────────────────

  it("changing the org's fee settings does not alter a historical order's stored fees", async () => {
    const { orgId: eventOrgId, eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10 },
    ]);

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const before = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: {
        subtotalPaise: true,
        discountPaise: true,
        platformFeePaise: true,
        totalPaise: true,
        feeBearerSnapshot: true,
        platformFeeBpsSnapshot: true,
      },
    });

    // The organizer renegotiates: 3% BUYER → 9% ORGANIZER, flat ₹3 → ₹25.
    await prisma.organization.update({
      where: { id: eventOrgId },
      data: { platformFeeBps: 900, platformFeeFlatPaise: 2_500, feeBearer: "ORGANIZER" },
    });

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_FEE_SNAPSHOT", amountPaise: before.totalPaise },
      fulfill: false,
    });

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: {
        subtotalPaise: true,
        discountPaise: true,
        platformFeePaise: true,
        totalPaise: true,
        feeBearerSnapshot: true,
        platformFeeBpsSnapshot: true,
      },
    });
    expect(after).toEqual(before);
    expect(after.platformFeeBpsSnapshot).toBe(300);
    expect(after.feeBearerSnapshot).toBe("BUYER");

    // And a *new* order on the same org picks the new settings up.
    const next = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.order.money.platformFeeBpsSnapshot).toBe(900);
    expect(next.order.money.feeBearerSnapshot).toBe("ORGANIZER");
    expect(next.order.money.totalPaise).toBe(100_000);
  }, 120_000);

  it("ORGANIZER bearing records the fee without charging the buyer", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }], {
      fees: { feeBearer: "ORGANIZER" },
    });
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.totalPaise).toBe(200_000);
    expect(created.order.money.platformFeePaise).toBe(6_600);
    expect(
      organizerNetPaise({
        totalPaise: created.order.money.totalPaise,
        platformFeePaise: created.order.money.platformFeePaise,
        feeGstPaise: created.order.money.feeGstPaise,
        gatewayFeePaise: 0,
      })
    ).toBe(193_400);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.6 Promo codes end to end
  // ───────────────────────────────────────────────────────────────────────────

  it("a promo code discounts the order and consumes exactly one redemption", async () => {
    const { orgId: eventOrgId, eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10 },
    ]);
    const promo = await prisma.promoCode.create({
      data: {
        orgId: eventOrgId,
        eventId,
        code: "HALFOFF",
        type: "PERCENT",
        valueBps: 5_000,
        maxRedemptions: 5,
      },
      select: { id: true },
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      promoCode: "halfoff",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.discountPaise).toBe(100_000);
    // 3% of the discounted 100000, plus ₹3 × 2.
    expect(created.order.money.platformFeePaise).toBe(3_000 + 600);
    expect(created.order.money.totalPaise).toBe(103_600);

    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(1);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { promoCodeId: true, discountPaise: true },
    });
    expect(stored.promoCodeId).toBe(promo.id);
    expect(stored.discountPaise).toBe(100_000);
  }, 60_000);

  it("a 100% promo produces a genuinely free order that skips Razorpay", async () => {
    const { orgId: eventOrgId, eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10 },
    ]);
    await prisma.promoCode.create({
      data: { orgId: eventOrgId, eventId, code: "FREEBIE", type: "PERCENT", valueBps: 10_000 },
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
      promoCode: "FREEBIE",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.totalPaise).toBe(0);
    expect(created.requiresPayment).toBe(false);

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    await expectOneBatch(created.order.id, 1, tierIds);
  }, 60_000);

  it("an exhausted promo is refused and the seats are handed straight back", async () => {
    const { orgId: eventOrgId, eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10 },
    ]);
    await prisma.promoCode.create({
      data: {
        orgId: eventOrgId,
        eventId,
        code: "GONE",
        type: "FLAT",
        valuePaise: 10_000,
        maxRedemptions: 1,
        redemptions: 1,
      },
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
      promoCode: "GONE",
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.reason).toBe("PROMO_INVALID");
    expect(created.promoReason).toBe("EXHAUSTED");

    expect((await counters(tierIds[0])).quantityHeld, "no seats may be left held").toBe(0);
    expect(await prisma.order.count({ where: { eventId } })).toBe(0);
  }, 60_000);

  it("cancelling a pending order returns both the seats and the redemption", async () => {
    const { orgId: eventOrgId, eventId, tierIds } = await makeEventTracked([
      { quantityTotal: 10 },
    ]);
    const promo = await prisma.promoCode.create({
      data: { orgId: eventOrgId, eventId, code: "TENOFF", type: "PERCENT", valueBps: 1_000, maxRedemptions: 5 },
      select: { id: true },
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 3 }],
      promoCode: "TENOFF",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect((await counters(tierIds[0])).quantityHeld).toBe(3);

    const first = await checkout.cancelPendingOrder(created.order.id, { status: "FAILED" });
    expect(first.cancelled).toBe(true);
    expect(first.seatsReturned).toBe(3);
    expect(first.promoReleased).toBe(true);

    // A second cancel — the failed webhook racing the sweeper — must give nothing back twice.
    const second = await checkout.cancelPendingOrder(created.order.id);
    expect(second.cancelled).toBe(false);
    expect(second.promoReleased).toBe(false);

    expect((await counters(tierIds[0])).quantityHeld).toBe(0);
    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(0);

    // And a cancelled order can never be marked paid.
    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_TOO_LATE" },
      fulfill: false,
    });
    expect(paid.ok).toBe(false);
    if (!paid.ok) expect(paid.reason).toBe("ORDER_NOT_PAYABLE");
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.6b Per-ticket codes and minimums, through createPendingOrder()
  //
  // The engine's arithmetic is pinned in promo.test.ts. What only this layer proves is that
  // the count checkout hands the engine is the PAID-tier count, the same number for the gate
  // and the multiplier, and that a refusal reserves nothing.
  // ───────────────────────────────────────────────────────────────────────────

  /** A paid tier and a free one, on the gateway rail (stated by `makeEvent`, never inherited). */
  async function mixedEventWithGroupCode(opts: { valuePaise: number; minQuantity: number | null }) {
    const made = await makeEventTracked(
      [
        { quantityTotal: 20, pricePaise: 100_000 },
        { quantityTotal: 20, pricePaise: 0 },
      ],
      { paymentMode: "GATEWAY" }
    );
    const promo = await prisma.promoCode.create({
      data: {
        orgId: made.orgId,
        eventId: made.eventId,
        code: "GROUP5",
        type: "FLAT_PER_TICKET",
        valuePaise: opts.valuePaise,
        minQuantity: opts.minQuantity,
        maxRedemptions: 10,
      },
      select: { id: true },
    });
    return { ...made, promoId: promo.id };
  }

  it("a free ticket cannot make up a per-ticket code's minimum", async () => {
    const { eventId, tierIds, promoId } = await mixedEventWithGroupCode({
      valuePaise: 10_000,
      minQuantity: 5,
    });

    // Five tickets in the cart, but only four of them are paid.
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: tierIds[0], quantity: 4 },
        { ticketTypeId: tierIds[1], quantity: 1 },
      ],
      promoCode: "group5",
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.reason).toBe("PROMO_INVALID");
    expect(created.promoReason).toBe("BELOW_MIN_QUANTITY");
    expect(created.message).toBe("This code needs at least 5 tickets on paid ticket types");

    expect(await prisma.order.count({ where: { eventId } }), "no order row").toBe(0);
    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promoId },
      select: { redemptions: true },
    });
    expect(row.redemptions, "a refusal consumes no redemption").toBe(0);
    for (const tierId of tierIds) {
      expect((await counters(tierId)).quantityHeld, "a refusal reserves no seat").toBe(0);
    }
  }, 60_000);

  it("a per-ticket code discounts paid tickets only — 5 paid + 2 free is 5×, not 7×", async () => {
    const { eventId, tierIds, promoId } = await mixedEventWithGroupCode({
      valuePaise: 10_000,
      minQuantity: 5,
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: tierIds[0], quantity: 5 },
        { ticketTypeId: tierIds[1], quantity: 2 },
      ],
      promoCode: "GROUP5",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.subtotalPaise).toBe(500_000);
    expect(created.order.money.discountPaise).toBe(5 * 10_000);
    expect(created.promo?.discountPaise).toBe(5 * 10_000);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { promoCodeId: true, discountPaise: true },
    });
    expect(stored.promoCodeId).toBe(promoId);
    expect(stored.discountPaise).toBe(5 * 10_000);

    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promoId },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(1);
  }, 60_000);

  it("a per-ticket code that wipes the subtotal yields a free order that skips Razorpay", async () => {
    expect(isRazorpayConfigured(), "this test is only meaningful unconfigured").toBe(false);
    // ₹1,500 off per ticket on ₹1,000 tickets: 2 × 150000 = 300000, clamped to the 200000 cart.
    const { eventId, tierIds } = await mixedEventWithGroupCode({
      valuePaise: 150_000,
      minQuantity: null,
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      promoCode: "GROUP5",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.discountPaise).toBe(200_000);
    expect(created.order.money.platformFeePaise).toBe(0);
    expect(created.order.money.totalPaise).toBe(0);
    expect(created.requiresPayment).toBe(false);

    const attach = await checkout.attachRazorpayOrder(created.order.id);
    expect(attach.ok).toBe(false);
    if (!attach.ok) expect(attach.reason).toBe("FREE_ORDER");

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { status: true, totalPaise: true, razorpayOrderId: true, razorpayPaymentId: true },
    });
    expect(stored.status).toBe("PAID");
    expect(stored.totalPaise).toBe(0);
    expect(stored.razorpayOrderId).toBeNull();
    expect(stored.razorpayPaymentId).toBeNull();

    await expectOneBatch(created.order.id, 2, [tierIds[0]]);
  }, 60_000);

  /*
   * The review case, end to end: ₹1 and ₹699 tiers, "₹100 off per head, min 5", cart of
   * 4 × ₹1 + 1 × ₹699. The ₹1 tickets unlock the minimum (cheap paid tiers count, on purpose)
   * and earn ₹1 each: 10400 paise. The pre-fix engine wrote 50000 (5 × 10000, clamped only to
   * the 70300 subtotal).
   */
  it("a per-ticket code caps each ticket at its own price (review case: 4 × ₹1 + 1 × ₹699)", async () => {
    const made = await makeEventTracked(
      [
        { quantityTotal: 20, pricePaise: 100 },
        { quantityTotal: 20, pricePaise: 69_900 },
      ],
      { paymentMode: "GATEWAY" }
    );
    await prisma.promoCode.create({
      data: {
        orgId: made.orgId,
        eventId: made.eventId,
        code: "GROUP5",
        type: "FLAT_PER_TICKET",
        valuePaise: 10_000,
        minQuantity: 5,
      },
    });

    const created = await checkout.createPendingOrder({
      eventId: made.eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: made.tierIds[0], quantity: 4 },
        { ticketTypeId: made.tierIds[1], quantity: 1 },
      ],
      promoCode: "GROUP5",
    });
    if (!created.ok) throw new Error(`fixture refused: ${created.reason}`);
    expect(created.order.money.subtotalPaise).toBe(70_300);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { discountPaise: true },
    });
    expect(stored.discountPaise).toBe(10_400);
  }, 60_000);

  it("a per-ticket code caps only the cheap line and leaves a paid order (4 × ₹100 + 1 × ₹2000 at ₹500/head)", async () => {
    const made = await makeEventTracked(
      [
        { quantityTotal: 20, pricePaise: 10_000 },
        { quantityTotal: 20, pricePaise: 200_000 },
      ],
      { paymentMode: "GATEWAY" }
    );
    await prisma.promoCode.create({
      data: {
        orgId: made.orgId,
        eventId: made.eventId,
        code: "FIVEHUNDRED",
        type: "FLAT_PER_TICKET",
        valuePaise: 50_000,
      },
    });

    const created = await checkout.createPendingOrder({
      eventId: made.eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: made.tierIds[0], quantity: 4 },
        { ticketTypeId: made.tierIds[1], quantity: 1 },
      ],
      promoCode: "FIVEHUNDRED",
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;

    expect(created.order.money.subtotalPaise).toBe(240_000);
    // 4 × min(50000, 10000) + 1 × min(50000, 200000).
    expect(created.order.money.discountPaise).toBe(90_000);
    expect(created.order.money.totalPaise).toBeGreaterThan(0);
    expect(created.requiresPayment, "not the FREE path").toBe(true);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { discountPaise: true },
    });
    expect(stored.discountPaise).toBe(90_000);

    // And it is refused the FREE confirmation a zero total would get.
    const free = await checkout.markOrderPaid({ orderId: created.order.id, reason: "FREE", fulfill: false });
    expect(free.ok).toBe(false);
    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.7 Registration answers land with the tickets
  // ───────────────────────────────────────────────────────────────────────────

  it("per-ticket answers attach to their own ticket, in the plan's order", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }], {
      fields: [
        { label: "Company", type: "TEXT", scope: "PER_ORDER", required: true },
        { label: "T-shirt", type: "SELECT", scope: "PER_TICKET", required: true, options: ["S", "M", "L"] },
      ],
    });
    const [companyId, shirtId] = await liveFieldIds(eventId);

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 3 }],
      attendees: [{ name: "First" }, { name: "Second" }, { name: "Third" }],
      form: {
        order: { [companyId]: "IntelliForge" },
        tickets: [{ [shirtId]: "S" }, { [shirtId]: "M" }, { [shirtId]: "L" }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "CLIENT",
      payment: { razorpayPaymentId: "pay_ANSWERS" },
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;

    const tickets = await prisma.ticket.findMany({
      where: { orderId: created.order.id },
      select: { id: true, code: true, attendeeName: true, answers: { select: { fieldId: true, value: true } } },
      orderBy: { code: "asc" },
    });
    expect(tickets.map((t) => t.attendeeName)).toEqual(["First", "Second", "Third"]);
    expect(tickets.map((t) => t.answers.find((a) => a.fieldId === shirtId)?.value)).toEqual([
      "S",
      "M",
      "L",
    ]);

    const orderAnswers = await prisma.registrationAnswer.findMany({
      where: { orderId: created.order.id },
      select: { fieldId: true, value: true },
    });
    expect(orderAnswers).toHaveLength(1);
    expect(orderAnswers[0].fieldId).toBe(companyId);
    expect(orderAnswers[0].value).toBe("IntelliForge");
  }, 120_000);

  it("a duplicate confirmation converges on the same answers rather than doubling them", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }], {
      fields: [{ label: "Company", type: "TEXT", scope: "PER_ORDER", required: true }],
    });
    const [companyId] = await liveFieldIds(eventId);

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
      form: { order: { [companyId]: "IntelliForge" } },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await Promise.all([
      checkout.markOrderPaid({
        orderId: created.order.id,
        reason: "WEBHOOK",
        payment: { razorpayPaymentId: "pay_DUP_ANSWERS" },
        fulfill: false,
      }),
      checkout.markOrderPaid({
        orderId: created.order.id,
        reason: "CLIENT",
        payment: { razorpayPaymentId: "pay_DUP_ANSWERS" },
        fulfill: false,
      }),
    ]);

    expect(await prisma.registrationAnswer.count({ where: { orderId: created.order.id } })).toBe(1);
    await expectOneBatch(created.order.id, 2, tierIds);
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.8 Delivery is best effort
  // ───────────────────────────────────────────────────────────────────────────

  it("a paid order whose delivery fails still has valid tickets", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    checkout.setOrderDeliveryHandler(async () => {
      throw new Error("AgentMail is down");
    });

    try {
      const paid = await checkout.markOrderPaid({
        orderId: created.order.id,
        reason: "WEBHOOK",
        payment: { razorpayPaymentId: "pay_DELIVERY_FAILS" },
      });
      expect(paid.ok, "a delivery failure must never roll back a paid order").toBe(true);
      if (!paid.ok) return;
      expect(paid.delivery?.delivered).toBe(false);

      const stored = await prisma.order.findUniqueOrThrow({
        where: { id: created.order.id },
        select: { status: true, deliveryError: true, deliveredAt: true },
      });
      expect(stored.status).toBe("PAID");
      expect(stored.deliveryError).toContain("AgentMail is down");
      expect(stored.deliveredAt).toBeNull();

      const tickets = await expectOneBatch(created.order.id, 2, tierIds);
      for (const t of tickets) expect(t.status).toBe("ISSUED");

      // Retry succeeds and clears the error, exactly as /api/admin/retry-delivery will.
      checkout.setOrderDeliveryHandler(async () => ({ ok: true }));
      const retried = await checkout.fulfillOrder(created.order.id);
      expect(retried.delivered).toBe(true);

      const after = await prisma.order.findUniqueOrThrow({
        where: { id: created.order.id },
        select: { deliveryError: true, deliveredAt: true },
      });
      expect(after.deliveryError).toBeNull();
      expect(after.deliveredAt).not.toBeNull();
    } finally {
      checkout.setOrderDeliveryHandler(null);
    }
  }, 120_000);

  it("with no handler registered, delivery is visibly pending rather than falsely done", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_NO_HANDLER" },
    });
    expect(paid.ok).toBe(true);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { deliveredAt: true, deliveryError: true },
    });
    expect(stored.deliveredAt).toBeNull();
    expect(stored.deliveryError).toBe(checkout.DELIVERY_NOT_CONFIGURED);
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.9 The manual path is the same spine
  // ───────────────────────────────────────────────────────────────────────────

  it("markOrderPaidManually mints through the same path and is idempotent", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const first = await checkout.markOrderPaidManually(created.order.id, {
      adminId: "admin-1",
      note: "UPI to the org account",
      method: "upi",
    });
    const second = await checkout.markOrderPaidManually(created.order.id);

    expect(first.ok && first.alreadyPaid).toBe(false);
    expect(second.ok && second.alreadyPaid).toBe(true);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { status: true, paymentMethod: true, razorpayPaymentId: true },
    });
    expect(stored.status).toBe("PAID");
    expect(stored.paymentMethod).toBe("upi");
    expect(stored.razorpayPaymentId).toMatch(/^manual_/);

    await expectOneBatch(created.order.id, 2, tierIds);
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 3.10 The ledger closes under load
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "ten orders paid concurrently leave quantitySold equal to the tickets minted",
    async () => {
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 40 }]);

      const orders = [];
      for (let i = 0; i < 10; i++) {
        const created = await checkout.createPendingOrder({
          eventId,
          buyer: { ...BUYER, email: `buyer${i}@example.com` },
          items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
        });
        expect(created.ok).toBe(true);
        if (created.ok) orders.push(created.order);
      }

      expect((await counters(tierIds[0])).quantityHeld).toBe(20);

      // Every order confirmed twice, all at once: 20 concurrent calls, 10 winners.
      await Promise.all(
        orders.flatMap((order) => [
          checkout.markOrderPaid({
            orderId: order.id,
            reason: "WEBHOOK",
            payment: { razorpayPaymentId: `pay_LOAD_${order.reference}` },
            fulfill: false,
          }),
          checkout.markOrderPaid({
            orderId: order.id,
            reason: "CLIENT",
            payment: { razorpayPaymentId: `pay_LOAD_${order.reference}` },
            fulfill: false,
          }),
        ])
      );

      const tickets = await prisma.ticket.count({ where: { eventId } });
      expect(tickets, "10 orders × 2 tickets, issued once each").toBe(20);

      const tier = await counters(tierIds[0]);
      expect(tier.quantitySold).toBe(20);
      expect(tier.quantityHeld).toBe(0);
      expect(tier.quantityHeld + tier.quantitySold).toBeLessThanOrEqual(tier.quantityTotal);

      // The stronger ledger check the inventory suite uses: counters against the hold rows.
      const consumed = await prisma.holdItem.aggregate({
        where: { ticketTypeId: tierIds[0], hold: { status: "CONSUMED" } },
        _sum: { quantity: true },
      });
      expect(tier.quantitySold).toBe(consumed._sum.quantity ?? 0);
    },
    240_000
  );

  it(
    "buyers competing for the last seats never oversell, and every winner gets tickets",
    async () => {
      const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 6 }]);

      const attempts = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          checkout.createPendingOrder({
            eventId,
            buyer: { ...BUYER, email: `rush${i}@example.com` },
            items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
          })
        )
      );
      const won = attempts.filter((a) => a.ok);
      expect(won).toHaveLength(3);

      await Promise.all(
        won.map((a) =>
          a.ok
            ? checkout.markOrderPaid({
                orderId: a.order.id,
                reason: "WEBHOOK",
                payment: { razorpayPaymentId: `pay_RUSH_${a.order.reference}` },
                fulfill: false,
              })
            : Promise.resolve(null)
        )
      );

      const tier = await counters(tierIds[0]);
      expect(tier.quantitySold).toBe(6);
      expect(tier.quantityHeld).toBe(0);
      expect(await prisma.ticket.count({ where: { eventId } })).toBe(6);
    },
    240_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // GST (2026-12-09) — the quote and the hold price identically, the order snapshots both taxes,
  // and a full refund returns all of it.
  // ───────────────────────────────────────────────────────────────────────────

  it("GST: the live quote equals the hold, and the order snapshots both taxes", async () => {
    const { eventId, tierIds, orgId: gstOrgId } = await makeEventTracked([{ quantityTotal: 10 }]);
    await prisma.organization.update({
      where: { id: gstOrgId },
      data: { ticketGstBps: 1800, feeGstBps: 1800 },
    });
    const items = [{ ticketTypeId: tierIds[0], quantity: 2 }];

    const quoted = await checkout.quoteOrder({ eventId, items });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;

    const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // One function priced both, so the preview is the charge to the paisa.
    expect(quoted.money).toEqual(created.order.money);
    // 2 × ₹1,000; fee = 3% + ₹3 × 2 = ₹66; fee GST 18% = ₹11.88; ticket GST 18% = ₹360.
    expect(created.order.money.ticketGstPaise).toBe(36_000);
    expect(created.order.money.feeGstPaise).toBe(1_188);
    expect(created.order.money.totalPaise).toBe(200_000 + 6_600 + 1_188 + 36_000);

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: created.order.id },
      select: { totalPaise: true, ticketGstPaise: true, ticketGstBpsSnapshot: true, feeGstPaise: true, feeGstBpsSnapshot: true },
    });
    expect(stored).toEqual({
      totalPaise: 243_788,
      ticketGstPaise: 36_000,
      ticketGstBpsSnapshot: 1800,
      feeGstPaise: 1_188,
      feeGstBpsSnapshot: 1800,
    });

    // A rate change after the order was written does not touch it.
    await prisma.organization.update({ where: { id: gstOrgId }, data: { ticketGstBps: 500 } });
    const after = await prisma.order.findUniqueOrThrow({ where: { id: created.order.id }, select: { ticketGstPaise: true } });
    expect(after.ticketGstPaise).toBe(36_000);
  });

  it("GST: a quote refuses a draft event and an invite-only tier without saying which", async () => {
    const { eventId, tierIds } = await makeEventTracked([{ quantityTotal: 10 }]);
    await prisma.ticketType.update({ where: { id: tierIds[0] }, data: { inviteOnly: true } });
    const comp = await checkout.quoteOrder({ eventId, items: [{ ticketTypeId: tierIds[0], quantity: 1 }] });
    expect(comp.ok).toBe(false);
    if (!comp.ok) expect(comp.reason).toBe("INVALID_CART");

    await prisma.event.update({ where: { id: eventId }, data: { status: "DRAFT" } });
    const draft = await checkout.quoteOrder({ eventId, items: [{ ticketTypeId: tierIds[0], quantity: 1 }] });
    expect(draft.ok).toBe(false);
    if (!draft.ok) expect(draft.reason).toBe("NOT_ON_SALE");
  });

  it("GST: a full refund returns the tickets, both taxes and the fee", async () => {
    const refunds = await import("@/lib/refunds");
    const { eventId, tierIds, orgId: gstOrgId } = await makeEventTracked([{ quantityTotal: 10 }]);
    await prisma.organization.update({
      where: { id: gstOrgId },
      data: { ticketGstBps: 1800, feeGstBps: 1800 },
    });
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: `pay_GST_${TAG}`, amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });
    expect(paid.ok).toBe(true);

    const result = await refunds.voidAndQueueRefund({
      orgId: gstOrgId,
      orderId: created.order.id,
      requestKey: `gst-full-${TAG}`,
      reason: "GST full refund",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.quote) return;
    expect(result.quote.amountPaise).toBe(created.order.money.totalPaise);
    // "The fee" returned is the fee plus its GST; ticket GST rode back with the tickets.
    expect(result.quote.feePortionPaise).toBe(6_600 + 1_188);
    expect(result.quote.ticketPortionPaise).toBe(200_000 + 36_000);
    expect(result.quote.isFullRefund).toBe(true);
    expect(result.quote.fee.chargedPaise).toBe(6_600 + 1_188);
    expect(result.quote.fee.retainedAfterPaise).toBe(0);
  });
});

/** Field ids in the order `sortOrder` puts them, which is the order the fixtures create them. */
async function liveFieldIds(eventId: string): Promise<string[]> {
  const fields = await prisma.registrationField.findMany({
    where: { eventId },
    orderBy: { sortOrder: "asc" },
    select: { id: true },
  });
  return fields.map((f) => f.id);
}
