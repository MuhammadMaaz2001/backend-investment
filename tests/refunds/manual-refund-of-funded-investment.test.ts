import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { approveRequest, createAdminWith, createFundedInvestment, getRefund, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";

// A whole-payment refund of a funded, not-yet-activated investment, paid by hand, must leave the investment, its activation request, the deposit's
// reconciliation and the books exactly where the same refund paid through Airwallex leaves them: at approval, when it is paid, and when the bank
// sends it back. The two paths are run side by side and compared stage by stage.

const today = () => new Date().toISOString().slice(0, 10);
const balance = (investorId: string, accountType: "principal" | "pending_deposit") => getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

async function snapshot(investmentId: string, investorId: string, refundId: string, reconciliationId: string) {
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
  const activation = await prisma.approvalRequest.findMany({ where: { entityType: "investment", entityId: investmentId, action: "activate" }, select: { status: true }, orderBy: { createdAt: "asc" } });
  const events = await prisma.investmentEvent.findMany({ where: { investmentId }, orderBy: { createdAt: "asc" }, select: { type: true, fromStatus: true, toStatus: true } });
  const transactions = await prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId } });
  const ledger: { type: string; postings: string[] }[] = [];
  for (const t of transactions) {
    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId: t.id }, include: { account: true } });
    ledger.push({ type: t.type, postings: postings.map((p) => `${p.account.ownerType}:${p.account.accountType}:${p.direction}:${p.amount.toFixed(2)}`).sort() });
  }
  return {
    investmentStatus: investment.status,
    activationRequests: activation.map((a) => a.status),
    reconciliation: (await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId } })).status,
    principal: await balance(investorId, "principal"),
    pendingDeposit: await balance(investorId, "pending_deposit"),
    refund: (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    events: events.map((e) => `${e.type}:${e.fromStatus}>${e.toStatus}`),
    ledger: ledger.sort((a, b) => a.type.localeCompare(b.type)),
  };
}

type Stages = { approved: Awaited<ReturnType<typeof snapshot>>; paid: Awaited<ReturnType<typeof snapshot>>; returned: Awaited<ReturnType<typeof snapshot>> };
let throughAirwallex: Stages;

describe("a whole-payment refund of a funded, not-yet-activated investment", () => {
  it("(through Airwallex) approved, delivered, then returned by the bank", async () => {
    fakeAirwallex.setFee("13.27");
    const { investment, investorProfile, reconciliation } = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    const approved = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);

    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    await postSignedWebhook(app, buildTransferEvent("payout.transfer.paid", { transferId: transfer.id, requestId: transfer.requestId! }), { secret: env.AIRWALLEX_WEBHOOK_SECRET! });
    const paid = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);

    await postSignedWebhook(app, buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Beneficiary account closed" }), { secret: env.AIRWALLEX_WEBHOOK_SECRET! });
    const returned = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);
    throughAirwallex = { approved, paid, returned };

    expect(approved).toMatchObject({ investmentStatus: "cancelled", refund: "queued" });
    expect(paid).toMatchObject({ investmentStatus: "cancelled", refund: "completed", principal: "0.00", pendingDeposit: "0.00" });
    expect(returned).toMatchObject({ investmentStatus: "pending_approval", refund: "returned", principal: "50000.00", pendingDeposit: "50000.00", reconciliation: "matched" });
  });

  it("(paid by hand) leaves the investment, its activation request, the reconciliation and the books exactly as Airwallex does, at every stage", async () => {
    const { investment, investorProfile, reconciliation } = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    const paymentId = refund.paymentTransactionId!;
    expect((await request(app).post(`/admin/payments/outbound/${paymentId}/pay-manually`).set(maker.headers).send({})).status).toBe(200);

    // At approval the refund has already cancelled the investment, whichever way it will be paid.
    const approved = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);

    const raised = await request(app).post(`/admin/payments/outbound/${paymentId}/manual-paid`).set(maker.headers).send({ paidOn: today(), sendingAccount: "Operating account", fee: "13.27" });
    expect(raised.status).toBe(201);
    // Recording alone changes nothing: the investment stays cancelled and the refund stays queued until a second person confirms.
    expect(await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id)).toEqual(approved);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    const paid = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, action: "activate", status: "pending" } });
    const refused = await approveRequest(checker, activation.id);
    expect(refused.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("cancelled");

    const ret = await request(app).post(`/admin/payments/outbound/${paymentId}/manual-returned`).set(maker.headers).send({ returnedOn: today(), note: "Beneficiary account closed" });
    expect(ret.status).toBe(201);
    expect((await approveRequest(checker, ret.body.approvalRequest.id)).status).toBe(200);
    const returned = await snapshot(investment.id, investorProfile.id, refundId, reconciliation.id);

    expect(approved).toEqual(throughAirwallex.approved);
    expect(paid).toEqual(throughAirwallex.paid);
    expect(returned).toEqual(throughAirwallex.returned);

    // The activation request is not withdrawn on either path: it stays pending beside the cancelled investment (and is pending again, valid, once the
    // money is back). While the investment is cancelled it cannot be approved, whichever way the refund was paid.
    for (const stage of [approved, paid, returned]) expect(stage.activationRequests).toEqual(["pending"]);

    // Said plainly: cancelled once paid, and back to waiting for activation approval (money held) after the return.
    expect(paid).toMatchObject({ investmentStatus: "cancelled", refund: "completed", principal: "0.00", pendingDeposit: "0.00" });
    expect(returned).toMatchObject({ investmentStatus: "pending_approval", refund: "returned", principal: "50000.00", pendingDeposit: "50000.00", reconciliation: "matched" });
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("returned");
    await expectLedgerConsistent();
  });
});
