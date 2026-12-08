import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { getApprovalAction } from "../../src/approvals/registry";
import { assignRoles } from "../../src/users/roles";
import { issueRefreshToken } from "../../src/security/refreshTokens";
import { startEnrollment } from "../helpers/mfa";
import { createAdmin, createUnenrolledAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { countTestExecutions, registerTestApprovalAction } from "../helpers/approvalActions";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  investmentRefundBody,
  raiseRefund,
  type TestAdmin,
} from "../factories/refunds";

// The super admin is exempt from maker-checker (CLAUDE.md's approvals entry): raising executes at
// once, they may decide any pending request, there is exactly one of them, and they cannot sign in
// without two-factor. Every other role keeps maker != checker.

function raise(admin: TestAdmin, entityType: string, action: string, entityId: string, extra: Record<string, unknown> = {}) {
  return request(app).post("/admin/approvals").set(admin.headers).send({ entityType, action, entityId, ...extra });
}

describe("super admin — raising executes at once, recorded as direct", () => {
  it("runs the action in the same transaction and records the super admin as maker and checker", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const admin = await createAdminWith(["admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin", "super_admin"], approverRoles: ["admin"] });
    const entityId = randomUUID();

    const res = await raise(superAdmin, entityType, action, entityId);
    expect(res.status).toBe(201);
    const body = res.body.approvalRequest;
    expect(body.status).toBe("approved");
    expect(body.directBySuperAdmin).toBe(true);
    expect(body.maker.id).toBe(superAdmin.user.id);
    expect(body.checker.id).toBe(superAdmin.user.id);
    expect(body.executedAt).not.toBeNull();
    expect(await countTestExecutions(entityId)).toBe(1);

    const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: body.id } });
    expect(decisions).toHaveLength(1);
    expect(decisions[0].decidedBy).toBe(superAdmin.user.id);

    // History shows it was direct.
    const history = await request(app).get("/admin/approvals/history").set(admin.headers);
    const row = history.body.approvalRequests.find((r: { id: string }) => r.id === body.id);
    expect(row.directBySuperAdmin).toBe(true);
    expect(row.status).toBe("approved");

    // It is never in anyone's decide queue, and approving it again is refused.
    const queue = await request(app).get("/admin/approvals").set(admin.headers);
    expect(queue.body.approvalRequests.find((r: { id: string }) => r.id === body.id)).toBeUndefined();
    expect((await approveRequest(admin, body.id)).status).toBe(409);
    expect(await countTestExecutions(entityId)).toBe(1);

    expect(await prisma.auditLog.count({ where: { action: "approval_executed", entityId } })).toBe(1);
  });

  it("tells the users who would have decided it, as information and not as a request", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const admin = await createAdminWith(["admin"]);
    const other = await createAdminWith(["finance_admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"] });

    const res = await raise(superAdmin, entityType, action, randomUUID());
    expect(res.status).toBe(201);

    const informed = await prisma.notification.findMany({ where: { channel: "email", type: "approvals.done_by_super_admin" } });
    expect(informed.map((n) => n.userId)).toEqual([admin.user.id]);
    expect(await prisma.notification.count({ where: { channel: "email", type: "approvals.request_raised" } })).toBe(0);
    expect(informed.some((n) => n.userId === superAdmin.user.id || n.userId === other.user.id)).toBe(false);
  });

  it("a failing action refuses the raise like any other: nothing is committed", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], throwOnExecute: true });
    const entityId = randomUUID();

    const res = await raise(superAdmin, entityType, action, entityId);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.approvalRequest.count({ where: { entityId } })).toBe(0);
    expect(await prisma.approvalDecision.count()).toBe(0);
    expect(await countTestExecutions(entityId)).toBe(0);
  });

  it("every precondition the action checks still runs: a stale fingerprint refuses it", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    let calls = 0;
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["super_admin"],
      approverRoles: ["admin"],
      // Differs on the second call, which is the check the direct path runs after the request exists.
      computeFingerprint: async () => `state-${(calls += 1)}`,
    });
    const entityId = randomUUID();
    const res = await raise(superAdmin, entityType, action, entityId);
    expect(res.status).toBe(409);
    expect(await prisma.approvalRequest.count({ where: { entityId } })).toBe(0);
    expect(await countTestExecutions(entityId)).toBe(0);
  });

  it("a real action refuses just as it would for anyone: a manual match to an investment that is not awaiting funds", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const superAdmin = await createAdminWith(["super_admin"]);
    const unmatched = await prisma.reconciliation.findFirstOrThrow({ where: { investmentId: funded.investment.id } });
    // It is already matched, so there is nothing left to resolve — refused, nothing changes.
    const res = await request(app).post(`/admin/payments/reconciliations/${unmatched.id}/resolve`).set(superAdmin.headers).send({ investmentId: funded.investment.id });
    expect(res.status).toBe(409);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: unmatched.id } })).status).toBe("matched");
  });
});

