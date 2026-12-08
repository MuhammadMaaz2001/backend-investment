import { describe, expect, it } from "vitest";
import { cadenceEndsBetween, firstUncoveredDay, isoDay, latestCadenceEndBefore, planPayout, type PlanInput, type Span } from "../../src/payouts/cadence";

// The rules of when a payout is due and what it covers, as pure functions: no database, no clock.

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const span = (start: string, end: string): Span => ({ start: d(start), end: d(end) });
const iso = (x: Date) => isoDay(x);

const Q = {
  q1: span("2026-01-01", "2026-03-31"),
  q2: span("2026-04-01", "2026-06-30"),
  q3: span("2026-07-01", "2026-09-30"),
  q4: span("2026-10-01", "2026-12-31"),
};

function plan(over: Partial<PlanInput>) {
  return planPayout({ frequency: "quarterly", status: "active", startDate: d("2026-01-01"), maturityDate: d("2029-01-01"), today: d("2026-04-01"), paidThrough: null, spans: [Q.q1], ...over });
}

describe("calendar period ends for each frequency", () => {
  it("quarterly ends on Mar 31, Jun 30, Sep 30 and Dec 31", () => {
    expect(cadenceEndsBetween("quarterly", d("2026-01-01"), d("2026-12-31")).map(iso)).toEqual(["2026-03-31", "2026-06-30", "2026-09-30", "2026-12-31"]);
  });
  it("half-yearly ends on Jun 30 and Dec 31", () => {
    expect(cadenceEndsBetween("half_yearly", d("2026-01-01"), d("2027-12-31")).map(iso)).toEqual(["2026-06-30", "2026-12-31", "2027-06-30", "2027-12-31"]);
  });
  it("yearly ends on Dec 31", () => {
    expect(cadenceEndsBetween("yearly", d("2026-01-01"), d("2028-12-31")).map(iso)).toEqual(["2026-12-31", "2027-12-31", "2028-12-31"]);
  });
  it("the latest end is strictly before today: due from the day AFTER it", () => {
    expect(iso(latestCadenceEndBefore("quarterly", d("2026-03-31")))).toBe("2025-12-31");
    expect(iso(latestCadenceEndBefore("quarterly", d("2026-04-01")))).toBe("2026-03-31");
    expect(iso(latestCadenceEndBefore("half_yearly", d("2026-12-31")))).toBe("2026-06-30");
    expect(iso(latestCadenceEndBefore("half_yearly", d("2027-01-01")))).toBe("2026-12-31");
    expect(iso(latestCadenceEndBefore("yearly", d("2027-01-01")))).toBe("2026-12-31");
    expect(iso(latestCadenceEndBefore("yearly", d("2026-12-31")))).toBe("2025-12-31");
  });
  it("a leap February is handled", () => {
    expect(iso(latestCadenceEndBefore("quarterly", d("2028-04-01")))).toBe("2028-03-31");
    expect(cadenceEndsBetween("quarterly", d("2028-01-01"), d("2028-03-31")).map(iso)).toEqual(["2028-03-31"]);
  });
});

describe("what a payout covers", () => {
  it("the first payout covers the days since activation, up to the cadence end", () => {
    const p = plan({ startDate: d("2026-02-10"), spans: [span("2026-01-01", "2026-03-31")] });
    expect(p).toMatchObject({ kind: "line", isFinal: false });
    if (p.kind !== "line") throw new Error();
    expect([iso(p.coveredFrom), iso(p.coveredThrough), iso(p.cadenceEnd)]).toEqual(["2026-02-10", "2026-03-31", "2026-03-31"]);
  });

  it("is not due before the day after the cadence end", () => {
    expect(plan({ today: d("2026-03-31") }).kind).toBe("not_due");
    expect(plan({ today: d("2026-04-01") }).kind).toBe("line");
  });

  it("an investment activated after the cadence end waits for the next one; activated ON it earns one day", () => {
    expect(plan({ startDate: d("2026-04-05"), today: d("2026-04-10"), spans: [Q.q1] }).kind).toBe("not_due");
    const onTheDay = plan({ startDate: d("2026-03-31"), spans: [span("2026-03-01", "2026-03-31")] });
    if (onTheDay.kind !== "line") throw new Error();
    expect([iso(onTheDay.coveredFrom), iso(onTheDay.coveredThrough)]).toEqual(["2026-03-31", "2026-03-31"]);
  });

  it("carries on from the last paid day", () => {
    const p = plan({ paidThrough: d("2026-03-31"), today: d("2026-07-01"), spans: [Q.q2] });
    if (p.kind !== "line") throw new Error();
    expect([iso(p.coveredFrom), iso(p.coveredThrough)]).toEqual(["2026-04-01", "2026-06-30"]);
  });

  it("one line covers every covered cadence end up to the latest", () => {
    const p = plan({ today: d("2026-07-01"), spans: [Q.q1, Q.q2] });
    if (p.kind !== "line") throw new Error();
    expect([iso(p.coveredFrom), iso(p.coveredThrough), iso(p.cadenceEnd)]).toEqual(["2026-01-01", "2026-06-30", "2026-06-30"]);
  });

  it("when the latest end is not covered, the latest covered one is used", () => {
    const p = plan({ today: d("2026-07-01"), spans: [Q.q1] });
    if (p.kind !== "line") throw new Error();
    expect(iso(p.cadenceEnd)).toBe("2026-03-31");
  });
});

