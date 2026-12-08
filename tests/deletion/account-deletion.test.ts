import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { issueRefreshToken, peekRefreshToken } from "../../src/security/refreshTokens";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { freshTotp } from "../helpers/mfa";
import { createAdmin, createUnenrolledAdmin, createUser } from "../factories/users";
import { createAgent } from "../factories/agents";

// Permanent delete of admins and agents who never signed in, however the account was made: never-signed-in means no last sign-in and no
// successful sign-in in the audit log. Deleting an admin is the super admin's alone, with the step-up code; agents are deleted by admin |
// super_admin. Anything recorded as theirs, and an agent's links, commission, notes, bank details or lapse history, blocks it.

async function superAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  return { user, headers: authHeaderFor(user.id, { roles: ["super_admin"] }) };
}

async function plainAdmin() {
  const { user } = await createAdmin({ roles: ["admin"] });
  return { user, headers: authHeaderFor(user.id, { roles: ["admin"] }) };
}

async function notification(userId: string) {
  const now = new Date();
  await prisma.notification.create({ data: { userId, type: "approval.requested", channel: "in_app", createdAt: now, updatedAt: now } });
}

describe("DELETE /admin/admins/:id", () => {
  it("lets the super admin delete an admin who never signed in, with the code; their notifications and invitation go, the name is audited", async () => {
    const sa = await superAdmin();
    const { user: target } = await createUnenrolledAdmin({ roles: ["compliance_admin"] });
    await prisma.user.update({ where: { id: target.id }, data: { displayName: "Nadia Invited" } });
    await notification(target.id);
    const now = new Date();
    await prisma.adminInvitation.create({ data: { userId: target.id, tokenHash: randomUUID(), createdBy: sa.user.id, createdAt: now, expiresAt: new Date(now.getTime() + 3_600_000) } });

    const preview = await request(app).get(`/admin/admins/${target.id}/deletion`).set(sa.headers);
    expect(preview.body).toMatchObject({ deletable: true, subject: { name: "Nadia Invited", roles: "compliance_admin" }, willDelete: { notifications: 1, adminInvitations: 1, userRoles: 1, users: 1 } });

    const noCode = await request(app).delete(`/admin/admins/${target.id}`).set(bareAuthHeaderFor(sa.user.id, { roles: ["super_admin"] }));
    expect(noCode.status).toBe(403);
    expect(noCode.body.error.code).toBe("STEP_UP_REQUIRED");

    const res = await request(app).delete(`/admin/admins/${target.id}`).set({ ...bareAuthHeaderFor(sa.user.id, { roles: ["super_admin"] }), "X-Step-Up-Code": await freshTotp(sa.user.id) });
    expect(res.status).toBe(200);
    expect(await prisma.user.count({ where: { id: target.id } })).toBe(0);
    expect(await prisma.adminInvitation.count({ where: { userId: target.id } })).toBe(0);
    const [audit] = await prisma.auditLog.findMany({ where: { entityId: target.id, action: "admin_account_deleted" } });
    expect(JSON.parse(audit.details!)).toMatchObject({ name: "Nadia Invited", roles: "compliance_admin" });
    expect(audit.details).not.toMatch(/@/);
  });

  it("is the super admin's alone: an admin gets 403", async () => {
    const a = await plainAdmin();
    const { user: target } = await createUnenrolledAdmin();
    expect((await request(app).get(`/admin/admins/${target.id}/deletion`).set(a.headers)).status).toBe(403);
    expect((await request(app).delete(`/admin/admins/${target.id}`).set(a.headers)).status).toBe(403);
    expect(await prisma.user.count({ where: { id: target.id } })).toBe(1);
  });

  it("refuses an admin who signed in (now or before the column existed), one recorded as acting, and the super admin", async () => {
    const sa = await superAdmin();
    const blockedWith = async (id: string, code: string) => {
      const res = await request(app).delete(`/admin/admins/${id}`).set(sa.headers);
      expect(res.status).toBe(409);
      expect(res.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain(code);
      expect(await prisma.user.count({ where: { id } })).toBe(1);
    };

    const { user: signedIn } = await createAdmin();
    await prisma.user.update({ where: { id: signedIn.id }, data: { lastSignInAt: new Date() } });
    await blockedWith(signedIn.id, "ACCOUNT_HAS_SIGNED_IN");

    const { user: before } = await createAdmin();
    await prisma.auditLog.create({ data: { actor: before.id, action: "login_succeeded", entity: "user", entityId: before.id, createdAt: new Date() } });
    await blockedWith(before.id, "ACCOUNT_HAS_SIGNED_IN");

    const { user: acted } = await createAdmin({ roles: ["finance_admin"] });
    const now = new Date();
    await prisma.approvalRequest.create({ data: { entityType: "refund", entityId: randomUUID(), action: "send", maker: acted.id, createdAt: now } });
    await blockedWith(acted.id, "ACCOUNT_HAS_ACTIVITY");

    await blockedWith(sa.user.id, "ACCOUNT_IS_SUPER_ADMIN");

    // An investor's or agent's id is not an admin here.
    const { user: investor } = await createUser();
    expect((await request(app).delete(`/admin/admins/${investor.id}`).set(sa.headers)).status).toBe(404);
  });
});

describe("DELETE /admin/agents/:id", () => {
  it("lets an admin delete an agent who never signed in (invited, link never used); sessions end and the code is audited", async () => {
    const a = await plainAdmin();
    const agent = await createAgent({ name: "Omar Pending", passwordPending: true, bank: false });
    await notification(agent.user.id);
    const refresh = await issueRefreshToken(agent.user.id, 0);

    const preview = await request(app).get(`/admin/agents/${agent.agent.id}/deletion`).set(a.headers);
    expect(preview.body).toMatchObject({ deletable: true, subject: { name: "Omar Pending", agentCode: agent.agent.agentCode }, willDelete: { agentProfiles: 1, notifications: 1, users: 1 } });
    const res = await request(app).delete(`/admin/agents/${agent.agent.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(await prisma.agentProfile.count({ where: { id: agent.agent.id } })).toBe(0);
    expect(await prisma.user.count({ where: { id: agent.user.id } })).toBe(0);
    expect(await peekRefreshToken(refresh)).toBeNull();
    const [audit] = await prisma.auditLog.findMany({ where: { entityId: agent.agent.id, action: "agent_account_deleted" } });
    expect(JSON.parse(audit.details!)).toMatchObject({ name: "Omar Pending", agentCode: agent.agent.agentCode });
  });

  it("refuses an agent who signed in, has a linked investor, bank details, or a lapse on record; a finance admin may not delete", async () => {
    const a = await plainAdmin();
    const blockedWith = async (id: string, code: string) => {
      const res = await request(app).delete(`/admin/agents/${id}`).set(a.headers);
      expect(res.status).toBe(409);
      expect(res.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain(code);
      expect(await prisma.agentProfile.count({ where: { id } })).toBe(1);
    };

    const signedIn = await createAgent({ bank: false });
    await prisma.user.update({ where: { id: signedIn.user.id }, data: { lastSignInAt: new Date() } });
    await blockedWith(signedIn.agent.id, "ACCOUNT_HAS_SIGNED_IN");

    const linked = await createAgent({ bank: false });
    const { investorProfile } = await createUser();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { referredByAgentId: linked.agent.id } });
    await blockedWith(linked.agent.id, "AGENT_HAS_INVESTORS");

    const banked = await createAgent();
    await blockedWith(banked.agent.id, "AGENT_HAS_RECORDS");

    const lapsed = await createAgent({ bank: false });
    await prisma.agentLapseEvent.create({ data: { agentId: lapsed.agent.id, type: "lapsed", reason: "licence_expired", actorKind: "system", createdAt: new Date() } });
    await blockedWith(lapsed.agent.id, "AGENT_HAS_HISTORY");

    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const fresh = await createAgent({ bank: false });
    expect((await request(app).delete(`/admin/agents/${fresh.agent.id}`).set(authHeaderFor(finance.id, { roles: ["finance_admin"] }))).status).toBe(403);
    expect(await prisma.auditLog.count({ where: { action: "agent_account_deleted" } })).toBe(0);
  });
});
