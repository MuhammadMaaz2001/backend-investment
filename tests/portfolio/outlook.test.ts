import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { expectedPayoutsOf, nextPayoutOf, rangeFor, remainingRange, type OpenLine, type OutlookInput } from "../../src/portfolio/outlook";
import { awaitedPeriodEnd, type PeriodDates } from "../../src/portfolio/awaitedPeriod";
import { isoDay } from "../../src/payouts/cadence";

// The figures an investor is shown, as pure functions: every expected number below was worked out by hand
// (principal x annual percentage x days / 36500, the minimum rounded down and the maximum up to whole dollars).

const D = (n: string | number) => new Prisma.Decimal(n);
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const view = (r: { min: Prisma.Decimal; max: Prisma.Decimal }) => `${r.min.toFixed(0)}-${r.max.toFixed(0)}`;

function input(overrides: Partial<OutlookInput> = {}): OutlookInput {
  return {
    frequency: "quarterly",
    startDate: day("2026-01-01"),
    maturityDate: day("2029-01-01"),
    principal: D("100000"),
    roiMinAnnual: D("14"),
    roiMaxAnnual: D("17"),
    today: day("2026-02-10"),
    paidThrough: null,
    openLine: null,
    minimumPayout: D("50"),
    ...overrides,
  };
}

const line = (status: OpenLine["status"], overrides: Partial<OpenLine> = {}): OpenLine => ({
  status,
  cadenceEnd: day("2026-03-31"),
  coveredFrom: day("2026-01-01"),
  coveredThrough: day("2026-03-31"),
  netAmount: D("3800.25"),
  ...overrides,
});

describe("rangeFor: principal x range x days / 365, rounded outward to whole dollars", () => {
  it.each([
    ["a 90-day quarter", "2026-01-01", "2026-03-31", "3452-4192"], // 3452.05 / 4191.78
    ["a 91-day quarter", "2026-04-01", "2026-06-30", "3490-4239"], // 3490.41 / 4238.36
    ["a 92-day quarter", "2026-07-01", "2026-09-30", "3528-4285"], // 3528.77 / 4284.93
    ["a half year of 181 days", "2026-01-01", "2026-06-30", "6942-8431"], // 6942.47 / 8430.14
    ["a half year of 184 days", "2026-07-01", "2026-12-31", "7057-8570"], // 7057.53 / 8569.86
    ["a whole year of 365 days", "2026-01-01", "2026-12-31", "14000-17000"], // exact
    ["a single day", "2026-01-01", "2026-01-01", "38-47"], // 38.36 / 46.58
  ])("%s", (_name, from, through, expected) => {
    expect(view(rangeFor(D("100000"), D("14"), D("17"), day(from), day(through)))).toBe(expected);
  });

  it("a leap year has 366 days and pays 366/365 of the annual range, as the engine does", () => {
    expect(view(rangeFor(D("100000"), D("14"), D("17"), day("2028-01-01"), day("2028-12-31")))).toBe("14038-17047"); // 14038.36 / 17046.58
  });

  it("no days is a zero range", () => {
    expect(view(rangeFor(D("100000"), D("14"), D("17"), day("2026-04-01"), day("2026-03-31")))).toBe("0-0");
  });
});

