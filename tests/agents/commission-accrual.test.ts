import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { getAccountBalance } from "../../src/ledger/accounts";
import { assessAndAccrueInTx, runningTotalUnderAgent } from "../../src/commissions/assess";
import { updateCommissionSettings } from "../../src/commissions/settings";
import { computeAum } from "../../src/dashboard/aum";
import { expectLedgerConsistent } from "../helpers/ledger";
import { sentEmails } from "../helpers/mailer";
import { createAdminWith } from "../factories/refunds";
import { createAgent, agentInvestorScenario, assessmentOf, commissionOf, earlyExit, seedTiers } from "../factories/agents";
import { createRealActivatedInvestment } from "../factories/portfolio";

// Commission assessment and accrual at activation: the investor's running total under the agent, the tier it reaches, the rate on THIS
// investment only, the floor, a lapsed agent, the early-exit rule on the running total, and the ledger entry that records it.

const D = (v: string | Prisma.Decimal | null | undefined) => new Prisma.Decimal(v ?? 0);
const payable = async (agentId: string) => (await getAccountBalance({ ownerType: "agent", ownerId: agentId, accountType: "commission_payable" })).balance.toFixed(2);
const share = async () => (await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share" })).balance.toFixed(2);

beforeEach(async () => {
  await seedTiers();
});

describe("the tiers", () => {
  it("db:seed's five tiers are 2.5, 3, 4, 5 and 6 percent from 250k, 500k, 1m, 3m and above 3m, and seeding twice adds nothing", async () => {
    const tiers = await prisma.commissionTier.findMany({ where: { active: true }, orderBy: { minAmount: "asc" } });
    expect(tiers.map((t) => [t.minAmount.toFixed(2), t.rate.toFixed(2)])).toEqual([
      ["250000.00", "2.50"],
      ["500000.00", "3.00"],
      ["1000000.00", "4.00"],
      ["3000000.00", "5.00"],
      ["3000000.01", "6.00"],
    ]);
    expect(await seedTiers()).toBe(0);
    expect(await prisma.commissionTier.count()).toBe(5);
  });
});

describe("accrual at activation: the worked examples", () => {
  it("$250,000 earns 2.5% of 250,000; a second $250,000 (total 500,000) earns 3.0% of that investment only; a third $500,000 (total 1,000,000) earns 4.0% of 500,000; nothing is re-rated", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);

    const first = await s.activate("250000.00");
    const c1 = await commissionOf(first.id);
    expect(c1).toMatchObject({ status: "accrued", agentId: agent.agent.id });
    expect(c1!.rate.toFixed(2)).toBe("2.50");
    expect(c1!.amount.toFixed(2)).toBe("6250.00");
    expect(c1!.baseAmount.toFixed(2)).toBe("250000.00");
    expect(c1!.tierMinAmount.toFixed(2)).toBe("250000.00");

    const second = await s.activate("250000.00");
    const c2 = await commissionOf(second.id);
    expect(c2!.rate.toFixed(2)).toBe("3.00");
    expect(c2!.amount.toFixed(2)).toBe("7500.00");
    expect((await assessmentOf(second.id))!.runningTotalBefore.toFixed(2)).toBe("250000.00");
    expect((await assessmentOf(second.id))!.runningTotalAfter.toFixed(2)).toBe("500000.00");

    const third = await s.activate("500000.00");
    const c3 = await commissionOf(third.id);
    expect(c3!.rate.toFixed(2)).toBe("4.00");
    expect(c3!.amount.toFixed(2)).toBe("20000.00");

    // The first commission is exactly what it was: no catch-up.
    expect((await commissionOf(first.id))!.amount.toFixed(2)).toBe("6250.00");
    expect(await payable(agent.agent.id)).toBe("33750.00");
    // It comes out of the company's share, which goes below zero before any profit exists.
    expect(await share()).toBe("-33750.00");
    const aum = await computeAum();
    expect(aum.reconciled).toBe(true);
    expect(aum.identity.right.commissionPayable).toBe("33750.00");
    await expectLedgerConsistent();
  });

  it("an investor whose single investment is $750,000 is in the 3.0% tier: 22,500 (highest tier reached)", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("750000.00");
    const c = await commissionOf(inv.id);
    expect(c!.rate.toFixed(2)).toBe("3.00");
    expect(c!.amount.toFixed(2)).toBe("22500.00");
  });

  it("exactly $3,000,000 is the 5.0% tier and one cent more the 6.0% tier", async () => {
    const agent = await createAgent();
    const a = await agentInvestorScenario(agent);
    const exact = await a.activate("3000000.00");
    expect((await commissionOf(exact.id))!.rate.toFixed(2)).toBe("5.00");
    const agentB = await createAgent();
    const b = await agentInvestorScenario(agentB);
    const above = await b.activate("3000000.01");
    expect((await commissionOf(above.id))!.rate.toFixed(2)).toBe("6.00");
  });

  it("records the commission's dates from the settings in force: payable from activation by default, clawback twelve months on", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    const c = (await commissionOf(inv.id))!;
    const start = inv.startDate!;
    expect(c.payableFrom.toISOString().slice(0, 10)).toBe(start.toISOString().slice(0, 10));
    const expected = new Date(Date.UTC(start.getUTCFullYear() + 1, start.getUTCMonth(), start.getUTCDate()));
    expect(c.clawbackUntil.toISOString().slice(0, 10)).toBe(expected.toISOString().slice(0, 10));
    const events = await prisma.commissionEvent.findMany({ where: { commissionId: c.id } });
    expect(events.map((e) => e.type)).toEqual(["accrued"]);
    // The agent is told in the app, with no amount.
    const bell = await prisma.notification.findMany({ where: { userId: agent.user.id, type: "agent.commission_recorded" } });
    expect(bell).toHaveLength(1);
    expect(bell[0].channel).toBe("in_app");
  });
});

