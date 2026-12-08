import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { registerApprovalAction } from "../../src/approvals/registry";
import { registerTestApprovalAction } from "../helpers/approvalActions";
import {
  createFundedInvestment,
  createAdminWith,
  raiseRefund,
  investmentRefundBody,
  approveRequest,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
} from "../factories/refunds";
import { prisma } from "../../src/lib/prisma";

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

// Slice 3/4 gap-closing work — every registered action must provide a subject resolver, enforced
// at registration, and the approval list/history/detail reads must show who a request is about.
// See CLAUDE.md's approvals entry.
describe("approvals — subject resolution", () => {
  it("registering an action without resolveSubjects fails", () => {
    expect(() =>
      registerApprovalAction({
        entityType: "ledger_adjustment",
        action: `no_resolver_${randomUUID()}`,
        raiserRoles: ["admin"],
        approverRoles: ["super_admin"],
        execute: async () => undefined,
      } as never),
    ).toThrow(/resolveSubjects/);
  });

  it("a real refund:send request's subject resolves on raise, list, history and detail — investor, investment, package, amount", async () => {
    const { investment, investorProfile, user } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const other = await createAdminWith(["super_admin"]);

    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);
    const requestId = raised.body.approvalRequestId as string;

    function assertSubject(subject: Record<string, unknown>) {
      expect(subject.investorId).toBe(investorProfile.id);
      expect(subject.investorName).toBe(investorProfile.fullName);
      expect(subject.investorEmail).toBe(user.email);
      expect(subject.investmentId).toBe(investment.id);
      expect(subject.internalRef).toBe(investment.internalRef);
      expect(subject.amount).toBe(investment.amountReceived!.toFixed(2));
      expect(subject.currency).toBe(investment.currency);
    }

    const list = await request(app).get("/admin/approvals").set(other.headers);
    const listRow = list.body.approvalRequests.find((r: { id: string }) => r.id === requestId);
    expect(listRow).toBeDefined();
    assertSubject(listRow.subject);

    const detail = await request(app).get(`/admin/approvals/${requestId}`).set(other.headers);
    assertSubject(detail.body.approvalRequest.subject);

    await approveRequest(other, requestId);
    const history = await request(app).get("/admin/approvals/history").set(other.headers);
    const historyRow = history.body.approvalRequests.find((r: { id: string }) => r.id === requestId);
    expect(historyRow).toBeDefined();
    assertSubject(historyRow.subject);
  });

  // Subject redaction for a viewer who can't read a request's contents is covered by
  // tests/approvals/content-visibility.test.ts (same contentRedacted:true scenario that file
  // already exercises for payload/remarks) — a registered action's own maker/approverRoles are
  // always a subset of who can read its contents, so there is no registered-action case where a
  // visibility-eligible viewer (maker/approver/super_admin) is ALSO denied read access; that only
  // happens for a retired, unregistered action, which content-visibility.test.ts already covers.

  it("two different manual-match proposals on the SAME reconciliation resolve to their own, different proposed investment — not each other's", async () => {
    // Exercises the fix for keying subjects by the approval request's own id, not entityId: a
    // rejected proposal followed by a new one naming a different investment must not bleed into
    // the first's history row.
    // Manual-match proposals only make sense against an investment still awaiting funds
    // (docs_signed/pending_funding) — createFundedInvestment ends in pending_approval, past that.
    const firstInvestor = await createInvestorWithPayoutAccount({ fullName: "Investor One" });
    const firstInvestment = await createPendingFundingInvestment(firstInvestor.investorProfile.id, "50000.00");
    const secondInvestor = await createInvestorWithPayoutAccount({ fullName: "Investor Two" });
    const secondInvestment = await createPendingFundingInvestment(secondInvestor.investorProfile.id, "60000.00");
    const first = { investment: firstInvestment };
    const second = { investment: secondInvestment };

    // Build an unmatched deposit, then propose it twice against two different investments.
    const unmatchedReconciliation = await prisma.reconciliation.create({
      data: {
        paymentTransactionId: (
          await prisma.paymentTransaction.create({
            data: { direction: "inbound", method: "wire_swift", amount: "1000.00", currency: "USD", status: "completed", createdAt: new Date() },
          })
        ).id,
        status: "exception",
        unmatchedReason: "no_reference",
      },
    });

    const proposer = await createAdminWith(["finance_admin"]);
    const confirmer1 = await createAdminWith(["admin"]);
    const rejecter = await createAdminWith(["super_admin"]);

    const firstProposal = await request(app)
      .post(`/admin/payments/reconciliations/${unmatchedReconciliation.id}/resolve`)
      .set(proposer.headers)
      .send({ investmentId: first.investment.id });
    expect(firstProposal.status).toBe(201);
    const firstRequestId = firstProposal.body.approvalRequest.id as string;
    await request(app).post(`/admin/approvals/${firstRequestId}/reject`).set(rejecter.headers).send({ remarks: "wrong investment" });

    const secondProposal = await request(app)
      .post(`/admin/payments/reconciliations/${unmatchedReconciliation.id}/resolve`)
      .set(proposer.headers)
      .send({ investmentId: second.investment.id });
    expect(secondProposal.status).toBe(201);
    const secondRequestId = secondProposal.body.approvalRequest.id as string;

    const history = await request(app).get("/admin/approvals/history").set(confirmer1.headers);
    const firstRow = history.body.approvalRequests.find((r: { id: string }) => r.id === firstRequestId);
    expect(firstRow.subject.internalRef).toBe(first.investment.internalRef);

    const pending = await request(app).get("/admin/approvals").set(confirmer1.headers);
    const secondRow = pending.body.approvalRequests.find((r: { id: string }) => r.id === secondRequestId);
    expect(secondRow.subject.internalRef).toBe(second.investment.internalRef);
  });
});

