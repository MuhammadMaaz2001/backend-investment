import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { accrueInvestment, accruePeriod } from "../../src/returns/accrual";
import { checkReturnBalances } from "../../src/returns/reads";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { Q1, Q2, Q3, createActiveFor, createReturnsPackage, distributionsOf, periodApi, periodBody, publishAndAccrue, publishPeriod, twoAdmins } from "../factories/returns";
import { createActiveInvestment } from "../factories/dashboard";
import { createAdminWith } from "../factories/refunds";

// The accrual job's work: a published period becomes one distribution per investment and one balanced
// `profit_accrual` ledger transaction each, idempotently, with the figures the preview showed.

const W25 = { Q1: { periodStart: "2025-01-01", periodEnd: "2025-03-31" }, Q2: { periodStart: "2025-04-01", periodEnd: "2025-06-30" }, Q3: { periodStart: "2025-07-01", periodEnd: "2025-09-30" } }; // 90, 91, 92 days
const bal = async (ownerType: "investor" | "platform" | "category", ownerId: string, accountType: Parameters<typeof getAccountBalance>[0]["accountType"]) =>
  (await getAccountBalance({ ownerType, ownerId, accountType })).balance.toFixed(2);
const platform = (accountType: Parameters<typeof getAccountBalance>[0]["accountType"]) => bal("platform", PLATFORM_LEDGER_OWNER_ID, accountType);

/** Every ledger account's stored balance equals what its postings add up to, and the check of per-investment vs ledger holds. */
async function expectLedgerConsistent() {
  for (const account of await prisma.ledgerAccount.findMany()) {
    expect((await recomputeAccountBalanceFromPostings(account.id)).toFixed(2), `${account.accountType} ${account.ownerType}`).toBe(account.balance.toFixed(2));
  }
  expect(await checkReturnBalances()).toMatchObject({ consistent: true, mismatches: [] });
}