describe("the floor", () => {
  it("no commission below $250,000 of running total; the investment that reaches it earns on itself only (no catch-up for the earlier one)", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const small = await s.activate("100000.00");
    expect(await commissionOf(small.id)).toBeNull();
    const a1 = await assessmentOf(small.id);
    expect(a1).toMatchObject({ outcome: "below_floor", countsTowardTotal: true });
    expect(a1!.runningTotalAfter.toFixed(2)).toBe("100000.00");

    const reaching = await s.activate("150000.00");
    const c = await commissionOf(reaching.id);
    expect(c!.rate.toFixed(2)).toBe("2.50");
    expect(c!.amount.toFixed(2)).toBe("3750.00");
    expect(await payable(agent.agent.id)).toBe("3750.00");
  });

  it("the floor is a setting: lowering it applies to the next assessment, and leaves the earlier one explained as it was", async () => {
    const agent = await createAgent();
    const admin = await createAdminWith(["admin"]);
    const s = await agentInvestorScenario(agent);
    const before = await s.activate("100000.00");
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { floorAmount: "50000.00" });
    const after = await s.activate("100000.00");
    // The tiers start at 250,000, so with a lower floor but no tier at or below the total there is still nothing: the reason says so.
    expect((await assessmentOf(after.id))!.outcome).toBe("below_floor");
    expect(((await assessmentOf(before.id))!.rules as { floorAmount: string }).floorAmount).toBe("250000.00");
    expect(((await assessmentOf(after.id))!.rules as { floorAmount: string; reason: string }).floorAmount).toBe("50000.00");
  });
});

