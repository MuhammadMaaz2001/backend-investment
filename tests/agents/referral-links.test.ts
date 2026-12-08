import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { applyDueReferralLinks } from "../../src/agents/referral";
import { resolveAgentIdAtCommit } from "../../src/agents/referralLinks";
import { createApprovedInvestor } from "../factories/users";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { createAgent } from "../factories/agents";

// Linking an investor to an agent: by the agent's code at sign-up, and by an administrator afterwards (assignment or re-link), which a second
// administrator approves, with the investor's consent recorded and an effective date.

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const consent = { consentMethod: "email", consentRecordedOn: day(-1), consentNote: "Wrote to confirm" };
const requestLink = (admin: TestAdmin, body: Record<string, unknown>) => request(app).post("/admin/agents/links").set(admin.headers).send(body);
const register = (email: string, referralCode?: string) => request(app).post("/auth/register").send({ email, password: "Fresh@Pass123", fullName: "New Investor", phone: "+10000000000", ...(referralCode !== undefined ? { referralCode } : {}) });
const profileOf = async (email: string) => prisma.investorProfile.findFirstOrThrow({ where: { user: { email } } });
const currentAgent = async (investorId: string) => (await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId } })).referredByAgentId;
const atCommit = (investorId: string) => prisma.$transaction((tx) => resolveAgentIdAtCommit(tx, investorId));

describe("a referral code at sign-up", () => {
  it("links the new investor to the agent at once, records the link, and tells the agent in the app", async () => {
    const agent = await createAgent();
    const res = await register("invited-by-code@test.example.local", agent.agent.agentCode);
    expect(res.status).toBe(201);
    const profile = await profileOf("invited-by-code@test.example.local");
    expect(profile.referredByAgentId).toBe(agent.agent.id);
    const link = await prisma.agentReferralLink.findFirstOrThrow({ where: { investorId: profile.id } });
    expect(link).toMatchObject({ source: "referral_code", status: "approved", agentId: agent.agent.id });
    expect(link.appliedAt).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.investor_linked" } })).toBe(1);
    expect(await atCommit(profile.id)).toBe(agent.agent.id);
  });

  it("is ignored, silently, for an unknown code, a lapsed agent and a deactivated agent: the answer is the same", async () => {
    const lapsed = await createAgent({ lapsed: "admin_set" });
    const inactive = await createAgent({ status: "inactive" });
    const none = await register("no-code@test.example.local");
    const cases = [
      ["unknown@test.example.local", "BXA-NOSUCH"],
      ["lapsed@test.example.local", lapsed.agent.agentCode],
      ["inactive@test.example.local", inactive.agent.agentCode],
    ] as const;
    for (const [email, code] of cases) {
      const res = await register(email, code);
      expect({ status: res.status, body: { ...res.body, email: undefined } }).toEqual({ status: none.status, body: { ...none.body, email: undefined } });
      expect((await profileOf(email)).referredByAgentId).toBeNull();
      expect(await prisma.agentReferralLink.count({ where: { investorId: (await profileOf(email)).id } })).toBe(0);
    }
  });
});