describe("super admin — may decide any pending request", () => {
  it("including one they raised themselves before this rule, and whatever its approverRoles say", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin", "super_admin"], approverRoles: ["admin"] });

    // A request the super admin raised while they were still bound by maker-checker: pending, theirs.
    const entityId = randomUUID();
    const own = await prisma.approvalRequest.create({
      data: { entityType, action, entityId, maker: superAdmin.user.id, status: "pending", requiredApprovals: 1, approverRoles: ["admin"], createdAt: new Date() },
    });
    const detail = await request(app).get(`/admin/approvals/${own.id}`).set(superAdmin.headers);
    expect(detail.body.approvalRequest.viewerCanDecide).toBe(true);
    expect((await request(app).get("/admin/approvals").set(superAdmin.headers)).body.approvalRequests.map((r: { id: string }) => r.id)).toContain(own.id);
    const decided = await approveRequest(superAdmin, own.id);
    expect(decided.status).toBe(200);
    expect(decided.body.approvalRequest.status).toBe("approved");
    expect(await countTestExecutions(entityId)).toBe(1);

    // Someone else's request, for a role set that does not list super_admin at all.
    const admin = await createAdminWith(["admin"]);
    const raised = await raise(admin, entityType, action, randomUUID());
    expect(raised.status).toBe(201);
    expect((await approveRequest(superAdmin, raised.body.approvalRequest.id)).status).toBe(200);
  });

  it("their single approval is terminal even when more approvals were required", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const admin = await createAdminWith(["admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["admin"] });
    const raised = await raise(admin, entityType, action, randomUUID());
    await prisma.approvalRequest.update({ where: { id: raised.body.approvalRequest.id }, data: { requiredApprovals: 2 } });
    const res = await approveRequest(superAdmin, raised.body.approvalRequest.id);
    expect(res.status).toBe(200);
    expect(res.body.approvalRequest.status).toBe("approved");
  });
});