describe("three periods: below the floor, then above the cap twice", () => {
  it("credits the floor then the cap, repays the advance from the excess, and every account holds exactly what the figures say", async () => {
    const { pkg, categories } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" }); // $100,000, 14-17%
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    await publishAndAccrue(maker, checker, pkg.id, Q2, "30");
    await publishAndAccrue(maker, checker, pkg.id, Q3, "30");

    const rows = await distributionsOf(a.investment.id);
    expect(rows).toHaveLength(3);
    const figures = rows.map((d) => [d.daysActive, d.grossAmount, d.actualInvestorShare, d.bricketxShare, d.floorAmount, d.capAmount, d.creditedAmount, d.outcome, d.advanceAdded, d.advanceRepaid, d.bufferAdded, d.advanceAfter].map((v) => (v instanceof Prisma.Decimal ? v.toFixed(2) : v)));
    expect(figures).toEqual([
      [90, "1232.88", "863.02", "369.86", "3452.05", "4191.78", "3452.05", "below_floor", "2589.03", "0.00", "0.00", "2589.03"],
      [91, "7479.45", "5235.62", "2243.83", "3490.41", "4238.36", "4238.36", "above_cap", "0.00", "997.26", "0.00", "1591.77"],
      [92, "7561.64", "5293.15", "2268.49", "3528.77", "4284.93", "4284.93", "above_cap", "0.00", "1008.22", "0.00", "583.55"],
    ]);
    // each row keeps the inputs that explain it
    expect(rows[0]).toMatchObject({ capitalBase: expect.anything(), daysInPeriod: 90 });
    expect([rows[0].rateAnnual.toFixed(4), rows[0].investorSharePct.toFixed(2), rows[0].roiMinAnnual.toFixed(2), rows[0].roiMaxAnnual.toFixed(2)]).toEqual(["5.0000", "70.00", "14.00", "17.00"]);
    // running balances chain from one period to the next
    expect(rows[1].advanceBefore.toFixed(2)).toBe(rows[0].advanceAfter.toFixed(2));
    expect(rows[2].advanceBefore.toFixed(2)).toBe(rows[1].advanceAfter.toFixed(2));

    const investorId = a.investorProfile.id;
    expect(await bal("investor", investorId, "profit_accrued")).toBe("11975.34"); // 3452.05 + 4238.36 + 4284.93
    expect(await bal("investor", investorId, "payout_advance")).toBe("583.55");
    expect(await bal("investor", investorId, "profit_buffer")).toBe("0.00");
    expect(await platform("bricketx_share")).toBe("4882.18"); // 369.86 + 2243.83 + 2268.49
    // the company's own money in the pool: put in 2589.03, taken back 997.26 + 1008.22 = what is still outstanding
    expect(await platform("bricketx_funding")).toBe("583.55");
    expect(await bal("category", categories[0].id, "category_allocation")).toBe("16857.52"); // (1232.88+2589.03) + (7479.45-997.26) + (7561.64-1008.22)
    expect(await platform("manual_adjustment")).toBe("0.00"); // never the plug

    // one ledger transaction per distribution, sourced to it, balanced, carrying a sentence for a person
    const txs = await prisma.ledgerTransaction.findMany({ where: { type: "profit_accrual" }, include: { postings: true } });
    expect(txs).toHaveLength(3);
    for (const d of rows) {
      const tx = txs.find((t) => t.id === d.ledgerTransactionId)!;
      expect(tx).toMatchObject({ sourceType: "distribution", sourceId: d.id, idempotencyKey: `profit_accrual:${d.profitPeriodId}:${a.investment.id}` });
      const debits = tx.postings.filter((p) => p.direction === "debit").reduce((t, p) => t.plus(p.amount), new Prisma.Decimal(0));
      const credits = tx.postings.filter((p) => p.direction === "credit").reduce((t, p) => t.plus(p.amount), new Prisma.Decimal(0));
      expect(debits.equals(credits)).toBe(true);
      expect(tx.remarks).toMatch(/^Profit for investment BX-/);
      expect(tx.remarks).not.toMatch(/above_cap|below_floor|in_range|profit_accrued|_/);
    }
    await expectLedgerConsistent();
  });

  it("the buffer is used before the company advances anything, and what it could not cover is advanced", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2024-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, W25.Q1, "30"); // above the cap, nothing to repay: the excess builds the buffer
    await publishAndAccrue(maker, checker, pkg.id, W25.Q2, "5"); // short again
    const [q1, q2] = await distributionsOf(a.investment.id);
    expect([q1.bufferAdded.toFixed(2), q1.bufferAfter.toFixed(2)]).toEqual(["986.30", "986.30"]);
    expect([q2.bufferUsed.toFixed(2), q2.advanceAdded.toFixed(2), q2.bufferAfter.toFixed(2), q2.advanceAfter.toFixed(2)]).toEqual(["986.30", "1631.50", "0.00", "1631.50"]);
    expect(await bal("investor", a.investorProfile.id, "profit_buffer")).toBe("0.00");
    expect(await bal("investor", a.investorProfile.id, "payout_advance")).toBe("1631.50");
    await expectLedgerConsistent();
  });

  it("a loss: the floor is credited, floor and loss are advanced and recorded as two parts, and the company keeps no share", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2024-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, W25.Q3, "-8"); // 92 days
    const [d] = await distributionsOf(a.investment.id);
    expect(d.outcome).toBe("loss");
    expect([d.grossAmount.toFixed(2), d.actualInvestorShare.toFixed(2), d.bricketxShare.toFixed(2), d.creditedAmount.toFixed(2)]).toEqual(["-2016.44", "-2016.44", "0.00", "3528.77"]);
    expect([d.floorTopupAmount.toFixed(2), d.lossCoveredAmount.toFixed(2), d.advanceFloorPart.toFixed(2), d.advanceLossPart.toFixed(2), d.advanceAdded.toFixed(2)]).toEqual(["3528.77", "2016.44", "3528.77", "2016.44", "5545.21"]);
    expect(await platform("bricketx_share")).toBe("0.00");
    expect(await bal("investor", a.investorProfile.id, "payout_advance")).toBe("5545.21");
    expect(await bal("investor", a.investorProfile.id, "profit_accrued")).toBe("3528.77");
    await expectLedgerConsistent();
  });

  it("a distribution whose every figure is zero posts nothing and says so", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01", roi: { min: "0", max: "0" } });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "0");
    const [d] = await distributionsOf(a.investment.id);
    expect(d).toMatchObject({ ledgerTransactionId: null, outcome: "in_range" });
    expect(await prisma.ledgerTransaction.count()).toBe(0);
  });
});