describe("an administrator links or moves an investor", () => {
  it("raises an approval with the consent, reason and effective date; a different admin approves; the link takes effect and the agent is told", async () => {
    const agent = await createAgent();
    const { investorProfile } = await createApprovedInvestor();
    const maker = await createAdminWith(["admin"]);
    const res = await requestLink(maker, { investorId: investorProfile.id, agentId: agent.agent.id, effectiveFrom: day(0), reason: "The investor asked to be introduced through this agent", ...consent });
    expect(res.status).toBe(201);
    expect(await currentAgent(investorProfile.id)).toBeNull(); // nothing moves until a second person approves
    const link = await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: res.body.linkId } });
    expect(link).toMatchObject({ source: "admin_assignment", status: "pending_approval", consentGiven: true, consentMethod: "email", requestedBy: maker.user.id });

    // The maker cannot decide their own request.
    expect((await approveRequest(maker, res.body.approvalRequest.id)).status).toBeGreaterThanOrEqual(400);
    const checker = await createAdminWith(["admin"]);
    expect((await approveRequest(checker, res.body.approvalRequest.id)).status).toBe(200);
    expect(await currentAgent(investorProfile.id)).toBe(agent.agent.id);
    expect(await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({ status: "approved" });
    expect(await atCommit(investorProfile.id)).toBe(agent.agent.id);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.investor_linked" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: { in: ["agent_referral_requested", "agent_referral_approved"] }, entityId: link.id } })).toBe(2);
  });

  it("moving an investor to another agent supersedes the old link; investments already committed keep their agent; later ones follow the new one from the effective date", async () => {
    const oldAgent = await createAgent();
    const newAgent = await createAgent();
    const { investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { referredByAgentId: oldAgent.agent.id } });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);

    // Effective in the future: approved now, in force from then.
    const res = await requestLink(maker, { investorId: investorProfile.id, agentId: newAgent.agent.id, effectiveFrom: day(3), reason: "Moved to the agent who handles their region", ...consent });
    expect(res.status).toBe(201);
    expect((await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: res.body.linkId } })).source).toBe("admin_relink");
    expect((await approveRequest(checker, res.body.approvalRequest.id)).status).toBe(200);
    expect(await currentAgent(investorProfile.id)).toBe(oldAgent.agent.id);
    expect(await atCommit(investorProfile.id)).toBe(oldAgent.agent.id);
    expect(await applyDueReferralLinks()).toBe(0);

    // Three days on, the daily pass (and any commit that day) puts it in force.
    await prisma.agentReferralLink.update({ where: { id: res.body.linkId }, data: { effectiveFrom: new Date(`${day(0)}T00:00:00Z`) } });
    expect(await applyDueReferralLinks()).toBe(1);
    expect(await currentAgent(investorProfile.id)).toBe(newAgent.agent.id);
    expect(await atCommit(investorProfile.id)).toBe(newAgent.agent.id);
    expect(await prisma.agentReferralLink.count({ where: { investorId: investorProfile.id, status: "superseded" } })).toBe(0); // the old link here was only the cached column
    expect(await applyDueReferralLinks()).toBe(0);
  });

  it("a commit on the day a link takes effect already follows it, without the daily pass", async () => {
    const oldAgent = await createAgent();
    const newAgent = await createAgent();
    const { investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { referredByAgentId: oldAgent.agent.id } });
    const maker = await createAdminWith(["admin"]);
    const res = await requestLink(maker, { investorId: investorProfile.id, agentId: newAgent.agent.id, effectiveFrom: day(1), reason: "Moved to the agent who handles their region", ...consent });
    await approveRequest(await createAdminWith(["admin"]), res.body.approvalRequest.id);
    await prisma.agentReferralLink.update({ where: { id: res.body.linkId }, data: { effectiveFrom: new Date(`${day(0)}T00:00:00Z`) } });
    expect(await atCommit(investorProfile.id)).toBe(newAgent.agent.id);
  });

  it("is refused for a lapsed or deactivated agent, the same agent again, a closed investor, a past effective date, a future consent date; and only one request at a time", async () => {
    const agent = await createAgent();
    const lapsed = await createAgent({ lapsed: "admin_set" });
    const inactive = await createAgent({ status: "inactive" });
    const { investorProfile } = await createApprovedInvestor();
    const maker = await createAdminWith(["admin"]);
    const base = { investorId: investorProfile.id, effectiveFrom: day(0), reason: "Moved to the agent who handles their region", ...consent };
    expect((await requestLink(maker, { ...base, agentId: lapsed.agent.id })).status).toBe(409);
    expect((await requestLink(maker, { ...base, agentId: inactive.agent.id })).status).toBe(409);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id, effectiveFrom: day(-1) })).status).toBe(422);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id, consentRecordedOn: day(2) })).status).toBe(422);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id, reason: "x" })).status).toBe(422);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id, consentMethod: "" })).status).toBe(422);
    expect((await requestLink(maker, { ...base, agentId: randomUUID() })).status).toBe(404);
    const first = await requestLink(maker, { ...base, agentId: agent.agent.id });
    expect(first.status).toBe(201);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id })).status).toBe(409); // one at a time
    // After it is decided the investor is linked, and linking them to the same agent again is refused.
    await approveRequest(await createAdminWith(["admin"]), first.body.approvalRequest.id);
    expect((await requestLink(maker, { ...base, agentId: agent.agent.id })).status).toBe(409);

    const closed = await createApprovedInvestor();
    await prisma.user.update({ where: { id: closed.user.id }, data: { status: "closed" } });
    expect((await requestLink(maker, { ...base, investorId: closed.investorProfile.id, agentId: agent.agent.id })).status).toBe(409);
  });

  it("a rejected request leaves everything as it was and frees the investor for a new one; a withdrawn one too", async () => {
    const agent = await createAgent();
    const { investorProfile } = await createApprovedInvestor();
    const maker = await createAdminWith(["admin"]);
    const body = { investorId: investorProfile.id, agentId: agent.agent.id, effectiveFrom: day(0), reason: "Moved to the agent who handles their region", ...consent };
    const first = await requestLink(maker, body);
    expect((await rejectRequest(await createAdminWith(["admin"]), first.body.approvalRequest.id)).status).toBe(200);
    expect(await currentAgent(investorProfile.id)).toBeNull();
    const second = await requestLink(maker, body); // settles the rejected one first
    expect(second.status).toBe(201);
    expect(await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: first.body.linkId } })).toMatchObject({ status: "rejected" });
    const withdrawn = await request(app).post(`/admin/approvals/${second.body.approvalRequest.id}/withdraw`).set(maker.headers).send({});
    expect(withdrawn.status).toBe(200);
    expect(await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: second.body.linkId } })).toMatchObject({ status: "withdrawn" });
    expect((await requestLink(maker, body)).status).toBe(201);
  });

  it("only admin and super admin may ask; every admin role reads the links", async () => {
    const agent = await createAgent();
    const { investorProfile } = await createApprovedInvestor();
    const body = { investorId: investorProfile.id, agentId: agent.agent.id, effectiveFrom: day(0), reason: "Moved to the agent who handles their region", ...consent };
    for (const role of ["finance_admin", "compliance_admin"]) expect((await requestLink(await createAdminWith([role]), body)).status).toBe(403);
    const list = await request(app).get("/admin/agents/links").query({ investorId: investorProfile.id }).set((await createAdminWith(["compliance_admin"])).headers);
    expect(list.status).toBe(200);
  });

  it("commission already earned never moves with the investor: it follows the agent frozen on each investment", async () => {
    const { agentInvestorScenario, seedTiers } = await import("../factories/agents");
    await seedTiers();
    const oldAgent = await createAgent();
    const newAgent = await createAgent();
    const s = await agentInvestorScenario(oldAgent);
    const first = await s.activate("250000.00");
    await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { referredByAgentId: newAgent.agent.id } });
    const c = await prisma.commission.findUniqueOrThrow({ where: { investmentId: first.id } });
    expect(c.agentId).toBe(oldAgent.agent.id);
    const second = await s.activate("250000.00", { agentId: newAgent.agent.id });
    expect((await prisma.commission.findUniqueOrThrow({ where: { investmentId: second.id } })).agentId).toBe(newAgent.agent.id);
    // The new agent's running total starts from nothing: the old agent's capital does not move across.
    expect((await prisma.commissionAssessment.findUniqueOrThrow({ where: { investmentId: second.id } })).runningTotalBefore.toFixed(2)).toBe("0.00");
  });
});