describe("the next payout, for each frequency", () => {
  it("quarterly: the first payout covers the days since the start, due the day after the quarter ends", () => {
    const next = nextPayoutOf(input())!;
    expect({ state: next.state, due: isoDay(next.expectedDate), end: isoDay(next.periodEnd), range: view(next.range), amount: next.amount }).toEqual({
      state: "scheduled",
      due: "2026-04-01",
      end: "2026-03-31",
      range: "3452-4192",
      amount: null,
    });
  });

  it("quarterly: after the first is paid, the next quarter", () => {
    const next = nextPayoutOf(input({ paidThrough: day("2026-03-31"), today: day("2026-05-01") }))!;
    expect([isoDay(next.periodEnd), isoDay(next.expectedDate), view(next.range), next.state]).toEqual(["2026-06-30", "2026-07-01", "3490-4239", "scheduled"]);
  });

  it("half-yearly: June and December", () => {
    const first = nextPayoutOf(input({ frequency: "half_yearly" }))!;
    expect([isoDay(first.periodEnd), isoDay(first.expectedDate), view(first.range)]).toEqual(["2026-06-30", "2026-07-01", "6942-8431"]);
    const second = nextPayoutOf(input({ frequency: "half_yearly", paidThrough: day("2026-06-30"), today: day("2026-08-01") }))!;
    expect([isoDay(second.periodEnd), isoDay(second.expectedDate), view(second.range)]).toEqual(["2026-12-31", "2027-01-01", "7057-8570"]);
  });

  it("yearly: December", () => {
    const next = nextPayoutOf(input({ frequency: "yearly" }))!;
    expect([isoDay(next.periodEnd), isoDay(next.expectedDate), view(next.range)]).toEqual(["2026-12-31", "2027-01-01", "14000-17000"]);
  });

  it("an investment that starts mid-quarter is paid only for the days it ran", () => {
    const next = nextPayoutOf(input({ startDate: day("2026-02-15") }))!; // 15 Feb to 31 Mar = 45 days
    expect([isoDay(next.periodEnd), view(next.range)]).toEqual(["2026-03-31", "1726-2096"]); // 1726.03 / 2095.89
  });

  it("a first payout that even at the top of its range is under the minimum rolls into the next period", () => {
    const next = nextPayoutOf(input({ startDate: day("2026-03-31") }))!; // one day: 46.58 at most, under 50
    expect([isoDay(next.periodEnd), isoDay(next.expectedDate), view(next.range)]).toEqual(["2026-06-30", "2026-07-01", "3528-4285"]); // 92 days
  });

  it("the final payout is due on the maturity date, whatever its size", () => {
    const next = nextPayoutOf(input({ maturityDate: day("2026-05-01"), paidThrough: day("2026-03-31"), today: day("2026-04-20") }))!;
    expect([isoDay(next.periodEnd), isoDay(next.expectedDate), view(next.range), next.state]).toEqual(["2026-04-30", "2026-05-01", "1150-1398", "scheduled"]); // 30 days
    const tiny = nextPayoutOf(input({ maturityDate: day("2026-04-02"), paidThrough: day("2026-03-31") }))!; // one day left: still paid
    expect([isoDay(tiny.periodEnd), isoDay(tiny.expectedDate), view(tiny.range)]).toEqual(["2026-04-01", "2026-04-02", "38-47"]);
  });

  it("nothing is next once everything up to maturity is paid", () => {
    expect(nextPayoutOf(input({ maturityDate: day("2026-05-01"), paidThrough: day("2026-04-30") }))).toBeNull();
  });
});

describe("a payout whose date has passed (and no profit period is known to be awaited)", () => {
  it("the date is the calendar's; once it has passed the payout is being prepared, with the range and no amount", () => {
    const before = nextPayoutOf(input({ today: day("2026-03-31") }))!;
    const after = nextPayoutOf(input({ today: day("2026-04-01") }))!;
    const weeksLater = nextPayoutOf(input({ today: day("2026-04-20") }))!;
    expect(before.state).toBe("scheduled");
    for (const n of [after, weeksLater]) {
      expect(n.state).toBe("being_prepared");
      expect(isoDay(n.expectedDate)).toBe("2026-04-01"); // never moved
      expect(view(n.range)).toBe("3452-4192");
      expect(n.amount).toBeNull();
    }
  });
});

describe("a payout line that exists", () => {
  it.each([
    ["scheduled", "being_prepared", false],
    ["held", "being_prepared", false],
    ["failed", "being_prepared", false],
    ["pending_approval", "being_prepared", true],
    ["approved", "being_prepared", true],
    ["sent", "on_its_way", true],
  ] as const)("%s reads as %s and %s its amount", (status, state, showsAmount) => {
    const next = nextPayoutOf(input({ openLine: line(status), today: day("2026-04-10") }))!;
    expect(next.state).toBe(state);
    expect(next.amount?.toFixed(2) ?? null).toBe(showsAmount ? "3800.25" : null);
    expect([isoDay(next.expectedDate), isoDay(next.periodEnd), view(next.range)]).toEqual(["2026-04-01", "2026-03-31", "3452-4192"]);
  });

  it("a line takes the place of the calendar: it is the next payout even though a later period is also past", () => {
    const next = nextPayoutOf(input({ openLine: line("pending_approval", { coveredThrough: day("2026-06-30"), cadenceEnd: day("2026-06-30") }), today: day("2026-08-01") }))!;
    expect([isoDay(next.periodEnd), view(next.range)]).toEqual(["2026-06-30", "6942-8431"]);
  });
});

