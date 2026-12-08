import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { checkReturnBalances } from "../../src/returns/reads";
import { approveRequest, createAdminWith, rejectRequest } from "../factories/refunds";
import { Q1, Q2, Q3, createActiveFor, createReturnsPackage, distributionsOf, periodApi, periodBody, publishAndAccrue, publishPeriod, twoAdmins } from "../factories/returns";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";

// Reversing a published period no payout has used: approved like a publication, last in first out, every entry
// mirrored exactly so the balances are as they were.

async function twoPeriods() {
  const { pkg } = await createReturnsPackage();
  const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
  const admins = await twoAdmins();
  const q1 = await publishAndAccrue(admins.maker, admins.checker, pkg.id, Q1, "5");
  const q2 = await publishAndAccrue(admins.maker, admins.checker, pkg.id, Q2, "30");
  return { pkg, a, q1, q2, ...admins };
}
const raiseAndApprove = async (maker: Parameters<typeof periodApi.reverse>[0], checker: Parameters<typeof approveRequest>[0], periodId: string, reason?: string) => {
  const raised = await periodApi.reverse(maker, periodId, reason);
  if (raised.status !== 201) throw new Error(`raise failed ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(checker, raised.body.approvalRequest.id);
  if (approved.status !== 200) throw new Error(`approve failed ${approved.status} ${JSON.stringify(approved.body)}`);
  return raised;
};
const bal = async (ownerType: "investor" | "platform", ownerId: string, accountType: Parameters<typeof getAccountBalance>[0]["accountType"]) =>
  (await getAccountBalance({ ownerType, ownerId, accountType })).balance.toFixed(2);

describe("what can be reversed", () => {
  it("only the LAST published period: an earlier one is refused while a later one is live", async () => {
    const { q1, maker } = await twoPeriods();
    const res = await periodApi.reverse(maker, q1.periodId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PERIOD_NOT_REVERSIBLE");
    expect(res.body.error.message).toMatch(/A later period of this package \(1 April 2026 to 30 June 2026\) is already published\. Reverse or withdraw that one first/);
  });

  it("not a draft, not a period still being applied, and not one a payout has used", async () => {
    const { pkg, maker, checker, q2 } = await twoPeriods();
    const draft = await periodApi.create(maker, periodBody(pkg.id, Q3, "5"));
    expect((await periodApi.reverse(maker, draft.body.period.id)).body.error.message).toBe("Only a published period can be reversed.");

    const { pkg: p2 } = await createReturnsPackage();
    await createActiveFor(p2.id, { start: "2025-06-01" });
    const unapplied = await publishPeriod(maker, checker, p2.id, Q1, "5"); // published, accrual not run
    expect((await periodApi.reverse(maker, unapplied.periodId)).body.error.message).toMatch(/still being applied/);

    const dist = await prisma.distribution.findFirstOrThrow({ where: { profitPeriodId: q2.periodId } });
    const now = new Date();
    const line = await prisma.payout.create({
      data: { investmentId: dist.investmentId, cadenceEnd: new Date("2026-03-31"), coveredFrom: new Date("2026-01-01"), coveredThrough: new Date("2026-03-31"), grossAmount: "1.00", netAmount: "1.00", createdAt: now, updatedAt: now },
    });
    await prisma.distribution.update({ where: { id: dist.id }, data: { payoutId: line.id } });
    const used = await periodApi.reverse(maker, q2.periodId);
    expect(used.status).toBe(409);
    expect(used.body.error.message).toMatch(/A payout has already used this period.*later period/);
  });

  it("needs a reason, and a second request while one is waiting is refused", async () => {
    const { q2, maker } = await twoPeriods();
    expect((await periodApi.reverse(maker, q2.periodId, "no")).status).toBe(422);
    expect((await periodApi.reverse(maker, q2.periodId, "Entered with the wrong rate")).status).toBe(201);
    const again = await periodApi.reverse(maker, q2.periodId, "Entered with the wrong rate");
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already waiting for approval/);
  });
});

describe("reversing", () => {
  it("another admin approves: every entry is mirrored, the balances are as before, the period is reversed and audited", async () => {
    const { pkg, a, q1, q2, maker, checker } = await twoPeriods();
    const investorId = a.investorProfile.id;
    const accruedBefore = await bal("investor", investorId, "profit_accrued");
    expect(accruedBefore).toBe("7690.41"); // 3452.05 + 4238.36
    const [d1] = await distributionsOf(a.investment.id);

    const raised = await raiseAndApprove(maker, checker, q2.periodId, "Rate was for the wrong package");
    expect(raised.body.period).toMatchObject({ status: "published" }); // the raise changes nothing

    const period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2.periodId } });
    expect(period).toMatchObject({ status: "reversed", reversedBy: checker.user.id });
    expect(period.reversedAt).not.toBeNull();
    const dists = await distributionsOf(a.investment.id);
    expect(dists.map((d) => d.status)).toEqual(["accrued", "reversed"]);
    expect(dists[1].reversalLedgerTransactionId).not.toBeNull();
    expect(dists[1].reversedAt).not.toBeNull();

    // the investor's, the company's and the pool's balances are exactly where Q1 left them
    expect(await bal("investor", investorId, "profit_accrued")).toBe("3452.05");
    expect(await bal("investor", investorId, "payout_advance")).toBe(d1.advanceAfter.toFixed(2));
    expect(await bal("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_funding")).toBe(d1.advanceAfter.toFixed(2));
    expect(await bal("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_share")).toBe("369.86");
    // the per-investment running balance, read from the latest live distribution, is Q1's again
    const returns = await request(app).get(`/admin/investments/${a.investment.id}/returns`).set(maker.headers);
    expect(returns.body.balances).toEqual({ buffer: "0.00", advance: "2589.03" });
    expect(returns.body.distributions.map((d: { status: string }) => d.status)).toEqual(["reversed", "accrued"]);

    // the mirror is exact: same accounts and amounts, opposite sides, under its own key
    const original = await prisma.ledgerPosting.findMany({ where: { transactionId: dists[1].ledgerTransactionId! }, include: { account: true } });
    const mirror = await prisma.ledgerPosting.findMany({ where: { transactionId: dists[1].reversalLedgerTransactionId! }, include: { account: true } });
    const key = (p: (typeof original)[number], flip: boolean) => `${p.account.id}:${(p.direction === "debit") !== flip ? "debit" : "credit"}:${p.amount.toFixed(2)}`;
    expect(mirror.map((p) => key(p, false)).sort()).toEqual(original.map((p) => key(p, true)).sort());
    const reversalTx = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: dists[1].reversalLedgerTransactionId! } });
    expect(reversalTx.idempotencyKey).toBe(`profit_accrual_reversal:${dists[1].id}`);
    // The reversal is an approval: the ledger names who asked for it and who approved it. The accrual it undoes carries the people who approved its publication.
    expect([reversalTx.maker, reversalTx.checker]).toEqual([maker.user.id, checker.user.id]);
    const accrualTx = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: dists[1].ledgerTransactionId! } });
    expect([accrualTx.maker, accrualTx.checker]).toEqual([maker.user.id, checker.user.id]);

    // consistency everywhere: stored balances, per-investment vs ledger, the dashboard identity
    for (const account of await prisma.ledgerAccount.findMany()) expect((await recomputeAccountBalanceFromPostings(account.id)).toFixed(2)).toBe(account.balance.toFixed(2));
    expect(await checkReturnBalances()).toMatchObject({ consistent: true });
    expect((await computeAum()).difference).toBe("0.00");
    expect(await prisma.auditLog.count({ where: { action: "profit_period_reversal_raised", entityId: q2.periodId } })).toBe(1);
    const reversedAudit = JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "profit_period_reversed", entityId: q2.periodId } })).details as string);
    expect(reversedAudit).toMatchObject({ distributions: 1, periodStart: "2026-04-01" });
  });

  it("last in, first out all the way: reversing both leaves every account at zero", async () => {
    const { a, q1, q2, maker, checker } = await twoPeriods();
    await raiseAndApprove(maker, checker, q2.periodId);
    await raiseAndApprove(maker, checker, q1.periodId);
    for (const account of await prisma.ledgerAccount.findMany({ where: { accountType: { in: ["profit_accrued", "profit_buffer", "payout_advance", "bricketx_share", "bricketx_funding", "category_allocation"] } } })) {
      expect(account.balance.toFixed(2), account.accountType).toBe("0.00");
    }
    expect((await prisma.distribution.findMany()).every((d) => d.status === "reversed")).toBe(true);
    expect(await checkReturnBalances()).toMatchObject({ consistent: true, mismatches: [] });
  });

  it("a reversed window can be entered again and gives the same figures, rebuilt from the period before it", async () => {
    const { pkg, a, q2, maker, checker } = await twoPeriods();
    const [, first] = await distributionsOf(a.investment.id);
    await raiseAndApprove(maker, checker, q2.periodId);
    await publishAndAccrue(maker, checker, pkg.id, Q2, "30"); // the same window: the reversed one no longer blocks it
    const live = (await distributionsOf(a.investment.id)).filter((d) => d.status === "accrued");
    expect(live).toHaveLength(2);
    expect([live[1].creditedAmount.toFixed(2), live[1].advanceAfter.toFixed(2)]).toEqual([first.creditedAmount.toFixed(2), first.advanceAfter.toFixed(2)]);
    expect(await checkReturnBalances()).toMatchObject({ consistent: true });
  });

  it("a rejected reversal changes nothing", async () => {
    const { q2, a, maker, checker } = await twoPeriods();
    const raised = await periodApi.reverse(maker, q2.periodId);
    expect((await rejectRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2.periodId } })).status).toBe("published");
    expect((await distributionsOf(a.investment.id)).every((d) => d.status === "accrued")).toBe(true);
    // and it can be raised again
    expect((await periodApi.reverse(maker, q2.periodId)).status).toBe(201);
  });
});

describe("who decides", () => {
  it("maker != checker; a finance admin never approves; the super admin's own request is executed at once", async () => {
    const { q2, maker } = await twoPeriods();
    const raised = await periodApi.reverse(maker, q2.periodId);
    expect((await approveRequest(maker, raised.body.approvalRequest.id)).status).toBe(403);
    expect((await approveRequest(await createAdminWith(["finance_admin"]), raised.body.approvalRequest.id)).status).toBe(403);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2.periodId } })).status).toBe("published");

    const sup = await createAdminWith(["super_admin"]);
    const { q2: q2b } = await twoPeriods();
    const direct = await periodApi.reverse(sup, q2b.periodId);
    expect(direct.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2b.periodId } })).status).toBe("reversed");
  });

  it("compliance admins and investors cannot raise one", async () => {
    const { q2 } = await twoPeriods();
    for (const roles of [["compliance_admin"], ["investor"]]) {
      const { user } = await createUser();
      const res = await request(app).post(`/admin/profit-periods/${q2.periodId}/reverse`).set(authHeaderFor(user.id, { roles })).send({ reason: "nothing to see here" });
      expect(res.status).toBe(403);
    }
  });

  it("the maker withdraws a waiting reversal, which frees the period for a fresh request", async () => {
    const { q2, maker } = await twoPeriods();
    const raised = await periodApi.reverse(maker, q2.periodId);
    const res = await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(maker.headers).send({ reason: "Raised by mistake" });
    expect(res.status).toBe(200);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2.periodId } })).reversalApprovalRequestId).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "profit_period_reversal_withdrawn", entityId: q2.periodId } })).toBe(1);
    expect((await periodApi.reverse(maker, q2.periodId)).status).toBe(201);
  });

  it("a later period published after the request was raised stops it being carried out (re-checked at approval)", async () => {
    const { pkg, q2, maker, checker } = await twoPeriods();
    const raised = await periodApi.reverse(maker, q2.periodId);
    await prisma.profitPeriod.create({ data: { packageId: pkg.id, periodStart: new Date("2026-07-01"), periodEnd: new Date("2026-09-30"), rateAnnual: "5", investorSharePct: "70", packageDefaultSharePct: "70", status: "published", publishedAt: new Date(), createdBy: maker.user.id, createdAt: new Date(), updatedAt: new Date() } });
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/later period of this package/);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q2.periodId } })).status).toBe("published");
    expect(await prisma.distribution.count({ where: { status: "reversed" } })).toBe(0);
  });
});
