import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { bareAuthHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";
import { createAdmin } from "../factories/users";
import { createAdminWith, createFundedInvestment } from "../factories/refunds";
import { activeInvestor, builtBatch, pendingRequest } from "../factories/statements";

// The approve route carries X-Step-Up-Code in the contract because it CAN approve an action that moves money, but the super admin needs the code
// only for those. Each request says so itself (`movesMoney`, `viewerNeedsStepUp`), so a client asks for the code exactly when the server will
// refuse without it: a statement batch (no money) never; an activation (money) always, and only for the super admin.

async function superAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  return { user, headers: bareAuthHeaderFor(user.id, { roles: ["super_admin"] }) };
}

const detail = async (headers: object, id: string) => {
  const res = await request(app).get(`/admin/approvals/${id}`).set(headers);
  return { status: res.status, body: res.body.approvalRequest };
};
const pendingList = (headers: object) => request(app).get("/admin/approvals").set(headers);
const approve = (headers: object, id: string) => request(app).post(`/admin/approvals/${id}/approve`).set(headers).send({});

describe("an approval request says whether its decider needs a step-up code", () => {
  it("a statement batch: no money moves, so the super admin is never asked and approves it with no code", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const id = (await pendingRequest(batch.id)).id;
    const sup = await superAdmin();

    const read = await detail(sup.headers, id);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ action: "publish", movesMoney: false, viewerCanDecide: true, viewerNeedsStepUp: false });
    const listed = (await pendingList(sup.headers)).body.approvalRequests.find((r: { id: string }) => r.id === id);
    expect(listed).toMatchObject({ movesMoney: false, viewerNeedsStepUp: false });

    const res = await approve(sup.headers, id);
    expect(res.status).toBe(200);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("approved");
  });

  it("an activation: money moves, so the super admin is asked (and refused without the code), an admin is not", async () => {
    const funded = await createFundedInvestment();
    const request_ = await prisma.approvalRequest.findFirstOrThrow({ where: { entityId: funded.investment.id, action: "activate", status: "pending" } });
    const sup = await superAdmin();
    const admin = await createAdminWith(["admin"]);

    expect((await detail(sup.headers, request_.id)).body).toMatchObject({ movesMoney: true, viewerCanDecide: true, viewerNeedsStepUp: true });
    expect((await detail(admin.headers, request_.id)).body).toMatchObject({ movesMoney: true, viewerCanDecide: true, viewerNeedsStepUp: false });
    const listed = (await pendingList(sup.headers)).body.approvalRequests.find((r: { id: string }) => r.id === request_.id);
    expect(listed).toMatchObject({ movesMoney: true, viewerNeedsStepUp: true });

    const refused = await approve(sup.headers, request_.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
  });

  it("a super admin who cannot decide (the request is already decided) is not asked either", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const id = (await pendingRequest(batch.id)).id;
    expect((await approve((await createAdminWith(["admin"])).headers, id)).status).toBe(200);
    const sup = await superAdmin();
    expect((await detail(sup.headers, id)).body).toMatchObject({ viewerCanDecide: false, viewerNeedsStepUp: false });
  });

  it("the contract declares both fields and tells clients to send the code only when viewerNeedsStepUp is true", async () => {
    const { body } = await getOpenApiDocument();
    const text = JSON.stringify(body.paths["/admin/approvals/{id}"].get);
    expect(text).toContain("viewerNeedsStepUp");
    expect(text).toContain("movesMoney");
    const header = (body.paths["/admin/approvals/{id}/approve"].post.parameters as { name: string; description: string }[]).find((p) => p.name === "X-Step-Up-Code")!;
    expect(header.description).toContain("viewerNeedsStepUp");
  });
});