describe("what is still to come", () => {
  it("is every unpaid day to maturity, the next payout included", () => {
    // 1 Jan 2026 to 31 Dec 2028: 365 + 365 + 366 = 1096 days
    expect(view(remainingRange(input()))).toBe("42038-51047"); // 42038.36 / 51046.58
  });

  it("starts the day after the last paid day", () => {
    const r = remainingRange(input({ paidThrough: day("2028-12-30") })); // only 31 Dec 2028 left
    expect(view(r)).toBe("38-47");
  });

  it("is zero once everything is paid", () => {
    expect(view(remainingRange(input({ paidThrough: day("2028-12-31") })))).toBe("0-0");
  });
});

describe("once the maturity date is reached", () => {
  const matured = (overrides: Partial<OutlookInput> = {}) =>
    input({ startDate: day("2025-10-03"), maturityDate: day("2026-10-03"), today: day("2026-10-13"), ...overrides });

  it("an investment that has paid nothing shows only its final payout, for every unpaid day, never dated in the past", () => {
    const next = nextPayoutOf(matured())!;
    // Not the first quarter's payout of 1 Jan 2026 that nothing was ever built for.
    expect(next.state).toBe("being_prepared");
    expect(isoDay(next.periodEnd)).toBe("2026-10-02");
    expect(isoDay(next.expectedDate)).toBe("2026-10-13"); // due on the 3rd; shown as today
    expect(next.amount).toBeNull();
    expect(view(next.range)).toBe(view(rangeFor(D("100000"), D("14"), D("17"), day("2025-10-03"), day("2026-10-02"))));
  });

  it("is the same from the maturity day itself (the daily job may not have marked it matured yet)", () => {
    expect(isoDay(nextPayoutOf(matured({ today: day("2026-10-03") }))!.expectedDate)).toBe("2026-10-03");
    expect(nextPayoutOf(matured({ today: day("2026-10-03") }))!.state).toBe("being_prepared");
  });

  it("covers only the days not yet paid, and is nothing once the last earning day is paid", () => {
    const part = nextPayoutOf(matured({ paidThrough: day("2026-06-30") }))!;
    expect(isoDay(part.periodEnd)).toBe("2026-10-02");
    expect(view(part.range)).toBe(view(rangeFor(D("100000"), D("14"), D("17"), day("2026-07-01"), day("2026-10-02"))));
    expect(nextPayoutOf(matured({ paidThrough: day("2026-10-02") }))).toBeNull();
  });

  it("an open final payout line is shown by its own state, with its date moved up to today if it has passed", () => {
    const raised = nextPayoutOf(matured({ openLine: line("pending_approval", { coveredFrom: day("2025-10-03"), coveredThrough: day("2026-10-02"), netAmount: D("14000") }) }))!;
    expect(isoDay(raised.expectedDate)).toBe("2026-10-13");
    expect(raised.amount?.toFixed(2)).toBe("14000.00");
    expect(nextPayoutOf(matured({ openLine: line("sent", { coveredFrom: day("2025-10-03"), coveredThrough: day("2026-10-02") }) }))!.state).toBe("on_its_way");
  });

  it("before the maturity date nothing changes: the next payout is still the next period end", () => {
    const running = nextPayoutOf(matured({ today: day("2026-10-02"), paidThrough: day("2026-06-30") }))!;
    expect(isoDay(running.periodEnd)).toBe("2026-09-30");
    expect(isoDay(running.expectedDate)).toBe("2026-10-01");
  });
});

