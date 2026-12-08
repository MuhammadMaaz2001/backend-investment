import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { agentInvestorScenario, batchApi, createAgent, earlyExit, maker, seedTiers } from "../factories/agents";

// The admin dashboard's two agent sections: the capital agents introduced that is working now, and the commission payable and due. Both are for the
// money roles only; both come from records that can be checked against each other and against the ledger.

const adminStats = (admin: TestAdmin) => request(app).get("/admin/dashboard/stats").set(admin.headers);

/**
 * An investment that has ended early the way the early-exit approval leaves it: the signed date kept, the exit date in its place, and no longer active.
 * (The factory moves the dates and runs the commission clawback; the approval also moves the status, written here directly because the test needs the
 * finished state and not the approval's other steps.)
 */
async function endEarly(investmentId: string) {
  await earlyExit(investmentId);
  await prisma.$executeRaw`UPDATE investments SET status = 'matured' WHERE id = ${investmentId}::uuid`;
}

/**
 * The dashboard's dueNow figure against the list it stands for (GET /admin/commissions?dueNow=true, every page): the same count, the same total and
 * the same agents. Called at every step of the scenario below, so the two are shown to agree in each state a commission can be in.
 */
async function expectDueNowAgrees(admin: TestAdmin) {
  const { dueNow } = (await adminStats(admin)).body.commissionPayable;
  const listed: { amount: string; agent: { id: string }; status: string }[] = [];
  for (let page = 1; ; page += 1) {
    const res = await request(app).get("/admin/commissions").query({ dueNow: "true", page, pageSize: 2 }).set(admin.headers);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(dueNow.commissions);
    listed.push(...res.body.commissions);
    if (res.body.commissions.length < 2) break;
  }
  expect(listed).toHaveLength(dueNow.commissions);
  expect(listed.every((c) => c.status === "accrued")).toBe(true);
  expect(listed.reduce((t, c) => t.plus(c.amount), new Prisma.Decimal(0)).toFixed(2)).toBe(dueNow.amount);
  expect(new Set(listed.map((c) => c.agent.id)).size).toBe(dueNow.agents);
  return dueNow;
}

beforeEach(async () => {
  await seedTiers();
});

describe("who sees the agent sections", () => {
  it("finance admin, admin and super admin do (empty at the start); a compliance admin gets null for both", async () => {
    for (const role of ["finance_admin", "admin", "super_admin"]) {
      const body = (await adminStats(await createAdminWith([role]))).body;
      expect(body.agentIntroducedCapital, role).toEqual({ currency: "USD", activePrincipal: "0.00", investments: 0, investors: 0, agents: 0, totalActivePrincipal: "0.00", shareOfActivePrincipal: null });
      expect(body.commissionPayable, role).toEqual({
        currency: "USD",
        payable: { amount: "0.00", commissions: 0 },
        dueNow: { amount: "0.00", commissions: 0, agents: 0 },
        inBatches: { amount: "0.00", commissions: 0 },
        owedBack: { amount: "0.00", debts: 0 },
      });
    }
    const compliance = (await adminStats(await createAdminWith(["compliance_admin"]))).body;
    expect(compliance.agentIntroducedCapital).toBeNull();
    expect(compliance.commissionPayable).toBeNull();
  });
});

describe("agent-introduced capital", () => {
  it("counts the principal of ACTIVE investments with an agent, against all active principal, and drops one that ended early", async () => {
    const agentA = await createAgent();
    const agentB = await createAgent();
    const a = await agentInvestorScenario(agentA);
    const b = await agentInvestorScenario(agentB);
    const first = await a.activate("250000.00");
    await a.activate("250000.00");
    await b.activate("250000.00");
    await a.activate("100000.00", { agentId: null }); // active, but nobody introduced it
    const finance = await createAdminWith(["finance_admin"]);

    expect((await adminStats(finance)).body.agentIntroducedCapital).toEqual({
      currency: "USD",
      activePrincipal: "750000.00",
      investments: 3,
      investors: 2,
      agents: 2,
      totalActivePrincipal: "850000.00",
      shareOfActivePrincipal: "88.24",
    });

    await endEarly(first.id); // no longer active capital
    expect((await adminStats(finance)).body.agentIntroducedCapital).toMatchObject({ activePrincipal: "500000.00", investments: 2, agents: 2, totalActivePrincipal: "600000.00", shareOfActivePrincipal: "83.33" });
  });
});

