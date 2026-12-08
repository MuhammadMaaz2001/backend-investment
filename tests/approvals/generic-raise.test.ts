import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { listApprovalActions } from "../../src/approvals/registry";
import { randomUUID } from "node:crypto";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerTestApprovalAction } from "../helpers/approvalActions";

// M3 - the generic POST /admin/approvals raises only actions that opted in. A request raised there carries whatever payload the caller
// wrote and skips the owning module's validation and records, so the real actions are raised from their own endpoints.

describe("generic raise", () => {
  it("no production action has opted in, so every real action is refused here", async () => {
    // Importing the app registered every real action.
    const real = listApprovalActions().filter((a) => !a.action.startsWith("test_action_"));
    expect(real.length).toBeGreaterThanOrEqual(7);
    expect(real.filter((a) => a.allowGenericRaise)).toEqual([]);

    const { user } = await createAdmin({ roles: ["admin"] });
    for (const a of real) {
      const res = await request(app)
        .post("/admin/approvals")
        .set(authHeaderFor(user.id, { roles: ["admin"] }))
        .send({ entityType: a.entityType, action: a.action, entityId: randomUUID(), payload: {} });
      expect(res.status, `${a.entityType}:${a.action}`).toBe(403);
      expect(res.body.error.message).toMatch(/cannot be raised from here/);
    }
    expect(await prisma.approvalRequest.count()).toBe(0);
  });

  it("an action that opts in can be raised there; one that does not is refused", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const h = authHeaderFor(user.id, { roles: ["admin"] });
    const open = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["admin"] });
    const closed = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["admin"], allowGenericRaise: false });
    const body = (a: { entityType: string; action: string }) => ({ entityType: a.entityType, action: a.action, entityId: randomUUID(), payload: {} });
    expect((await request(app).post("/admin/approvals").set(h).send(body(open))).status).toBe(201);
    expect((await request(app).post("/admin/approvals").set(h).send(body(closed))).status).toBe(403);
  });
});
