import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { calculateReturns, daysActive, daysInPeriod, ReturnsInputError, type ReturnsInput } from "../../src/returns/calc";
import { buildAccrualPostings } from "../../src/returns/postings";

// The one calculation the preview and the accrual job share. Pure: no database.

const D = (v: string | number) => new Prisma.Decimal(v);
const date = (s: string) => new Date(`${s}T00:00:00Z`);

// $100,000, range 14-17%, 91 days, 70% investor share: floor 3,490.41, cap 4,238.36.
const base: ReturnsInput = { principal: "100000.00", rateAnnualPct: "30", investorSharePct: "70", roiMinAnnualPct: "14", roiMaxAnnualPct: "17", daysActive: 91, bufferBefore: "0", advanceBefore: "0" };
const calc = (over: Partial<ReturnsInput> = {}) => calculateReturns({ ...base, ...over });
const s = (d: Prisma.Decimal) => d.toFixed(2);

describe("the four cases", () => {
  it("above the cap: the cap is credited; the excess repays the advance first, then goes to the buffer", () => {
    const r = calc({ advanceBefore: "1500" });
    expect(r).toMatchObject({ outcome: "above_cap" });
    expect([s(r.grossAmount), s(r.actualInvestorShare), s(r.bricketxShare), s(r.floorAmount), s(r.capAmount), s(r.creditedAmount)]).toEqual(["7479.45", "5235.62", "2243.83", "3490.41", "4238.36", "4238.36"]);
    // excess = 5,235.62 - 4,238.36 = 997.26, all of it repays the advance
    expect([s(r.advanceRepaid), s(r.bufferAdded), s(r.advanceAfter), s(r.bufferAfter)]).toEqual(["997.26", "0.00", "502.74", "0.00"]);
  });

  it("above the cap with a smaller advance: it is repaid in full and the rest goes to the buffer", () => {
    const r = calc({ advanceBefore: "100" });
    expect([s(r.advanceRepaid), s(r.bufferAdded), s(r.advanceAfter), s(r.bufferAfter)]).toEqual(["100.00", "897.26", "0.00", "897.26"]);
  });

  it("above the cap with no advance: everything above the cap goes to the buffer", () => {
    const r = calc({ bufferBefore: "250" });
    expect([s(r.advanceRepaid), s(r.bufferAdded), s(r.bufferAfter)]).toEqual(["0.00", "997.26", "1247.26"]);
  });

  it("inside the range: the actual share is credited and nothing moves", () => {
    const r = calc({ rateAnnualPct: "22", bufferBefore: "50", advanceBefore: "70" });
    expect(r.outcome).toBe("in_range");
    expect([s(r.grossAmount), s(r.actualInvestorShare), s(r.bricketxShare), s(r.creditedAmount)]).toEqual(["5484.93", "3839.45", "1645.48", "3839.45"]);
    expect([s(r.bufferAdded), s(r.bufferUsed), s(r.advanceAdded), s(r.advanceRepaid), s(r.bufferAfter), s(r.advanceAfter)]).toEqual(["0.00", "0.00", "0.00", "0.00", "50.00", "70.00"]);
  });

  it("exactly on the floor or the cap is in range", () => {
    // 100% share so the actual share is the gross, and gross = principal x rate x days / 365: 14% over 91 days is the floor.
    const floor = calc({ investorSharePct: "100", rateAnnualPct: "14" });
    expect(floor.outcome).toBe("in_range");
    expect(s(floor.creditedAmount)).toBe(s(floor.floorAmount));
    const cap = calc({ investorSharePct: "100", rateAnnualPct: "17" });
    expect(cap.outcome).toBe("in_range");
    expect(s(cap.creditedAmount)).toBe(s(cap.capAmount));
  });

  it("below the floor and the buffer covers it: the buffer is used, the company advances nothing", () => {
    const r = calc({ rateAnnualPct: "5", bufferBefore: "5000" });
    expect(r.outcome).toBe("below_floor");
    expect([s(r.grossAmount), s(r.actualInvestorShare), s(r.creditedAmount), s(r.floorTopupAmount), s(r.lossCoveredAmount)]).toEqual(["1246.58", "872.61", "3490.41", "2617.80", "0.00"]);
    expect([s(r.bufferUsed), s(r.advanceAdded), s(r.bufferAfter)]).toEqual(["2617.80", "0.00", "2382.20"]);
  });

  it("below the floor: the buffer first, then a company advance for the rest", () => {
    const r = calc({ rateAnnualPct: "5", bufferBefore: "300", advanceBefore: "200" });
    expect([s(r.bufferUsed), s(r.advanceAdded), s(r.advanceFloorPart), s(r.advanceLossPart), s(r.bufferAfter), s(r.advanceAfter)]).toEqual(["300.00", "2317.80", "2317.80", "0.00", "0.00", "2517.80"]);
  });

  it("below the floor with no buffer: all of it is advanced", () => {
    const r = calc({ rateAnnualPct: "5" });
    expect([s(r.advanceAdded), s(r.advanceAfter), s(r.bufferUsed)]).toEqual(["2617.80", "2617.80", "0.00"]);
  });

  it("a loss: the whole loss is the investor's share, the company keeps nothing, the floor is credited and floor + loss is advanced", () => {
    const r = calc({ rateAnnualPct: "-8" });
    expect(r.outcome).toBe("loss");
    expect([s(r.grossAmount), s(r.actualInvestorShare), s(r.bricketxShare), s(r.creditedAmount)]).toEqual(["-1994.52", "-1994.52", "0.00", "3490.41"]);
    // recorded as its two parts: the floor top-up (the whole floor, no profit was made) and the loss covered
    expect([s(r.floorTopupAmount), s(r.lossCoveredAmount), s(r.advanceFloorPart), s(r.advanceLossPart), s(r.advanceAdded)]).toEqual(["3490.41", "1994.52", "3490.41", "1994.52", "5484.93"]);
  });

  it("a loss with a buffer: the buffer meets the floor top-up first, then the loss, and the advance is what is left of each", () => {
    const r = calc({ rateAnnualPct: "-8", bufferBefore: "4000" });
    expect([s(r.bufferUsed), s(r.advanceFloorPart), s(r.advanceLossPart), s(r.advanceAdded), s(r.bufferAfter)]).toEqual(["4000.00", "0.00", "1484.93", "1484.93", "0.00"]);
    // buffer 4,000 > floor top-up 3,490.41: 509.59 of it went to the loss, so 1,994.52 - 509.59 of the loss was advanced
    expect(s(D(r.advanceLossPart).plus(r.bufferUsed).minus(r.floorTopupAmount))).toBe(s(r.lossCoveredAmount));
  });

  it("a rate of exactly -100 is allowed; a zero rate is a (zero) profit below the floor", () => {
    expect(calc({ rateAnnualPct: "-100" }).outcome).toBe("loss");
    const zero = calc({ rateAnnualPct: "0" });
    expect(zero.outcome).toBe("below_floor");
    expect(s(zero.grossAmount)).toBe("0.00");
    expect(s(zero.floorTopupAmount)).toBe(s(zero.floorAmount));
  });

  it("a day count of zero credits nothing at all", () => {
    const r = calc({ daysActive: 0 });
    expect([s(r.grossAmount), s(r.floorAmount), s(r.capAmount), s(r.creditedAmount), s(r.advanceAdded)]).toEqual(["0.00", "0.00", "0.00", "0.00", "0.00"]);
  });
});

