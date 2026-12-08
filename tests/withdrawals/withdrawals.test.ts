import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { checkReturnBalances } from "../../src/returns/reads";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { expectLedgerConsistent } from "../helpers/ledger";
import { authHeaderFor } from "../helpers/auth";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { sentEmails } from "../helpers/mailer";
import { approveRequest, createAdminWith, rejectRequest } from "../factories/refunds";
import { investorHoldText } from "../../src/lib/investorHoldReason";
import { createReturnsPackage } from "../factories/returns";
import { changeBankDetails } from "../factories/payouts";
import { followLink, listSize } from "../factories/dashboard";
import {
  approvedWithdrawal,
  categoryBalance,
  investorBalance,
  maturedInvestment,
  payFinalPayout,
  paymentOfWithdrawal,
  sendQueued,
  settledInvestment,
  withdrawalApi,
  withdrawalSettlement,
} from "../factories/maturity";

// Withdrawing a settled investment's principal: raise, approve, send, settle, fail, return, hold, release, cancel, and the books at each step.

const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);
const sumCategories = async (ids: string[]) => (await Promise.all(ids.map(categoryBalance))).reduce((t, v) => t.plus(v), money("0"));
const statusOf = async (id: string) => (await prisma.withdrawal.findUniqueOrThrow({ where: { id } })).status;
const investmentStatus = async (id: string) => (await prisma.investment.findUniqueOrThrow({ where: { id } })).status;
const countTypes = (withdrawalId: string, type: string) => prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal", sourceId: withdrawalId, type } });

/** The transfers sent for withdrawals (a payout's transfer is not one of them). */
const withdrawalCalls = () => fakeAirwallex.createCalls.filter((c) => c.reference.startsWith("Investment Portal withdrawal"));

async function books() {
  await expectLedgerConsistent();
  expect(await checkReturnBalances()).toMatchObject({ consistent: true });
  expect(await computeAum()).toMatchObject({ reconciled: true, difference: "0.00" });
}

