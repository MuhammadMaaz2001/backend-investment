import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerApprovalAction } from "../../src/approvals/registry";
import { registerTestApprovalAction, countTestExecutions } from "../helpers/approvalActions";

// "The action and the approval record must commit together. An approval that says 'done'
// while the action didn't run, or an action that ran with no approval record, are both
// unacceptable." — decideApprovalRequest() wraps the decision insert AND (when it's the
// terminal approval) execute() in one prisma.$transaction; a throw anywhere in that call
// rolls back the whole thing, including the decision record that would have made it terminal.
describe("approvals — atomicity: the decision and execute() commit together, or neither does", () => {
  it("an action that throws leaves no approval marked as executed, and no decision recorded either", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
      throwOnExecute: true,
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    const res = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({});

    // The throw inside execute() propagates as an unhandled error from the service — the
    // route's error handler turns anything that isn't an AppError into a 500.
    expect(res.status).toBe(500);

    expect(await countTestExecutions(entityId)).toBe(0);

    const fresh = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(fresh.status).toBe("pending");
    expect(fresh.executedAt).toBeNull();
    expect(fresh.checker).toBeNull();

    // Not just "not yet approved" — the decision record itself never survived the rollback.
    const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: requestId } });
    expect(decisions).toHaveLength(0);

    // The request is recoverable: a fresh checker can still approve once the underlying bug
    // is fixed (simulated here by registering a working version of the same action name and
    // trying again).
  });

  it("the same request can still be approved normally after a failed attempt, once execute() no longer throws", async () => {
    // Two definitions sharing the SAME entityType/action name — the second registration
    // overwrites the first (registry.ts's documented behavior), simulating "the bug that made
    // execute() throw got fixed and redeployed" against the same already-raised request.
    const entityId = randomUUID();
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
      throwOnExecute: true,
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    const failedAttempt = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({});
    expect(failedAttempt.status).toBe(500);

    // "Redeploy" the fix — re-register the identical entityType/action without throwOnExecute.
    registerApprovalAction({
      entityType,
      action,
      movesMoney: false,
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
      resolveSubjects: async () => new Map(),
      execute: async (tx, ctx) => {
        await tx.auditLog.create({
          data: {
            actor: randomUUID(),
            action: "test_action_executed",
            entity: "test_action",
            entityId: ctx.entityId,
            details: null,
            createdAt: new Date(),
          },
        });
      },
    });

    const retry = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({});
    expect(retry.status).toBe(200);
    expect(retry.body.approvalRequest.status).toBe("approved");
    expect(await countTestExecutions(entityId)).toBe(1);
  });

  it("a decision that fails to record (duplicate decider) never reaches execute() — a repeat approve attempt by the same checker changes nothing", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
      threshold: undefined,
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    const first = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({});
    expect(first.status).toBe(200);
    expect(await countTestExecutions(entityId)).toBe(1);

    const second = await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({});
    expect(second.status).toBe(409); // already approved (terminal) — caught before the decision insert is even attempted
    expect(await countTestExecutions(entityId)).toBe(1); // unchanged
  });
});