describe("what is in scope, and for how many days", () => {
  it("pro-rates an investment activated mid-period or maturing mid-period, and leaves out the rest", async () => {
    const { pkg } = await createReturnsPackage();
    const other = await createReturnsPackage();
    const full = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const activatedMid = await createActiveFor(pkg.id, { start: "2026-03-01" }); // 1-31 March: 31 days
    const maturesMid = await createActiveFor(pkg.id, { start: "2023-02-15", maturity: "2026-02-15" }); // 1 Jan - 14 Feb: 45 days
    const lastDay = await createActiveFor(pkg.id, { start: "2026-03-31" }); // its start date counts: 1 day
    const after = await createActiveFor(pkg.id, { start: "2026-04-01" });
    const before = await createActiveFor(pkg.id, { start: "2023-01-01", maturity: "2026-01-01" }); // matured the day the period began
    const notActive = await createActiveFor(pkg.id, { start: "2025-06-01" });
    await prisma.investment.update({ where: { id: notActive.investment.id }, data: { status: "pending_approval" } });
    const elsewhere = await createActiveFor(other.pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "20");

    const days = async (id: string) => (await distributionsOf(id)).map((d) => d.daysActive);
    expect(await days(full.investment.id)).toEqual([90]);
    expect(await days(activatedMid.investment.id)).toEqual([31]);
    expect(await days(maturesMid.investment.id)).toEqual([45]);
    expect(await days(lastDay.investment.id)).toEqual([1]);
    for (const x of [after, before, notActive, elsewhere]) expect(await days(x.investment.id)).toEqual([]);
    expect(await prisma.distribution.count()).toBe(4);
    // gross reflects the days: 100000 x 20% x 31/365
    expect((await distributionsOf(activatedMid.investment.id))[0].grossAmount.toFixed(2)).toBe("1698.63");
  });
});