describe("the plan's example, with buffer used before an advance", () => {
  // 146,000 at 14-17% over 100 days: floor 5,600.00 and cap 6,800.00. At a 100% share the actual share is
  // the gross, 400 per point of rate.
  const step = (rate: string, buffer: Prisma.Decimal, advance: Prisma.Decimal) =>
    calculateReturns({ principal: "146000", rateAnnualPct: rate, investorSharePct: "100", roiMinAnnualPct: "14", roiMaxAnnualPct: "17", daysActive: 100, bufferBefore: buffer, advanceBefore: advance });

  it("walks advance -> repaid -> buffer -> buffer used", () => {
    let r = step("8", D(0), D(0)); // actual 3,200: floor 5,600 credited, 2,400 advanced
    expect([s(r.floorAmount), s(r.capAmount), s(r.creditedAmount), s(r.advanceAfter)]).toEqual(["5600.00", "6800.00", "5600.00", "2400.00"]);
    r = step("20", r.bufferAfter, r.advanceAfter); // actual 8,000: cap credited, excess 1,200 repays the advance
    expect([s(r.creditedAmount), s(r.advanceRepaid), s(r.advanceAfter), s(r.bufferAfter)]).toEqual(["6800.00", "1200.00", "1200.00", "0.00"]);
    r = step("20", r.bufferAfter, r.advanceAfter); // the rest of the advance is repaid
    expect([s(r.advanceRepaid), s(r.advanceAfter), s(r.bufferAfter)]).toEqual(["1200.00", "0.00", "0.00"]);
    r = step("20", r.bufferAfter, r.advanceAfter); // nothing left to repay: the excess builds the buffer
    expect([s(r.bufferAdded), s(r.bufferAfter), s(r.advanceAfter)]).toEqual(["1200.00", "1200.00", "0.00"]);
    r = step("8", r.bufferAfter, r.advanceAfter); // short again: the buffer (1,200) is used BEFORE the company advances the other 1,200
    expect([s(r.bufferUsed), s(r.advanceAdded), s(r.bufferAfter), s(r.advanceAfter)]).toEqual(["1200.00", "1200.00", "0.00", "1200.00"]);
  });
});