describe("a lapsed or deactivated agent", () => {
  it("a lapsed agent earns nothing on an activation, never caught up later, but the capital still counts toward the total", async () => {
    const agent = await createAgent({ lapsed: "admin_set" });
    const s = await agentInvestorScenario(agent);
    const during = await s.activate("250000.00");
    expect(await commissionOf(during.id)).toBeNull();
    expect(await assessmentOf(during.id)).toMatchObject({ outcome: "agent_lapsed", countsTowardTotal: true });

    await prisma.agentProfile.update({ where: { id: agent.agent.id }, data: { lapsedAt: null, lapseReason: null } });
    const after = await s.activate("250000.00");
    // The total with the first 250,000 is 500,000: the second earns at 3.0%, on itself only. The first stays unpaid.
    const c = await commissionOf(after.id);
    expect(c!.rate.toFixed(2)).toBe("3.00");
    expect(c!.amount.toFixed(2)).toBe("7500.00");
    expect(await commissionOf(during.id)).toBeNull();
    expect(await payable(agent.agent.id)).toBe("7500.00");
  });

  it("a deactivated agent's commission keeps accruing", async () => {
    const agent = await createAgent({ status: "inactive" });
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    expect((await commissionOf(inv.id))!.status).toBe("accrued");
  });

  it("an investment with no agent is not assessed at all", async () => {
    const { investment } = await createRealActivatedInvestment({ principal: "250000.00" });
    expect(await assessmentOf(investment.id)).toBeNull();
    expect(await prisma.commission.count()).toBe(0);
  });
});

describe("reinvestment", () => {
  it("is assessed as a reinvestment: no commission, and it does not count toward the total", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const first = await s.activate("250000.00");
    // A matured investment's principal put back in: an investment that carries the investment it came from.
    const other = await createRealActivatedInvestment({ principal: "250000.00" });
    const second = await prisma.investment.update({ where: { id: other.investment.id }, data: { investorId: s.investor.investorProfile.id, agentId: agent.agent.id, reinvestedFromInvestmentId: first.id } });
    await prisma.$transaction((tx) => assessAndAccrueInTx(tx, { investment: second, deployedPrincipal: D("250000.00"), startDate: new Date(), requestId: "00000000-0000-0000-0000-000000000009", notificationIds: [] }));
    expect(await commissionOf(second.id)).toBeNull();
    expect(await assessmentOf(second.id)).toMatchObject({ outcome: "reinvestment", countsTowardTotal: false });
    const { total } = await prisma.$transaction((tx) => runningTotalUnderAgent(tx, agent.agent.id, s.investor.investorProfile.id));
    expect(total.toFixed(2)).toBe("250000.00");
  });
});

describe("the running total when an investment early-exits", () => {
  it("one that exits INSIDE its clawback period is removed from the total for later assessments, so the next investment is rated on the smaller total", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const first = await s.activate("300000.00");
    expect((await commissionOf(first.id))!.rate.toFixed(2)).toBe("2.50");
    await earlyExit(first.id);

    const next = await s.activate("300000.00");
    const a = await assessmentOf(next.id);
    // Without the rule the total would be 600,000 (3.0%); with it the first 300,000 is gone, so it is 300,000 (2.5%).
    expect(a!.runningTotalBefore.toFixed(2)).toBe("0.00");
    expect(a!.runningTotalAfter.toFixed(2)).toBe("300000.00");
    expect((await commissionOf(next.id))!.rate.toFixed(2)).toBe("2.50");
    expect((await commissionOf(next.id))!.amount.toFixed(2)).toBe("7500.00");
  });

  it("it is removed whether or not it earned a commission: a sub-floor investment that exits inside the period no longer helps the next one reach the floor", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const small = await s.activate("100000.00");
    expect(await commissionOf(small.id)).toBeNull();
    await earlyExit(small.id);
    const next = await s.activate("150000.00");
    expect(await commissionOf(next.id)).toBeNull();
    expect((await assessmentOf(next.id))!.runningTotalAfter.toFixed(2)).toBe("150000.00");
  });

  it("one that exits AFTER the period stays in the total", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const first = await s.activate("300000.00");
    const c = (await commissionOf(first.id))!;
    const afterPeriod = new Date(c.clawbackUntil.getTime() + 24 * 60 * 60 * 1000);
    await earlyExit(first.id, afterPeriod);
    // Outside the period the commission itself stays too.
    expect((await commissionOf(first.id))!.status).toBe("accrued");

    const next = await s.activate("300000.00");
    expect((await assessmentOf(next.id))!.runningTotalAfter.toFixed(2)).toBe("600000.00");
    expect((await commissionOf(next.id))!.rate.toFixed(2)).toBe("3.00");
  });

  it("earlier commissions are never re-rated by a later exit", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const a = await s.activate("250000.00");
    const b = await s.activate("250000.00");
    expect((await commissionOf(b.id))!.rate.toFixed(2)).toBe("3.00");
    await earlyExit(a.id);
    // b keeps the 3.0% it was recorded at, though its total would now be 250,000.
    expect((await commissionOf(b.id))!.rate.toFixed(2)).toBe("3.00");
    expect((await commissionOf(b.id))!.amount.toFixed(2)).toBe("7500.00");
  });
});