describe("a period is applied exactly once", () => {
  it("a second run after completion does nothing; a forced re-run finds every distribution there and writes nothing", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "Bola Adeyemi" });
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishAndAccrue(maker, checker, pkg.id, Q1, "20");
    expect(await accruePeriod(periodId)).toBe("already_done");
    const before = { d: await prisma.distribution.count(), t: await prisma.ledgerTransaction.count(), p: await prisma.ledgerPosting.count() };
    await prisma.profitPeriod.update({ where: { id: periodId }, data: { accrualCompletedAt: null } });
    expect(await accruePeriod(periodId)).toBe("accrued");
    expect({ d: await prisma.distribution.count(), t: await prisma.ledgerTransaction.count(), p: await prisma.ledgerPosting.count() }).toEqual(before);
    await expectLedgerConsistent();
  });

  it("two runners at once accrue each investment once", async () => {
    const { pkg } = await createReturnsPackage();
    for (const name of ["A One", "B Two", "C Three"]) await createActiveFor(pkg.id, { start: "2025-06-01", fullName: name });
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishPeriod(maker, checker, pkg.id, Q1, "20");
    const results = await Promise.allSettled([accruePeriod(periodId), accruePeriod(periodId)]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await prisma.distribution.count()).toBe(3);
    expect(await prisma.ledgerTransaction.count({ where: { type: "profit_accrual" } })).toBe(3);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).not.toBeNull();
    await expectLedgerConsistent();
  });

  it("a failure part-way leaves what was done, correctly; the next run finishes the rest without touching it", async () => {
    const { pkg } = await createReturnsPackage();
    const first = await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "A One" });
    const second = await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "B Two" });
    const ordered = [first, second].sort((x, y) => x.investment.id.localeCompare(y.investment.id));
    await prisma.investmentAllocation.deleteMany({ where: { investmentId: ordered[1].investment.id } }); // the second to be done cannot be split
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishPeriod(maker, checker, pkg.id, Q1, "20");
    await expect(accruePeriod(periodId)).rejects.toThrow(/no category allocation snapshot/);
    expect((await distributionsOf(ordered[0].investment.id))).toHaveLength(1);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).toBeNull();
    const kept = await prisma.distribution.findFirstOrThrow({ where: { investmentId: ordered[0].investment.id } });

    await prisma.investmentAllocation.create({ data: { investmentId: ordered[1].investment.id, categoryId: (await prisma.packageAllocation.findFirstOrThrow({ where: { packageId: pkg.id } })).categoryId, weight: "1.0000" } });
    expect(await accruePeriod(periodId)).toBe("accrued");
    expect(await prisma.distribution.count()).toBe(2);
    expect((await prisma.distribution.findUniqueOrThrow({ where: { id: kept.id } })).ledgerTransactionId).toBe(kept.ledgerTransactionId);
    await expectLedgerConsistent();
  });

  it("accrueInvestment on one already done is a skip, and one no longer in scope is left alone", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishAndAccrue(maker, checker, pkg.id, Q1, "20");
    const period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } });
    expect(await accrueInvestment(period, a.investment.id)).toBe("skipped");
    await prisma.distribution.deleteMany({}).catch(() => undefined); // the trigger refuses: nothing was deleted
    expect(await prisma.distribution.count()).toBe(1);
    await prisma.investment.update({ where: { id: a.investment.id }, data: { status: "withdrawn" } });
    const q2 = await prisma.profitPeriod.create({ data: { packageId: pkg.id, periodStart: new Date("2026-04-01"), periodEnd: new Date("2026-06-30"), rateAnnual: "20", investorSharePct: "70", packageDefaultSharePct: "70", status: "published", publishedAt: new Date(), createdBy: maker.user.id, createdAt: new Date(), updatedAt: new Date() } });
    expect(await accrueInvestment(q2, a.investment.id)).toBe("out_of_scope");
  });

  it("a period that is not published is never accrued", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker } = await twoAdmins();
    const draft = await periodApi.create(maker, periodBody(pkg.id, Q1, "20"));
    expect(await accruePeriod(draft.body.period.id)).toBe("not_published");
    expect(await accruePeriod("6f1f2f8e-0000-4000-8000-000000000000")).toBe("not_published");
    expect(await prisma.distribution.count()).toBe(0);
  });
});

describe("the order of periods", () => {
  it("a later period waits for an earlier one still being applied, and cannot even be raised meanwhile", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const q1 = await publishPeriod(maker, checker, pkg.id, Q1, "20"); // published, not yet applied
    const q2 = await periodApi.create(maker, periodBody(pkg.id, Q2, "20"));
    const refused = await periodApi.raise(maker, q2.body.period.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/still being applied to the investments/);
    // forced published anyway: its accrual still waits for the earlier one
    await prisma.profitPeriod.update({ where: { id: q2.body.period.id }, data: { status: "published", publishedAt: new Date() } });
    expect(await accruePeriod(q2.body.period.id)).toBe("waiting_for_earlier_period");
    expect(await prisma.distribution.count()).toBe(0);
    expect(await accruePeriod(q1.periodId)).toBe("accrued");
    expect(await accruePeriod(q2.body.period.id)).toBe("accrued");
    const rows = await prisma.distribution.findMany({ orderBy: { createdAt: "asc" } });
    expect(rows[1].advanceBefore.toFixed(2)).toBe(rows[0].advanceAfter.toFixed(2)); // built on the first
  });
});