describe("commission payable and due", () => {
  it("adds up to what the ledger holds for agents, moves to 'in batches' when a batch is raised, and leaves it when a commission is taken back", async () => {
    const agentA = await createAgent();
    const agentB = await createAgent();
    const a = await agentInvestorScenario(agentA);
    const b = await agentInvestorScenario(agentB);
    const first = await a.activate("250000.00"); // 2.5% of 250,000 = 6,250.00
    await a.activate("250000.00"); //               the investor's total under the agent is now 500,000: 3.0% = 7,500.00
    await b.activate("250000.00"); //               6,250.00
    const finance = await createAdminWith(["finance_admin"]);
    const read = async () => (await adminStats(finance)).body.commissionPayable;
    const ledger = async () => (await computeAum()).identity.right.commissionPayable;

    expect(await read()).toEqual({
      currency: "USD",
      payable: { amount: "20000.00", commissions: 3 },
      dueNow: { amount: "20000.00", commissions: 3, agents: 2 },
      inBatches: { amount: "0.00", commissions: 0 },
      owedBack: { amount: "0.00", debts: 0 },
    });
    expect(await ledger()).toBe("20000.00"); // the same money the ledger says is owed to agents
    expect((await expectDueNowAgrees(finance)).commissions).toBe(3);

    // A commission not yet payable is payable but not due.
    await prisma.$executeRaw`ALTER TABLE commissions DISABLE TRIGGER commissions_frozen_trg`;
    await prisma.$executeRaw`UPDATE commissions SET payable_from = (now() AT TIME ZONE 'UTC')::date + 10 WHERE investment_id = ${first.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE commissions ENABLE TRIGGER commissions_frozen_trg`;
    expect(await read()).toMatchObject({ payable: { amount: "20000.00", commissions: 3 }, dueNow: { amount: "13750.00", commissions: 2, agents: 2 } });
    expect((await expectDueNowAgrees(finance)).commissions).toBe(2); // the one payable in ten days is in neither

    // Built into the draft: still accrued and due. Raised for approval: now in a batch under decision, no longer "due now".
    const m = await maker();
    const built = await batchApi.build(m);
    expect(built.status).toBe(200);
    expect(await read()).toMatchObject({ dueNow: { amount: "13750.00" }, inBatches: { amount: "0.00", commissions: 0 } });
    expect((await expectDueNowAgrees(finance)).commissions).toBe(2); // in the draft: still listed
    expect((await batchApi.raise(m, built.body.batchId)).status).toBe(201);
    expect(await read()).toMatchObject({ payable: { amount: "20000.00", commissions: 3 }, dueNow: { amount: "0.00", commissions: 0, agents: 0 }, inBatches: { amount: "13750.00", commissions: 2 } });
    expect(await ledger()).toBe("20000.00"); // nothing is posted until a payment settles
    expect((await expectDueNowAgrees(finance)).commissions).toBe(0); // under decision: in neither

    // The first investment ends early: its unpaid commission is taken back.
    await endEarly(first.id);
    expect(await read()).toMatchObject({ payable: { amount: "13750.00", commissions: 2 } });
    expect(await ledger()).toBe("13750.00");
    expect((await expectDueNowAgrees(finance)).commissions).toBe(0); // taken back: in neither

    // What an agent owes back after a paid commission was taken back, still open.
    const other = await prisma.commission.findFirstOrThrow({ where: { status: { in: ["pending_approval", "approved"] } } });
    const now = new Date();
    await prisma.commissionDebt.create({ data: { agentId: other.agentId, commissionId: first.id === other.investmentId ? other.id : (await prisma.commission.findUniqueOrThrow({ where: { investmentId: first.id } })).id, amount: new Prisma.Decimal("6250.00"), recoveredAmount: new Prisma.Decimal("1250.00"), reason: "Clawed back after payment", createdAt: now, updatedAt: now } });
    expect((await read()).owedBack).toEqual({ amount: "5000.00", debts: 1 });
  });

  it("is closed to the roles that have no commission access, and is not part of the investor's own stats", async () => {
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await adminStats(compliance)).body.commissionPayable).toBeNull();
    const { createUser } = await import("../factories/users");
    const { authHeaderFor } = await import("../helpers/auth");
    const { user } = await createUser();
    const investor = await request(app).get("/dashboard/stats").set(authHeaderFor(user.id));
    expect(investor.status).toBe(200);
    expect(JSON.stringify(investor.body)).not.toMatch(/commission|agentIntroduced/i);
  });
});
