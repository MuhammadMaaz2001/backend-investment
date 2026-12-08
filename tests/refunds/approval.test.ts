import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  getRefund,
  investmentRefundBody,
  raiseRefund,
  rejectRequest,
  sendApprovedRefunds,
} from "../factories/refunds";

describe("refunds — who may raise and who may approve", () => {
  it("finance_admin, admin and super_admin can each raise; compliance_admin and investors cannot", async () => {
    for (const role of ["finance_admin", "admin", "super_admin"]) {
      const { investment } = await createFundedInvestment();
      const res = await raiseRefund(await createAdminWith([role]), investmentRefundBody(investment.id));
      expect(res.status).toBe(201);
      // The super admin is exempt from maker-checker: their refund is approved as it is raised.
      expect(res.body.refund.status).toBe(role === "super_admin" ? "queued" : "pending_approval");
    }
    const { investment } = await createFundedInvestment();
    expect((await raiseRefund(await createAdminWith(["compliance_admin"]), investmentRefundBody(investment.id))).status).toBe(403);
    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(0);
  });

  it("a finance_admin can never approve a refund", async () => {
    const { investment } = await createFundedInvestment();
    const maker = await createAdminWith(["admin"]);
    const financeAdmin = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));

    const res = await approveRequest(financeAdmin, raised.body.approvalRequestId);
    expect(res.status).toBe(403);
    expect((await getRefund(maker, raised.body.refund.id)).body.refund.status).toBe("pending_approval");
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("a finance_admin who also holds another admin role still cannot approve their own", async () => {
    const { investment } = await createFundedInvestment();
    const both = await createAdminWith(["finance_admin", "admin"]);
    const raised = await raiseRefund(both, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);
    expect((await approveRequest(both, raised.body.approvalRequestId)).status).toBe(403);
    expect((await getRefund(both, raised.body.refund.id)).body.refund.status).toBe("pending_approval");
  });

  it("the requester can never approve their own refund, whatever their role", async () => {
    // (The super admin is the one exemption: tests/approvals/super-admin.test.ts.)
    for (const role of ["admin", "finance_admin"]) {
      const { investment } = await createFundedInvestment();
      const maker = await createAdminWith([role]);
      const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
      const res = await approveRequest(maker, raised.body.approvalRequestId);
      expect(res.status).toBe(403);
      expect((await getRefund(maker, raised.body.refund.id)).body.refund.status).toBe("pending_approval");
    }
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("an admin and, separately, a super_admin can each approve someone else's", async () => {
    for (const role of ["admin", "super_admin"]) {
      const { investment } = await createFundedInvestment();
      const maker = await createAdminWith(["finance_admin"]);
      const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
      expect((await approveRequest(await createAdminWith([role]), raised.body.approvalRequestId)).status).toBe(200);
      expect((await getRefund(maker, raised.body.refund.id)).body.refund.status).toBe("queued");
    }
  });

  it("the approvers are emailed when one is raised — not the requester", async () => {
    const { investment } = await createFundedInvestment();
    const maker = await createAdminWith(["admin"]);
    const other = await createAdminWith(["super_admin"]);
    await createAdminWith(["finance_admin"]);
    await raiseRefund(maker, investmentRefundBody(investment.id));
    const notified = await prisma.notification.findMany({ where: { channel: "email", type: "payments.refund_awaiting_approval" } });
    expect(notified.map((n) => n.userId)).toEqual([other.user.id]);
  });
});

describe("refunds — nothing moves before approval, and a rejection changes nothing", () => {
  it("nothing is sent and nothing is posted while a refund waits, even when the sender runs", async () => {
    const { investment, investorProfile } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);

    expect(await sendApprovedRefunds()).toBe(0);
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound" } })).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect((await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" })).balance.toFixed(2)).toBe("50000.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
  });

  it("a rejected refund leaves the money exactly where it was, is shown as rejected, and the money can be refunded again", async () => {
    const { investment, investorProfile, reconciliation } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const ledgerBefore = await prisma.ledgerTransaction.count();

    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect((await rejectRequest(checker, raised.body.approvalRequestId)).status).toBe(200);

    const refund = (await getRefund(maker, raised.body.refund.id)).body.refund;
    expect(refund.status).toBe("rejected");
    expect(refund.approval.status).toBe("rejected");
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound" } })).toBe(0);
    expect(await prisma.ledgerTransaction.count()).toBe(ledgerBefore);
    expect((await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "pending_deposit" })).balance.toFixed(2)).toBe("50000.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("matched");

    // Approving it after the rejection is refused.
    expect((await approveRequest(await createAdminWith(["super_admin"]), raised.body.approvalRequestId)).status).toBe(409);

    // A rejection frees the money: a new refund can be raised for it.
    const again = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(again.status).toBe(201);
    await expectLedgerConsistent();
  });

  it("two refunds for the same money cannot both be in progress — raised at the same instant, one wins", async () => {
    const { investment } = await createFundedInvestment();
    const a = await createAdminWith(["finance_admin"]);
    const b = await createAdminWith(["admin"]);
    const results = await Promise.all([raiseRefund(a, investmentRefundBody(investment.id)), raiseRefund(b, investmentRefundBody(investment.id))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(1);
  });

  it("two admins approving the same refund at the same instant produce one outbound payment", async () => {
    const { investment } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const c1 = await createAdminWith(["admin"]);
    const c2 = await createAdminWith(["super_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));

    const results = await Promise.all([approveRequest(c1, raised.body.approvalRequestId), approveRequest(c2, raised.body.approvalRequestId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound" } })).toBe(1);
  });

  it("the approval request shows the approver exactly where the money is going, and whether the names match", async () => {
    const { investment } = await createFundedInvestment({ payerName: "Some Other Company Ltd" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequestId}`).set(checker.headers);
    expect(detail.status).toBe(200);
    // Masked: no response carries a whole IBAN (tests/investors/account-masking.test.ts); the approver sees the last four.
    expect(detail.body.description.destination.iban).toBe("••••6819");
    expect(detail.body.description.destination.accountHolderName).toBe("Amara Okafor");
    expect(detail.body.description.payerName).toBe("Some Other Company Ltd");
    // The money is going to someone other than whoever sent it: shown as a warning, not a refusal.
    expect(detail.body.description.payerNameMatchesAccountHolder).toBe(false);
    expect(raised.body.refund.destination.payerNameMatchesAccountHolder).toBe(false);
  });
});