describe("the pool is split by the investment's snapshot weights", () => {
  it("across three awkward weights the category legs add up to the net movement exactly", async () => {
    const { pkg, categories } = await createReturnsPackage({ weights: ["0.3333", "0.3333", "0.3334"] });
    await createActiveFor(pkg.id, { start: "2025-06-01", principal: "100001.01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "22");
    const [d] = await prisma.distribution.findMany();
    const balances = await Promise.all(categories.map((c) => getAccountBalance({ ownerType: "category", ownerId: c.id, accountType: "category_allocation" })));
    const total = balances.reduce((t, b) => t.plus(b.balance), new Prisma.Decimal(0));
    expect(total.toFixed(2)).toBe(d.grossAmount.plus(d.advanceAdded).minus(d.advanceRepaid).toFixed(2));
    for (const b of balances) expect(b.balance.gt(0)).toBe(true);
    await expectLedgerConsistent();
  });

  it("uses the activation snapshot, not the package's current mix", async () => {
    const { pkg, categories } = await createReturnsPackage({ weights: ["0.5000", "0.5000"] });
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    await prisma.packageAllocation.update({ where: { packageId_categoryId: { packageId: pkg.id, categoryId: categories[0].id } }, data: { weight: "0.9000" } });
    await prisma.packageAllocation.update({ where: { packageId_categoryId: { packageId: pkg.id, categoryId: categories[1].id } }, data: { weight: "0.1000" } });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "22");
    const a = await getAccountBalance({ ownerType: "category", ownerId: categories[0].id, accountType: "category_allocation" });
    const b = await getAccountBalance({ ownerType: "category", ownerId: categories[1].id, accountType: "category_allocation" });
    expect(a.balance.toFixed(2)).toBe(b.balance.toFixed(2)); // 50/50, as the investment was activated
  });
});

describe("per-investment balances equal the per-investor ledger accounts", () => {
  it("across two investments of one investor, three periods and a reversal-free history", async () => {
    const { pkg } = await createReturnsPackage();
    const first = await createActiveFor(pkg.id, { start: "2024-06-01", principal: "100000.00" });
    await createActiveFor(pkg.id, { start: "2024-06-01", principal: "50000.00", investor: first });
    const { maker, checker } = await twoAdmins();
    for (const [window, rate] of [[W25.Q1, "5"], [W25.Q2, "30"], [W25.Q3, "22"]] as const) {
      await publishAndAccrue(maker, checker, pkg.id, window, rate);
      await expectLedgerConsistent();
    }
    expect(await bal("investor", first.investorProfile.id, "payout_advance")).toBe(
      (await prisma.distribution.findMany({ where: { investment: { investorId: first.investorProfile.id }, profitPeriod: { periodEnd: new Date("2025-09-30") } } })).reduce((t, d) => t.plus(d.advanceAfter), new Prisma.Decimal(0)).toFixed(2),
    );
  });

  it("the check catches a ledger balance that has drifted", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    await prisma.$executeRaw`UPDATE ledger_accounts SET balance = balance + 1 WHERE owner_id = ${a.investorProfile.id}::uuid AND account_type = 'payout_advance'`;
    const check = await checkReturnBalances();
    expect(check.consistent).toBe(false);
    expect(check.mismatches).toEqual([{ investorId: a.investorProfile.id, buffer: { perInvestment: "0.00", ledger: "0.00" }, advance: { perInvestment: "2589.03", ledger: "2590.03" } }]);
  });
});

describe("the dashboard's identity holds through accrual", () => {
  it("pool + advance = locked + accrued + payable + buffer + company share + funding, after activation and after every period", async () => {
    const active = await createActiveInvestment({ principal: "100000.00" });
    await prisma.investment.update({ where: { id: active.investment.id }, data: { startDate: new Date("2025-06-01"), maturityDate: new Date("2028-06-01") } });
    const aum0 = await computeAum();
    expect(aum0).toMatchObject({ reconciled: true, difference: "0.00" });

    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, active.investment.packageId, Q1, "5"); // an advance
    const aum1 = await computeAum();
    expect(aum1.reconciled).toBe(true);
    expect(aum1.identity.left.payoutAdvance).toBe("2589.03");
    expect(aum1.identity.right.bricketxFunding).toBe("2589.03");
    expect(aum1.identity.right.profitAccrued).toBe("3452.05");
    expect(aum1.identity.right.bricketxShare).toBe("369.86");
    expect(aum1.capitalLocked.amount).toBe("100000.00");
    expect(aum1.capitalDeployed.amount).toBe("103821.91"); // 100000 + (1232.88 + 2589.03)

    await publishAndAccrue(maker, checker, active.investment.packageId, Q2, "30"); // repays part
    const aum2 = await computeAum();
    expect(aum2).toMatchObject({ reconciled: true, difference: "0.00" });
    expect(aum2.identity.left.payoutAdvance).toBe("1591.77");
    // left = right to the cent, term by term
    const L = Number(aum2.identity.left.capitalDeployed) + Number(aum2.identity.left.payoutAdvance);
    const R = Object.values(aum2.identity.right).reduce((t, v) => t + Number(v), 0);
    expect(L.toFixed(2)).toBe(R.toFixed(2));
  });

  it("the flag is meaningful: a posting that breaks the identity makes it false, with the difference shown", async () => {
    const active = await createActiveInvestment({ principal: "100000.00" });
    expect((await computeAum()).reconciled).toBe(true);
    expect(active.investment.id).toBeTruthy();
    await prisma.$executeRaw`UPDATE ledger_accounts SET balance = balance + 5 WHERE account_type = 'category_allocation'`;
    const aum = await computeAum();
    expect(aum.reconciled).toBe(false);
    expect(aum.difference).toBe("5.00");
  });
});

