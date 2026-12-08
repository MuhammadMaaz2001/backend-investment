import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { registerTestApprovalAction } from "../helpers/approvalActions";
import { createFundedInvestment, createAdminWith, raiseRefund, investmentRefundBody } from "../factories/refunds";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

async function notifiedUserIds(type: string): Promise<string[]> {
  const rows = await prisma.notification.findMany({ where: { type, channel: "email" } });
  return rows.map((r) => r.userId).sort();
}

async function belledUserIds(type: string): Promise<string[]> {
  const rows = await prisma.notification.findMany({ where: { type, channel: "in_app" } });
  return rows.map((r) => r.userId).sort();
}

// Slice 3/4 gap-closing work — the generic approvals raise/decide email hooks (approvals/
// service.ts). See CLAUDE.md's approvals entry.
describe("approvals — generic raise/decide email hooks", () => {
  it("raise emails every eligible approver, excluding the maker and anyone with the wrong role", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin", "admin"],
      approverRoles: ["admin", "super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin", "admin"] }); // holds an approver role too
    const { user: approver1 } = await createAdmin({ roles: ["admin"] });
    const { user: approver2 } = await createAdmin({ roles: ["super_admin"] });
    const { user: wrongRole } = await createAdmin({ roles: ["compliance_admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin", "admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    expect(raised.status).toBe(201);

    const notified = await notifiedUserIds("approvals.request_raised");
    expect(notified).toEqual([approver1.id, approver2.id].sort());
    expect(notified).not.toContain(maker.id); // maker holds an approver role too, but must never be emailed its own request
    expect(notified).not.toContain(wrongRole.id);
  });

  it("an action with its own raiseNotificationType uses that template instead of the generic fallback (refund:send)", async () => {
    const { investment } = await createFundedInvestment();
    const maker = await createAdminWith(["admin"]);
    const other = await createAdminWith(["super_admin"]);
    await raiseRefund(maker, investmentRefundBody(investment.id));

    const generic = await notifiedUserIds("approvals.request_raised");
    expect(generic).not.toContain(other.user.id); // not the generic type — the specific one below

    const specific = await notifiedUserIds("payments.refund_awaiting_approval");
    expect(specific).toEqual([other.user.id]);
  });

  it("decide tells the maker in the bell on approve, and on reject (no email: not work waiting) — never a system maker", async () => {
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
    await request(app)
      .post(`/admin/approvals/${approvedRaise.body.approvalRequest.id}/approve`)
      .set(headersFor(approver.id, ["admin"]))
      .send({});
    expect(await belledUserIds("approvals.request_approved")).toEqual([maker.id]);
    expect(await notifiedUserIds("approvals.request_approved")).toEqual([]);

    const rejectedRaise = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    await request(app)
      .post(`/admin/approvals/${rejectedRaise.body.approvalRequest.id}/reject`)
      .set(headersFor(rejecter.id, ["super_admin"]))
      .send({ remarks: "no" });
    expect(await belledUserIds("approvals.request_rejected")).toEqual([maker.id]);
    expect(await notifiedUserIds("approvals.request_rejected")).toEqual([]);

    // A system-raised request (SYSTEM_ACTOR_ID as maker, e.g. the Airwallex webhook's own
    // activation requests) is decided with no maker to email.
    const { investment } = await createFundedInvestment();
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    expect(activation.maker).toBe(SYSTEM_ACTOR_ID);
    const activator = await createAdminWith(["admin"]);
    await request(app).post(`/admin/approvals/${activation.id}/approve`).set(activator.headers).send({});
    const systemNotices = await prisma.notification.findMany({ where: { type: "approvals.request_approved", userId: SYSTEM_ACTOR_ID } });
    expect(systemNotices).toHaveLength(0);
  });

  it("the maker hears the decision in the bell, linked to the request, and is sent no email", async () => {
    let worker: Worker | undefined;
    try {
      worker = createNotificationWorker();
      const { investment } = await createFundedInvestment();
      const maker = await createAdminWith(["finance_admin"]);
      const approver = await createAdminWith(["admin"]);
      const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
      await request(app).post(`/admin/approvals/${raised.body.approvalRequestId}/approve`).set(approver.headers).send({});

      const bell = await request(app).get("/admin/notifications").set(maker.headers);
      const item = bell.body.items.find((i: { type: string }) => i.type === "approvals.request_approved");
      expect(item.link).toEqual({ type: "approval_request", id: raised.body.approvalRequestId });
      expect(await prisma.notification.count({ where: { userId: maker.user.id, type: "approvals.request_approved", channel: "email" } })).toBe(0);
      await vi.waitFor(async () => expect(await prisma.notification.count({ where: { status: "pending" } })).toBe(0), { timeout: 8000 });
      expect(sentEmails.some((e) => e.to === maker.user.email)).toBe(false);
    } finally {
      await worker?.close();
    }
  });
});
