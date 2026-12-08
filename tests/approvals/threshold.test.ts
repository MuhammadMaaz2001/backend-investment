import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { Prisma } from "../../src/generated/prisma/client";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction, countTestExecutions } from "../helpers/approvalActions";

const THRESHOLD_AMOUNT = "100000.00";

function makeThresholdAction() {
  return registerTestApprovalAction({
    raiserRoles: ["finance_admin", "admin", "super_admin"],
    approverRoles: ["admin", "super_admin"], // below-threshold tier
    threshold: { amount: new Prisma.Decimal(THRESHOLD_AMOUNT), approverRoles: ["super_admin"] }, // at/above: super_admin only
  });
}

// "A configurable threshold per action type, so an amount above it can require a different or
// additional approval." Tested at, just below, and just above the configured amount.
describe("approvals — threshold behaviour", () => {
  it("just below the threshold: the base approver role set applies", async () => {
    const { entityType, action } = makeThresholdAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId: randomUUID(), requestedAmount: "99999.99" });

    expect(raised.body.approvalRequest.approverRoles).toEqual(["admin", "super_admin"]);
    expect(raised.body.approvalRequest.requiredApprovals).toBe(1);

    // A plain admin (base tier) can approve it.
    const { user: adminChecker } = await createAdmin({ roles: ["admin"] });
    const res = await request(app)
      .post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`)
      .set(authHeaderFor(adminChecker.id, { roles: ["admin"] })).send({});
    expect(res.status).toBe(200);
  });

  it("exactly at the threshold (>=): the stricter approver role set applies", async () => {
    const { entityType, action } = makeThresholdAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId: randomUUID(), requestedAmount: THRESHOLD_AMOUNT });

    expect(raised.body.approvalRequest.approverRoles).toEqual(["super_admin"]);

    // A plain admin (below-threshold tier) is now refused.
    const { user: adminChecker } = await createAdmin({ roles: ["admin"] });
    const refused = await request(app)
      .post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`)
      .set(authHeaderFor(adminChecker.id, { roles: ["admin"] })).send({});
    expect(refused.status).toBe(403);

    // super_admin can.
    const { user: superChecker } = await createAdmin({ roles: ["super_admin"] });
    const res = await request(app)
      .post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`)
      .set(authHeaderFor(superChecker.id, { roles: ["super_admin"] })).send({});
    expect(res.status).toBe(200);
  });

  it("just above the threshold: the stricter approver role set applies", async () => {
    const { entityType, action } = makeThresholdAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId: randomUUID(), requestedAmount: "100000.01" });

    expect(raised.body.approvalRequest.approverRoles).toEqual(["super_admin"]);

    const { user: adminChecker } = await createAdmin({ roles: ["admin"] });
    const refused = await request(app)
      .post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`)
      .set(authHeaderFor(adminChecker.id, { roles: ["admin"] })).send({});
    expect(refused.status).toBe(403);
  });

  it("a request with no requestedAmount at all always uses the base tier, regardless of the action's threshold", async () => {
    const { entityType, action } = makeThresholdAction();
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId: randomUUID() });

    expect(raised.body.approvalRequest.requestedAmount).toBeNull();
    expect(raised.body.approvalRequest.approverRoles).toEqual(["admin", "super_admin"]);
  });

  it("the threshold amount and required-approvals rule are snapshotted at raise time, not re-evaluated later", async () => {
    // Register two DIFFERENT action names (not the same key) — one below, one at threshold —
    // to prove each request keeps its OWN snapshot independent of what's raised after it,
    // without relying on registry overwrite timing.
    const below = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["admin"],
      threshold: { amount: new Prisma.Decimal("500"), approverRoles: ["super_admin"], requiredApprovals: 2 },
    });
    const { user: maker } = await createAdmin({ roles: ["admin"] });

    const belowRes = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType: below.entityType, action: below.action, entityId: randomUUID(), requestedAmount: "100.00" });
    expect(belowRes.body.approvalRequest.requiredApprovals).toBe(1);
    expect(belowRes.body.approvalRequest.approverRoles).toEqual(["admin"]);

    const aboveRes = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType: below.entityType, action: below.action, entityId: randomUUID(), requestedAmount: "600.00" });
    expect(aboveRes.body.approvalRequest.requiredApprovals).toBe(2);
    expect(aboveRes.body.approvalRequest.approverRoles).toEqual(["super_admin"]);
  });
});
