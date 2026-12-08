import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { registerTestApprovalAction } from "../helpers/approvalActions";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createPendingFundingInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseRefund,
  rejectRequest,
  type TestAdmin,
} from "../factories/refunds";

// Withdrawing a pending request (maker only) and "raised by me".

function withdraw(admin: TestAdmin, requestId: string, body: Record<string, unknown> = {}) {
  return request(app).post(`/admin/approvals/${requestId}/withdraw`).set(admin.headers).send(body);
}

function proposeMatch(admin: TestAdmin, reconciliationId: string, investmentId: string) {
  return request(app).post(`/admin/payments/reconciliations/${reconciliationId}/resolve`).set(admin.headers).send({ investmentId });
}

async function pendingManualMatch(maker: TestAdmin) {
  const deposit = await createUnmatchedDeposit({ amount: 50000, reference: null });
  const funded = await createFundedInvestment({ principal: "50000.00" });
  // An investment still waiting for money to match the held deposit to.
  const waiting = await createPendingFundingInvestment(funded.investorProfile.id, "50000.00");
  const proposed = await proposeMatch(maker, deposit.reconciliation.id, waiting.id);
  expect(proposed.status).toBe(201);
  return { deposit, waiting, requestId: proposed.body.approvalRequest.id as string };
}

describe("withdraw — a manual-match proposal", () => {
  it("the maker takes it back: withdrawn (never rejected), audited, the deposit can be matched again", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const { deposit, waiting, requestId } = await pendingManualMatch(maker);

    const detailBefore = await request(app).get(`/admin/approvals/${requestId}`).set(maker.headers);
    expect(detailBefore.body.approvalRequest.viewerCanWithdraw).toBe(true);
    expect(detailBefore.body.approvalRequest.viewerCanDecide).toBe(false);

    const res = await withdraw(maker, requestId, { reason: "Picked the wrong investment" });
    expect(res.status).toBe(200);
    expect(res.body.approvalRequest.status).toBe("withdrawn");
    expect(res.body.approvalRequest.withdrawal).toMatchObject({ by: { id: maker.user.id, email: maker.user.email }, reason: "Picked the wrong investment" });
    expect(res.body.approvalRequest.viewerCanWithdraw).toBe(false);

    expect(await prisma.auditLog.count({ where: { action: "approval_withdrawn", actor: maker.user.id } })).toBe(1);

    // History lists it as withdrawn, and never under rejected.
    const withdrawnList = await request(app).get("/admin/approvals/history?status=withdrawn").set(approver.headers);
    expect(withdrawnList.body.approvalRequests.map((r: { id: string }) => r.id)).toContain(requestId);
    const rejectedList = await request(app).get("/admin/approvals/history?status=rejected").set(approver.headers);
    expect(rejectedList.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);

    // It is out of the approver's queue and can no longer be decided.
    expect((await request(app).get("/admin/approvals").set(approver.headers)).body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);
    expect((await approveRequest(approver, requestId)).status).toBe(409);

    // The reconciliation is free again: no pending flag, and a new proposal is accepted.
    const detail = await request(app).get(`/admin/payments/reconciliations/${deposit.reconciliation.id}`).set(maker.headers);
    expect(detail.body.reconciliation.pendingApprovalRequestId).toBeNull();
    expect((await proposeMatch(maker, deposit.reconciliation.id, waiting.id)).status).toBe(201);
  });

  it("tells everyone who could have decided it in the bell (no email: nothing is waiting), not the maker", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const { requestId } = await pendingManualMatch(maker);
    expect((await withdraw(maker, requestId)).status).toBe(200);
    const told = await prisma.notification.findMany({ where: { channel: "in_app", type: "approvals.request_withdrawn" } });
    expect(told.map((n) => n.userId).sort()).toEqual([approver.user.id, superAdmin.user.id].sort());
    expect(await prisma.notification.count({ where: { channel: "email", type: "approvals.request_withdrawn" } })).toBe(0);
  });

  it("never by anyone but the maker", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const outsider = await createAdminWith(["compliance_admin"]);
    const { requestId } = await pendingManualMatch(maker);

    expect((await withdraw(approver, requestId)).status).toBe(403);
    expect((await withdraw(superAdmin, requestId)).status).toBe(403);
    expect((await withdraw(outsider, requestId)).status).toBe(404);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("pending");
  });

  it("never after it was decided", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const first = await pendingManualMatch(maker);
    expect((await rejectRequest(approver, first.requestId)).status).toBe(200);
    expect((await withdraw(maker, first.requestId)).status).toBe(409);

    const second = await pendingManualMatch(maker);
    expect((await approveRequest(approver, second.requestId)).status).toBe(200);
    const again = await withdraw(maker, second.requestId);
    expect(again.status).toBe(409);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: second.requestId } })).status).toBe("approved");

    // And a withdrawn one cannot be withdrawn twice.
    const third = await pendingManualMatch(maker);
    expect((await withdraw(maker, third.requestId)).status).toBe(200);
    expect((await withdraw(maker, third.requestId)).status).toBe(409);
  });

  it("a withdrawal and a decision racing on one request: exactly one wins and the records agree", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const { requestId, deposit } = await pendingManualMatch(maker);

    const [w, a] = await Promise.all([withdraw(maker, requestId), approveRequest(approver, requestId)]);
    const final = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect([w.status, a.status].filter((s) => s === 200)).toHaveLength(1);
    const reconciliation = await prisma.reconciliation.findUniqueOrThrow({ where: { id: deposit.reconciliation.id } });
    if (final.status === "withdrawn") {
      expect(a.status).toBe(409);
      expect(reconciliation.status).toBe("exception");
    } else {
      expect(final.status).toBe("approved");
      expect(w.status).toBe(409);
      expect(reconciliation.status).toBe("resolved");
    }
  });
});