describe("rounding and the split", () => {
  it("investor share + company share equals the gross to the cent at any percentage, and a loss gives the company nothing", () => {
    for (const share of ["0", "0.01", "33.33", "50", "66.67", "69.99", "70", "99.99", "100"]) {
      for (const rate of ["0.0001", "3.3333", "12.3457", "27.7777", "999.9999"]) {
        const r = calc({ investorSharePct: share, rateAnnualPct: rate, principal: "123456.78", daysActive: 37 });
        expect(r.actualInvestorShare.plus(r.bricketxShare).equals(r.grossAmount)).toBe(true);
      }
      const loss = calc({ investorSharePct: share, rateAnnualPct: "-3.3333", principal: "123456.78", daysActive: 37 });
      expect(loss.bricketxShare.isZero()).toBe(true);
      expect(loss.actualInvestorShare.equals(loss.grossAmount)).toBe(true);
    }
  });

  it("rounds half-up from the exact figure, once, and away from zero for a loss", () => {
    // 36.50 x 5% x 1 day / 365 = exactly 0.005: a tie, which goes away from zero.
    expect(s(calc({ principal: "36.50", rateAnnualPct: "5", daysActive: 1, investorSharePct: "100" }).grossAmount)).toBe("0.01");
    expect(s(calc({ principal: "36.50", rateAnnualPct: "-5", daysActive: 1 }).grossAmount)).toBe("-0.01");
    // just under the tie rounds down, just over rounds up
    expect(s(calc({ principal: "36.49", rateAnnualPct: "5", daysActive: 1, investorSharePct: "100" }).grossAmount)).toBe("0.00");
    expect(s(calc({ principal: "36.51", rateAnnualPct: "5", daysActive: 1, investorSharePct: "100" }).grossAmount)).toBe("0.01");
    // the investor's share is rounded from the already-rounded gross, and the company gets the exact remainder
    const r = calc({ principal: "100.00", rateAnnualPct: "36.5", daysActive: 1, investorSharePct: "50" }); // gross 0.10, share 0.05
    expect([s(r.grossAmount), s(r.actualInvestorShare), s(r.bricketxShare)]).toEqual(["0.10", "0.05", "0.05"]);
  });

  it("holds invariants over many pseudo-random cases: in range, never negative, balanced, parts add up", () => {
    let seed = 1234567;
    const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 600; i += 1) {
      const roiMin = (next() * 15).toFixed(2);
      const roiMax = (Number(roiMin) + next() * 12).toFixed(2);
      const input: ReturnsInput = {
        principal: (50000 + Math.floor(next() * 2_000_000) + Math.round(next() * 100) / 100).toFixed(2),
        rateAnnualPct: (-100 + next() * 160).toFixed(4),
        investorSharePct: (next() * 100).toFixed(2),
        roiMinAnnualPct: roiMin,
        roiMaxAnnualPct: roiMax,
        daysActive: Math.floor(next() * 400),
        bufferBefore: (next() < 0.4 ? 0 : next() * 20000).toFixed(2),
        advanceBefore: (next() < 0.5 ? 0 : next() * 20000).toFixed(2),
      };
      const r = calculateReturns(input);
      // credited is always inside [floor, cap]
      expect(r.creditedAmount.gte(r.floorAmount) && r.creditedAmount.lte(r.capAmount)).toBe(true);
      // the running balances never go negative and follow their movements
      expect(r.bufferAfter.gte(0) && r.advanceAfter.gte(0)).toBe(true);
      expect(r.bufferAfter.equals(r.bufferBefore.plus(r.bufferAdded).minus(r.bufferUsed))).toBe(true);
      expect(r.advanceAfter.equals(r.advanceBefore.plus(r.advanceAdded).minus(r.advanceRepaid))).toBe(true);
      // the two parts of the shortfall and of the advance add up
      expect(r.advanceAdded.equals(r.advanceFloorPart.plus(r.advanceLossPart))).toBe(true);
      if (r.outcome === "below_floor" || r.outcome === "loss") {
        expect(r.floorTopupAmount.plus(r.lossCoveredAmount).equals(r.floorAmount.minus(r.actualInvestorShare))).toBe(true);
        expect(r.bufferUsed.plus(r.advanceAdded).equals(r.floorTopupAmount.plus(r.lossCoveredAmount))).toBe(true);
        // the company advances only what the buffer could not cover
        if (r.advanceAdded.gt(0)) expect(r.bufferAfter.isZero()).toBe(true);
      } else {
        expect(r.advanceAdded.isZero() && r.bufferUsed.isZero()).toBe(true);
      }
      // an excess repays the advance before it reaches the buffer
      if (r.bufferAdded.gt(0)) expect(r.advanceAfter.isZero()).toBe(true);
      // the split is exact and the ledger legs balance, whatever the weights
      expect(r.grossAmount.gte(0) ? r.actualInvestorShare.plus(r.bricketxShare).equals(r.grossAmount) : r.bricketxShare.isZero()).toBe(true);
      const weights = [{ categoryId: "00000000-0000-0000-0000-00000000000a", weight: "0.3333" }, { categoryId: "00000000-0000-0000-0000-00000000000b", weight: "0.3333" }, { categoryId: "00000000-0000-0000-0000-00000000000c", weight: "0.3334" }];
      const legs = buildAccrualPostings(r, "00000000-0000-0000-0000-0000000000ff", weights);
      const debits = legs.filter((l) => l.direction === "debit").reduce((t, l) => t.plus(l.amount.toString()), D(0));
      const credits = legs.filter((l) => l.direction === "credit").reduce((t, l) => t.plus(l.amount.toString()), D(0));
      expect(debits.equals(credits)).toBe(true);
      for (const l of legs) expect(D(l.amount.toString()).gt(0) && D(l.amount.toString()).decimalPlaces() <= 2).toBe(true);
    }
  });
});