describe("a payout that waits on a profit period is expected the day after that period ends", () => {
  const period = (start: string, end: string, ready: boolean): PeriodDates => ({ start: day(start), end: day(end), ready });
  const withPeriods = (periods: PeriodDates[]) => ({ awaitedPeriodEnd: (from: Date, through: Date) => awaitedPeriodEnd(periods, from, through) });
  // An early exit on 13 Oct 2026: signed for 3 years from 15 Jun 2026, earning through 12 Oct.
  const exited = (overrides: Partial<OutlookInput> = {}) => input({ startDate: day("2026-06-15"), maturityDate: day("2026-10-13"), today: day("2026-10-13"), paidThrough: day("2026-09-30"), ...overrides });

  it("the final payout for the days up to the exit date, with no period yet, is expected after the quarter that closes them - not today", () => {
    const next = nextPayoutOf(exited(withPeriods([period("2026-07-01", "2026-09-30", true)])))!;
    expect(next.state).toBe("being_prepared");
    expect(isoDay(next.periodEnd)).toBe("2026-10-12");
    expect(isoDay(next.expectedDate)).toBe("2027-01-01");
    expect(view(next.range)).toBe(view(rangeFor(D("100000"), D("14"), D("17"), day("2026-10-01"), day("2026-10-12"))));
  });

  it("a period that exists but is not ready yet is waited for to its own end date", () => {
    const next = nextPayoutOf(exited(withPeriods([period("2026-10-01", "2026-10-12", false)])))!;
    expect(isoDay(next.expectedDate)).toBe("2026-10-13"); // that period ended yesterday: the day after it is today
    const longer = nextPayoutOf(exited(withPeriods([period("2026-10-01", "2026-11-15", false)])))!;
    expect(isoDay(longer.expectedDate)).toBe("2026-11-16");
  });

  it("once a ready period covers every day it waits for nothing: expected today, as for a matured investment", () => {
    const covered = nextPayoutOf(exited(withPeriods([period("2026-10-01", "2026-12-31", true)])))!;
    expect(isoDay(covered.expectedDate)).toBe("2026-10-13");
  });

  it("never earlier than the date it would have had, and no closure means no change", () => {
    expect(isoDay(nextPayoutOf(exited())!.expectedDate)).toBe("2026-10-13");
    const late = nextPayoutOf(exited({ today: day("2027-02-01"), ...withPeriods([period("2026-10-01", "2026-12-31", false)]) }))!;
    expect(isoDay(late.expectedDate)).toBe("2027-02-01"); // the period ended long ago: today at the earliest
  });

  it("an open payout line keeps its own date: its periods are in", () => {
    const raised = nextPayoutOf(exited({ openLine: line("pending_approval", { coveredFrom: day("2026-10-01"), coveredThrough: day("2026-10-12") }), ...withPeriods([]) }))!;
    expect(isoDay(raised.expectedDate)).toBe("2026-10-13");
  });

  it("an ordinary quarterly payout whose quarter has ended and whose period is unpublished keeps its date, because the quarter end already is the period end", () => {
    const next = nextPayoutOf(input({ today: day("2026-04-20"), ...withPeriods([]) }))!;
    expect(isoDay(next.expectedDate)).toBe("2026-04-01");
    expect(next.state).toBe("being_prepared");
  });

  it("a scheduled payout stays scheduled", () => {
    const next = nextPayoutOf(input({ today: day("2026-02-10"), ...withPeriods([]) }))!;
    expect(next.state).toBe("scheduled");
    expect(isoDay(next.expectedDate)).toBe("2026-04-01");
  });
});

