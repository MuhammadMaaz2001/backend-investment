import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { splitAmountByWeight } from "../../src/ledger/rounding";

// decimal.js normalizes away trailing zeros on toString()/toJSON() (new Decimal("50.00")
// stringifies as "50", not "50.00") — a pre-existing, app-wide characteristic of every Decimal
// field in this codebase (Prisma money fields serialize the same way), not a rounding bug.
// Tests compare with .toFixed(2) throughout so assertions read as the actual cent amounts.
function sumToFixed(shares: { amount: Prisma.Decimal }[]): string {
  return shares.reduce((total, s) => total.plus(s.amount), new Prisma.Decimal(0)).toFixed(2);
}

describe("splitAmountByWeight", () => {
  it("three equal thirds of $100.00: the extra cent goes to the first (tied) allocation", () => {
    // 1/3 can't be represented exactly in decimal — each raw share is 33.333... which rounds
    // to 33.33, and three of those sum to 99.99, one cent short of 100.00. All three shares are
    // tied for "largest", so the remainder goes to whichever comes first in the input array.
    const oneThird = new Prisma.Decimal(1).div(3);
    const shares = splitAmountByWeight("100.00", [
      { key: "a", weight: oneThird },
      { key: "b", weight: oneThird },
      { key: "c", weight: oneThird },
    ]);

    expect(shares.map((s) => s.amount.toFixed(2))).toEqual(["33.34", "33.33", "33.33"]);
    expect(sumToFixed(shares)).toBe("100.00");
  });

  it("five uneven weights sum exactly to the original amount", () => {
    const shares = splitAmountByWeight("100.01", [
      { key: "a", weight: "0.10" },
      { key: "b", weight: "0.15" },
      { key: "c", weight: "0.20" },
      { key: "d", weight: "0.25" },
      { key: "e", weight: "0.30" },
    ]);

    expect(sumToFixed(shares)).toBe("100.01");
    // Every individual share must land within a cent of its theoretical (unrounded) share —
    // proves the remainder correction didn't distort anything beyond the one adjusted entry.
    const weights: Record<string, string> = { a: "0.10", b: "0.15", c: "0.20", d: "0.25", e: "0.30" };
    for (const share of shares) {
      const theoretical = new Prisma.Decimal("100.01").mul(weights[share.key as string]);
      expect(share.amount.minus(theoretical).abs().lte("0.01")).toBe(true);
    }
  });

  it("a weight that produces an exact half-cent rounds up, then the remainder corrects the overshoot", () => {
    // $0.05 split 50/50 -> raw shares of $0.025 each (an exact half-cent). ROUND_HALF_UP takes
    // both up to $0.03, overshooting the original amount by one cent ($0.06 vs $0.05) — the
    // remainder is therefore NEGATIVE, and gets subtracted from the first (tied) allocation.
    const shares = splitAmountByWeight("0.05", [
      { key: "a", weight: "0.5" },
      { key: "b", weight: "0.5" },
    ]);

    expect(shares.map((s) => s.amount.toFixed(2))).toEqual(["0.02", "0.03"]);
    expect(sumToFixed(shares)).toBe("0.05");
  });

  it("an amount that divides perfectly needs no remainder correction", () => {
    const shares = splitAmountByWeight("100.00", [
      { key: "a", weight: "0.5" },
      { key: "b", weight: "0.5" },
    ]);

    expect(shares.map((s) => s.amount.toFixed(2))).toEqual(["50.00", "50.00"]);
    expect(sumToFixed(shares)).toBe("100.00");
  });

  it("the remainder goes to the largest allocation even when it isn't first in the input", () => {
    // small=0.125, big=0.875 of $1.00 -> raw shares 0.125 and 0.875, BOTH exact half-cents.
    // ROUND_HALF_UP pushes both up (0.13, 0.88), overshooting by a cent (sum=1.01), so the
    // remainder is -0.01. "big" (listed SECOND) is the largest share and must be the one
    // corrected, not "small" (listed first) — proves the selection is by size, not input order.
    const shares = splitAmountByWeight("1.00", [
      { key: "small", weight: "0.125" },
      { key: "big", weight: "0.875" },
    ]);

    expect(shares.find((s) => s.key === "small")!.amount.toFixed(2)).toBe("0.13");
    expect(shares.find((s) => s.key === "big")!.amount.toFixed(2)).toBe("0.87");
    expect(sumToFixed(shares)).toBe("1.00");
  });

  it("always sums exactly to the input amount across a spread of amounts and weight counts", () => {
    const weightSets: string[][] = [
      ["1"],
      ["0.5", "0.5"],
      ["0.3333", "0.3333", "0.3334"],
      ["0.1", "0.15", "0.2", "0.25", "0.3"],
      ["0.01", "0.02", "0.03", "0.04", "0.9"],
    ];
    const amounts = ["0.01", "0.03", "1.00", "99.99", "1000000.01", "12345.67"];

    for (const amount of amounts) {
      for (const weights of weightSets) {
        const shares = splitAmountByWeight(
          amount,
          weights.map((w, i) => ({ key: `k${i}`, weight: w })),
        );
        expect(sumToFixed(shares)).toBe(new Prisma.Decimal(amount).toFixed(2));
      }
    }
  });

  it("rejects an empty allocation list", () => {
    expect(() => splitAmountByWeight("100.00", [])).toThrow();
  });

  it("rejects a zero or negative weight", () => {
    expect(() => splitAmountByWeight("100.00", [{ key: "a", weight: "0" }, { key: "b", weight: "1" }])).toThrow();
    expect(() => splitAmountByWeight("100.00", [{ key: "a", weight: "-0.1" }, { key: "b", weight: "1.1" }])).toThrow();
  });

  it("rejects weights that don't sum close enough to 1", () => {
    expect(() =>
      splitAmountByWeight("100.00", [
        { key: "a", weight: "0.2" },
        { key: "b", weight: "0.2" },
      ]),
    ).toThrow();
  });

  it("accepts weights within the documented tolerance of 1 (matching packages' own 0.001 allowance)", () => {
    const shares = splitAmountByWeight("100.00", [
      { key: "a", weight: "0.5" },
      { key: "b", weight: "0.4995" }, // sums to 0.9995, within tolerance
    ]);
    expect(sumToFixed(shares)).toBe("100.00");
  });

  it("rejects an amount with more than 2 decimal places", () => {
    expect(() => splitAmountByWeight("100.001", [{ key: "a", weight: "1" }])).toThrow();
  });

  it("rejects a negative amount", () => {
    expect(() => splitAmountByWeight("-1.00", [{ key: "a", weight: "1" }])).toThrow();
  });

  it("a zero amount splits into zero for every allocation with no error", () => {
    const shares = splitAmountByWeight("0.00", [
      { key: "a", weight: "0.5" },
      { key: "b", weight: "0.5" },
    ]);
    expect(shares.every((s) => s.amount.isZero())).toBe(true);
  });
});
