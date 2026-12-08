import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { checkReturnBalances } from "../../src/returns/reads";
import { getAccountBalance } from "../../src/ledger/accounts";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { Q1, Q2, createReturnsPackage, distributionsOf, publishAndAccrue } from "../factories/returns";
import { activeInvestor, approvedBatch, day, payoutAdmins, sendApproved, settlement } from "../factories/payouts";

// The demo as one automated test (the sandbox run does the same by hand): two investors on different frequencies,
// two profit periods (the first below the floor so the company advances, the second above the cap), three payout
// batches, all of it paid, and the books, the buffer and advance and the AUM identity true at the end.

const bal = (investorId: string, accountType: Parameters<typeof getAccountBalance>[0]["accountType"]) => getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));
const credited = async (investmentId: string) => (await distributionsOf(investmentId)).reduce((t, d) => t + Number(d.creditedAmount), 0).toFixed(2);

describe("end to end", () => {
  it("quarterly and half-yearly investors are paid what they were credited, in the right batches, and nothing is left over", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage({ weights: ["0.7000", "0.3000"] });
    const quarterly = await activeInvestor(pkg.id, { fullName: "Quarterly Qasim", frequency: "quarterly" });
    const half = await activeInvestor(pkg.id, { fullName: "Half Hana", frequency: "half_yearly" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "5");
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "30");

    // 1 April: only the quarterly investor is due, for Q1
    const first = await approvedBatch(people, day("2026-04-01"));
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0].investmentId).toBe(quarterly.investment.id);
    await sendApproved();
    await settlement(first.lines[0].id, "payout.transfer.paid");

    // 1 July: the quarterly investor for Q2, the half-yearly investor for both quarters
    const second = await approvedBatch(people, day("2026-07-01"));
    expect(second.lines).toHaveLength(2);
    const halfLine = second.lines.find((l) => l.investmentId === half.investment.id)!;
    expect(halfLine.grossAmount.toFixed(2)).toBe(await credited(half.investment.id));
    expect(await sendApproved()).toBe(2);
    for (const l of second.lines) await settlement(l.id, "payout.transfer.paid");

    expect(fakeAirwallex.transfers).toHaveLength(3);
    expect(await prisma.payout.count({ where: { status: "paid" } })).toBe(3);
    for (const investor of [quarterly, half]) {
      const paid = (await prisma.payout.findMany({ where: { investmentId: investor.investment.id, status: "paid" } })).reduce((t, p) => t + Number(p.netAmount), 0).toFixed(2);
      expect(paid).toBe(await credited(investor.investment.id));
      expect(await bal(investor.investorProfile.id, "profit_accrued")).toBe("0.00");
      expect(await bal(investor.investorProfile.id, "profit_payable")).toBe("0.00");
    }
    // every credit sits on a paid payout, exactly once
    expect(await prisma.distribution.count({ where: { payoutId: null } })).toBe(0);
    expect(await prisma.distribution.count()).toBe(4);

    // another build finds nothing due until the next quarter has a period
    const again = await (await import("../factories/payouts")).buildAsOf(day("2026-07-02"));
    expect(again).toMatchObject({ linesCreated: 0, linesUpdated: 0 });

    await expectLedgerConsistent();
    expect((await computeAum()).difference).toBe("0.00");
    expect(await checkReturnBalances()).toMatchObject({ consistent: true });
  });
});
