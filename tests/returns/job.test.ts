import { describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { accrualJobId, createProfitAccrualWorker, enqueueAccrual, getProfitAccrualQueue, runAccrualSweep } from "../../src/jobs/profitAccrual";
import { runStuckPeriodCheck } from "../../src/returns/stuckPeriods";
import { findPeriodsAwaitingAccrual } from "../../src/returns/accrual";
import { isCreditNormal, signedDelta } from "../../src/ledger/accounts";
import { createAdminWith } from "../factories/refunds";
import { Q1, createActiveFor, createReturnsPackage, publishPeriod, twoAdmins } from "../factories/returns";

// The accrual job: queued when a publication's approval commits, retried by BullMQ, swept every few minutes, and
// reported once if a published period stays unfinished.

describe("the accrual job", () => {
  it("a repeat enqueue for one period is a no-op", async () => {
    const id = "6f1f2f8e-0000-4000-8000-0000000000aa";
    await enqueueAccrual(id);
    await enqueueAccrual(id);
    const jobs = await getProfitAccrualQueue().getJobs(["waiting", "delayed", "active"]);
    expect(jobs.filter((j) => j.id === accrualJobId(id))).toHaveLength(1);
  });

  it("a worker applies a published period end to end, from the job the approval queued", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "Bola Adeyemi" });
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishPeriod(maker, checker, pkg.id, Q1, "20");
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).toBeNull();
    const worker = createProfitAccrualWorker();
    try {
      await vi.waitFor(async () => expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).not.toBeNull(), { timeout: 15000, interval: 200 });
    } finally {
      await worker.close();
    }
    expect(await prisma.distribution.count({ where: { profitPeriodId: periodId } })).toBe(2);
    expect(await prisma.distribution.count({ where: { investmentId: a.investment.id } })).toBe(1);
  });

  it("the sweep hands a published period whose job was lost back to the queue, and ignores finished and unpublished ones", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const { periodId } = await publishPeriod(maker, checker, pkg.id, Q1, "20");
    await getProfitAccrualQueue().remove(accrualJobId(periodId)); // the enqueue was lost (say Redis was down at the moment of approval)
    expect(await getProfitAccrualQueue().getJob(accrualJobId(periodId))).toBeUndefined();
    expect(await runAccrualSweep()).toBe(1);
    expect(await getProfitAccrualQueue().getJob(accrualJobId(periodId))).toBeDefined();
    await prisma.profitPeriod.update({ where: { id: periodId }, data: { accrualCompletedAt: new Date() } });
    expect(await runAccrualSweep()).toBe(0);
  });

  it("a published period still unfinished after 15 minutes is reported to every payments admin ONCE", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const { periodId } = await publishPeriod(maker, checker, pkg.id, Q1, "20");

    expect(await runStuckPeriodCheck()).toEqual({ found: 0, newlyAlerted: 0 }); // just published: within the grace period
    await prisma.profitPeriod.update({ where: { id: periodId }, data: { publishedAt: new Date(Date.now() - 20 * 60_000) } });
    expect((await findPeriodsAwaitingAccrual(15 * 60_000)).map((p) => p.id)).toEqual([periodId]);
    expect(await runStuckPeriodCheck()).toEqual({ found: 1, newlyAlerted: 1 });
    const alerted = await prisma.notification.findMany({ where: { channel: "email", type: "payments.stuck_profit_period" } });
    expect(alerted.map((n) => n.userId)).toEqual(expect.arrayContaining([maker.user.id, checker.user.id, finance.user.id]));
    expect(alerted.map((n) => n.userId)).not.toContain(compliance.user.id);
    expect(await runStuckPeriodCheck()).toEqual({ found: 1, newlyAlerted: 0 }); // found again, not alerted again
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.stuck_profit_period" } })).toBe(alerted.length);
  });
});

describe("the three new account types", () => {
  it("profit_buffer and bricketx_funding are credit-normal, payout_advance is debit-normal", () => {
    expect(isCreditNormal("profit_buffer")).toBe(true);
    expect(isCreditNormal("bricketx_funding")).toBe(true);
    expect(isCreditNormal("payout_advance")).toBe(false);
    const amount = new Prisma.Decimal("10.00");
    expect(signedDelta("profit_buffer", "credit", amount).toFixed(2)).toBe("10.00");
    expect(signedDelta("bricketx_funding", "debit", amount).toFixed(2)).toBe("-10.00");
    expect(signedDelta("payout_advance", "debit", amount).toFixed(2)).toBe("10.00");
    expect(signedDelta("payout_advance", "credit", amount).toFixed(2)).toBe("-10.00");
  });
});