describe("assessments are explained and permanent", () => {
  it("keeps one assessment per investment (a second is refused by the database) and refuses to change or delete it", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    const a = (await assessmentOf(inv.id))!;
    await expect(prisma.commissionAssessment.create({ data: { investmentId: inv.id, agentId: agent.agent.id, investorId: s.investor.investorProfile.id, outcome: "below_floor", baseAmount: D("1"), countsTowardTotal: true, runningTotalBefore: D("0"), runningTotalAfter: D("1"), floorAmount: D("1"), rules: {}, assessedAt: new Date() } })).rejects.toThrow();
    await expect(prisma.commissionAssessment.update({ where: { id: a.id }, data: { baseAmount: D("5") } })).rejects.toThrow(/append-only/);
    await expect(prisma.commissionAssessment.delete({ where: { id: a.id } })).rejects.toThrow(/append-only/);
    expect((a.rules as { reason: string | null }).reason).toBeNull();
  });

  it("what a commission was earned on cannot be edited", async () => {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    const c = (await commissionOf(inv.id))!;
    await expect(prisma.commission.update({ where: { id: c.id }, data: { amount: D("1.00") } })).rejects.toThrow(/cannot change/);
    await expect(prisma.commission.update({ where: { id: c.id }, data: { rate: D("9.00") } })).rejects.toThrow(/cannot change/);
  });
});

describe("a pool", () => {
  it("each member's capital earns for the agent who introduced it, once", async () => {
    const { buildPool, pendingPoolRequest, approveRequest } = await import("../factories/pools");
    const agentOne = await createAgent();
    const agentTwo = await createAgent();
    const built = await buildPool({ count: 2, principal: "250000.00", fund: true });
    const [m1, m2] = built.members.map((m) => m.investment);
    await prisma.investment.update({ where: { id: m1.id }, data: { agentId: agentOne.agent.id } });
    await prisma.investment.update({ where: { id: m2.id }, data: { agentId: agentTwo.agent.id } });
    const request = await pendingPoolRequest(built.pool.id);
    expect(request).not.toBeNull();
    const approver = await createAdminWith(["admin"]);
    expect((await approveRequest(approver, request!.id)).status).toBe(200);
    expect((await commissionOf(m1.id))!.agentId).toBe(agentOne.agent.id);
    expect((await commissionOf(m2.id))!.agentId).toBe(agentTwo.agent.id);
    expect(await prisma.commission.count()).toBe(2);
    expect(await payable(agentOne.agent.id)).toBe("6250.00");
    expect(await payable(agentTwo.agent.id)).toBe("6250.00");
    await expectLedgerConsistent();
  });
});

describe("a share that goes below zero tells finance once", () => {
  it("emails the payments admins the first time the company's share goes negative, not the second", async () => {
    await createAdminWith(["finance_admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const first = sentEmails.filter((e) => /share went below zero|share account below zero|below zero/i.test(`${e.subject} ${e.body}`)).length;
    await s.activate("250000.00");
    const second = sentEmails.filter((e) => /share went below zero|share account below zero|below zero/i.test(`${e.subject} ${e.body}`)).length;
    expect(second).toBe(first);
  });
});
