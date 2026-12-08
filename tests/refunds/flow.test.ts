import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  ADDRESS,
  INVESTOR_BANK,
  createAdminWith,
  createFundedInvestment,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  createUnmatchedDeposit,
  deliverDeposit,
  getRefund,
  investmentRefundBody,
  raiseAndApprove,
  raiseRefund,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

const platform = (accountType: "suspense" | "manual_adjustment" | "bricketx_bank_fee_expense") =>
  getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType }).then((b) => b.balance.toFixed(2));
const investor = (investorId: string, accountType: "principal" | "pending_deposit" | "locked_principal") =>
  getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

async function ledgerTypesFor(refundId: string) {
  const rows = await prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId }, orderBy: { createdAt: "asc" }, include: { postings: { include: { account: true } } } });
  return rows;
}

describe("refunds — an investor's funded payment, end to end", () => {
  it("raise -> a different admin approves -> sent -> settled, with the ledger checked at every step", async () => {
    const { investment, investorProfile, reconciliation } = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // Funded: the deposit is on the investor's books.
    expect(await investor(investorProfile.id, "principal")).toBe("50000.00");
    expect(await investor(investorProfile.id, "pending_deposit")).toBe("50000.00");
    expect(investment.status).toBe("pending_approval");

    // Raise: an approval request exists, nothing is sent, nothing moves.
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);
    expect(raised.body.refund.status).toBe("pending_approval");
    expect(raised.body.refund.amount).toBe("50000.00");
    expect(raised.body.refund.destination.source).toBe("investor_account");
    expect(raised.body.refund.destination.accountHolderName).toBe("Amara Okafor");
    expect(raised.body.refund.destination.accountReference).toBe("••••6819"); // masked
    const refundId = raised.body.refund.id as string;
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await investor(investorProfile.id, "principal")).toBe("50000.00");
    expect(await sendApprovedRefunds()).toBe(0); // nothing approved, nothing to send
    expect(fakeAirwallex.createCalls).toHaveLength(0);

    // Approve (a different admin): the refund is queued and the money is claimed, but NOT sent and
    // the ledger has not moved — the money has not left yet.
    const approved = await request(app).post(`/admin/approvals/${raised.body.approvalRequestId}/approve`).set(checker.headers).send({});
    expect(approved.status).toBe(200);
    let refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("queued");
    expect(refund.payment.status).toBe("pending");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("cancelled");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("refunded");
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await investor(investorProfile.id, "principal")).toBe("50000.00");
    expect(await ledgerTypesFor(refundId)).toHaveLength(0);
    await expectLedgerConsistent();

    // Send (what the background sweeper does): Airwallex accepts it.
    expect(await sendApprovedRefunds()).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    const sent = fakeAirwallex.createCalls[0];
    expect(sent.amount.toFixed(2)).toBe("50000.00"); // the FULL amount owed — the fee is not taken from it
    expect(sent.currency).toBe("USD");
    expect(sent.beneficiary.accountHolderName).toBe("Amara Okafor");
    expect(sent.beneficiary.iban).toBe(INVESTOR_BANK.iban);
    expect(sent.beneficiary.address.city).toBe(ADDRESS.city);
    expect(sent.reference).toBe(`Investment Portal refund ${investment.internalRef}`);

    refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("sent");
    expect(refund.payment.status).toBe("submitted");
    expect(refund.payment.bankFee).toBe("13.27");
    expect(refund.payment.airwallexTransferId).toBe(fakeAirwallex.transfers[0].id);

    // The postings: the investor's deposit is cleared, the fee is the company's own expense.
    expect(await investor(investorProfile.id, "principal")).toBe("0.00");
    expect(await investor(investorProfile.id, "pending_deposit")).toBe("0.00");
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27");
    const txs = await ledgerTypesFor(refundId);
    expect(txs.map((t) => t.type)).toEqual(["refund_sent", "bank_fee"]);
    // The refund's entry names who raised and who approved it; the bank's fee on the transfer is no one's decision.
    expect([txs[0].maker, txs[0].checker]).toEqual([maker.user.id, checker.user.id]);
    expect([txs[1].maker, txs[1].checker]).toEqual([null, null]);
    const principalTx = txs[0];
    expect(principalTx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort()).toEqual([
      "credit investor.pending_deposit 50000.00",
      "debit investor.principal 50000.00",
    ]);
    const feeTx = txs[1];
    expect(feeTx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort()).toEqual([
      "credit platform.manual_adjustment 13.27",
      "debit platform.bricketx_bank_fee_expense 13.27",
    ]);
    await expectLedgerConsistent();

    // The investor is told, without an amount.
    const notified = await prisma.notification.findMany({ where: { type: "investment.refund_sent" } });
    expect(notified).toHaveLength(1);

    // Settlement webhook: completed. No further postings.
    const paid = buildTransferEvent("payout.transfer.paid", { transferId: fakeAirwallex.transfers[0].id, requestId: sent.requestId });
    expect((await postSignedWebhook(app, paid, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);
    refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("completed");
    expect(refund.payment.status).toBe("completed");
    expect(refund.payment.completedAt).not.toBeNull();
    expect(await ledgerTypesFor(refundId)).toHaveLength(2);
    // Redelivering it changes nothing.
    expect((await postSignedWebhook(app, paid, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);
    expect(await ledgerTypesFor(refundId)).toHaveLength(2);
    await expectLedgerConsistent();
  });

  it("an overpayment is refunded in full too — the amount is what actually arrived", async () => {
    const { investment, investorProfile } = await createFundedInvestment({ principal: "50000.00", amount: 50250 });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["super_admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect(fakeAirwallex.createCalls[0].amount.toFixed(2)).toBe("50250.00");
    expect((await getRefund(maker, refundId)).body.refund.amount).toBe("50250.00");
    expect(await investor(investorProfile.id, "principal")).toBe("0.00");
    expect(await investor(investorProfile.id, "pending_deposit")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("a funding shortfall too big to absorb can be refunded", async () => {
    const { investment } = await createFundedInvestment({ principal: "50000.00", amount: 49000 });
    expect(investment.status).toBe("funding_shortfall");
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect(fakeAirwallex.createCalls[0].amount.toFixed(2)).toBe("49000.00");
    await expectLedgerConsistent();
  });
});

describe("refunds — a deposit held in suspense", () => {
  it("with no investor known: goes back to its sender, and clears the suspense hold (worked example)", async () => {
    const { reconciliation } = await createUnmatchedDeposit({ amount: 12345.67, payerName: "Jane Q Sender" });
    expect(reconciliation.status).toBe("exception");
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // Held: 12,345.67 in suspense against the manual_adjustment plug.
    expect(await platform("suspense")).toBe("12345.67");
    expect(await platform("manual_adjustment")).toBe("-12345.67");

    // The preview says what is needed: no investor -> the sender's account, holder must match.
    const preview = await request(app).get(`/admin/refunds/preview?sourceType=reconciliation&sourceId=${reconciliation.id}`).set(maker.headers);
    expect(preview.status).toBe(200);
    expect(preview.body.canRaise).toBe(true);
    expect(preview.body.destination.mode).toBe("admin_supplied");
    expect(preview.body.payerName).toBe("Jane Q Sender");
    expect(preview.body.investor).toBeNull();

    const bankAccount = { entityType: "individual", firstName: "Jane Q.", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" };

    // No account supplied, or one for a different person: refused, nothing created.
    const missing = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id));
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("REFUND_DESTINATION_REQUIRED");
    const wrongPerson = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: { ...bankAccount, firstName: "Someone", lastName: "Else" } }));
    expect(wrongPerson.status).toBe(422);
    expect(wrongPerson.body.error.code).toBe("REFUND_PAYER_MISMATCH");
    expect(await prisma.refund.count()).toBe(0);

    // The sender's name written slightly differently is still the sender.
    const { refundId } = await raiseAndApprove(maker, checker, reconciliationRefundBody(reconciliation.id, { bankAccount }));
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await platform("suspense")).toBe("12345.67"); // still held until the bank accepts it
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("refunded");

    await sendApprovedRefunds();
    expect(fakeAirwallex.createCalls[0].amount.toFixed(2)).toBe("12345.67");
    expect(fakeAirwallex.createCalls[0].beneficiary.accountHolderName).toBe("Jane Q. Sender");
    expect(fakeAirwallex.createCalls[0].reference).toBe("Investment Portal refund");

    // After: suspense is empty; the plug nets to the fee alone; the fee is the company's expense.
    expect(await platform("suspense")).toBe("0.00");
    expect(await platform("manual_adjustment")).toBe("-13.27");
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27");
    const txs = await ledgerTypesFor(refundId);
    expect(txs.map((t) => t.type)).toEqual(["refund_sent", "bank_fee"]);
    // The refund's entry names who raised and who approved it; the bank's fee on the transfer is no one's decision.
    expect([txs[0].maker, txs[0].checker]).toEqual([maker.user.id, checker.user.id]);
    expect([txs[1].maker, txs[1].checker]).toEqual([null, null]);
    expect(txs[0].postings.map((p) => `${p.direction} platform.${p.account.accountType} ${p.amount.toFixed(2)}`).sort()).toEqual([
      "credit platform.suspense 12345.67",
      "debit platform.manual_adjustment 12345.67",
    ]);
    await expectLedgerConsistent();
  });

  it("with an investor known (a payment far below the agreed amount): goes to the investor's own account, and a different account is refused", async () => {
    const inv = await createInvestorWithPayoutAccount({ fullName: "Amara Okafor" });
    const investment = await createPendingFundingInvestment(inv.investorProfile.id, "50000.00");
    const { reconciliation } = await deliverDeposit({ amount: 10000, reference: investment.internalRef, payerName: "Amara Okafor" });
    expect(reconciliation.status).toBe("mismatched");
    expect(reconciliation.unmatchedReason).toBe("amount_far_off");
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    const preview = await request(app).get(`/admin/refunds/preview?sourceType=reconciliation&sourceId=${reconciliation.id}`).set(maker.headers);
    expect(preview.body.destination.mode).toBe("investor_account");
    expect(preview.body.investor.name).toBe("Amara Okafor");
    expect(preview.body.destination.investorAccount.accountReference).toBe("••••6819");

    const steered = await raiseRefund(
      maker,
      reconciliationRefundBody(reconciliation.id, {
        bankAccount: { entityType: "individual", firstName: "Amara", lastName: "Okafor", bankName: "Other Bank", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" },
      }),
    );
    expect(steered.status).toBe(422);
    expect(steered.body.error.code).toBe("REFUND_ACCOUNT_NOT_ALLOWED");

    const { refundId } = await raiseAndApprove(maker, checker, reconciliationRefundBody(reconciliation.id, { beneficiaryAddress: undefined })); // an investor's refund takes the address from their own account
    await sendApprovedRefunds();
    const call = fakeAirwallex.createCalls[0];
    expect(call.beneficiary.iban).toBe(INVESTOR_BANK.iban);
    expect(call.amount.toFixed(2)).toBe("10000.00");
    expect(call.reference).toBe(`Investment Portal refund ${investment.internalRef}`);
    expect(await platform("suspense")).toBe("0.00");
    // The investor's own accounts were never touched — this money was never on their books.
    expect(await investor(inv.investorProfile.id, "principal")).toBe("0.00");
    expect((await getRefund(maker, refundId)).body.refund.investorName).toBe("Amara Okafor");
    await expectLedgerConsistent();
  });

  it("an investor who has not added a complete payout account cannot be refunded to yet — and is told what is missing", async () => {
    const inv = await createInvestorWithPayoutAccount({ bank: { bankName: "National Westminster Bank", country: "GB" } });
    const investment = await createPendingFundingInvestment(inv.investorProfile.id, "50000.00");
    const { reconciliation } = await deliverDeposit({ amount: 10000, reference: investment.internalRef });
    const maker = await createAdminWith(["finance_admin"]);

    const preview = await request(app).get(`/admin/refunds/preview?sourceType=reconciliation&sourceId=${reconciliation.id}`).set(maker.headers);
    expect(preview.body.canRaise).toBe(false);
    expect([...preview.body.destination.missing].sort()).toEqual(["Account number or IBAN", "SWIFT/BIC code"]);

    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { beneficiaryAddress: undefined }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
    expect([...res.body.error.details.missing].sort()).toEqual(["Account number or IBAN", "SWIFT/BIC code"]);
    expect(await prisma.refund.count()).toBe(0);
  });

  it("a deposit that is not held (already matched to an investment) can't be refunded from here — the investment is refunded instead", async () => {
    const { reconciliation } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("refund the investment instead");
  });

  it("a deposit in another currency is refused rather than refunded in the wrong currency", async () => {
    const { reconciliation } = await createUnmatchedDeposit({ currency: "EUR" });
    const maker = await createAdminWith(["finance_admin"]);
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "B", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" } }));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("US dollar");
  });
});