describe("refusing nonsense", () => {
  it("rejects a rate below -100, a share outside 0-100, a bad range, a bad day count and negative balances", () => {
    expect(() => calc({ rateAnnualPct: "-100.0001" })).toThrow(ReturnsInputError);
    expect(() => calc({ investorSharePct: "100.01" })).toThrow(ReturnsInputError);
    expect(() => calc({ investorSharePct: "-1" })).toThrow(ReturnsInputError);
    expect(() => calc({ roiMinAnnualPct: "18", roiMaxAnnualPct: "17" })).toThrow(ReturnsInputError);
    expect(() => calc({ roiMinAnnualPct: "-1" })).toThrow(ReturnsInputError);
    expect(() => calc({ daysActive: -1 })).toThrow(ReturnsInputError);
    expect(() => calc({ daysActive: 1.5 })).toThrow(ReturnsInputError);
    expect(() => calc({ principal: "0" })).toThrow(ReturnsInputError);
    expect(() => calc({ bufferBefore: "-0.01" })).toThrow(ReturnsInputError);
    expect(() => calc({ advanceBefore: "-0.01" })).toThrow(ReturnsInputError);
  });
});

describe("the ledger legs of each case", () => {
  const A = "00000000-0000-0000-0000-00000000000a";
  const B = "00000000-0000-0000-0000-00000000000b";
  const weights = [{ categoryId: B, weight: "0.4" }, { categoryId: A, weight: "0.6" }]; // deliberately out of order
  const legs = (over: Partial<ReturnsInput>) => buildAccrualPostings(calc(over), "inv", weights).map((l) => `${l.direction === "debit" ? "DR" : "CR"} ${l.ownerType}.${l.ownerType === "category" ? (l.ownerId === A ? "A" : "B") : ""}${l.accountType} ${l.amount.toString()}`.replace(".", ":").replace(":", ".").trim());

  it("above the cap with an advance repaid: pool DR gross-repaid split 60/40, accrued, share, advance down, funding back", () => {
    expect(legs({ advanceBefore: "1500" })).toEqual([
      "DR category.Acategory_allocation 3889.31",
      "DR category.Bcategory_allocation 2592.88",
      "CR investor.profit_accrued 4238.36",
      "CR investor.payout_advance 997.26",
      "CR platform.bricketx_share 2243.83",
      "DR platform.bricketx_funding 997.26",
    ]);
  });

  it("below the floor with part buffer, part advance: the company's own money goes into the pool and the claim is booked", () => {
    expect(legs({ rateAnnualPct: "5", bufferBefore: "300", advanceBefore: "200" })).toEqual([
      "DR category.Acategory_allocation 2138.63",
      "DR category.Bcategory_allocation 1425.75",
      "CR investor.profit_accrued 3490.41",
      "DR investor.profit_buffer 300",
      "DR investor.payout_advance 2317.8",
      "CR platform.bricketx_share 373.97",
      "CR platform.bricketx_funding 2317.8",
    ]);
  });

  it("a loss largely met from the buffer can leave the pool net a CREDIT", () => {
    // buffer 9,000 > floor 3,490.41: the buffer pays the floor and part of the loss; the pool lost the loss and gained little
    const out = calc({ rateAnnualPct: "-8", bufferBefore: "9000" });
    expect(out.poolNetAmount.equals(out.grossAmount.plus(out.advanceAdded))).toBe(true);
    const l = buildAccrualPostings(out, "inv", weights);
    expect(l.filter((x) => x.accountType === "category_allocation").every((x) => x.direction === (out.poolNetAmount.gt(0) ? "debit" : "credit"))).toBe(true);
  });

  it("the pool is split exactly even with awkward weights, and a zero total posts no pool legs", () => {
    const thirds = [{ categoryId: A, weight: "0.3333" }, { categoryId: B, weight: "0.3333" }, { categoryId: "00000000-0000-0000-0000-00000000000c", weight: "0.3334" }];
    const r = calc({ rateAnnualPct: "22", principal: "100001.01" });
    const pool = buildAccrualPostings(r, "inv", thirds).filter((l) => l.accountType === "category_allocation");
    expect(pool).toHaveLength(3);
    expect(pool.reduce((t, l) => t.plus(l.amount.toString()), D(0)).equals(r.poolNetAmount)).toBe(true);
    expect(buildAccrualPostings(calc({ daysActive: 0 }), "inv", thirds)).toEqual([]);
  });
});