describe("approvals — viewerCanDecide", () => {
  it("false for the maker, false for a role that cannot approve, true for an eligible approver", async () => {
    const { entityType, action } = registerTestApprovalAction({
      raiserRoles: ["finance_admin"],
      approverRoles: ["admin", "super_admin"],
    });
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: wrongRole } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: approver } = await createAdmin({ roles: ["admin"] });

    const raised = await request(app)
      .post("/admin/approvals")
      .set(headersFor(maker.id, ["finance_admin"]))
      .send({ entityType, action, entityId: randomUUID() });
    const requestId = raised.body.approvalRequest.id as string;

    const asMaker = await request(app).get(`/admin/approvals/${requestId}`).set(headersFor(maker.id, ["finance_admin"]));
    expect(asMaker.body.approvalRequest.viewerCanDecide).toBe(false);
    expect(asMaker.body.approvalRequest.viewerCannotDecideReason).toMatch(/raised this request/);

    // compliance_admin holds no approverRole for this action AND isn't eligible under the
    // broader visibility rule either (not maker, not super_admin) — so it 404s rather than
    // showing a redacted viewerCanDecide:false. Confirmed separately in approvals/reads.test.ts;
    // here we instead show the same role is false from the pending list's perspective (absent).
    const pendingAsWrongRole = await request(app).get("/admin/approvals").set(headersFor(wrongRole.id, ["compliance_admin"]));
    expect(pendingAsWrongRole.body.approvalRequests.map((r: { id: string }) => r.id)).not.toContain(requestId);

    const asApprover = await request(app).get(`/admin/approvals/${requestId}`).set(headersFor(approver.id, ["admin"]));
    expect(asApprover.body.approvalRequest.viewerCanDecide).toBe(true);
    expect(asApprover.body.approvalRequest.viewerCannotDecideReason).toBeNull();

    // Once approver decides, a second eligible approver sees viewerCanDecide: false ("already decided")
    // only if required approvals > 1; this action needs just 1, so it's now terminal for everyone.
    await request(app).post(`/admin/approvals/${requestId}/approve`).set(headersFor(approver.id, ["admin"])).send({});
    const { user: anotherApprover } = await createAdmin({ roles: ["super_admin"] });
    const afterDecided = await request(app).get(`/admin/approvals/${requestId}`).set(headersFor(anotherApprover.id, ["super_admin"]));
    expect(afterDecided.body.approvalRequest.viewerCanDecide).toBe(false);
    expect(afterDecided.body.approvalRequest.viewerCannotDecideReason).toMatch(/already been decided/);
  });
});
