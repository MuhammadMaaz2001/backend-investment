import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { buildPayoutBatch } from "../../src/payouts/builder";
import { Q1, Q2, createReturnsPackage, distributionsOf, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, buildAsOf, day, dueQuarterScenario, payoutAdmins, payoutApi } from "../factories/payouts";

// The batch builder: who is due, what a line covers, the minimum, the final payout, waiting for a profit period,
// and that running it again (or twice at once) builds nothing twice.

const W25 = {
  Q1: { periodStart: "2025-01-01", periodEnd: "2025-03-31" },
  Q2: { periodStart: "2025-04-01", periodEnd: "2025-06-30" },
  Q3: { periodStart: "2025-07-01", periodEnd: "2025-09-30" },
  Q4: { periodStart: "2025-10-01", periodEnd: "2025-12-31" },
};
const lineOf = (investmentId: string) => prisma.payout.findFirst({ where: { investmentId }, orderBy: { createdAt: "desc" } });
const sumCredited = async (investmentId: string) => (await distributionsOf(investmentId)).reduce((t, d) => t + Number(d.creditedAmount), 0).toFixed(2);

describe("who is due, for each frequency", () => {
  it("quarterly on Apr 1, half-yearly on Jul 1, yearly on Jan 1 - each paying from activation to its own period end", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const quarterly = await activeInvestor(pkg.id, { fullName: "Quarterly Qasim", start: "2025-01-01", frequency: "quarterly" });
    const half = await activeInvestor(pkg.id, { fullName: "Half Hana", start: "2025-01-01", frequency: "half_yearly" });
    const yearly = await activeInvestor(pkg.id, { fullName: "Yearly Yusuf", start: "2025-01-01", frequency: "yearly" });
    for (const w of Object.values(W25)) await publishAndAccrue(people.maker, people.checker, pkg.id, w, "22");

    // Apr 1 2025: only the quarterly investor is due, for Q1
    await buildPayoutBatch({ source: "manual", today: day("2025-04-01") });
    expect(await lineOf(quarterly.investment.id)).toMatchObject({ coveredThrough: day("2025-03-31") });
    expect(await lineOf(half.investment.id)).toBeNull();
    expect(await lineOf(yearly.investment.id)).toBeNull();
    // Q2 is not published yet for the later days, but on Jul 1 the half-yearly one is due for Jan-Jun
    await buildPayoutBatch({ source: "manual", today: day("2025-07-01") });
    const halfLine = await lineOf(half.investment.id);
    expect(halfLine).toMatchObject({ coveredFrom: day("2025-01-01"), coveredThrough: day("2025-06-30"), cadenceEnd: day("2025-06-30") });
    expect(halfLine!.grossAmount.toFixed(2)).toBe((await distributionsOf(half.investment.id)).filter((d) => d.profitPeriod.periodEnd <= day("2025-06-30")).reduce((t, d) => t + Number(d.creditedAmount), 0).toFixed(2));
    expect(await lineOf(yearly.investment.id)).toBeNull();
    // The quarterly line from Apr 1 is still unapproved: it is refreshed, now covering Jan-Jun in one line
    expect((await lineOf(quarterly.investment.id))!.coveredThrough).toEqual(day("2025-06-30"));
    // Jan 1 2026: the yearly investor is due for the whole of 2025
    await buildPayoutBatch({ source: "manual", today: day("2026-01-01") });
    const yearlyLine = await lineOf(yearly.investment.id);
    expect(yearlyLine).toMatchObject({ coveredFrom: day("2025-01-01"), coveredThrough: day("2025-12-31") });
    expect(yearlyLine!.grossAmount.toFixed(2)).toBe(await sumCredited(yearly.investment.id));
    expect(await prisma.payoutBatch.count({ where: { status: "draft" } })).toBe(1); // one batch for all of it
  });
});

