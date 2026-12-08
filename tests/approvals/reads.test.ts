import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction } from "../helpers/approvalActions";

// Item 4: "An admin can list pending requests they are eligible to approve, and see the
// detail of one... A request a given admin cannot approve must not be actionable by them.
// Decide whether they can see it at all and justify it." See CLAUDE.md's approvals entry for
// the justification; this suite asserts the resulting behavior.
describe("approvals — reads: ownership and role scoping", () => {
  it("the eligible-pending list excludes the caller's own raised requests, requests they're not role-eligible for, and requests they already decided on", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["finance_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["admin", "finance_admin"] }); // holds both roles
    const { user: otherApprover } = await createAdmin({ roles: ["finance_admin"] });
    const { user: unrelatedAdmin } = await createAdmin({ roles: ["admin"] }); // not in approverRoles

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin"] }))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id;

    // Maker holds finance_admin too, but must never see their own request in "eligible to
    // approve" — maker != checker is absolute, not just role-based.
    const makerList = await request(app)
      .get("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["admin", "finance_admin"] }));
    expect(makerList.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);

    // An admin with the wrong role doesn't see it either.
    const unrelatedList = await request(app)
      .get("/admin/approvals")
      .set(authHeaderFor(unrelatedAdmin.id, { roles: ["admin"] }));
    expect(unrelatedList.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);

    // A different, role-eligible admin sees it.
    const eligibleList = await request(app)
      .get("/admin/approvals")
      .set(authHeaderFor(otherApprover.id, { roles: ["finance_admin"] }));
    expect(eligibleList.body.approvalRequests.map((r: { id: string }) => r.id)).toContain(requestId);

    // Once otherApprover decides on it, it must no longer appear as "eligible to approve" for
    // them (relevant for multi-approval actions where the request may still be pending).
    await request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(authHeaderFor(otherApprover.id, { roles: ["finance_admin"] })).send({});

    const afterDeciding = await request(app)
      .get("/admin/approvals")
      .set(authHeaderFor(otherApprover.id, { roles: ["finance_admin"] }));
    expect(afterDeciding.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);
  });

  it("detail is visible to the maker, to an eligible approver, and to a super_admin — and 404s for an unrelated admin, not 403", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin"],
      approverRoles: ["admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: eligible } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: unrelated } = await createAdmin({ roles: ["compliance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(maker.id, { roles: ["finance_admin"] }))
      .send({ entityType, action, entityId: randomUUID(), remarks: "please review" });
    const requestId = raised.body.approvalRequest.id;

    const asMaker = await request(app).get(`/admin/approvals/${requestId}`).set(authHeaderFor(maker.id, { roles: ["finance_admin"] }));
    expect(asMaker.status).toBe(200);
    expect(asMaker.body.approvalRequest.remarks).toBe("please review");
    expect(Array.isArray(asMaker.body.decisions)).toBe(true);

    const asEligible = await request(app).get(`/admin/approvals/${requestId}`).set(authHeaderFor(eligible.id, { roles: ["admin"] }));
    expect(asEligible.status).toBe(200);

    const asSuperAdmin = await request(app).get(`/admin/approvals/${requestId}`).set(authHeaderFor(superAdmin.id, { roles: ["super_admin"] }));
    expect(asSuperAdmin.status).toBe(200);

    const asUnrelated = await request(app).get(`/admin/approvals/${requestId}`).set(authHeaderFor(unrelated.id, { roles: ["compliance_admin"] }));
    expect(asUnrelated.status).toBe(404); // not 403 — indistinguishable from a nonexistent id, same anti-enumeration convention as the rest of this codebase
  });

  it("unauthenticated requests are refused on every route", async () => {
    const listRes = await request(app).get("/admin/approvals");
    expect(listRes.status).toBe(401);

    const detailRes = await request(app).get(`/admin/approvals/${randomUUID()}`);
    expect(detailRes.status).toBe(401);

    const raiseRes = await request(app).post("/admin/approvals").send({});
    expect(raiseRes.status).toBe(401);
  });

  it("a plain investor role is refused at the router level before ever reaching an action-type rule", async () => {
    const { user: investor } = await createAdmin({ roles: ["investor"] });

    const res = await request(app)
      .post("/admin/approvals")
      .set(authHeaderFor(investor.id, { roles: ["investor"] }))
      .send({ entityType: "refund", action: "anything", entityId: randomUUID() });

    expect(res.status).toBe(403);
  });
});