describe("withdraw — a refund and the actions that cannot be withdrawn", () => {
  it("withdrawing a pending refund cancels it and frees the money for another one", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const raised = await raiseRefund(maker, investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);

    const res = await withdraw(maker, raised.body.approvalRequestId);
    expect(res.status).toBe(200);
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: raised.body.refund.id } });
    expect(refund.status).toBe("cancelled");
    expect(refund.paymentTransactionId).toBeNull();
    // Nothing else was touched: the investment is exactly as funded as before.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");

    const shown = await request(app).get(`/admin/refunds/${refund.id}`).set(maker.headers);
    expect(shown.body.refund.statusText).toMatch(/Withdrawn/);
    expect(shown.body.refund.approval.status).toBe("withdrawn");
    expect((await raiseRefund(maker, investmentRefundBody(funded.investment.id))).status).toBe(201);
  });

  it("an action that defines no way to undo cannot be withdrawn", async () => {
    const maker = await createAdminWith(["admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["super_admin"] });
    const raised = await request(app).post("/admin/approvals").set(maker.headers).send({ entityType, action, entityId: randomUUID() });
    expect(raised.body.approvalRequest.viewerCanWithdraw).toBe(false);
    const res = await withdraw(maker, raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/cannot be withdrawn/);
    const actions = await request(app).get("/admin/approvals/actions").set(maker.headers);
    expect(actions.body.actions.find((a: { action: string }) => a.action === "manual_match").canBeWithdrawn).toBe(true);
    expect(actions.body.actions.find((a: { action: string }) => a.action === "activate").canBeWithdrawn).toBe(false);
  });
});

describe("raised by me — GET /admin/approvals/mine", () => {
  it("lists the caller's own pending requests first, then recently decided ones, and nobody else's", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const otherMaker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const pending = await pendingManualMatch(maker);
    const rejected = await pendingManualMatch(maker);
    await rejectRequest(approver, rejected.requestId);
    const withdrawn = await pendingManualMatch(maker);
    await withdraw(maker, withdrawn.requestId);
    const notMine = await pendingManualMatch(otherMaker);

    const res = await request(app).get("/admin/approvals/mine").set(maker.headers);
    expect(res.status).toBe(200);
    const rows = res.body.approvalRequests as { id: string; status: string; viewerCanWithdraw: boolean; decisions: unknown[] }[];
    const ids = rows.map((r) => r.id);
    expect(ids[0]).toBe(pending.requestId);
    expect(ids).toEqual(expect.arrayContaining([rejected.requestId, withdrawn.requestId]));
    expect(ids).not.toContain(notMine.requestId);
    expect(rows.find((r) => r.id === pending.requestId)!.viewerCanWithdraw).toBe(true);
    expect(rows.find((r) => r.id === rejected.requestId)!.status).toBe("rejected");
    expect(rows.find((r) => r.id === withdrawn.requestId)!.status).toBe("withdrawn");
    expect(rows.find((r) => r.id === rejected.requestId)!.decisions).toHaveLength(1);

    // The decide queue still leaves the caller's own requests out.
    expect((await request(app).get("/admin/approvals").set(maker.headers)).body.approvalRequests).toHaveLength(0);
  });

  it("leaves out requests decided longer ago than recentDays", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const old = await pendingManualMatch(maker);
    await rejectRequest(approver, old.requestId);
    await prisma.approvalRequest.update({ where: { id: old.requestId }, data: { decidedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) } });
    const res = await request(app).get("/admin/approvals/mine").set(maker.headers);
    expect(res.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(old.requestId);
    const wider = await request(app).get("/admin/approvals/mine?recentDays=90").set(maker.headers);
    expect(wider.body.approvalRequests.map((r: { id: string }) => r.id)).toContain(old.requestId);
  });
});

describe("proposeManualMatch — two simultaneous proposals can't both pass", () => {
  it("exactly one of several parallel proposals for one deposit is accepted", async () => {
    const deposit = await createUnmatchedDeposit({ amount: 50000, reference: null });
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const investments = [];
    for (let i = 0; i < 4; i += 1) investments.push(await createPendingFundingInvestment(funded.investorProfile.id, "50000.00"));
    const makers = await Promise.all(investments.map(() => createAdminWith(["finance_admin"])));

    const results = await Promise.all(investments.map((inv, i) => proposeMatch(makers[i], deposit.reconciliation.id, inv.id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(results.length - 1);
    expect(await prisma.approvalRequest.count({ where: { entityType: "reconciliation", action: "manual_match", status: "pending" } })).toBe(1);
  });
});