describe("the first payout, and an investment activated after the cadence end", () => {
  it("the first payout covers the days since activation", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-02-10", principal: "500000.00" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    await buildAsOf(AFTER_Q1);
    const line = (await lineOf(a.investment.id))!;
    expect([line.coveredFrom.toISOString().slice(0, 10), line.coveredThrough.toISOString().slice(0, 10)]).toEqual(["2026-02-10", "2026-03-31"]);
    expect((await distributionsOf(a.investment.id))[0].daysActive).toBe(50);
  });

  it("an investment activated after the quarter end is skipped until the next one", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const late = await activeInvestor(pkg.id, { fullName: "Late Layla", start: "2026-04-05" });
    const early = await activeInvestor(pkg.id, { fullName: "Early Emeka", start: "2026-01-01" }); // so the period can be published
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const built = await buildAsOf(day("2026-04-10"));
    expect(built.linesCreated).toBe(1);
    expect(await lineOf(early.investment.id)).not.toBeNull();
    expect(await lineOf(late.investment.id)).toBeNull();
  });
});

describe("the minimum payout rolls into the next one", () => {
  it("builds nothing under the minimum, then one line covering both quarters once the total is over it", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const small = await activeInvestor(pkg.id, { principal: "1000.00" }); // about $35 a quarter
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const first = await buildAsOf(AFTER_Q1);
    expect(first).toMatchObject({ linesCreated: 0, belowMinimum: 1 });
    expect(await lineOf(small.investment.id)).toBeNull();

    // it shows as rolling over in the waiting list, with what is credited so far
    const waiting = await payoutApi.waiting(people.maker, { reason: "below_minimum" });
    expect(waiting.body.total).toBe(1);
    expect(waiting.body.investments[0]).toMatchObject({ investmentId: small.investment.id, reason: "below_minimum" });
    expect(Number(waiting.body.investments[0].creditedUnpaid)).toBeLessThan(50);

    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "22");
    const second = await buildAsOf(day("2026-07-01"));
    expect(second.linesCreated).toBe(1);
    const line = (await lineOf(small.investment.id))!;
    expect(line.coveredFrom).toEqual(day("2026-01-01"));
    expect(line.coveredThrough).toEqual(day("2026-06-30"));
    expect(line.grossAmount.toFixed(2)).toBe(await sumCredited(small.investment.id));
    expect(Number(line.grossAmount)).toBeGreaterThan(50);
    expect(await prisma.distribution.count({ where: { payoutId: line.id } })).toBe(2);
  });

  it("a final payout is always built, however small", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const tiny = await activeInvestor(pkg.id, { principal: "1000.00", start: "2026-01-01", maturity: "2026-01-20" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22"); // the period ends after maturity; days are clipped
    const built = await buildAsOf(AFTER_Q1);
    expect(built.linesCreated).toBe(1);
    const line = (await lineOf(tiny.investment.id))!;
    expect(line.isFinal).toBe(true);
    expect(Number(line.grossAmount)).toBeLessThan(50);
    expect(line.coveredThrough).toEqual(day("2026-01-19"));
  });

  it("a matured investment's final payout is built too", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const m = await activeInvestor(pkg.id, { principal: "1000.00", start: "2026-01-01", maturity: "2026-01-20" });
    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "matured" } });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    expect((await buildAsOf(AFTER_Q1)).linesCreated).toBe(1);
    expect((await lineOf(m.investment.id))!.isFinal).toBe(true);
  });

  it("the minimum in force at the build decides, and the setting can be changed", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    await activeInvestor(pkg.id, { principal: "100000.00" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const admin = (await import("../factories/refunds")).createAdminWith(["admin"]);
    expect((await payoutApi.setMinimum(await admin, "100000")).status).toBe(200);
    expect((await buildAsOf(AFTER_Q1)).belowMinimum).toBe(1);
  });
});

