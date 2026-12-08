import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { overpaymentSummary } from "../../src/refunds/summary";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  createActivatedOverpaidInvestment,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  getRefund,
  investmentRefundBody,
  overpaymentRefundBody,
  raiseAndApprove,
  raiseRefund,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

// A transfer the bank reported delivered can still fail afterwards (a bank return, sometimes weeks
// later). That event must never be ignored: the refund's ledger entry is reversed, the investment and
// the deposit are put back, the bank's reason is kept, payments admins are told once, and a new refund
// can be raised. A repeat of the event changes nothing.

const platform = (accountType: "suspense" | "manual_adjustment" | "bricketx_bank_fee_expense") =>
  getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType }).then((b) => b.balance.toFixed(2));
const investorBalance = (investorId: string, accountType: "principal" | "pending_deposit") =>
  getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

const deliver = (event: unknown) => postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
const returnedAlerts = () => prisma.notification.count({ where: { channel: "email", type: "payments.refund_returned" } });
const ledgerTypes = async (refundId: string) => (await prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId }, orderBy: { createdAt: "asc" } })).map((t) => t.type);

/** Raises, approves, sends and settles a refund; returns what a late failure needs. */
async function settledRefund(body: (admin: Awaited<ReturnType<typeof createAdminWith>>) => Record<string, unknown>) {
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { refundId } = await raiseAndApprove(maker, checker, body(maker));
  await sendApprovedRefunds();
  const transfer = fakeAirwallex.transfers[0];
  expect((await deliver(buildTransferEvent("payout.transfer.paid", { transferId: transfer.id, requestId: transfer.requestId! }))).status).toBe(200);
  expect((await getRefund(maker, refundId)).body.refund.status).toBe("completed");
  return { maker, checker, refundId, transfer };
}

