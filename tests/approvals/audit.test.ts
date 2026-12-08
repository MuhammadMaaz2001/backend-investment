import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction, registerRefundExampleAction } from "../helpers/approvalActions";

// "Every request, approval and rejection is written to the immutable audit log, with who,
// when, from what IP, and any remarks."
describe("approvals — audit log on every path", () => {
  it("raising a request writes an approval_requested audit_logs row", async () => {
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["super_admin"] });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const entityId = randomUUID();

    const res = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId, remarks: "raising for audit test" });
    const requestId = res.body.approvalRequest.id;

    const entries = await prisma.auditLog.findMany({ where: { action: "approval_requested", entityId } });
    expect(entries).toHaveLength(1);
    expect(entries[0].actor).toBe(maker.id);
    expect(entries[0].entity).toBe(entityType);
    expect(entries[0].ip).toBeTruthy();
    const details = JSON.parse(entries[0].details!);
    expect(details.requestId).toBe(requestId);
    expect(details.action).toBe(action);
  });

  it("approving (non-terminal, requiredApprovals>1) writes approval_decision_approved but not approval_executed", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["admin"],
      threshold: { amount: new Prisma.Decimal("1"), approverRoles: ["finance_admin"], requiredApprovals: 2 },
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["finance_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId, requestedAmount: "5.00" });
    const requestId = raised.body.approvalRequest.id;

    await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checkerA.id, { roles: ["finance_admin"] }))
      .send({ remarks: "first of two" });

    const approvedEntries = await prisma.auditLog.findMany({ where: { action: "approval_decision_approved", entityId } });
    expect(approvedEntries).toHaveLength(1);
    expect(approvedEntries[0].actor).toBe(checkerA.id);
    expect(approvedEntries[0].ip).toBeTruthy();
    const details = JSON.parse(approvedEntries[0].details!);
    expect(details.remarks).toBe("first of two");

    const executedEntries = await prisma.auditLog.findMany({ where: { action: "approval_executed", entityId } });
    expect(executedEntries).toHaveLength(0);
  });

  it("the terminal approval writes both approval_decision_approved and approval_executed", async () => {
    const { entityType, action } = registerRefundExampleAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId, requestedAmount: "250.00" });
    const requestId = raised.body.approvalRequest.id;

    await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["admin"] }))
      .send({ remarks: "approved for audit test" });

    const executedEntries = await prisma.auditLog.findMany({ where: { action: "approval_executed", entityId } });
    expect(executedEntries).toHaveLength(1);
    expect(executedEntries[0].actor).toBe(checker.id);
    expect(executedEntries[0].entity).toBe(entityType);
  });

  it("rejecting writes an approval_decision_rejected audit_logs row with the reason", async () => {
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["super_admin"] });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    await request(app)
      .post(`/admin/approvals/${requestId}/reject`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] }))
      .send({ remarks: "doesn't look right" });

    const rejectedEntries = await prisma.auditLog.findMany({ where: { action: "approval_decision_rejected", entityId } });
    expect(rejectedEntries).toHaveLength(1);
    expect(rejectedEntries[0].actor).toBe(checker.id);
    const details = JSON.parse(rejectedEntries[0].details!);
    expect(details.remarks).toBe("doesn't look right");
  });

  it("every ApprovalDecision row carries who, when, and from what IP — self-contained evidence independent of the audit log", async () => {
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["super_admin"] });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id;

    await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] }))
      .set("User-Agent", "vitest-approvals-test/1.0")
      .send({ remarks: "solid" });

    const decision = await prisma.approvalDecision.findFirstOrThrow({ where: { approvalRequestId: requestId } });
    expect(decision.decidedBy).toBe(checker.id);
    expect(decision.decision).toBe("approved");
    expect(decision.remarks).toBe("solid");
    expect(decision.ip).toBeTruthy();
    expect(decision.userAgent).toBeTruthy();
    expect(decision.createdAt).toBeInstanceOf(Date);
  });

  it("raising a request records the maker's own IP on the request row", async () => {
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["super_admin"] });
    const { user: maker } = await createAdmin({ roles: ["admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .set("User-Agent", "vitest-approvals-test/1.0")
      .send({ entityType, action, entityId: randomUUID() });

    const row = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } });
    expect(row.raisedIp).toBeTruthy();
    expect(row.raisedUserAgent).toBeTruthy();
  });
});
