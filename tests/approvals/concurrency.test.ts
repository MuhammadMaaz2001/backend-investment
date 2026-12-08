import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction, countTestExecutions } from "../helpers/approvalActions";

// "An approved request must execute exactly once. A double-click, a retry, or two checkers
// approving simultaneously must never run the action twice." — tested with real concurrency
// (Promise.all against the real HTTP app, not sequential awaits), same style as
// tests/ledger/post-transaction.test.ts's own concurrency tests.
describe("approvals — exactly-once execution under real concurrency", () => {
  it("two different eligible checkers racing to approve the same single-approval request: exactly one succeeds, execute() runs exactly once", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["admin", "super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["admin"] });
    const { user: checkerB } = await createAdmin({ roles: ["super_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    const [resA, resB] = await Promise.all([
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checkerA.id, { roles: ["admin"] })).send({}),
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checkerB.id, { roles: ["super_admin"] })).send({}),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(await countTestExecutions(entityId)).toBe(1);

    const fresh = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(fresh.status).toBe("approved");
    expect(fresh.executedAt).not.toBeNull();

    // Exactly one ApprovalDecision recorded, belonging to whichever request won.
    const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: requestId } });
    expect(decisions).toHaveLength(1);
  });

  it("the same checker double-clicking approve concurrently: exactly one succeeds, execute() runs exactly once", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId });
    const requestId = raised.body.approvalRequest.id;

    const attempts = Array.from({ length: 5 }, () =>
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checker.id, { roles: ["super_admin"] })).send({}),
    );
    const results = await Promise.all(attempts);

    const succeeded = results.filter((r) => r.status === 200);
    const failed = results.filter((r) => r.status !== 200);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(4);
    for (const r of failed) {
      expect([403, 409]).toContain(r.status);
    }
    expect(await countTestExecutions(entityId)).toBe(1);
  });

  it("a dual-control (requiredApprovals=2) request executes exactly once once the second, distinct checker approves — under real concurrency", async () => {
    const threshold = { amount: new Prisma.Decimal("1000000"), approverRoles: ["finance_admin"], requiredApprovals: 2 };
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["admin"], // below-threshold tier, unused by this test
      threshold,
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checkerB } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checkerC } = await createAdmin({ roles: ["finance_admin"] });
    const entityId = randomUUID();

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId, requestedAmount: "2000000.00" });
    const requestId = raised.body.approvalRequest.id;
    expect(raised.body.approvalRequest.requiredApprovals).toBe(2);
    expect(raised.body.approvalRequest.approverRoles).toEqual(["finance_admin"]);

    // Three eligible checkers race — only two approvals are ever needed; the framework must
    // still execute exactly once, not once per approval past the threshold.
    const [resA, resB, resC] = await Promise.all([
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checkerA.id, { roles: ["finance_admin"] })).send({}),
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checkerB.id, { roles: ["finance_admin"] })).send({}),
      request(app).post(`/admin/approvals/${requestId}/approve`).set(authHeaderFor(checkerC.id, { roles: ["finance_admin"] })).send({}),
    ]);

    const statuses = [resA.status, resB.status, resC.status].sort((a, b) => a - b);
    // Exactly 2 of the 3 decisions land (the two that actually got recorded before the
    // request went terminal); the third is refused because by the time it acquires the row
    // lock the request is no longer pending.
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(1);

    expect(await countTestExecutions(entityId)).toBe(1);

    const fresh = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(fresh.status).toBe("approved");

    const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: requestId, decision: "approved" } });
    expect(decisions).toHaveLength(2);
  });
});
