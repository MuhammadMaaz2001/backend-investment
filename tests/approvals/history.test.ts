import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction } from "../helpers/approvalActions";

// Item 5: "Approval requests already decided, with who decided, when, and the reason where one
// was given. Pending-only is not an audit trail." This is a system-wide audit view — any admin
// who reaches GET /admin/approvals/history sees every decided request, not just ones they
// personally could have acted on (unlike GET /admin/approvals's pending, eligibility-scoped
// list) — asserted explicitly below via an admin with a role that was never in approverRoles.

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

describe("GET /admin/approvals/history — decided approvals audit trail", () => {
  it("shows approved and rejected requests with their decision trail, and never a still-pending one", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin"],
      approverRoles: ["admin", "super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: approver } = await createAdmin({ roles: ["admin"] });
    const { user: rejecter } = await createAdmin({ roles: ["super_admin"] });

    const approvedRaise = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    const approvedId = approvedRaise.body.approvalRequest.id;
    await request(app)
      .post(`/admin/approvals/${approvedId}/approve`)
      .set(headersFor(approver.id, ["admin"]))
      .send({ remarks: "looks fine" });

    const rejectedRaise = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    const rejectedId = rejectedRaise.body.approvalRequest.id;
    await request(app)
      .post(`/admin/approvals/${rejectedId}/reject`)
      .set(headersFor(rejecter.id, ["super_admin"]))
      .send({ remarks: "insufficient evidence" });

    const stillPendingRaise = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    const stillPendingId = stillPendingRaise.body.approvalRequest.id;

    const historyRes = await request(app)
      .get("/admin/approvals/history")
      .set(headersFor(approver.id, ["admin"]));
    expect(historyRes.status).toBe(200);
    const ids = historyRes.body.approvalRequests.map((r: { id: string }) => r.id);
    expect(ids).toContain(approvedId);
    expect(ids).toContain(rejectedId);
    expect(ids).not.toContain(stillPendingId);

    const approvedRow = historyRes.body.approvalRequests.find((r: { id: string }) => r.id === approvedId);
    expect(approvedRow.status).toBe("approved");
    expect(approvedRow.checker.id).toBe(approver.id);
    expect(approvedRow.decidedAt).not.toBeNull();
    expect(approvedRow.decisions).toHaveLength(1);
    expect(approvedRow.decisions[0]).toMatchObject({ decidedBy: { id: approver.id }, decision: "approved", remarks: "looks fine" });

    const rejectedRow = historyRes.body.approvalRequests.find((r: { id: string }) => r.id === rejectedId);
    expect(rejectedRow.status).toBe("rejected");
    expect(rejectedRow.checker.id).toBe(rejecter.id);
    expect(rejectedRow.decisions[0]).toMatchObject({ decidedBy: { id: rejecter.id }, decision: "rejected", remarks: "insufficient evidence" });
  });

  it("is a system-wide audit view, not scoped to what the caller could have acted on", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin"],
      approverRoles: ["super_admin"], // only super_admin may ever decide on this
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: theApprover } = await createAdmin({ roles: ["super_admin"] });
    // Holds a real admin role but was never in approverRoles for this action — could never have
    // decided on it, yet must still see it in the audit trail.
    const { user: unrelatedAdmin } = await createAdmin({ roles: ["compliance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id;
    await request(app).post(`/admin/approvals/${requestId}/approve`).set(headersFor(theApprover.id, ["super_admin"])).send({});

    const res = await request(app).get("/admin/approvals/history").set(headersFor(unrelatedAdmin.id, ["compliance_admin"]));
    expect(res.status).toBe(200);
    expect(res.body.approvalRequests.map((r: { id: string }) => r.id)).toContain(requestId);
  });

  it("filters by entityType and status, and paginates", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin"],
      approverRoles: ["admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: approver } = await createAdmin({ roles: ["admin"] });

    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const raise = await request(app)
        .post("/admin/approvals")
        .set(headersFor(maker.id, ["finance_admin"]))
        .send({ entityType, action, entityId: randomUUID() });
      const id = raise.body.approvalRequest.id;
      await request(app).post(`/admin/approvals/${id}/approve`).set(headersFor(approver.id, ["admin"])).send({});
      ids.push(id);
    }
    const rejectRaise = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    await request(app).post(`/admin/approvals/${rejectRaise.body.approvalRequest.id}/reject`).set(headersFor(approver.id, ["admin"])).send({ remarks: "no" });

    const entityFiltered = await request(app)
      .get(`/admin/approvals/history?entityType=${entityType}&status=approved`)
      .set(headersFor(approver.id, ["admin"]));
    expect(entityFiltered.status).toBe(200);
    const filteredIds = entityFiltered.body.approvalRequests.map((r: { id: string }) => r.id);
    for (const id of ids) expect(filteredIds).toContain(id);
    expect(filteredIds).not.toContain(rejectRaise.body.approvalRequest.id);

    const rejectedOnly = await request(app)
      .get(`/admin/approvals/history?entityType=${entityType}&status=rejected`)
      .set(headersFor(approver.id, ["admin"]));
    expect(rejectedOnly.body.approvalRequests.map((r: { id: string }) => r.id)).toEqual([rejectRaise.body.approvalRequest.id]);

    const page1 = await request(app)
      .get(`/admin/approvals/history?entityType=${entityType}&pageSize=2&page=1`)
      .set(headersFor(approver.id, ["admin"]));
    expect(page1.body.approvalRequests).toHaveLength(2);
    expect(page1.body.total).toBe(4);
    expect(page1.body.page).toBe(1);
    expect(page1.body.pageSize).toBe(2);
  });

  it("401 unauthenticated, 403 for a non-admin role, 200 for any admin role", async () => {
    const unauth = await request(app).get("/admin/approvals/history");
    expect(unauth.status).toBe(401);

    const { user: investor } = await createAdmin({ roles: ["investor"] });
    const investorRes = await request(app).get("/admin/approvals/history").set(headersFor(investor.id, ["investor"]));
    expect(investorRes.status).toBe(403);

    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const financeRes = await request(app).get("/admin/approvals/history").set(headersFor(finance.id, ["finance_admin"]));
    expect(financeRes.status).toBe(200);
  });

  it("an invalid status value 422s", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const res = await request(app).get("/admin/approvals/history?status=pending").set(headersFor(user.id, ["admin"]));
    expect(res.status).toBe(422);
  });
});