describe("raising a withdrawal", () => {
  it("pays out everything that is left, records only a fingerprint and the last four of where it goes, and posts nothing yet", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const before = await investorBalance(m.investorProfile.id, "withdrawable");
    const res = await withdrawalApi.raise(m.maker, m.investment.id, { note: "Investor asked by phone" });
    expect(res.status).toBe(201);
    expect(res.body.withdrawal).toMatchObject({ status: "pending_approval", amount: "100000.00", currency: "USD", internalRef: m.investment.internalRef, note: "Investor asked by phone", payment: null });
    expect(res.body.withdrawal.requestedBy.id).toBe(m.maker.user.id);
    expect(res.body.withdrawal.approvedDestination).toMatchObject({ accountReference: "••••6819" });

    const row = await prisma.withdrawal.findUniqueOrThrow({ where: { id: res.body.withdrawal.id } });
    expect(Object.keys(row.approvedDestination as object).sort()).toEqual(["accountId", "accountReference", "detailsChangedAt", "hash"]);
    expect((row.approvedDestination as { hash: string }).hash).toMatch(/^bi1\.[0-9a-f]{64}$/);
    expect(JSON.stringify(row.approvedDestination)).not.toMatch(/GB29|NWBK|Okafor|NatWest/i);
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe(before);
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);
    expect(await prisma.paymentTransaction.count({ where: { settlesType: "withdrawal" } })).toBe(0);
  });

  it("the table itself refuses a destination that holds anything but that fingerprint", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    const id = raised.body.withdrawal.id as string;
    const bad = [
      { accountId: "a", hash: "bi1.x", accountReference: "••••6819", holder: "Amara Okafor" },
      { accountId: "a", hash: "not-a-keyed-hash", accountReference: "••••6819" },
      { accountId: "a", hash: "bi1.x", accountReference: "GB29NWBK60161331926819" },
    ];
    for (const value of bad) {
      await expect(prisma.$executeRawUnsafe(`UPDATE withdrawals SET approved_destination = $1::jsonb WHERE id = $2::uuid`, JSON.stringify(value), id)).rejects.toThrow(/withdrawals_destination_chk/);
    }
  });

  it("is refused before the investment is settled, and while its bank account is not ready or its owner is not in good standing", async () => {
    const unsettled = await maturedInvestment({ scenario: "none" });
    const notYet = await withdrawalApi.raise(unsettled.maker, unsettled.investment.id);
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.message).toBe("This investment has not been settled yet, so there is nothing to withdraw.");

    const m = await settledInvestment({ scenario: "none" });
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "not_validated", validatedAt: null } });
    const notReady = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(notReady.status).toBe(422);
    expect(notReady.body.error.code).toBe("WITHDRAWAL_DESTINATION_NOT_READY");
    expect(notReady.body.error.message).toBe("The investor's payout bank details have not been accepted by the bank network yet.");
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "validated", validatedAt: new Date() } });

    await prisma.investorProfile.update({ where: { id: m.investorProfile.id }, data: { kycStatus: "rejected" } });
    const standing = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(standing.status).toBe(409);
    expect(standing.body.error.message).toBe("The investor's account is not active, or their identity checks are not approved.");
    expect(await prisma.withdrawal.count()).toBe(0);
  });

  it("an amount, if sent, must be everything that is left; a part set aside for a reinvestment is not withdrawn", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const partial = await withdrawalApi.raise(m.maker, m.investment.id, { amount: "40000.00" });
    expect(partial.status).toBe(422);
    expect(JSON.stringify(partial.body.error.details)).toContain("100000.00");

    // 60,000 is set aside for a confirmed reinvestment: a withdrawal is the other 40,000.
    const { pkg: target } = await createReturnsPackage({ name: "Elsewhere" });
    await prisma.maturityRequest.create({
      data: {
        investmentId: m.investment.id,
        investorId: m.investorProfile.id,
        status: "plan_confirmed",
        requestedPackageId: target.id,
        requestedPayoutFrequency: "quarterly",
        planPackageId: target.id,
        planAmount: "60000.00",
        planPayoutFrequency: "quarterly",
        planConfirmedAt: new Date(),
        planConfirmedBy: m.checker.user.id,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const wrong = await withdrawalApi.raise(m.maker, m.investment.id, { amount: "100000.00" });
    expect(wrong.status).toBe(422);
    const ok = await withdrawalApi.raise(m.maker, m.investment.id, { amount: "40000.00" });
    expect(ok.status).toBe(201);
    expect(ok.body.withdrawal.amount).toBe("40000.00");
  });

  it("only one can stand per settlement: a second is refused, two at the same moment make one, and a rejected one frees it", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const other = await createAdminWith(["finance_admin"]);
    const [a, b] = await Promise.all([withdrawalApi.raise(m.maker, m.investment.id), withdrawalApi.raise(other, m.investment.id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const winner = a.status === 201 ? a : b;
    expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(409);
    expect((await rejectRequest(m.checker, winner.body.approvalRequestId, "Not yet")).status).toBe(200);
    const again = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(again.status).toBe(201);
    expect(await statusOf(winner.body.withdrawal.id)).toBe("rejected");
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);
  });

  it("raising is for the payments roles; compliance and investors get nothing; an unknown investment is a 404", async () => {
    const m = await settledInvestment({ scenario: "none" });
    expect((await withdrawalApi.raise(await createAdminWith(["compliance_admin"]), m.investment.id)).status).toBe(403);
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/withdrawals`).set(authHeaderFor(m.user.id)).send({})).status).toBe(403);
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/withdrawals`).send({})).status).toBe(401);
    expect((await withdrawalApi.raise(m.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/withdrawals`).set(m.maker.headers).send({ surprise: 1 })).status).toBe(422);
  });
});

describe("approving, sending and settling it", () => {
  it("the whole way: money set aside at approval, sent once to the account on file, paid on the bank's word, and the investment closed out", async () => {
    const m = await settledInvestment({ scenario: "none", weights: ["0.6", "0.4"] });
    await payFinalPayout(m); // an investment closes out only once its profit is paid too
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    const id = raised.body.withdrawal.id as string;
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));

    // The maker cannot approve their own.
    expect((await approveRequest(m.maker, raised.body.approvalRequestId)).status).toBe(403);
    expect((await approveRequest(m.checker, raised.body.approvalRequestId)).status).toBe(200);
    expect(await statusOf(id)).toBe("approved");
    // The set-aside is the approval's booking: it names who raised the withdrawal and who approved it.
    const earmark = await prisma.ledgerTransaction.findFirstOrThrow({ where: { sourceType: "withdrawal", sourceId: id, type: "withdrawal_approved" } });
    expect([earmark.maker, earmark.checker]).toEqual([m.maker.user.id, m.checker.user.id]);
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("0.00");
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    const queued = await paymentOfWithdrawal(id);
    expect(queued).toMatchObject({ status: "pending", direction: "outbound", settlesType: "withdrawal", settlesId: id });
    expect(queued.destination).toBeNull();
    expect((await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(poolBefore.toFixed(2));
    await books();

    // Sent once, to the investor's account as it is now.
    fakeAirwallex.setFee("12.50");
    await sendQueued();
    expect(withdrawalCalls()).toHaveLength(1);
    expect(withdrawalCalls()[0].amount.toFixed(2)).toBe("100000.00");
    expect(withdrawalCalls()[0].beneficiary).toMatchObject({ accountHolderName: "Amara Okafor", iban: "GB29NWBK60161331926819", bankCountry: "GB" });
    expect(withdrawalCalls()[0].reference).toBe(`Investment Portal withdrawal ${m.investment.internalRef}`);
    expect(await statusOf(id)).toBe("sent");
    expect(await countTypes(id, "bank_fee")).toBe(1);
    await sendQueued();
    expect(withdrawalCalls()).toHaveLength(1);
    expect(await investmentStatus(m.investment.id)).toBe("matured");
    const bell = async () => (await request(app).get("/notifications").set(authHeaderFor(m.user.id))).body.items.map((i: { type: string }) => i.type);
    expect(await bell()).toContain("investor.withdrawal_sent");
    expect(sentEmails.some((e) => e.to === m.user.email && /withdrawal/i.test(e.subject))).toBe(false);
    const sentView = (await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id))).body.maturity;
    expect(sentView.withdrawal).toEqual({ state: "on_its_way", amount: "100000.00", holdMessage: null });
    await books();

    // The bank's word, delivered twice: paid once.
    expect((await withdrawalSettlement(id, "payout.transfer.paid")).status).toBe(200);
    expect((await withdrawalSettlement(id, "payout.transfer.paid")).status).toBe(200);
    expect(await statusOf(id)).toBe("paid");
    expect(await countTypes(id, "withdrawal_paid")).toBe(1);
    // What the bank did (the fee when it accepted, the payment when it delivered) is the system's, not anyone's decision.
    for (const t of await prisma.ledgerTransaction.findMany({ where: { sourceType: "withdrawal", sourceId: id, type: { in: ["bank_fee", "withdrawal_paid"] } } })) {
      expect([t.maker, t.checker]).toEqual([null, null]);
    }
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("0.00");
    expect(poolBefore.minus(await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe("100000.00");
    expect(await investmentStatus(m.investment.id)).toBe("withdrawn");
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: m.settlement.id } })).closedOutAt).not.toBeNull();
    expect(await prisma.investmentEvent.count({ where: { investmentId: m.investment.id, type: "closed_out" } })).toBe(1);
    expect(await bell()).toContain("investor.withdrawal_paid");
    const paidView = (await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id))).body.maturity;
    expect(paidView).toMatchObject({ state: "closed", withdrawal: { state: "paid", amount: "100000.00" } });
    await books();

    // Nothing else can be withdrawn; the account can now be closed as far as this investment goes.
    expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(409);
  });

  it("with an advance deducted, the investor is paid the amount due and the books still balance", async () => {
    const m = await settledInvestment({ scenario: "advance", settlement: { advanceDeduction: "100.00", reason: "Recovering part of it as the agreement allows" } });
    await payFinalPayout(m);
    const { withdrawal } = await approvedWithdrawal(m);
    expect(withdrawal.amount.toFixed(2)).toBe("99900.00");
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect(await statusOf(withdrawal.id)).toBe("paid");
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("0.00");
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("0.00");
    expect(await investmentStatus(m.investment.id)).toBe("withdrawn");
    await books();
  });

  it("the super admin acts alone with a fresh code: approved at once and queued", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const sup = await createAdminWith(["super_admin"]);
    const done = await withdrawalApi.raise(sup, m.investment.id);
    expect(done.status).toBe(201);
    expect(done.body.withdrawal.status).toBe("approved");
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: done.body.approvalRequestId } })).toMatchObject({ status: "approved", directBySuperAdmin: true });
    // Acting alone, the super admin is both the maker and the checker of the booking.
    const earmark = await prisma.ledgerTransaction.findFirstOrThrow({ where: { sourceType: "withdrawal", sourceId: done.body.withdrawal.id, type: "withdrawal_approved" } });
    expect([earmark.maker, earmark.checker]).toEqual([sup.user.id, sup.user.id]);
    await books();
  });

  it("eight sends racing at once create one transfer", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);
    fakeAirwallex.setLatency(60);
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => sendOutboundPayment(payment.id)));
    expect(outcomes.filter((o) => o === "submitted")).toHaveLength(1);
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(await statusOf(withdrawal.id)).toBe("sent");
  });

  it("an approval is refused when the investor's bank details changed after it was raised", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    await changeBankDetails(m.investorProfile.id, { country: "GB", bankName: "Another Bank", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" });
    const refused = await approveRequest(m.checker, raised.body.approvalRequestId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("The investor's bank details changed after this withdrawal was approved. Cancel it and raise a new one so the approver sees the new details.");
    expect(await statusOf(raised.body.withdrawal.id)).toBe("pending_approval");
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("0.00");
  });

  it("the approver is shown who and where (last four only), and the approval's contents hold no account number", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequestId}`).set(m.checker.headers);
    expect(detail.status).toBe(200);
    const text = JSON.stringify(detail.body);
    expect(text).toContain("6819");
    expect(text).not.toMatch(/GB29NWBK60161331926819|NWBK6016/);
    expect(detail.body.approvalRequest.subject).toMatchObject({ investorName: "Amara Okafor", investmentId: m.investment.id, amount: "100000.00", accountLast4: "••••6819" });
  });
});

