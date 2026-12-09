import { describe, expect, it } from "vitest";
import { allocatePaidPerTicket } from "@/lib/attendee-price";

const t = (id: string, code: string, ticketTypeId = "A") => ({ id, code, ticketTypeId });

describe("allocatePaidPerTicket", () => {
  it("shows the price paid, not the list price (EF-BQ7CTS shape)", () => {
    const m = allocatePaidPerTicket(
      { subtotalPaise: 500, discountPaise: 200 },
      [{ ticketTypeId: "A", unitPricePaise: 500, quantity: 1 }],
      [t("t1", "EF-1-01")]
    );
    expect(m?.get("t1")).toBe(300);
  });

  it("sums exactly to subtotal - discount, remainder on the first ticket", () => {
    const m = allocatePaidPerTicket(
      { subtotalPaise: 1500, discountPaise: 100 },
      [{ ticketTypeId: "A", unitPricePaise: 500, quantity: 3 }],
      [t("c", "EF-1-03"), t("a", "EF-1-01"), t("b", "EF-1-02")]
    );
    // 100 / 3 = 33 each, remainder 1 to the first by code.
    expect(m?.get("a")).toBe(500 - 34);
    expect(m?.get("b")).toBe(500 - 33);
    expect(m?.get("c")).toBe(500 - 33);
    expect([...m!.values()].reduce((x, y) => x + y, 0)).toBe(1400);
  });

  it("never pushes a free ticket below zero", () => {
    const m = allocatePaidPerTicket(
      { subtotalPaise: 500, discountPaise: 101 },
      [
        { ticketTypeId: "F", unitPricePaise: 0, quantity: 1 },
        { ticketTypeId: "A", unitPricePaise: 500, quantity: 1 },
      ],
      [t("free", "EF-1-01", "F"), t("paid", "EF-1-02", "A")]
    );
    expect(m?.get("free")).toBe(0);
    expect(m?.get("paid")).toBe(399);
  });

  it("returns null when the snapshots do not add up", () => {
    expect(
      allocatePaidPerTicket(
        { subtotalPaise: 999, discountPaise: 0 },
        [{ ticketTypeId: "A", unitPricePaise: 500, quantity: 1 }],
        [t("t1", "EF-1-01")]
      )
    ).toBeNull();
  });
});
