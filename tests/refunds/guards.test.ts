import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { buildDepositReversedEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createPendingFundingInvestment,
  createInvestorWithPayoutAccount,
  createUnmatchedDeposit,
  getRefund,
  investmentRefundBody,
  raiseAndApprove,
  raiseRefund,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

const senderAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" };

describe("once a refund is approved, nothing else can claim the money", () => {
  it("the investment's own activation can no longer be approved — the investment is cancelled, not activated", async () => {
    const { investment, investorProfile } = await createFundedInvestment();
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));

    const res = await approveRequest(await createAdminWith(["super_admin"]), activation.id);
    expect(res.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("cancelled");
    expect(await prisma.ledgerTransaction.count({ where: { type: "investment_activation", sourceId: investment.id } })).toBe(0);
    expect(investorProfile.id).toBeTruthy();
  });

  it("and the reverse: an activation approved first means the refund can no longer be approved", async () => {
    const { investment } = await createFundedInvestment();
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);

    expect((await approveRequest(await createAdminWith(["admin"]), activation.id)).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("active");

    const res = await approveRequest(await createAdminWith(["super_admin"]), raised.body.approvalRequestId);
    expect(res.status).toBe(409);
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound" } })).toBe(0);
    await expectLedgerConsistent();
  });

  it("an activated investment can't be refunded here at all", async () => {
    const { investment } = await createFundedInvestment();
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    await approveRequest(await createAdminWith(["admin"]), activation.id);

    const res = await raiseRefund(await createAdminWith(["finance_admin"]), investmentRefundBody(investment.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("already active");
  });

  it("an investment that hasn't been funded has nothing to refund", async () => {
    const inv = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(inv.investorProfile.id);
    const res = await raiseRefund(await createAdminWith(["finance_admin"]), investmentRefundBody(investment.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("waiting for the investor's payment");
  });

  it("a deposit awaiting a manual match can't also be refunded, and one approved for refund can't then be matched", async () => {
    const { reconciliation } = await createUnmatchedDeposit();
    const target = await createPendingFundingInvestment((await createInvestorWithPayoutAccount()).investorProfile.id);
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // A match is proposed first: a refund can't be raised over it.
    const proposal = await request(app).post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`).set(maker.headers).send({ investmentId: target.id });
    expect(proposal.status).toBe(201);
    const blocked = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: senderAccount }));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain("waiting for confirmation");

    // Reject the match; the refund can now go ahead, and once approved the deposit can't be matched.
    await request(app).post(`/admin/approvals/${proposal.body.approvalRequest.id}/reject`).set(checker.headers).send({ remarks: "Return it instead" });
    await raiseAndApprove(maker, checker, reconciliationRefundBody(reconciliation.id, { bankAccount: senderAccount }));
    const late = await request(app).post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`).set(maker.headers).send({ investmentId: target.id });
    expect(late.status).toBe(409);
  });

  it("a match that was proposed before the refund was approved can no longer be confirmed", async () => {
    const { reconciliation } = await createUnmatchedDeposit();
    const target = await createPendingFundingInvestment((await createInvestorWithPayoutAccount()).investorProfile.id);
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // Refund raised first (allowed), then a match is proposed over it, then the refund is approved.
    const raised = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: senderAccount }));
    const proposal = await request(app).post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`).set(maker.headers).send({ investmentId: target.id });
    expect(proposal.status).toBe(201);
    expect((await approveRequest(checker, raised.body.approvalRequestId)).status).toBe(200);

    const confirm = await approveRequest(await createAdminWith(["super_admin"]), proposal.body.approvalRequest.id);
    expect(confirm.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("pending_funding");
    await expectLedgerConsistent();
  });
});

describe("the bank taking a deposit back after it has been refunded", () => {
  it("is flagged to every finance admin, and changes no ledger entry", async () => {
    const { investment, depositId, reconciliation } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    await sendApprovedRefunds();
    const ledgerBefore = await prisma.ledgerTransaction.count();

    const event = buildDepositReversedEvent({ depositId, amount: 50000, reference: investment.internalRef });
    expect((await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);

    expect(await prisma.ledgerTransaction.count()).toBe(ledgerBefore);
    const rec = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id }, include: { paymentTransaction: true } });
    expect(rec.paymentTransaction.status).toBe("reversed");
    expect(rec.status).toBe("refunded");
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.deposit_reversed_after_refund" } })).toBeGreaterThan(0);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("sent");
    const logged = await prisma.airwallexWebhookEvent.findFirstOrThrow({ where: { eventName: "deposit.reversed" } });
    expect(logged.outcome).toBe("reversed_after_refund");

    // Delivered again: nothing more happens.
    const notificationsBefore = await prisma.notification.count({ where: { channel: "email", type: "payments.deposit_reversed_after_refund" } });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.deposit_reversed_after_refund" } })).toBe(notificationsBefore);
    expect(await prisma.ledgerTransaction.count()).toBe(ledgerBefore);
    await expectLedgerConsistent();
  });

  it("also for a refund that has been approved but not yet sent: the money is not sent on top of a reversal it would double", async () => {
    const { depositId, reconciliation } = await createUnmatchedDeposit({ amount: 5000 });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, reconciliationRefundBody(reconciliation.id, { bankAccount: senderAccount }));

    const event = buildDepositReversedEvent({ depositId, amount: 5000, reference: null });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    // The hold is NOT released a second time (that would drive suspense negative); a person is told.
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed_from_suspense" } })).toBe(0);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.deposit_reversed_after_refund" } })).toBeGreaterThan(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });
});

describe("what the admin screens read", () => {
  it("the reconciliation and the investment show the refund in force, and the refund list filters", async () => {
    const { investment, reconciliation } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));

    const rec = await request(app).get(`/admin/payments/reconciliations/${reconciliation.id}`).set(maker.headers);
    expect(rec.body.reconciliation.refund).toEqual({ id: raised.body.refund.id, status: "pending_approval", sourceType: "investment" });
    const inv = await request(app).get(`/admin/investments/${investment.id}`).set(maker.headers);
    expect(inv.body.investment.refund).toEqual({ id: raised.body.refund.id, status: "pending_approval", sourceType: "investment" });

    const byStatus = await request(app).get("/admin/refunds?status=pending_approval").set(maker.headers);
    expect(byStatus.body.total).toBe(1);
    expect((await request(app).get("/admin/refunds?status=completed").set(maker.headers)).body.total).toBe(0);
    expect((await request(app).get(`/admin/refunds?investmentId=${investment.id}`).set(maker.headers)).body.refunds[0].id).toBe(raised.body.refund.id);

    // A rejected refund no longer shows as in force.
    await request(app).post(`/admin/approvals/${raised.body.approvalRequestId}/reject`).set((await createAdminWith(["admin"])).headers).send({ remarks: "No" });
    const after = await request(app).get(`/admin/investments/${investment.id}`).set(maker.headers);
    expect(after.body.investment.refund).toBeNull();
  });

  it("only payments admins can read or act on refunds", async () => {
    const { investment } = await createFundedInvestment();
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await request(app).get("/admin/refunds").set(compliance.headers)).status).toBe(403);
    expect((await request(app).get(`/admin/refunds/preview?sourceType=investment&sourceId=${investment.id}`).set(compliance.headers)).status).toBe(403);
    expect((await request(app).get("/admin/refunds")).status).toBe(401);
  });
});