describe("a distribution is permanent", () => {
  it("its figures cannot be changed or deleted, even directly; only its status and reversal can", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "20");
    const d = await prisma.distribution.findFirstOrThrow({ where: { investmentId: a.investment.id } });
    await expect(prisma.$executeRaw`UPDATE distributions SET credited_amount = credited_amount + 1 WHERE id = ${d.id}::uuid`).rejects.toThrow(/figures cannot be changed/);
    await expect(prisma.$executeRaw`UPDATE distributions SET ledger_transaction_id = NULL WHERE id = ${d.id}::uuid`).rejects.toThrow(/figures cannot be changed/);
    await expect(prisma.$executeRaw`DELETE FROM distributions WHERE id = ${d.id}::uuid`).rejects.toThrow(/cannot be deleted/);
    await prisma.distribution.update({ where: { id: d.id }, data: { status: "paid" } }); // status may change
    expect((await prisma.distribution.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("paid");
  });

  it("the database's own arithmetic checks refuse a row that does not add up", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    const d = await prisma.distribution.findFirstOrThrow({ where: { investmentId: a.investment.id } });
    const { id: _id, ...copy } = d;
    // a second period to attach clones to
    const q2 = await prisma.profitPeriod.create({ data: { packageId: pkg.id, periodStart: new Date("2026-04-01"), periodEnd: new Date("2026-04-30"), rateAnnual: "1", investorSharePct: "70", packageDefaultSharePct: "70", createdBy: maker.user.id, createdAt: new Date(), updatedAt: new Date() } });
    const make = (over: Record<string, unknown>) => prisma.distribution.create({ data: { ...copy, profitPeriodId: q2.id, investmentId: a.investment.id, ...over } });
    await expect(make({ bufferAfter: "5.00" })).rejects.toThrow(/distributions_buffer_chk/);
    await expect(make({ advanceAfter: "1.00" })).rejects.toThrow(/distributions_advance_chk/);
    await expect(make({ bricketxShare: "1.00" })).rejects.toThrow(/distributions_split_chk/);
    await expect(make({ floorTopupAmount: "1.00" })).rejects.toThrow(/distributions_shortfall_chk/);
    await expect(make({ creditedAmount: "-1.00" })).rejects.toThrow(/distributions_credit_chk/);
    await expect(make({ profitPeriodId: d.profitPeriodId })).rejects.toThrow(/Unique constraint|distributions_profit_period_id_investment_id_key/);
  });
});

describe("who the journal shows behind a profit accrual", () => {
  it("the accrual the job posts names the people who raised and approved the period's publication", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    const [d] = await distributionsOf(a.investment.id);
    const tx = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: d.ledgerTransactionId! } });
    expect(tx.type).toBe("profit_accrual");
    expect([tx.maker, tx.checker]).toEqual([maker.user.id, checker.user.id]);
  });

  it("a period the super admin published alone names the super admin as both", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const sup = await createAdminWith(["super_admin"]);
    const created = await periodApi.create(sup, periodBody(pkg.id, Q1, "5"));
    expect((await periodApi.raise(sup, created.body.period.id)).body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(await accruePeriod(created.body.period.id)).toBe("accrued");
    const [d] = await distributionsOf(a.investment.id);
    const tx = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: d.ledgerTransactionId! } });
    expect([tx.maker, tx.checker]).toEqual([sup.user.id, sup.user.id]);
  });
});