describe("awaitedPeriodEnd: dates and readiness only", () => {
  const p = (start: string, end: string, ready: boolean): PeriodDates => ({ start: day(start), end: day(end), ready });
  const end = (periods: PeriodDates[], from: string, through: string) => {
    const r = awaitedPeriodEnd(periods, day(from), day(through));
    return r ? isoDay(r) : null;
  };

  it("is nothing when ready periods cover every day, whatever else exists", () => {
    expect(end([p("2026-01-01", "2026-03-31", true), p("2026-04-01", "2026-06-30", true)], "2026-02-01", "2026-05-01")).toBeNull();
    expect(end([p("2026-01-01", "2026-12-31", true), p("2027-01-01", "2027-03-31", false)], "2026-02-01", "2026-05-01")).toBeNull();
  });

  it("is the quarter end of the last awaited day when no period exists for some of the days", () => {
    expect(end([], "2026-10-01", "2026-10-12")).toBe("2026-12-31");
    expect(end([p("2026-07-01", "2026-09-30", true)], "2026-09-01", "2026-10-12")).toBe("2026-12-31");
    expect(end([], "2026-12-20", "2027-01-10")).toBe("2027-03-31");
  });

  it("is the end of a period that exists but is not ready, or the later of that and a quarter end for a gap", () => {
    expect(end([p("2026-10-01", "2026-12-31", false)], "2026-10-01", "2026-10-12")).toBe("2026-12-31");
    expect(end([p("2026-10-01", "2026-10-20", false)], "2026-10-01", "2026-10-12")).toBe("2026-10-20");
    // 1-20 Oct exists (not ready) but 21 Oct-... is not covered: the quarter that closes the last awaited day is the later date.
    expect(end([p("2026-10-01", "2026-10-20", false)], "2026-10-01", "2026-11-12")).toBe("2026-12-31");
  });

  it("an empty or reversed range awaits nothing", () => {
    expect(end([], "2026-10-12", "2026-10-01")).toBeNull();
  });
});

describe("expectedPayoutsOf: every payout still to come, by the same rules as the next", () => {
  const spans = (list: ReturnType<typeof expectedPayoutsOf>) => list.map((p) => `${isoDay(p.expectedDate)} ${view(p.range)}`);

  it("lists each quarter to maturity, the first being the next payout, each starting the day after the one before", () => {
    const i = input();
    const all = expectedPayoutsOf(i);
    expect(all).toHaveLength(12); // three years, quarterly
    expect(all[0]).toEqual(nextPayoutOf(i));
    expect(spans(all.slice(0, 3))).toEqual(["2026-04-01 3452-4192", "2026-07-01 3490-4239", "2026-10-01 3528-4285"]);
    expect(isoDay(all[11].periodEnd)).toBe("2028-12-31");
    expect(isoDay(all[11].expectedDate)).toBe("2029-01-01");
    expect(all.every((p) => p.amount === null && p.state === "scheduled")).toBe(true);

    // The same days as the remaining range, each payout rounded outward on its own: never inside it, and at most a dollar per payout beyond it.
    const remaining = remainingRange(i);
    const min = all.reduce((t, p) => t.plus(p.range.min), D(0));
    const max = all.reduce((t, p) => t.plus(p.range.max), D(0));
    expect(min.lte(remaining.min) && remaining.min.minus(min).lte(all.length)).toBe(true);
    expect(max.gte(remaining.max) && max.minus(remaining.max).lte(all.length)).toBe(true);
  });

  it("starts with the line already in play (its amount once raised), then goes on from the day after it", () => {
    const all = expectedPayoutsOf(input({ today: day("2026-04-03"), openLine: line("pending_approval") }));
    expect(all[0]).toMatchObject({ state: "being_prepared", amount: D("3800.25") });
    expect(isoDay(all[1].expectedDate)).toBe("2026-07-01");
    expect(all[1].amount).toBeNull();
    expect(all).toHaveLength(12);
  });

  it("rolls a payout under the minimum into the next, as the next payout does, and ends with the final one", () => {
    const all = expectedPayoutsOf(input({ minimumPayout: D("5000"), maturityDate: day("2027-02-15") }));
    expect(all.map((p) => isoDay(p.periodEnd))).toEqual(["2026-06-30", "2026-12-31", "2027-02-14"]);
  });

  it("after maturity, only the final payout is left", () => {
    const all = expectedPayoutsOf(input({ maturityDate: day("2026-07-01"), today: day("2026-08-01"), paidThrough: day("2026-03-31") }));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ state: "being_prepared" });
    expect(isoDay(all[0].periodEnd)).toBe("2026-06-30");
  });

  it("nothing at all once everything is paid", () => {
    expect(expectedPayoutsOf(input({ maturityDate: day("2026-07-01"), today: day("2026-08-01"), paidThrough: day("2026-06-30") }))).toEqual([]);
  });
});
