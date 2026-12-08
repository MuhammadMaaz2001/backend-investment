import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { authHeaderFor } from "../helpers/auth";
import { approvedWithdrawal, payFinalPayout, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";

// What an investor was paid does not disappear when an investment closes: the investment's own "paid so far", the portfolio total, and the dashboard's total and
// its payouts-by-month chart all count the same payouts.

const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);

async function closedInvestment() {
  const m = await settledInvestment({ scenario: "none" });
  const finalPayout = await payFinalPayout(m);
  const { withdrawal } = await approvedWithdrawal(m);
  await sendQueued();
  await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
  expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).status).toBe("withdrawn");
  return { m, finalPayout };
}

describe("a closed (withdrawn) investment still shows what it paid", () => {
  it("has a paid total, and the portfolio total and the dashboard's agree with the payouts and with the chart", async () => {
    const { m, finalPayout } = await closedInvestment();
    const auth = authHeaderFor(m.user.id);

    const portfolio = (await request(app).get("/portfolio").set(auth)).body;
    const row = portfolio.investments.find((i: { id: string }) => i.id === m.investment.id);
    const net = finalPayout.netAmount.toFixed(2);
    expect(row).toMatchObject({ status: "withdrawn", paid: { total: net, count: 1, lastPaidDate: new Date().toISOString().slice(0, 10) }, nextPayout: null });
    expect(portfolio.totals.paidToDate).toBe(net);
    expect(portfolio.totals.counts).toMatchObject({ active: 0, matured: 0 });

    const stats = (await request(app).get("/dashboard/stats").set(auth)).body;
    expect(stats.paidToDate).toBe(net);
    const chart = (stats.paidByMonth as { amount: string }[]).reduce((t, m) => t.plus(m.amount), money("0"));
    expect(chart.toFixed(2)).toBe(net);
    // Nothing in the database is paid that these leave out.
    const paidInDb = (await prisma.payout.aggregate({ where: { status: "paid", investment: { investorId: m.investorProfile.id } }, _sum: { netAmount: true } }))._sum.netAmount!;
    expect(paidInDb.toFixed(2)).toBe(stats.paidToDate);
    expect(stats.projectedAtMaturity.investments).toEqual([]);
  });

  it("a closed investment that never paid shows zero rather than nothing, and a draft or pending one still shows null", async () => {
    const m = await settledInvestment({ scenario: "none" });
    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "withdrawn" } });
    const row = (await request(app).get("/portfolio").set(authHeaderFor(m.user.id))).body.investments.find((i: { id: string }) => i.id === m.investment.id);
    expect(row.paid).toEqual({ total: "0.00", count: 0, lastPaidDate: null });
    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "pending_funding" } });
    const pending = (await request(app).get("/portfolio").set(authHeaderFor(m.user.id))).body.investments.find((i: { id: string }) => i.id === m.investment.id);
    expect(pending.paid).toBeNull();
  });
});