describe("waiting for a profit period", () => {
  it("builds nothing when no published period covers the window, and says what it is waiting for", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id);
    const built = await buildAsOf(AFTER_Q1);
    expect(built).toMatchObject({ linesCreated: 0, waitingForPeriod: 1 });
    expect(await lineOf(a.investment.id)).toBeNull();

    const waiting = await payoutApi.waiting(people.maker);
    expect(waiting.status).toBe(200);
    // the real clock is well past this window, so it is waiting today as well
    expect(waiting.body.investments).toEqual([expect.objectContaining({ investmentId: a.investment.id, reason: "waiting_for_period", firstUncoveredDay: "2026-01-01" })]);
    expect(waiting.body.packages).toEqual([expect.objectContaining({ packageId: pkg.id, investments: 1 })]);
  });

  it("a period that only runs part-way, or one that ends after the cadence end, does not cover it", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id);
    await publishAndAccrue(people.maker, people.checker, pkg.id, { periodStart: "2026-01-01", periodEnd: "2026-04-30" }, "22");
    expect((await buildAsOf(AFTER_Q1)).waitingForPeriod).toBe(1);
    expect(await lineOf(a.investment.id)).toBeNull();
  });

  it("a period still waiting for approval, or one not yet fully applied, does not count", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    await activeInvestor(pkg.id);
    const { publishPeriod } = await import("../factories/returns");
    await publishPeriod(people.maker, people.checker, pkg.id, Q1, "22"); // published but accrual has not run
    expect((await buildAsOf(AFTER_Q1)).linesCreated).toBe(0);
  });
});

describe("building is idempotent and safe to run at once", () => {
  it("running it again builds nothing new, and the credits sit on one line only", async () => {
    const s = await dueQuarterScenario();
    await buildAsOf(AFTER_Q1);
    const again = await buildAsOf(AFTER_Q1);
    expect(again.batchId).not.toBeNull();
    expect(await prisma.payout.count()).toBe(1);
    expect(await prisma.payoutBatch.count()).toBe(1);
    expect(await prisma.distribution.count({ where: { payoutId: { not: null } } })).toBe(1);
    expect((await prisma.payout.findFirstOrThrow()).investmentId).toBe(s.investor.investment.id);
  });

  it("two builds at the same moment still make one line and one batch", async () => {
    await dueQuarterScenario();
    await Promise.all([buildAsOf(AFTER_Q1), buildAsOf(AFTER_Q1), buildAsOf(AFTER_Q1)]);
    expect(await prisma.payout.count()).toBe(1);
    expect(await prisma.payoutBatch.count({ where: { status: "draft" } })).toBe(1);
    expect(await prisma.distribution.count({ where: { payoutId: { not: null } } })).toBe(1);
  });

  it("the database refuses a second open line for an investment and a credit on two lines", async () => {
    const s = await dueQuarterScenario();
    await buildAsOf(AFTER_Q1);
    const first = await prisma.payout.findFirstOrThrow();
    const now = new Date();
    await expect(
      prisma.payout.create({
        data: { investmentId: s.investor.investment.id, cadenceEnd: day("2026-03-31"), coveredFrom: day("2026-01-01"), coveredThrough: day("2026-03-31"), grossAmount: "1.00", netAmount: "1.00", createdAt: now, updatedAt: now },
      }),
    ).rejects.toThrow();
    const dist = await prisma.distribution.findFirstOrThrow({ where: { payoutId: first.id } });
    const other = await prisma.payout.create({
      data: { investmentId: s.investor.investment.id, status: "paid", cadenceEnd: day("2026-03-31"), coveredFrom: day("2026-01-01"), coveredThrough: day("2026-03-31"), grossAmount: "1.00", netAmount: "1.00", createdAt: now, updatedAt: now },
    });
    await expect(prisma.distribution.update({ where: { id: dist.id }, data: { payoutId: other.id } })).rejects.toThrow(/already belongs to a payout/);
    await expect(prisma.payout.update({ where: { id: first.id }, data: { taxWithheld: "1.00", netAmount: "0.00" } })).rejects.toThrow(); // tax stays zero
  });

  it("a distribution's figures still cannot be changed", async () => {
    await dueQuarterScenario();
    const dist = await prisma.distribution.findFirstOrThrow();
    await expect(prisma.distribution.update({ where: { id: dist.id }, data: { creditedAmount: "1.00" } })).rejects.toThrow(/cannot be changed/);
  });
});