describe("when the transfer fails", () => {
  it("a refused send leaves the money set aside and fails the withdrawal for a person; retry sends it; cancelling gives the money back and frees a new one", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await prisma.notification.deleteMany({});
    fakeAirwallex.failNext("definitive");
    await sendQueued();
    expect(await statusOf(withdrawal.id)).toBe("failed");
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    expect(await prisma.notification.count({ where: { type: "payments.withdrawal_failed" } })).toBeGreaterThan(0);
    expect(await prisma.notification.count({ where: { userId: m.user.id } })).toBe(0);
    await books();

    // Retry sends the same transfer again.
    const retried = await withdrawalApi.retry(m.maker, withdrawal.id);
    expect(retried.status).toBe(200);
    expect(retried.body.withdrawal.status).toBe("sent");

    // A second withdrawal that fails, then is cancelled.
    const m2 = await settledInvestment({ scenario: "none" });
    const w2 = (await approvedWithdrawal(m2)).withdrawal;
    fakeAirwallex.failNext("definitive");
    await sendQueued();
    expect(await statusOf(w2.id)).toBe("failed");
    expect((await withdrawalApi.cancel(m2.maker, w2.id)).status).toBe(200);
    expect(await statusOf(w2.id)).toBe("cancelled");
    expect(await investorBalance(m2.investorProfile.id, "withdrawable")).toBe("100000.00");
    expect(await investorBalance(m2.investorProfile.id, "pending_withdrawal")).toBe("0.00");
    expect(await countTypes(w2.id, "withdrawal_cancelled")).toBe(1);
    expect((await withdrawalApi.cancel(m2.maker, w2.id)).status).toBe(409);
    expect((await withdrawalApi.raise(m2.maker, m2.investment.id)).status).toBe(201);
    await books();
  });

  it("an approved withdrawal that has not failed or been held cannot be cancelled, and a retry is only for a failed one", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    expect((await withdrawalApi.cancel(m.maker, withdrawal.id)).status).toBe(409);
    expect((await withdrawalApi.retry(m.maker, withdrawal.id)).status).toBe(409);
  });

  it("a transfer the bank accepted and then failed is failed too, with nothing taken out of the pool", async () => {
    const m = await settledInvestment({ scenario: "none", weights: ["0.6", "0.4"] });
    const { withdrawal } = await approvedWithdrawal(m);
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));
    await sendQueued();
    expect((await withdrawalSettlement(withdrawal.id, "payout.transfer.failed", "Beneficiary bank rejected it")).status).toBe(200);
    expect(await statusOf(withdrawal.id)).toBe("failed");
    expect((await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(poolBefore.toFixed(2));
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    await books();
  });
});