describe("a refund the bank returns after reporting it delivered", () => {
  it("an investment's refund: the ledger entry is reversed once, the investment is put back, the bank's reason is kept, admins are told once, and a repeat changes nothing", async () => {
    const { investment, investorProfile, reconciliation } = await createFundedInvestment({ principal: "50000.00" });
    const { maker, refundId, transfer } = await settledRefund(() => investmentRefundBody(investment.id));

    // As sent and settled: the investor's deposit is cleared, the fee is the company's.
    expect(await investorBalance(investorProfile.id, "principal")).toBe("0.00");
    expect(await investorBalance(investorProfile.id, "pending_deposit")).toBe("0.00");
    expect(await ledgerTypes(refundId)).toEqual(["refund_sent", "bank_fee"]);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("cancelled");
    expect(await returnedAlerts()).toBe(0);

    // The bank takes it back.
    const failed = buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Beneficiary account closed" });
    expect((await deliver(failed)).status).toBe(200);

    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("returned");
    expect(refund.statusText).toContain("returned");
    expect(refund.payment.status).toBe("failed");
    expect(refund.failure.reason).toContain("Beneficiary account closed");
    expect(refund.failure.reason).toContain("delivered");
    expect(refund.actions).toEqual({ canRetry: false, canCancel: false });

    // Everything is back where it was before the refund; the bank fee stays spent.
    expect(await investorBalance(investorProfile.id, "principal")).toBe("50000.00");
    expect(await investorBalance(investorProfile.id, "pending_deposit")).toBe("50000.00");
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27");
    expect(await ledgerTypes(refundId)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("matched");
    const events = await prisma.investmentEvent.findMany({ where: { investmentId: investment.id }, orderBy: { createdAt: "asc" } });
    expect(events.at(-1)).toMatchObject({ type: "refund_returned", fromStatus: "cancelled", toStatus: "pending_approval", actorKind: "system" });
    expect(await prisma.auditLog.count({ where: { action: "refund_returned", entityId: refundId } })).toBe(1);
    await expectLedgerConsistent();

    // Payments admins are told, once each (the maker is a finance admin, the checker an admin).
    expect(await returnedAlerts()).toBe(2);

    // The same event again, and a different event about the same transfer: nothing changes.
    expect((await deliver(failed)).status).toBe(200);
    const cancelled = buildTransferEvent("payout.transfer.cancelled", { transferId: transfer.id, requestId: transfer.requestId! });
    expect((await deliver(cancelled)).status).toBe(200);
    expect(await ledgerTypes(refundId)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    expect(await investorBalance(investorProfile.id, "principal")).toBe("50000.00");
    expect(await returnedAlerts()).toBe(2);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("returned");
    await expectLedgerConsistent();

    // The refund can be raised again (the one-active-refund guard no longer counts the returned one).
    const again = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(again.status).toBe(201);
    expect(again.body.refund.status).toBe("pending_approval");
    expect(again.body.refund.id).not.toBe(refundId);
  });

  it("two deliveries of the event at the same moment still reverse the ledger once", async () => {
    const { investment, investorProfile } = await createFundedInvestment({ principal: "50000.00" });
    const { refundId, transfer } = await settledRefund(() => investmentRefundBody(investment.id));

    const failed = buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Returned by the beneficiary bank" });
    const [a, b] = await Promise.all([deliver(failed), deliver(failed)]);
    expect([a.status, b.status].every((s) => s === 200 || s === 409 || s === 500)).toBe(true);
    // Whatever the loser answered, Airwallex redelivers it; the second delivery is then a no-op.
    expect((await deliver(failed)).status).toBe(200);

    expect(await ledgerTypes(refundId)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    expect(await investorBalance(investorProfile.id, "principal")).toBe("50000.00");
    expect(await returnedAlerts()).toBe(2);
    await expectLedgerConsistent();
  });

  it("a deposit refunded to its sender: the money is held in suspense again and the deposit can be refunded anew", async () => {
    const { reconciliation } = await createUnmatchedDeposit({ amount: 12345.67, payerName: "Jane Q Sender" });
    const bankAccount = { entityType: "individual", firstName: "Jane Q.", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" };
    expect(await platform("suspense")).toBe("12345.67");

    const { maker, refundId, transfer } = await settledRefund(() => reconciliationRefundBody(reconciliation.id, { bankAccount }));
    expect(await platform("suspense")).toBe("0.00");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("refunded");

    const failed = buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Account number does not exist" });
    expect((await deliver(failed)).status).toBe(200);

    expect(await platform("suspense")).toBe("12345.67"); // held again, exactly as before
    expect(await platform("manual_adjustment")).toBe("-12358.94"); // the held amount plus the fee's balancing entry, which stays
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("exception");
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("returned");
    await expectLedgerConsistent();

    const again = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount }));
    expect(again.status).toBe(201);
  });

  it("an overpayment's excess: the investment stays active and untouched; only the excess goes back to suspense and can be refunded again", async () => {
    const { investment, investorProfile, reconciliation } = await createActivatedOverpaidInvestment({ principal: "50000.00", excess: 500 });
    expect((await overpaymentSummary(investment.id))?.state).toBe("held");
    const categoryIds = (await prisma.investmentAllocation.findMany({ where: { investmentId: investment.id } })).map((a) => a.categoryId);
    const investorAccounts = async () => ({
      principal: await investorBalance(investorProfile.id, "principal"),
      pending: await investorBalance(investorProfile.id, "pending_deposit"),
      locked: (await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" })).balance.toFixed(2),
      categories: await Promise.all(categoryIds.map((id) => getAccountBalance({ ownerType: "category", ownerId: id, accountType: "category_allocation" }).then((b) => b.balance.toFixed(2)))),
    });
    const investmentEvents = () => prisma.investmentEvent.count({ where: { investmentId: investment.id } });
    const suspenseHeld = await platform("suspense");

    const { maker, refundId, transfer } = await settledRefund(() => overpaymentRefundBody(investment.id));
    expect((await overpaymentSummary(investment.id))?.state).toBe("refunded");
    const suspenseAfterRefund = await platform("suspense");
    const accountsBefore = await investorAccounts();
    const eventsBefore = await investmentEvents();
    const reconciliationBefore = (await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status;
    const investmentBefore = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });

    const failed = buildTransferEvent("payout.transfer.cancelled", { transferId: transfer.id, requestId: transfer.requestId! });
    expect((await deliver(failed)).status).toBe(200);

    // Only the excess moved: back into suspense, exactly as it was before the refund was sent.
    expect(Number(await platform("suspense")) - Number(suspenseAfterRefund)).toBe(500);
    expect(await platform("suspense")).toBe(suspenseHeld);
    expect(await ledgerTypes(refundId)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("returned");

    // The investment is active and nothing about it changed: same row, no event, same investor and category balances, same deposit reconciliation.
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).toEqual(investmentBefore);
    expect(investmentBefore.status).toBe("active");
    expect(await investmentEvents()).toBe(eventsBefore);
    expect(await investorAccounts()).toEqual(accountsBefore);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe(reconciliationBefore);

    // The excess is refundable again: listed as still to refund, and a new refund can be raised for it.
    expect((await overpaymentSummary(investment.id))?.state).toBe("held");
    const listed = await request(app).get("/admin/investments?overpaymentToRefund=true").set(maker.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.investments.map((i: { id: string }) => i.id)).toContain(investment.id);
    const again = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(again.status).toBe(201);
    expect(again.body.refund.amount).toBe("500.00");
    await expectLedgerConsistent();
  });

  it("a failure after acceptance but BEFORE settlement still takes the existing route (failed, retryable), not returned", async () => {
    const { investment } = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    expect((await deliver(buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId! }))).status).toBe(200);
    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("failed");
    expect(await returnedAlerts()).toBe(0);
  });
});