describe("every other role keeps maker != checker", () => {
  it("a maker holding an approver role still cannot decide their own request", async () => {
    for (const roles of [["admin"], ["admin", "finance_admin"], ["finance_admin"]]) {
      const maker = await createAdminWith(roles);
      const { entityType, action } = registerTestApprovalAction({ raiserRoles: roles, approverRoles: roles });
      const raised = await raise(maker, entityType, action, randomUUID());
      expect(raised.status).toBe(201);
      expect(raised.body.approvalRequest.status).toBe("pending");
      expect(raised.body.approvalRequest.directBySuperAdmin).toBe(false);
      expect(raised.body.approvalRequest.viewerCanDecide).toBe(false);
      expect(raised.body.approvalRequest.viewerCannotDecideReason).toBe("you raised this request");
      expect((await approveRequest(maker, raised.body.approvalRequest.id)).status).toBe(403);
      expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/reject`).set(maker.headers).send({ remarks: "no" })).status).toBe(403);
    }
  });
});

describe("exactly one super admin", () => {
  it("a second super_admin is refused by the role service", async () => {
    const first = await createUser();
    const second = await createUser();
    await assignRoles(first.user.id, ["super_admin"]);
    await expect(assignRoles(second.user.id, ["super_admin"])).rejects.toThrow(/only one super admin/);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(1);

    // Re-assigning the same person is harmless, and other roles are unaffected.
    await assignRoles(first.user.id, ["super_admin", "admin"]);
    await assignRoles(second.user.id, ["admin"]);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(1);
    await expect(assignRoles(second.user.id, ["not_a_role"])).rejects.toThrow(/Unknown role/);
  });

  it("two assignments racing for the role cannot both win", async () => {
    const a = await createUser();
    const b = await createUser();
    const results = await Promise.allSettled([assignRoles(a.user.id, ["super_admin"]), assignRoles(b.user.id, ["super_admin"])]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(1);
  });
});

describe("super admin sign-in needs two-factor", () => {
  it("an un-enrolled super admin gets a restricted token and no refresh cookie; it opens only the enrollment routes", async () => {
    const { user } = await createUnenrolledAdmin({ roles: ["super_admin"] });
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaEnrollmentRequired).toBe(true);
    expect(login.body.accessToken).toEqual(expect.any(String));
    expect(login.headers["set-cookie"]).toBeUndefined();
    const token = { Authorization: `Bearer ${login.body.accessToken}` };

    // Nothing else accepts it.
    expect((await request(app).get("/admin/approvals").set(token)).status).toBe(401);
    expect((await request(app).get("/auth/me").set(token)).status).toBe(401);

    // Enrollment works with it, and afterwards the account is asked for a code.
    const start = await startEnrollment(token, user.id, user.email);
    expect(start.status).toBe(200);
    const confirm = await request(app).post("/auth/mfa/enroll/confirm").set(token).send({ totp: authenticator.generate(start.body.secret) });
    expect(confirm.status).toBe(200);
    const again = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(again.body.mfaRequired).toBe(true);
    expect(again.body.accessToken).toBeUndefined();
  });

  it("an enrolled super admin is asked for a code, and a plain admin who has not enrolled gets the same restricted token (see tests/auth/mfa-all-admins.test.ts)", async () => {
    const { user: enrolled } = await createAdmin({ roles: ["super_admin"] });
    const res = await request(app).post("/auth/login").send({ email: enrolled.email, password: DEFAULT_TEST_PASSWORD });
    expect(res.body.mfaRequired).toBe(true);

    const { user: plainAdmin } = await createUnenrolledAdmin({ roles: ["admin"] });
    const plain = await request(app).post("/auth/login").send({ email: plainAdmin.email, password: DEFAULT_TEST_PASSWORD });
    expect(plain.body.mfaEnrollmentRequired).toBe(true);
    expect(plain.headers["set-cookie"]).toBeUndefined();
    expect((await request(app).get("/admin/approvals").set({ Authorization: `Bearer ${plain.body.accessToken}` })).status).toBe(401);
  });

  it("an old refresh token gives a super admin whose two-factor was reset no new session", async () => {
    const { user } = await createAdmin({ roles: ["super_admin"] });
    const token = await issueRefreshToken(user.id, 0);
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false, twoFactorSecret: null } });
    const res = await request(app).post("/auth/refresh").set("Cookie", [`refreshToken=${token}`]).send();
    expect(res.status).toBe(401);
  });
});

describe("super admin direct refund — the refund is linked to its approval before the action runs", () => {
  it("sets approvalRequestId before execute() and audits the raise first", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const superAdmin = await createAdminWith(["super_admin"]);
    // The activation request the webhook raised would otherwise be the first thing in the way.
    const definition = getApprovalAction("refund", "send")!;
    const original = definition.execute;
    let linkedWhenExecuted: string | null | undefined;
    definition.execute = async (tx, ctx) => {
      linkedWhenExecuted = (await tx.refund.findUnique({ where: { id: ctx.entityId } }))?.approvalRequestId;
      expect(await tx.auditLog.count({ where: { action: "refund_raised", entityId: ctx.entityId } })).toBe(1);
      return original(tx, ctx);
    };
    try {
      const res = await raiseRefund(superAdmin, investmentRefundBody(funded.investment.id));
      expect(res.status).toBe(201);
      expect(linkedWhenExecuted).toBe(res.body.approvalRequestId);
      expect(res.body.refund.approvalRequestId).toBe(res.body.approvalRequestId);
      expect(res.body.refund.status).toBe("queued");
      expect(res.body.refund.approval.status).toBe("approved");
      expect(res.body.refund.approval.decidedBy.id).toBe(superAdmin.user.id);
      expect(res.body.refund.requestedBy.id).toBe(superAdmin.user.id);
    } finally {
      definition.execute = original;
    }
    const request_ = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "refund" } });
    expect(request_.directBySuperAdmin).toBe(true);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("cancelled");
  });

  it("a refused direct refund leaves nothing behind", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const superAdmin = await createAdminWith(["super_admin"]);
    const definition = getApprovalAction("refund", "send")!;
    const original = definition.execute;
    definition.execute = async () => {
      throw new Error("injected failure while the refund executes");
    };
    try {
      const res = await raiseRefund(superAdmin, investmentRefundBody(funded.investment.id));
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      definition.execute = original;
    }
    expect(await prisma.refund.count()).toBe(0);
    expect(await prisma.approvalRequest.count({ where: { entityType: "refund" } })).toBe(0);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");
  });
});