describe("when the bank sends a paid withdrawal back", () => {
  it("mirrors the posting once, holds it as returned, reopens the investment and tells the investor and the payments admins; releasing needs a fresh bank check and sends it again", async () => {
    const m = await settledInvestment({ scenario: "none", weights: ["0.6", "0.4"] });
    await payFinalPayout(m);
    const { withdrawal } = await approvedWithdrawal(m);
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect(await investmentStatus(m.investment.id)).toBe("withdrawn");
    await prisma.notification.deleteMany({});

    expect((await withdrawalSettlement(withdrawal.id, "payout.transfer.failed", "Account closed")).status).toBe(200);
    expect((await withdrawalSettlement(withdrawal.id, "payout.transfer.failed", "Account closed")).status).toBe(200);
    expect(await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).toMatchObject({ status: "held", heldReason: "returned_by_bank", paidDate: null });
    expect(await countTypes(withdrawal.id, "withdrawal_returned")).toBe(1);
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    expect((await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(poolBefore.toFixed(2));
    expect(await investmentStatus(m.investment.id)).toBe("matured");
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: m.settlement.id } })).closedOutAt).toBeNull();
    expect(await prisma.notification.count({ where: { userId: m.user.id, type: "investor.withdrawal_returned" } })).toBe(1);
    expect(await prisma.notification.count({ where: { type: "payments.withdrawal_returned" } })).toBeGreaterThan(0);
    expect(sentEmails.some((e) => e.to === m.user.email && /withdrawal/i.test(e.subject))).toBe(false);
    await books();

    // A fresh check with the bank network first: refused, unreachable, then accepted.
    fakeAirwallex.failNextValidate("refuse");
    expect((await withdrawalApi.release(m.maker, withdrawal.id)).status).toBe(409);
    fakeAirwallex.failNextValidate("unreachable");
    const unreachable = await withdrawalApi.release(m.maker, withdrawal.id);
    expect(unreachable.status).toBe(503);
    expect(unreachable.body.error.code).toBe("BANK_CHECK_UNAVAILABLE");
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "validated", validatedAt: new Date(), validationMessage: null } });
    expect(await statusOf(withdrawal.id)).toBe("held");
    const released = await withdrawalApi.release(m.maker, withdrawal.id);
    expect(released.status).toBe(200);
    expect(released.body.withdrawal.status).toBe("approved");
    await sendQueued();
    expect(withdrawalCalls()).toHaveLength(2);
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect(await statusOf(withdrawal.id)).toBe("paid");
    expect(await investmentStatus(m.investment.id)).toBe("withdrawn");
    expect(await countTypes(withdrawal.id, "withdrawal_paid")).toBe(2); // paid, returned, paid again: each its own entry, keyed to its own payment
    await books();
  });
});