describe("counting days", () => {
  it("counts the first and the last day of the period", () => {
    expect(daysInPeriod(date("2026-01-01"), date("2026-03-31"))).toBe(90);
    expect(daysInPeriod(date("2026-07-01"), date("2026-09-30"))).toBe(92);
    expect(daysInPeriod(date("2026-02-01"), date("2026-02-01"))).toBe(1);
  });

  it("an investment active the whole period earns every day", () => {
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2025-06-01"), date("2028-06-01"))).toBe(90);
  });

  it("activated inside the period: from its start date, which counts", () => {
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2026-03-01"), date("2029-03-01"))).toBe(31); // 1 to 31 March
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2026-03-31"), date("2029-03-31"))).toBe(1); // the last day alone
  });

  it("maturing inside the period: up to but not including the maturity date", () => {
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2023-02-15"), date("2026-02-15"))).toBe(45); // 1 Jan to 14 Feb
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2023-01-01"), date("2026-01-01"))).toBe(0); // matured on its first day
  });

  it("activated after the period ended, or matured before it began: nothing", () => {
    expect(daysActive(date("2026-01-01"), date("2026-03-31"), date("2026-04-01"), date("2029-04-01"))).toBe(0);
    expect(daysActive(date("2026-04-01"), date("2026-06-30"), date("2023-01-01"), date("2026-04-01"))).toBe(0);
  });

  it("a one-year term earns 365 days; one containing 29 February earns 366 (actual/365 pays 366/365 of the annual rate)", () => {
    expect(daysActive(date("2020-01-01"), date("2040-12-31"), date("2026-10-07"), date("2027-10-07"))).toBe(365);
    expect(daysActive(date("2020-01-01"), date("2040-12-31"), date("2027-10-07"), date("2028-10-07"))).toBe(366);
    const leap = calculateReturns({ ...base, rateAnnualPct: "10", investorSharePct: "100", daysActive: 366 });
    const plain = calculateReturns({ ...base, rateAnnualPct: "10", investorSharePct: "100", daysActive: 365 });
    expect(s(plain.grossAmount)).toBe("10000.00");
    expect(s(leap.grossAmount)).toBe("10027.40");
  });
});
