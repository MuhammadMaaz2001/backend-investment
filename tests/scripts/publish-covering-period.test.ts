import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { parseAsOf } from "../../scripts/lib/buildPayoutBatchAsOf";
import { overrideTodayUtc, parseCoveringArgs, planCoveringPeriod, publishCoveringPeriodAndBuild } from "../../scripts/lib/publishCoveringPeriod";
import { todayUtc } from "../../src/returns/periodCommon";
import { createReturnsPackage, periodApi, periodBody } from "../factories/returns";
import { activeInvestor, payoutAdmins } from "../factories/payouts";

// scripts/lib/publishCoveringPeriod.ts: the dev-only way to get a payable line when real dates make nothing due.
// Years are far in the future so these cases hold whatever day the suite runs. The command line's own guard
// (production / test database / live host) is proved in build-payout-batch.test.ts.

const START = "2090-01-01";
const AS_OF = "2090-04-01"; // the day after the first quarter

async function scenario() {
  const people = await payoutAdmins();
  const { pkg } = await createReturnsPackage();
  const investor = await activeInvestor(pkg.id, { start: START, maturity: "2091-01-01", frequency: "quarterly" });
  const args = parseCoveringArgs(["--investment", investor.investment.internalRef, "--rate", "22", "--as-of", AS_OF], parseAsOf);
  return { people, pkg, investor, args: { ...args, makerEmail: people.maker.user.email, checkerEmail: people.checker.user.email } };
}

describe("the command line arguments", () => {
  it("needs an investment reference, a rate and a real date", () => {
    expect(parseCoveringArgs(["--investment", "BX-100029", "--rate", "28", "--as-of", "2027-01-01", "--dry-run"], parseAsOf)).toMatchObject({ investmentRef: "BX-100029", rate: "28", dryRun: true });
    expect(() => parseCoveringArgs(["--rate", "28", "--as-of", "2027-01-01"], parseAsOf)).toThrow(/--investment/);
    expect(() => parseCoveringArgs(["--investment", "BX-100029", "--as-of", "2027-01-01"], parseAsOf)).toThrow(/--rate/);
    expect(() => parseCoveringArgs(["--investment", "BX-100029", "--rate", "28"], parseAsOf)).toThrow(/--as-of/);
  });
});

describe("the clock override", () => {
  it("answers the given day only until it is put back", async () => {
    const before = todayUtc().getTime();
    const restore = await overrideTodayUtc(new Date("2090-04-01T00:00:00Z"));
    expect(todayUtc().toISOString()).toBe("2090-04-01T00:00:00.000Z");
    restore();
    expect(todayUtc().getTime()).toBe(before);
  });
});

describe("planning is read-only and says what a period would do", () => {
  it("names the window, the credit and the one line, and writes nothing", async () => {
    const { investor, args } = await scenario();
    const plan = await planCoveringPeriod(args);
    expect(plan).toMatchObject({ periodStart: "2090-01-01", periodEnd: "2090-03-31", problems: [], wouldGetLine: [investor.investment.internalRef] });
    expect(plan.rows.find((r) => r.internalRef === investor.investment.internalRef)).toMatchObject({ plan: expect.stringContaining("line 2090-01-01..2090-03-31"), hold: null });
    expect(await prisma.profitPeriod.count()).toBe(0);
    expect(await prisma.payoutBatch.count()).toBe(0);
  });

  it("flags a second investment that would also get a line, and the real run then writes nothing", async () => {
    const { pkg, args } = await scenario();
    await activeInvestor(pkg.id, { start: START, maturity: "2091-01-01", frequency: "quarterly", fullName: "Second Investor" });
    const plan = await planCoveringPeriod(args);
    expect(plan.problems.join(" ")).toMatch(/Other investments would also get a payout line/);
    await expect(publishCoveringPeriodAndBuild(args, plan)).rejects.toThrow(/Refusing to write anything/);
    expect(await prisma.profitPeriod.count()).toBe(0);
  });

  it("flags an investment whose earlier days no period covers (it waits, so it gets no line)", async () => {
    const { pkg, args } = await scenario();
    const earlier = await activeInvestor(pkg.id, { start: "2089-12-15", maturity: "2091-01-01", frequency: "quarterly", fullName: "Earlier Investor" });
    const plan = await planCoveringPeriod(args);
    expect(plan.problems).toEqual([]);
    expect(plan.rows.find((r) => r.internalRef === earlier.investment.internalRef)?.plan).toMatch(/waiting for a profit period/);
  });

  it("refuses when the maker and the checker are the same person", async () => {
    const { people, args } = await scenario();
    const plan = await planCoveringPeriod({ ...args, checkerEmail: people.maker.user.email });
    expect(plan.problems.join(" ")).toMatch(/same person/);
  });
});

describe("the real run goes through every production rule", () => {
  it("publishes by a second person, accrues, builds one draft line, and leaves the production date rule intact", async () => {
    const { people, pkg, investor, args } = await scenario();
    const plan = await planCoveringPeriod(args);
    const result = await publishCoveringPeriodAndBuild(args, plan);

    const period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: result.periodId } });
    expect(period).toMatchObject({ status: "published", createdBy: people.maker.user.id, publishedBy: people.checker.user.id });
    expect(period.accrualCompletedAt).not.toBeNull();
    const request = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: result.approvalRequestId } });
    expect(request.status).toBe("approved");
    expect(request).toMatchObject({ maker: people.maker.user.id, checker: people.checker.user.id });

    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ internalRef: investor.investment.internalRef, status: "scheduled", heldReason: null });
    const batch = await prisma.payoutBatch.findUniqueOrThrow({ where: { id: result.batchId! } });
    expect(batch.status).toBe("draft"); // nothing raised or approved
    const payout = await prisma.payout.findUniqueOrThrow({ where: { id: result.lines[0].id }, include: { distributions: true } });
    expect(payout.distributions).toHaveLength(1);
    expect(payout.netAmount.toFixed(2)).toBe(payout.distributions[0].creditedAmount.toFixed(2));

    // Real timestamps, not the as-of day.
    expect(period.publishedAt!.getUTCFullYear()).toBeLessThan(2090);

    // The production rule still holds once the script is done: a period that has not ended cannot be raised.
    const later = await periodApi.create(people.maker, periodBody(pkg.id, { periodStart: "2090-04-01", periodEnd: "2090-06-30" }, "22"));
    expect(later.status).toBe(201);
    const refused = await periodApi.raise(people.maker, later.body.period.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code ?? refused.body.code).toBe("PERIOD_NOT_READY");
  });
});