describe("holds", () => {
  it("an admin's hold keeps an approved withdrawal from being sent and release puts it back in the queue", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    const held = await withdrawalApi.hold(m.maker, withdrawal.id);
    expect(held.status).toBe(200);
    expect(held.body.withdrawal).toMatchObject({ status: "held", heldReason: "admin_hold", heldNote: "Waiting for the signed paperwork", heldReasonText: "Held by an administrator.", heldBy: { id: m.maker.user.id } });
    expect((await paymentOfWithdrawal(withdrawal.id)).status).toBe("cancelled");
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
    // The investor sees "being prepared" and the plain text picked for the hold, nothing of the note, the reason or who held it.
    const heldView = await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id));
    expect(heldView.body.maturity.withdrawal).toEqual({ state: "being_prepared", amount: "100000.00", holdMessage: investorHoldText("documents_needed") });
    expect(JSON.stringify(heldView.body)).not.toMatch(/Waiting for the signed paperwork|admin_hold|documents_needed/);

    expect((await withdrawalApi.hold(m.maker, withdrawal.id)).status).toBe(409);
    const released = await withdrawalApi.release(m.checker, withdrawal.id);
    expect(released.status).toBe(200);
    // Released: nothing left to tell the investor, and the stored pick is gone.
    expect(released.body.withdrawal).toMatchObject({ heldInvestorReason: null, heldInvestorMessage: null });
    expect((await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id))).body.maturity.withdrawal.holdMessage).toBeNull();
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(await statusOf(withdrawal.id)).toBe("sent");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "withdrawal_released", entityId: withdrawal.id } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ wasHeldFor: "admin_hold", heldBy: m.maker.user.id, heldNote: "Waiting for the signed paperwork" });
  });

  it("bank details that stop being valid after approval hold it at sending, nothing is sent, the investor is told in the app, and release works once they are fixed", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await prisma.notification.deleteMany({});
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "not_validated", validatedAt: null } });
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).toMatchObject({ status: "held", heldReason: "bank_not_validated", heldBy: null });
    expect((await paymentOfWithdrawal(withdrawal.id)).status).toBe("cancelled");
    expect(await prisma.notification.count({ where: { userId: m.user.id, type: "investor.withdrawal_held" } })).toBe(1);

    const stillBad = await withdrawalApi.release(m.maker, withdrawal.id);
    expect(stillBad.status).toBe(409);
    expect(stillBad.body.error.message).toBe("It cannot be released yet: The investor's payout bank details have not been accepted by the bank network yet.");
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "validated", validatedAt: new Date() } });
    expect((await withdrawalApi.release(m.maker, withdrawal.id)).status).toBe(200);
    await sendQueued();
    expect(await statusOf(withdrawal.id)).toBe("sent");
  });

  it("bank details CHANGED after approval hold it as changed; it cannot be released, only cancelled and raised again for a new approval", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await prisma.notification.deleteMany({});
    await changeBankDetails(m.investorProfile.id, { country: "GB", bankName: "Another Bank", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" });
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).toMatchObject({ status: "held", heldReason: "bank_details_changed" });
    // Not an investor-actionable reason: they were not told.
    expect(await prisma.notification.count({ where: { userId: m.user.id } })).toBe(0);
    const refused = await withdrawalApi.release(m.maker, withdrawal.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain("Cancel it and raise a new one");

    expect((await withdrawalApi.cancel(m.maker, withdrawal.id, "The investor changed their account")).status).toBe(200);
    const fresh = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(fresh.status).toBe(201);
    expect((await approveRequest(m.checker, fresh.body.approvalRequestId)).status).toBe(200);
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(fakeAirwallex.createCalls[0].beneficiary).toMatchObject({ bankName: "Another Bank" });
    await books();
  });

  it("an investor who is no longer in good standing at sending time holds it as compliance, and the investor is not told", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await prisma.notification.deleteMany({});
    await prisma.investorProfile.update({ where: { id: m.investorProfile.id }, data: { kycStatus: "more_info_requested" } });
    await sendQueued();
    expect(await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).toMatchObject({ status: "held", heldReason: "compliance" });
    expect(await prisma.notification.count({ where: { userId: m.user.id } })).toBe(0);
  });

  describe("held while it waits for its approval", () => {
    const raise = async (m: Awaited<ReturnType<typeof settledInvestment>>) => {
      const raised = await withdrawalApi.raise(m.maker, m.investment.id);
      expect(raised.status).toBe(201);
      return { id: raised.body.withdrawal.id as string, requestId: raised.body.approvalRequestId as string };
    };
    const withdrawRequest = (admin: { headers: Record<string, string> }, requestId: string) => request(app).post(`/admin/approvals/${requestId}/withdraw`).set(admin.headers).send({});

    it("is held where it stands: nothing is set aside or queued, the investor sees only the picked text, and the audit entry says it was waiting", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id } = await raise(m);
      const held = await withdrawalApi.hold(m.maker, id);
      expect(held.status).toBe(200);
      expect(held.body.withdrawal).toMatchObject({ status: "held", heldReason: "admin_hold", heldBeforeApproval: true, heldBy: { id: m.maker.user.id }, payment: null });
      expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);
      expect(await prisma.paymentTransaction.count({ where: { settlesType: "withdrawal" } })).toBe(0);
      expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("0.00");

      const view = await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id));
      expect(view.body.maturity.withdrawal).toEqual({ state: "being_prepared", amount: "100000.00", holdMessage: investorHoldText("documents_needed") });
      expect(JSON.stringify(view.body)).not.toMatch(/Waiting for the signed paperwork|admin_hold|documents_needed/);

      expect((await withdrawalApi.hold(m.maker, id)).status).toBe(409); // already held
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "withdrawal_held_by_admin", entityId: id } });
      expect(JSON.parse(audit.details as string)).toMatchObject({ from: "pending_approval", note: "Waiting for the signed paperwork" });
      // It still counts as live: the money it would pay cannot be claimed by a second withdrawal.
      expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(409);
      await books();
    });

    it("approving it is refused with a clear message, the same through the super admin's direct path, and nothing is posted; approving works after release", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id, requestId } = await raise(m);
      await withdrawalApi.hold(m.maker, id);

      const refused = await approveRequest(m.checker, requestId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe("This withdrawal is on hold. Release the hold first, then approve it.");
      expect(await statusOf(id)).toBe("held");
      expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("pending");
      expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);

      const released = await withdrawalApi.release(m.checker, id, "Paperwork received");
      expect(released.status).toBe(200);
      expect(released.body.withdrawal).toMatchObject({ status: "pending_approval", heldReason: null, heldBeforeApproval: false, heldInvestorReason: null, heldBy: null, heldAt: null, payment: null });
      expect(await prisma.paymentTransaction.count({ where: { settlesType: "withdrawal" } })).toBe(0);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "withdrawal_released", entityId: id } });
      expect(JSON.parse(audit.details as string)).toMatchObject({ wasHeldFor: "admin_hold", backToApproval: true, heldBy: m.maker.user.id });

      expect((await approveRequest(m.checker, requestId)).status).toBe(200);
      expect(await statusOf(id)).toBe("approved");
      expect(await investorBalance(m.investorProfile.id, "pending_withdrawal")).toBe("100000.00");
      await sendQueued();
      expect(await statusOf(id)).toBe("sent");
      await books();
    });

    it("the super admin cannot approve it either, however they approve", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id, requestId } = await raise(m);
      await withdrawalApi.hold(m.maker, id);
      const sup = await createAdminWith(["super_admin"]);
      const refused = await approveRequest(sup, requestId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe("This withdrawal is on hold. Release the hold first, then approve it.");
      expect(await statusOf(id)).toBe("held");
    });

    it("rejecting it is still allowed: the withdrawal ends rejected, the hold is gone with it, and a new one can be raised", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id, requestId } = await raise(m);
      await withdrawalApi.hold(m.maker, id);
      expect((await rejectRequest(m.checker, requestId)).status).toBe(200);

      const after = await withdrawalApi.get(m.maker, id);
      expect(after.body.withdrawal).toMatchObject({ status: "rejected", heldReason: null, heldNote: null, heldInvestorReason: null, heldBy: null, heldAt: null, heldBeforeApproval: false });
      expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);
      expect((await withdrawalApi.hold(m.maker, id)).status).toBe(409);
      expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(201);
    });

    it("the maker can withdraw the approval request of a held withdrawal: it is cancelled and the hold is cleared", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id, requestId } = await raise(m);
      await withdrawalApi.hold(m.maker, id);
      expect((await withdrawRequest(m.maker, requestId)).status).toBe(200);
      expect((await withdrawalApi.get(m.maker, id)).body.withdrawal).toMatchObject({ status: "cancelled", heldReason: null, heldBeforeApproval: false });
      expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(201);
    });

    it("cannot be cancelled like an approved one is, because nothing is set aside for it; the books stay untouched", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id } = await raise(m);
      await withdrawalApi.hold(m.maker, id);
      const refused = await withdrawalApi.cancel(m.maker, id);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toContain("has not been approved");
      expect(await statusOf(id)).toBe("held");
      expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal" } })).toBe(0);
    });

    it("is listed as needing attention, and the dashboard count is the size of that list", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id } = await raise(m);
      await withdrawalApi.hold(m.maker, id);
      const board = (await request(app).get("/admin/dashboard").set(m.maker.headers)).body;
      const item = board.workQueue.find((i: { key: string }) => i.key === "withdrawals_needing_attention");
      expect(item.count).toBe(1);
      expect(listSize((await followLink(m.maker, item.link)).body)).toBe(1);
    });

    it("a hold taken on a withdrawal whose request was already rejected finds it rejected (409), and an approved-then-held one is not 'before approval'", async () => {
      const m = await settledInvestment({ scenario: "none" });
      const { id, requestId } = await raise(m);
      await rejectRequest(m.checker, requestId);
      expect((await withdrawalApi.hold(m.maker, id)).status).toBe(409);
      expect(await statusOf(id)).toBe("rejected");

      const n = await settledInvestment({ scenario: "none" });
      const { withdrawal } = await approvedWithdrawal(n);
      const held = await withdrawalApi.hold(n.maker, withdrawal.id);
      expect(held.body.withdrawal).toMatchObject({ status: "held", heldBeforeApproval: false });
    });
  });

  it("only the payments roles hold, release, retry or cancel", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    const compliance = await createAdminWith(["compliance_admin"]);
    for (const call of [() => withdrawalApi.hold(compliance, withdrawal.id), () => withdrawalApi.release(compliance, withdrawal.id), () => withdrawalApi.retry(compliance, withdrawal.id), () => withdrawalApi.cancel(compliance, withdrawal.id), () => withdrawalApi.list(compliance)]) {
      expect((await call()).status).toBe(403);
    }
    expect((await request(app).post(`/admin/withdrawals/${withdrawal.id}/hold`).set(authHeaderFor(m.user.id)).send({ note: "x" })).status).toBe(403);
    expect((await withdrawalApi.hold(m.maker, withdrawal.id, "")).status).toBe(422);
    expect((await withdrawalApi.get(m.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });
});

