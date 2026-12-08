import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { authHeaderFor } from "../helpers/auth";
import { forbiddenKeysIn } from "../helpers/returnsVisibility";
import { approvedWithdrawal, maturedInvestment, payFinalPayout, settle } from "../factories/maturity";

// The investor dashboard's additions (/portfolio totals, /portfolio/transactions, /dashboard/stats, /tickets/summary) after a real maturity:
// none of them carries a key or a figure of the returns engine - a period's result, the split, the company's share, the floor or cap, the buffer,
// the advance, what was deducted or written off at settlement. What the investor is already shown (the principal, the amount due, a payout
// paid) is the only money in them.

const URLS = ["/portfolio", "/portfolio/transactions", "/dashboard/stats", "/tickets/summary"];

async function scan(scenario: "buffer" | "advance", settlementBody: Record<string, unknown>) {
  const m = await maturedInvestment({ scenario, weights: ["0.6000", "0.4000"] });
  const settled = await settle(m.maker, m.checker, m.investment.id, settlementBody);
  const payout = await payFinalPayout(m);
  await approvedWithdrawal({ ...m, settlement: settled }); // on its way: withdrawable and a withdrawal both appear
  const now = new Date();
  await prisma.supportTicket.create({ data: { investorId: m.investorProfile.id, issueType: "payout", subject: "When is my payout?", status: "open", lastMessageAt: now, lastSenderKind: "investor", createdAt: now, updatedAt: now } });

  const headers = authHeaderFor(m.user.id, { roles: ["investor"] });
  const bodies: Record<string, string> = {};
  for (const url of URLS) {
    const res = await request(app).get(url).set(headers);
    expect(res.status, url).toBe(200);
    bodies[url] = JSON.stringify(res.body);
  }
  // the investor's own money is really in what was scanned
  expect(JSON.parse(bodies["/portfolio"]).totals.withdrawalOnItsWay).toBe(settled.amountDue.toFixed(2));
  expect(bodies["/portfolio/transactions"]).toContain(payout.netAmount.toFixed(2));
  expect(JSON.parse(bodies["/tickets/summary"]).open).toBe(1);

  // Every figure the engine and the settlement produced, except those the investor is shown anyway.
  const shown = [payout.netAmount, m.investment.principal, settled.amountDue].map((v) => v.toFixed(2));
  const figures = new Set<string>();
  const add = (v: Prisma.Decimal) => {
    if (!v.isZero() && !shown.includes(v.toFixed(2))) figures.add(v.toFixed(2));
  };
  for (const d of await prisma.distribution.findMany({ where: { investmentId: m.investment.id } })) {
    for (const v of [d.grossAmount, d.actualInvestorShare, d.bricketxShare, d.floorAmount, d.capAmount, d.creditedAmount, d.floorTopupAmount, d.advanceAdded, d.advanceRepaid, d.advanceAfter, d.bufferAfter, d.bufferBefore, d.advanceBefore]) add(v);
  }
  for (const v of [settled.bufferReleased, settled.advanceOutstanding, settled.advanceDeducted, settled.advanceWrittenOff, settled.exitDeductionsTotal]) add(v);
  expect(figures.size).toBeGreaterThan(8);

  for (const [url, text] of Object.entries(bodies)) {
    expect(forbiddenKeysIn(text), `${url} keys`).toEqual([]);
    for (const f of figures) expect(text.includes(`"${f}"`), `${url} carries ${f}`).toBe(false);
  }
  return settled;
}

describe("the investor dashboard's additions after a maturity", () => {
  it("with a buffer kept by Investment Portal: no buffer, no share, no period's result", async () => {
    const settled = await scan("buffer", {});
    expect(settled.bufferReleased.gt(0)).toBe(true);
  });

  it("with an advance, part of it deducted from the principal: neither the advance, the deduction nor the part written off", async () => {
    const settled = await scan("advance", { advanceDeduction: "123.45", reason: "Agreed with the investor at the maturity meeting" });
    expect(settled.advanceDeducted.toFixed(2)).toBe("123.45");
    expect(settled.advanceWrittenOff.gt(0)).toBe(true);
  });
});
