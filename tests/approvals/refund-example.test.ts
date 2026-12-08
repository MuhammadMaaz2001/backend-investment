import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerRefundExampleAction, registerTestApprovalAction, countTestExecutions } from "../helpers/approvalActions";

// Slice 3, 6.8a's decided role rule, used as the framework's worked example: finance_admin,
// admin or super_admin may raise a refund; only admin or super_admin may approve; finance_admin
// can never approve one. See CLAUDE.md's approvals entry.
describe("approvals — refund example (role rules per action type)", () => {
  it("lets finance_admin, admin, and super_admin each raise a refund request", async () => {
    const { entityType, action } = registerRefundExampleAction();

    for (const role of ["finance_admin", "admin", "super_admin"]) {
      const { user } = await createAdmin({ roles: [role] });
      const res = await request(app)
        .post("/admin/approvals")
        .set(authHeaderFor(user.id, { roles: [role] }))
        .send({ entityType, action, entityId: randomUUID(), requestedAmount: "500.00" });

      expect(res.status).toBe(201);
      // The super admin is exempt from maker-checker: raised and executed in one step.
      expect(res.body.approvalRequest.status).toBe(role === "super_admin" ? "approved" : "pending");
      expect(res.body.approvalRequest.maker.id).toBe(user.id);
    }
  });

  it("refuses to let a compliance_admin raise a refund — not in raiserRoles", async () => {
    const { entityType, action } = registerRefundExampleAction();
    const { user } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(user.id, { roles: ["compliance_admin"] }))
      .send({ entityType, action, entityId: randomUUID() });

    expect(res.status).toBe(403);
  });

  it("400s raising a request for an action type/name nothing has registered", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });

    const res = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ entityType: "refund", action: `nonexistent_${randomUUID()}`, entityId: randomUUID() });

    expect(res.status).toBe(400);
  });

  it("a finance_admin cannot approve a refund request", async () => {
    const { entityType, action } = registerRefundExampleAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: financeChecker } = await createAdmin({ roles: ["finance_admin"] });

    const entityId = randomUUID();
    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId, requestedAmount: "500.00" });
    const requestId = raised.body.approvalRequest.id;

    const res = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(financeChecker.id, { roles: ["finance_admin"] })).send({});

    expect(res.status).toBe(403);

    const fresh = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(fresh.status).toBe("pending");
    expect(await countTestExecutions(entityId)).toBe(0);
  });

  it("an admin and, separately, a super_admin can each approve a refund request", async () => {
    const { entityType, action } = registerRefundExampleAction();

    for (const checkerRole of ["admin", "super_admin"]) {
      const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
      const { user: checker } = await createAdmin({ roles: [checkerRole] });
      const entityId = randomUUID();

      const raised = await request(app)
        .post("/admin/approvals")
        .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
        .send({ entityType, action, entityId, requestedAmount: "500.00" });
      const requestId = raised.body.approvalRequest.id;

      const res = await request(app)
        .post(`/admin/approvals/${requestId}/approve`)
        .set(authHeaderFor(checker.id, { roles: [checkerRole] }))
        .send({ remarks: "Looks correct" });

      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
      expect(await countTestExecutions(entityId)).toBe(1);
    }
  });

  it("the maker can never approve their own request, whatever their role", async () => {
    // (The super admin is the one exemption.)
    for (const role of ["finance_admin", "admin"]) {
      const { entityType, action } = registerTestApprovalAction({
        raiserRoles: [role],
        approverRoles: [role],
      });
      const { user } = await createAdmin({ roles: [role] });
      const entityId = randomUUID();

      const raised = await request(app)
        .post("/admin/approvals")
        .set(authHeaderFor(user.id, { roles: [role] }))
        .send({ entityType, action, entityId });
      const requestId = raised.body.approvalRequest.id;

      const res = await request(app)
        .post(`/admin/approvals/${requestId}/approve`)
        .set(authHeaderFor(user.id, { roles: [role] })).send({});

      expect(res.status).toBe(403);
      expect(await countTestExecutions(entityId)).toBe(0);
    }
  });

  it("the maker can never reject their own request either", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["admin"],
    });
    const { user } = await createAdmin({ roles: ["admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id;

    const res = await request(app)
      .post(`/admin/approvals/${requestId}/reject`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ remarks: "Changed my mind" });

    expect(res.status).toBe(403);
  });

  it("rejecting requires a remarks reason", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id;

    const res = await request(app)
      .post(`/admin/approvals/${requestId}/reject`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] }))
      .send({});

    expect(res.status).toBe(422);

    const fresh = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(fresh.status).toBe("pending");
  });

  it("a request cannot be approved twice, or approved after rejection", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["finance_admin", "super_admin"],
    });
    // There is only ever one super_admin, so the second approver is a finance_admin.
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["super_admin"] });
    const { user: checkerB } = await createAdmin({ roles: ["finance_admin"] });

    // approved -> approved again is refused
    const entityId1 = randomUUID();
    const raised1 = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: entityId1 });
    const requestId1 = raised1.body.approvalRequest.id;

    const firstApprove = await request(app)
      .post(`/admin/approvals/${requestId1}/approve`)
      .set(authHeaderFor(checkerA.id, { roles: ["super_admin"] })).send({});
    expect(firstApprove.status).toBe(200);

    const secondApprove = await request(app)
      .post(`/admin/approvals/${requestId1}/approve`)
      .set(authHeaderFor(checkerB.id, { roles: ["finance_admin"] })).send({});
    expect(secondApprove.status).toBe(409);
    expect(await countTestExecutions(entityId1)).toBe(1);

    // rejected -> approve is refused
    const entityId2 = randomUUID();
    const raised2 = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: entityId2 });
    const requestId2 = raised2.body.approvalRequest.id;

    const rejected = await request(app)
      .post(`/admin/approvals/${requestId2}/reject`)
      .set(authHeaderFor(checkerA.id, { roles: ["super_admin"] }))
      .send({ remarks: "No" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.approvalRequest.status).toBe("rejected");

    const approveAfterReject = await request(app)
      .post(`/admin/approvals/${requestId2}/approve`)
      .set(authHeaderFor(checkerB.id, { roles: ["finance_admin"] })).send({});
    expect(approveAfterReject.status).toBe(409);
    expect(await countTestExecutions(entityId2)).toBe(0);
  });
});