describe("the switch that stops sending", () => {
  it("while payout sending is off, an approved withdrawal waits, claimed by nobody and sent by nobody", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    const sup = await createAdminWith(["super_admin"]);
    const off = await request(app).put("/admin/payouts/settings/sending").set(sup.headers).send({ enabled: false, reason: "Checking the first live run" });
    expect(off.status).toBe(200);
    await sendQueued();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await statusOf(withdrawal.id)).toBe("approved");
    await request(app).put("/admin/payouts/settings/sending").set(sup.headers).send({ enabled: true, reason: "Checked" });
    await sendQueued();
    expect(await statusOf(withdrawal.id)).toBe("sent");
  });
});

describe("what is shown and recorded", () => {
  it("the list and the dashboard count the same failed and held withdrawals, and the single read says where the money would go, masked", async () => {
    const a = await settledInvestment({ scenario: "none" });
    const b = await settledInvestment({ scenario: "none" });
    const wa = (await approvedWithdrawal(a)).withdrawal;
    await approvedWithdrawal(b);
    await withdrawalApi.hold(a.maker, wa.id);

    const board = (await request(app).get("/admin/dashboard").set(a.maker.headers)).body;
    const item = board.workQueue.find((i: { key: string }) => i.key === "withdrawals_needing_attention");
    expect(item.count).toBe(1);
    expect(listSize((await followLink(a.maker, item.link)).body)).toBe(1);
    expect((await withdrawalApi.list(a.maker, { status: "approved" })).body.total).toBe(1);
    expect((await withdrawalApi.list(a.maker)).body.total).toBe(2);

    const one = (await withdrawalApi.get(a.maker, wa.id)).body.withdrawal;
    expect(one.destinationNow).toMatchObject({ accountHolder: "Amara Okafor", bankName: expect.any(String), accountReference: "••••6819", validationStatus: "validated" });
    expect(JSON.stringify(one)).not.toMatch(/GB29NWBK60161331926819/);
  });

  it("audit entries and ledger remarks hold no bank details and read as plain words", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    const audits = await prisma.auditLog.findMany({ where: { entityId: withdrawal.id } });
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["withdrawal_raised", "withdrawal_approved", "withdrawal_paid"]));
    expect(JSON.stringify(audits)).not.toMatch(/GB29NWBK|NatWest|Okafor|iban/i);
    for (const t of await prisma.ledgerTransaction.findMany({ where: { sourceType: "withdrawal", sourceId: withdrawal.id } })) {
      if (t.type === "bank_fee") continue;
      expect(t.remarks ?? "").not.toMatch(/pending_withdrawal|withdrawable|category_allocation|_/);
      expect((t.remarks ?? "").length).toBeGreaterThan(30);
    }
  });
});
