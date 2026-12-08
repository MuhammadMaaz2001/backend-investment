import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { agentCommissionRecordsFor, agentCommissionRefusal, deleteReferralLinksFor } from "../../scripts/lib/cleanupAgentLinks";
import { agentInvestorScenario, checker, createAgent, maker, payBatch, seedTiers } from "../factories/agents";
import { createAdminWith } from "../factories/refunds";

// cleanup-test-accounts must remove a throwaway investor's agent referral links before the investor profile (the foreign key restricts), and
// must refuse - never delete - an account with commission, a commission assessment or a commission payment.

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function registerWithCode(email: string, code: string) {
  const res = await request(app).post("/auth/register").send({ email, password: "Fresh@Pass123", fullName: "Throwaway Investor", phone: "+10000000000", referralCode: code });
  expect(res.status).toBe(201);
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { investorProfile: true } });
  return { user, investorProfile: user.investorProfile! };
}

/** The script's own steps for an account like this one, in its order, in one transaction. */
const removeAccount = (userId: string, investorId: string) =>
  prisma.$transaction(async (tx) => {
    const refusal = agentCommissionRefusal("throwaway", await agentCommissionRecordsFor(tx, investorId));
    if (refusal) throw new Error(refusal);
    const links = await deleteReferralLinksFor(tx, investorId);
    await tx.userRole.deleteMany({ where: { userId } });
    await tx.investorProfile.delete({ where: { id: investorId } });
    await tx.user.delete({ where: { id: userId } });
    return links;
  });

describe("cleanup-test-accounts: agent referral links and commission", () => {
  it("an investor registered with an agent's referral code cannot be deleted while the link names them (the foreign key restricts it)", async () => {
    const agent = await createAgent();
    const { user, investorProfile } = await registerWithCode("throwaway-fk@test.example.local", agent.agent.agentCode);
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await expect(prisma.investorProfile.delete({ where: { id: investorProfile.id } })).rejects.toThrow();
  });

  it("is removed cleanly: the sign-up link and a pending re-link go, the re-link's approval request is withdrawn by the system; others' links stay", async () => {
    const agent = await createAgent();
    const nextAgent = await createAgent();
    const { user, investorProfile } = await registerWithCode("throwaway-linked@test.example.local", agent.agent.agentCode);
    const other = await registerWithCode("someone-else@test.example.local", agent.agent.agentCode);
    const admin = await createAdminWith(["admin"]);
    const relink = await request(app)
      .post("/admin/agents/links")
      .set(admin.headers)
      .send({ investorId: investorProfile.id, agentId: nextAgent.agent.id, effectiveFrom: day(0), reason: "The investor asked to move", consentMethod: "email", consentRecordedOn: day(-1) });
    expect(relink.status).toBe(201);
    expect(await prisma.agentReferralLink.count({ where: { investorId: investorProfile.id } })).toBe(2);

    expect(await removeAccount(user.id, investorProfile.id)).toEqual({ links: 2, withdrawnRequests: 1 });

    expect(await prisma.user.count({ where: { id: user.id } })).toBe(0);
    expect(await prisma.agentReferralLink.count({ where: { investorId: investorProfile.id } })).toBe(0);
    expect(await prisma.agentReferralLink.count({ where: { investorId: other.investorProfile.id } })).toBe(1);
    const request_ = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: relink.body.approvalRequest.id } });
    expect(request_).toMatchObject({ status: "withdrawn", withdrawnBy: SYSTEM_ACTOR_ID });
    expect(request_.withdrawalReason).toMatch(/test account was removed/);
    expect(await prisma.auditLog.count({ where: { action: "approval_withdrawn", actor: SYSTEM_ACTOR_ID, entityId: relink.body.linkId } })).toBe(1);
  });

  it("is refused, deleting nothing, when the investor has a commission and its assessment; and names a commission payment once there is one", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const investorId = s.investor.investorProfile.id;
    const userId = s.investor.user.id;

    const before = await prisma.$transaction((tx) => agentCommissionRecordsFor(tx, investorId));
    expect(before).toEqual({ commissions: 1, commissionAssessments: 1, commissionPayments: 0 });
    expect(agentCommissionRefusal("x@test", before)).toBe("x@test has agent commission records (commissions: 1, commissionAssessments: 1): commission is money history and is never deleted, so nothing was deleted.");
    await expect(removeAccount(userId, investorId)).rejects.toThrow(/commissions: 1, commissionAssessments: 1\)/);
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);

    await payBatch(await maker(), await checker());
    await expect(removeAccount(userId, investorId)).rejects.toThrow(/commissionPayments: 1/);
    expect(await prisma.investorProfile.count({ where: { id: investorId } })).toBe(1);
    expect(agentCommissionRefusal("x@test", { commissions: 0, commissionAssessments: 0, commissionPayments: 0 })).toBeNull();
  });

  it("the script refuses commission before deleting anything, and removes the links before the investor profile", () => {
    const source = readFileSync("scripts/cleanup-test-accounts.ts", "utf8");
    const refusal = source.indexOf("agentCommissionRefusal(email");
    const firstDelete = source.indexOf(".deleteMany(");
    const links = source.indexOf("deleteReferralLinksFor(tx, investor.id)");
    const profileDelete = source.indexOf("tx.investorProfile.delete(");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(firstDelete);
    expect(links).toBeGreaterThan(-1);
    expect(links).toBeLessThan(profileDelete);
  });
});
