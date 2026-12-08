import { describe, expect, it, beforeEach } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { writeOffDebt } from "../../src/commissions/debts";
import { bareAuthHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { freshTotp } from "../helpers/mfa";
import { createAdmin } from "../factories/users";
import { createAdminWith } from "../factories/refunds";
import { agentInvestorScenario, batchApi, createAgent, maker, seedTiers } from "../factories/agents";

// The super admin acting alone on a commission money action: raising a batch for payment, and writing off what an agent owes. Both need a fresh
// authenticator code in X-Step-Up-Code (403 STEP_UP_REQUIRED / STEP_UP_INVALID otherwise) and, once they have committed, email the security alert.
// Anyone else is not asked for a code.

const alerts = () => sentEmails.filter((m) => m.subject.includes("Security alert"));
const REASON = "The agent has left and the amount is not worth pursuing";

beforeEach(async () => {
  await seedTiers();
});

/** A super admin whose headers carry NO automatic code: each test supplies its own, or none. */
async function bareSuperAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  return { user, headers: bareAuthHeaderFor(user.id, { roles: ["super_admin"] }) };
}

/** An agent's commission (activated the real way) with a debt of 6,250.00 recorded on it: what an early exit after payment leaves behind. */
async function openDebt() {
  const agent = await createAgent();
  const s = await agentInvestorScenario(agent);
  const investment = await s.activate("250000.00");
  const commission = await prisma.commission.findUniqueOrThrow({ where: { investmentId: investment.id } });
  const now = new Date();
  const debt = await prisma.commissionDebt.create({ data: { agentId: agent.agent.id, commissionId: commission.id, amount: new Prisma.Decimal("6250.00"), reason: "Clawed back after payment", createdAt: now, updatedAt: now } });
  return { agent, debt };
}

const writeOff = (headers: object, debtId: string, reason = REASON) => request(app).post(`/admin/commissions/debts/${debtId}/write-off`).set(headers).send({ reason });

describe("writing off what an agent owes (the super admin alone)", () => {
  it("without a code: 403 STEP_UP_REQUIRED; the debt is still open, nothing is audited and no alert goes out", async () => {
    const { debt } = await openDebt();
    const sa = await bareSuperAdmin();
    const res = await writeOff(sa.headers, debt.id);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ status: "open", writtenOffBy: null });
    expect(await prisma.auditLog.count({ where: { action: "commission_debt_written_off" } })).toBe(0);
    expect(alerts()).toHaveLength(0);
  });

  it("with a wrong or malformed code: 403 STEP_UP_INVALID, and nothing changes", async () => {
    const { debt } = await openDebt();
    const sa = await bareSuperAdmin();
    for (const code of ["000000", "12345", "abcdef"]) {
      const res = await writeOff({ ...sa.headers, "X-Step-Up-Code": code }, debt.id);
      expect({ code, status: res.status, error: res.body.error.code }).toEqual({ code, status: 403, error: "STEP_UP_INVALID" });
    }
    expect((await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } })).status).toBe("open");
    expect(alerts()).toHaveLength(0);
  });

  it("with a fresh code: written off, audited, and the security alert names the action, the debt and the amount - not the reason", async () => {
    const { debt } = await openDebt();
    const sa = await bareSuperAdmin();
    const code = await freshTotp(sa.user.id);
    const res = await writeOff({ ...sa.headers, "X-Step-Up-Code": code }, debt.id);
    expect(res.status).toBe(200);
    expect(await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ status: "written_off", writtenOffBy: sa.user.id });
    expect(await prisma.auditLog.count({ where: { action: "commission_debt_written_off", entityId: debt.id } })).toBe(1);

    expect(alerts()).toHaveLength(1);
    const alert = alerts()[0];
    expect(alert.to).toBe("security-alerts@example.test");
    expect(alert.body).toContain("commission debt - write off");
    expect(alert.body).toContain(debt.id);
    expect(alert.body).toContain("6250.00 USD");
    expect(alert.body).not.toContain(REASON);

    // The same code again: spent. (A written-off debt would be a 409 anyway; the code is refused first.)
    const again = await writeOff({ ...sa.headers, "X-Step-Up-Code": code }, debt.id);
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe("STEP_UP_INVALID");
    expect(alerts()).toHaveLength(1);
  });

  it("a refusal for another reason (already written off) sends no second alert", async () => {
    const { debt } = await openDebt();
    const sa = await createAdminWith(["super_admin"]); // its headers carry a fresh code on every request
    expect((await writeOff(sa.headers, debt.id)).status).toBe(200);
    expect((await writeOff(sa.headers, debt.id)).status).toBe(409);
    expect(alerts()).toHaveLength(1);
  });

  it("anyone else is refused as before, before any code is looked at, and no alert goes out", async () => {
    const { debt } = await openDebt();
    for (const role of ["admin", "finance_admin", "compliance_admin"]) {
      expect((await writeOff((await createAdminWith([role])).headers, debt.id)).status, role).toBe(403);
    }
    expect((await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } })).status).toBe("open");
    expect(alerts()).toHaveLength(0);
  });

  it("the service itself, outside an HTTP request, asks nobody for a code and sends no alert (a script or a job has no person to ask)", async () => {
    const { debt } = await openDebt();
    const sa = await bareSuperAdmin();
    await writeOffDebt({ id: sa.user.id, roles: ["super_admin"] }, debt.id, { reason: REASON });
    expect((await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } })).status).toBe("written_off");
    expect(alerts()).toHaveLength(0);
  });
});

describe("raising a commission batch as the super admin", () => {
  /** A draft batch holding one payable payment, built the real way. */
  async function draftBatch() {
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const built = await batchApi.build(await maker());
    expect(built.status).toBe(200);
    return built.body.batchId as string;
  }

  it("without a code: 403 STEP_UP_REQUIRED and the batch is still a draft; with a fresh code it is approved at once and the alert goes out", async () => {
    const batchId = await draftBatch();
    const sa = await bareSuperAdmin();
    const refused = await batchApi.raise(sa, batchId);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await prisma.commissionBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("draft");
    expect(alerts()).toHaveLength(0);

    const code = await freshTotp(sa.user.id);
    const raised = await request(app).post(`/admin/commissions/batches/${batchId}/raise`).set({ ...sa.headers, "X-Step-Up-Code": code }).send({});
    expect(raised.status).toBe(201);
    expect(raised.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].body).toContain("commission");
  });

  it("an admin or finance admin raising it is not asked for a code", async () => {
    const batchId = await draftBatch();
    const raised = await batchApi.raise(await createAdminWith(["finance_admin"]), batchId);
    expect(raised.status).toBe(201);
    expect(raised.body.approvalRequest.directBySuperAdmin).not.toBe(true);
    expect(alerts()).toHaveLength(0);
  });
});
