import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { Prisma } from "../../src/generated/prisma/client";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction } from "../helpers/approvalActions";

// Item 4: "Expose what the action does, who may raise it, who may approve it, and its threshold,
// from the registry that already holds this." GET /admin/approvals/actions must match exactly
// what registry.ts holds for each registered action type — this suite asserts that directly
// against both the real actions the app registers at import time (investment:activate,
// reconciliation:manual_match — wired in via app.ts's router imports, same process module graph
// this test file also imports app from) and a throwaway test action with a threshold.

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

function findAction(actions: { entityType: string; action: string }[], entityType: string, action: string) {
  return actions.find((a) => a.entityType === entityType && a.action === action);
}

describe("GET /admin/approvals/actions — describe every registered action type", () => {
  it("matches the registry exactly for the two real actions this app registers", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const res = await request(app).get("/admin/approvals/actions").set(headersFor(user.id, ["admin"]));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.actions)).toBe(true);

    const activation = findAction(res.body.actions, "investment", "activate");
    expect(activation).toBeDefined();
    expect(typeof activation.summary).toBe("string");
    expect(activation.summary.length).toBeGreaterThan(0);
    expect(activation.raiserRoles).toEqual(expect.arrayContaining(["finance_admin", "admin", "super_admin", "system"]));
    expect(activation.approverRoles).toEqual(["admin", "super_admin"]);
    expect(activation.requiredApprovals).toBe(1);
    expect(activation.threshold).toBeNull();

    const manualMatch = findAction(res.body.actions, "reconciliation", "manual_match");
    expect(manualMatch).toBeDefined();
    expect(typeof manualMatch.summary).toBe("string");
    expect(manualMatch.raiserRoles).toEqual(expect.arrayContaining(["finance_admin", "admin", "super_admin"]));
    expect(manualMatch.approverRoles).toEqual(["admin", "super_admin"]);
    expect(manualMatch.threshold).toBeNull();
  });

  it("a freshly-registered action with a threshold appears with the exact summary/raiserRoles/approverRoles/threshold it was registered with", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin", "admin"],
      approverRoles: ["admin"],
      summary: "Describes exactly what this test action does, for a human reading the admin UI.",
      threshold: { amount: new Prisma.Decimal("100000"), approverRoles: ["super_admin"], requiredApprovals: 2 },
    });

    const { user } = await createAdmin({ roles: ["super_admin"] });
    const res = await request(app).get("/admin/approvals/actions").set(headersFor(user.id, ["super_admin"]));
    expect(res.status).toBe(200);

    const entry = findAction(res.body.actions, entityType, action);
    expect(entry).toBeDefined();
    expect(entry.summary).toBe("Describes exactly what this test action does, for a human reading the admin UI.");
    expect(entry.raiserRoles).toEqual(["finance_admin", "admin"]);
    expect(entry.approverRoles).toEqual(["admin"]);
    expect(entry.requiredApprovals).toBe(1);
    expect(entry.threshold).toEqual({
      amount: "100000",
      approverRoles: ["super_admin"],
      requiredApprovals: 2,
    });
  });

  it("an action registered with no summary reports summary: null, not a missing field", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["admin"],
      approverRoles: ["super_admin"],
    });
    const { user } = await createAdmin({ roles: ["admin"] });
    const res = await request(app).get("/admin/approvals/actions").set(headersFor(user.id, ["admin"]));
    const entry = findAction(res.body.actions, entityType, action);
    expect(entry.summary).toBeNull();
  });

  it("401 unauthenticated, 403 for a non-admin role, 200 for any admin role (compliance_admin included)", async () => {
    const unauth = await request(app).get("/admin/approvals/actions");
    expect(unauth.status).toBe(401);

    const { user: investor } = await createAdmin({ roles: ["investor"] });
    const investorRes = await request(app).get("/admin/approvals/actions").set(headersFor(investor.id, ["investor"]));
    expect(investorRes.status).toBe(403);

    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const complianceRes = await request(app).get("/admin/approvals/actions").set(headersFor(compliance.id, ["compliance_admin"]));
    expect(complianceRes.status).toBe(200);
  });
});