describe("covered by published periods", () => {
  it("waits, naming the first uncovered day, when no period covers the window", () => {
    const p = plan({ spans: [] });
    expect(p).toMatchObject({ kind: "waiting_for_period" });
    if (p.kind !== "waiting_for_period") throw new Error();
    expect(iso(p.firstUncoveredDay)).toBe("2026-01-01");
  });

  it("waits when a period only covers part of the window", () => {
    const p = plan({ spans: [span("2026-01-01", "2026-03-15")] });
    if (p.kind !== "waiting_for_period") throw new Error();
    expect(iso(p.firstUncoveredDay)).toBe("2026-03-16");
  });

  it("a period that ends after the cadence end does not count for it (and a ragged cover of two periods does)", () => {
    expect(plan({ spans: [span("2026-01-01", "2026-04-30")] }).kind).toBe("waiting_for_period");
    expect(plan({ spans: [span("2026-01-01", "2026-02-14"), span("2026-02-15", "2026-03-31")] }).kind).toBe("line");
  });

  it("firstUncoveredDay: gaps, order and overlap", () => {
    expect(firstUncoveredDay([Q.q2, Q.q1], d("2026-01-01"), d("2026-06-30"))).toBeNull();
    expect(iso(firstUncoveredDay([Q.q1, Q.q3], d("2026-01-01"), d("2026-09-30"))!)).toBe("2026-04-01");
    expect(firstUncoveredDay([], d("2026-01-01"), d("2026-01-01"))).not.toBeNull();
  });
});

describe("the final payout", () => {
  const base = { startDate: d("2026-01-01"), maturityDate: d("2026-02-15"), today: d("2026-04-01") };

  it("an active investment past its maturity date counts as final and pays through its last earning day, whatever the minimum", () => {
    const p = plan({ ...base, spans: [Q.q1] }); // the period ends after maturity: accrual already clipped its days
    if (p.kind !== "line") throw new Error();
    expect(p.isFinal).toBe(true);
    expect([iso(p.coveredFrom), iso(p.coveredThrough), p.periodEndLimit]).toEqual(["2026-01-01", "2026-02-14", null]);
  });

  it("a matured investment is final too, even on the day it matured", () => {
    const p = plan({ ...base, status: "matured", today: d("2026-02-15"), spans: [Q.q1] });
    if (p.kind !== "line") throw new Error();
    expect(p.isFinal).toBe(true);
  });

  it("is not final the day before maturity", () => {
    expect(plan({ ...base, today: d("2026-02-14"), spans: [Q.q1] }).kind).toBe("not_due");
  });

  it("waits for a period when none covers its last days", () => {
    const p = plan({ ...base, spans: [span("2026-01-01", "2026-02-01")] });
    if (p.kind !== "waiting_for_period") throw new Error();
    expect(p.isFinal).toBe(true);
    expect(iso(p.firstUncoveredDay)).toBe("2026-02-02");
  });

  it("nothing is due once everything through the last earning day is paid", () => {
    expect(plan({ ...base, paidThrough: d("2026-02-14"), spans: [Q.q1] }).kind).toBe("not_due");
  });
});

describe("the three frequencies on the same investment", () => {
  const spans = [Q.q1, Q.q2, Q.q3, Q.q4];
  it("quarterly is due on Apr 1, half-yearly on Jul 1, yearly on Jan 1 of the next year", () => {
    const due = (frequency: PlanInput["frequency"], today: string) => plan({ frequency, today: d(today), spans }).kind;
    expect([due("quarterly", "2026-04-01"), due("half_yearly", "2026-04-01"), due("yearly", "2026-04-01")]).toEqual(["line", "not_due", "not_due"]);
    expect([due("quarterly", "2026-07-01"), due("half_yearly", "2026-07-01"), due("yearly", "2026-07-01")]).toEqual(["line", "line", "not_due"]);
    expect([due("quarterly", "2026-12-31"), due("half_yearly", "2026-12-31"), due("yearly", "2026-12-31")]).toEqual(["line", "line", "not_due"]);
    expect([due("quarterly", "2027-01-01"), due("half_yearly", "2027-01-01"), due("yearly", "2027-01-01")]).toEqual(["line", "line", "line"]);
  });
  it("each covers from activation to its own cadence end", () => {
    const through = (frequency: PlanInput["frequency"], today: string) => {
      const p = plan({ frequency, today: d(today), spans });
      if (p.kind !== "line") throw new Error("not a line");
      return [iso(p.coveredFrom), iso(p.coveredThrough)];
    };
    expect(through("half_yearly", "2027-01-01")).toEqual(["2026-01-01", "2026-12-31"]);
    expect(through("yearly", "2027-01-01")).toEqual(["2026-01-01", "2026-12-31"]);
    expect(through("half_yearly", "2026-07-01")).toEqual(["2026-01-01", "2026-06-30"]);
  });
});
