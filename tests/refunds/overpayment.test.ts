import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildDepositReversedEvent, buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  approveRequest,
  createActivatedOverpaidInvestment,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  getRefund,
  investmentRefundBody,
  overpaymentRefundBody,
  raiseAndApprove,
  raiseRefund,
  rejectRequest,
  sendApprovedRefunds,
} from "../factories/refunds";

const platform = (accountType: "suspense" | "manual_adjustment" | "bricketx_bank_fee_expense") =>
  getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType }).then((b) => b.balance.toFixed(2));
const investorBalance = (investorId: string, accountType: "principal" | "pending_deposit" | "locked_principal" | "withdrawable") =>
  getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

const lines = (rows: { direction: string; amount: Prisma.Decimal; account: { ownerType: string; accountType: string } }[]) =>
  rows.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort();

async function refundTransactions(refundId: string) {
  return prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId }, orderBy: { createdAt: "asc" }, include: { postings: { include: { account: true } } } });
}

/** Everything about an activated investment that a refund of its excess must leave alone. */
async function investmentFootprint(investmentId: string, investorId: string, categoryIds: string[]) {
  const [row, allocations, ledger, locked, principal, pending, categories] = await Promise.all([
    prisma.investment.findUniqueOrThrow({ where: { id: investmentId } }),
    prisma.investmentAllocation.findMany({ where: { investmentId }, orderBy: { categoryId: "asc" } }),
    prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: investmentId }, orderBy: { createdAt: "asc" }, include: { postings: { orderBy: { id: "asc" } } } }),
    investorBalance(investorId, "locked_principal"),
    investorBalance(investorId, "principal"),
    investorBalance(investorId, "pending_deposit"),
    Promise.all(categoryIds.map((id) => getAccountBalance({ ownerType: "category", ownerId: id, accountType: "category_allocation" }).then((b) => b.balance.toFixed(2)))),
  ]);
  return JSON.stringify({ row, allocations, ledger, locked, principal, pending, categories });
}

describe("refunding an overpayment's excess — end to end", () => {
  it("raise -> a different admin approves -> sent -> settled; suspense returns to what it was; the investment is untouched", async () => {
    // Something unrelated already sits in suspense, so "exactly the excess" is proven, not "everything".
    await createUnmatchedDeposit({ amount: 12345.67 });
    const suspenseBefore = await platform("suspense");
    expect(suspenseBefore).toBe("12345.67");

    const { investment, investorProfile, excess } = await createActivatedOverpaidInvestment({ principal: "50000.00", excess: 500 });
    expect(investment.status).toBe("active");
    expect(await platform("suspense")).toBe("12845.67"); // the 500.00 excess is held
    const allocationCategoryIds = (await prisma.investmentAllocation.findMany({ where: { investmentId: investment.id } })).map((a) => a.categoryId);
    const footprintBefore = await investmentFootprint(investment.id, investorProfile.id, allocationCategoryIds);

    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // Raise: an approval request exists; nothing is sent, nothing moves.
    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(raised.status).toBe(201);
    expect(raised.body.refund.sourceType).toBe("overpayment");
    expect(raised.body.refund.status).toBe("pending_approval");
    expect(raised.body.refund.amount).toBe(excess); // 500.00 — the excess, not the 50,500.00 that arrived
    expect(raised.body.refund.investmentId).toBe(investment.id);
    expect(raised.body.refund.destination.source).toBe("investor_account");
    expect(raised.body.refund.destination.accountReference).toBe("••••6819");
    const refundId = raised.body.refund.id as string;
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await platform("suspense")).toBe("12845.67");
    expect(await sendApprovedRefunds()).toBe(0);

    // Approve (a different admin): queued, still not sent, the ledger has not moved.
    expect((await approveRequest(checker, raised.body.approvalRequestId)).status).toBe(200);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("queued");
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await platform("suspense")).toBe("12845.67");
    expect(await refundTransactions(refundId)).toHaveLength(0);
    // Approving changed nothing about the investment — it is not "cancelled", it is still active.
    expect(await investmentFootprint(investment.id, investorProfile.id, allocationCategoryIds)).toBe(footprintBefore);
    await expectLedgerConsistent();

    // Send: the FULL excess goes to the investor's account on file.
    expect(await sendApprovedRefunds()).toBe(1);
    const sent = fakeAirwallex.createCalls[0];
    expect(sent.amount.toFixed(2)).toBe("500.00");
    expect(sent.currency).toBe("USD");
    expect(sent.beneficiary.accountHolderName).toBe("Amara Okafor");
    expect(sent.beneficiary.iban).toBe("GB29NWBK60161331926819");
    expect(sent.reference).toBe(`Investment Portal overpayment refund ${investment.internalRef}`);

    // The postings: exactly the excess leaves suspense; the fee is its own transaction and the company's cost.
    const txs = await refundTransactions(refundId);
    expect(txs.map((t) => t.type)).toEqual(["refund_sent", "bank_fee"]);
    expect(lines(txs[0].postings)).toEqual(["credit platform.suspense 500.00", "debit platform.manual_adjustment 500.00"]);
    expect(txs[0].reference).toBe(investment.internalRef);
    expect(txs[0].remarks).toContain("500.00");
    expect(lines(txs[1].postings)).toEqual(["credit platform.manual_adjustment 13.27", "debit platform.bricketx_bank_fee_expense 13.27"]);
    expect(txs[1].sourceType).toBe("refund");
    expect(txs[1].postings.some((p) => p.amount.toFixed(2) === "513.27")).toBe(false); // the fee never reduces, or adds to, the excess
    expect(await platform("suspense")).toBe(suspenseBefore); // exactly what it was before the overpayment
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27");
    expect(await investorBalance(investorProfile.id, "principal")).toBe("0.00");
    expect(await investorBalance(investorProfile.id, "pending_deposit")).toBe("0.00");
    expect(await investorBalance(investorProfile.id, "locked_principal")).toBe("50000.00");
    expect(await investmentFootprint(investment.id, investorProfile.id, allocationCategoryIds)).toBe(footprintBefore);
    await expectLedgerConsistent();

    // The investor is told (no amount in the email).
    expect(await prisma.notification.count({ where: { type: "investment.refund_sent" } })).toBe(1);

    // Settlement: completed, no further postings, still nothing changed on the investment.
    const paid = buildTransferEvent("payout.transfer.paid", { transferId: fakeAirwallex.transfers[0].id, requestId: sent.requestId });
    expect((await postSignedWebhook(app, paid, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("completed");
    expect(await refundTransactions(refundId)).toHaveLength(2);
    expect(await investmentFootprint(investment.id, investorProfile.id, allocationCategoryIds)).toBe(footprintBefore);
    await expectLedgerConsistent();
  });

  it("the refund's own trace is the only difference: it never touches the investment row or the deposit's reconciliation", async () => {
    const { investment, reconciliation } = await createActivatedOverpaidInvestment();
    const recBefore = JSON.stringify(await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } }));
    const investmentBefore = JSON.stringify(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }));
    await raiseAndApprove(await createAdminWith(["finance_admin"]), await createAdminWith(["super_admin"]), overpaymentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect(JSON.stringify(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }))).toBe(investmentBefore);
    expect(JSON.stringify(await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } }))).toBe(recBefore);
    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(1);
  });

  it("a different fee is the company's own cost and still never reduces the excess", async () => {
    fakeAirwallex.setFee("45.00");
    const { investment, excess } = await createActivatedOverpaidInvestment({ excess: 1234.56 });
    const { refundId } = await raiseAndApprove(await createAdminWith(["admin"]), await createAdminWith(["super_admin"]), overpaymentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect(fakeAirwallex.createCalls[0].amount.toFixed(2)).toBe(excess);
    const txs = await refundTransactions(refundId);
    expect(lines(txs[0].postings)).toEqual(["credit platform.suspense 1234.56", "debit platform.manual_adjustment 1234.56"]);
    expect(lines(txs[1].postings)).toEqual(["credit platform.manual_adjustment 45.00", "debit platform.bricketx_bank_fee_expense 45.00"]);
    expect(await platform("suspense")).toBe("0.00");
    await expectLedgerConsistent();
  });
});

describe("an overpayment's excess — who may do what, and what stops a second refund", () => {
  it("the requester can never approve their own, and nothing is sent before a different admin does", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["admin"]);
    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect((await approveRequest(maker, raised.body.approvalRequestId)).status).toBe(403);
    expect((await getRefund(maker, raised.body.refund.id)).body.refund.status).toBe("pending_approval");
    // A finance admin can raise but never approve.
    expect((await approveRequest(await createAdminWith(["finance_admin"]), raised.body.approvalRequestId)).status).toBe(403);
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await platform("suspense")).toBe("500.00");
  });

  it("cannot be raised twice for the same overpayment — while waiting, while queued, sent, or completed", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    const first = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(first.status).toBe(201);
    const waiting = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(waiting.status).toBe(409);
    expect(waiting.body.error.message).toContain("already in progress");

    await approveRequest(checker, first.body.approvalRequestId);
    expect((await raiseRefund(maker, overpaymentRefundBody(investment.id))).status).toBe(409);

    await sendApprovedRefunds();
    const afterSent = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(afterSent.status).toBe(409);
    expect(afterSent.body.error.message).toContain("already been refunded");

    const transfer = fakeAirwallex.transfers[0];
    await postSignedWebhook(app, buildTransferEvent("payout.transfer.paid", { transferId: transfer.id, requestId: transfer.requestId! }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect((await raiseRefund(maker, overpaymentRefundBody(investment.id))).status).toBe(409);

    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(await platform("suspense")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("two admins raising it at the same instant produce one refund", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const a = await createAdminWith(["finance_admin"]);
    const b = await createAdminWith(["admin"]);
    const results = await Promise.all([raiseRefund(a, overpaymentRefundBody(investment.id)), raiseRefund(b, overpaymentRefundBody(investment.id))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(1);
  });

  it("the database refuses a second active one even if the service were bypassed", async () => {
    const { investment, investorProfile } = await createActivatedOverpaidInvestment();
    await raiseRefund(await createAdminWith(["finance_admin"]), overpaymentRefundBody(investment.id));
    const requestedBy = (await prisma.refund.findFirstOrThrow({ where: { investmentId: investment.id } })).requestedBy;
    await expect(
      prisma.refund.create({
        data: {
          source: "overpayment",
          investmentId: investment.id,
          investorId: investorProfile.id,
          amount: "500.00",
          currency: "USD",
          reason: "duplicate",
          destination: {},
          requestedBy,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("a rejected refund leaves the excess held, and it can be raised again", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const first = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect((await rejectRequest(checker, first.body.approvalRequestId)).status).toBe(200);
    expect((await getRefund(maker, first.body.refund.id)).body.refund.status).toBe("rejected");
    expect(await platform("suspense")).toBe("500.00");
    expect(fakeAirwallex.createCalls).toHaveLength(0);

    const second = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    expect(second.status).toBe(201);
    expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(2);
  });

  it("nothing to refund: an investment that was never overpaid, or isn't activated yet", async () => {
    const maker = await createAdminWith(["finance_admin"]);

    const exact = await createFundedInvestment();
    await approveRequest(await createAdminWith(["admin"]), (await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: exact.investment.id, status: "pending" } })).id);
    const none = await raiseRefund(maker, overpaymentRefundBody(exact.investment.id));
    expect(none.status).toBe(409);
    expect(none.body.error.message).toContain("No overpayment was set aside");

    const notYet = await createFundedInvestment({ amount: 50500 }); // overpaid but still awaiting activation
    const early = await raiseRefund(maker, overpaymentRefundBody(notYet.investment.id));
    expect(early.status).toBe(409);
    expect(early.body.error.message).toContain("only set aside once the investment is activated");

    expect((await raiseRefund(maker, overpaymentRefundBody("00000000-0000-4000-8000-000000000000"))).status).toBe(404);
  });

  it("the whole-payment refund is not available on an activated investment, so the two can't both take the money", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const res = await raiseRefund(await createAdminWith(["finance_admin"]), investmentRefundBody(investment.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("already active");
  });

  it("goes to the investor's own account on file: a typed-in account is refused, and an incomplete one blocks it", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const { investment } = await createActivatedOverpaidInvestment();
    const supplied = await raiseRefund(
      maker,
      overpaymentRefundBody(investment.id, { bankAccount: { entityType: "individual", firstName: "Someone", lastName: "Else", bankName: "X", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" } }),
    );
    expect(supplied.status).toBe(422);
    expect(supplied.body.error.code).toBe("REFUND_ACCOUNT_NOT_ALLOWED");

    const noAccount = await createActivatedOverpaidInvestment({ bank: null });
    const preview = await request(app).get(`/admin/refunds/preview?sourceType=overpayment&sourceId=${noAccount.investment.id}`).set(maker.headers);
    expect(preview.body.canRaise).toBe(false);
    expect(preview.body.blockedReason).toContain("payout bank account");
    const blocked = await raiseRefund(maker, overpaymentRefundBody(noAccount.investment.id));
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
    expect(await prisma.refund.count({ where: { investmentId: noAccount.investment.id } })).toBe(0);
  });

  it("the preview says what would be refunded, to whom, and whether it can be", async () => {
    const { investment, investorProfile, excess } = await createActivatedOverpaidInvestment({ excess: 750 });
    const maker = await createAdminWith(["finance_admin"]);
    const preview = await request(app).get(`/admin/refunds/preview?sourceType=overpayment&sourceId=${investment.id}`).set(maker.headers);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ sourceType: "overpayment", canRaise: true, blockedReason: null, amount: excess, currency: "USD", investmentRef: investment.internalRef });
    expect(preview.body.investor.id).toBe(investorProfile.id);
    expect(preview.body.destination.mode).toBe("investor_account");
    expect(preview.body.destination.investorAccount.accountReference).toBe("••••6819");

    await raiseRefund(maker, overpaymentRefundBody(investment.id));
    const again = await request(app).get(`/admin/refunds/preview?sourceType=overpayment&sourceId=${investment.id}`).set(maker.headers);
    expect(again.body.canRaise).toBe(false);
    expect(again.body.blockedReason).toContain("already in progress");
  });
});

describe("an overpayment refund that goes wrong", () => {
  it("a transfer the bank accepted and then failed puts the excess back in suspense; a retry sends it again", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const { refundId } = await raiseAndApprove(maker, await createAdminWith(["admin"]), overpaymentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect(await platform("suspense")).toBe("0.00");

    const first = fakeAirwallex.transfers[0];
    await postSignedWebhook(app, buildTransferEvent("payout.transfer.failed", { transferId: first.id, requestId: first.requestId! }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("failed");
    expect(await platform("suspense")).toBe("500.00"); // held again
    expect((await refundTransactions(refundId)).map((t) => t.type)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    expect(await platform("bricketx_bank_fee_expense")).toBe("13.27"); // the fee already charged stays
    await expectLedgerConsistent();

    // A failed one still blocks a second refund; it is retried, or cancelled first.
    expect((await raiseRefund(maker, overpaymentRefundBody(investment.id))).status).toBe(409);
    const retried = await request(app).post(`/admin/refunds/${refundId}/retry`).set(maker.headers);
    expect(retried.body.refund.status).toBe("sent");
    expect(await platform("suspense")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("cancelling a failed one touches nothing on the investment, and the excess can be refunded properly", async () => {
    const { investment } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    fakeAirwallex.failNext("definitive");
    const { refundId } = await raiseAndApprove(maker, await createAdminWith(["admin"]), overpaymentRefundBody(investment.id));
    await sendApprovedRefunds();
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("failed");
    expect(await platform("suspense")).toBe("500.00"); // never accepted, so never cleared
    const before = JSON.stringify(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }));

    const cancelled = await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({ reason: "Wrong address, raising it again" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.refund.status).toBe("cancelled");
    expect(JSON.stringify(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }))).toBe(before);
    expect(investment.status).toBe("active");

    expect((await raiseRefund(maker, overpaymentRefundBody(investment.id))).status).toBe(201);
  });

  it("the bank taking the deposit back after the excess went out is flagged, and changes no ledger entry", async () => {
    const { investment, depositId, reconciliation } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const { refundId } = await raiseAndApprove(maker, await createAdminWith(["admin"]), overpaymentRefundBody(investment.id));
    await sendApprovedRefunds();
    const ledgerBefore = await prisma.ledgerTransaction.count();

    const event = buildDepositReversedEvent({ depositId, amount: 50500, reference: investment.internalRef });
    expect((await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);
    expect(await prisma.ledgerTransaction.count()).toBe(ledgerBefore);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.deposit_reversed_after_refund" } })).toBeGreaterThan(0);
    expect((await prisma.airwallexWebhookEvent.findFirstOrThrow({ where: { eventName: "deposit.reversed" } })).outcome).toBe("reversed_after_refund");
    const rec = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } });
    expect(rec.notes).toContain("paid over their agreed investment");
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("sent");
    await expectLedgerConsistent();
  });

  it("a deposit the bank took back after activation (before any refund) can't have its excess refunded", async () => {
    const { investment, depositId } = await createActivatedOverpaidInvestment();
    const event = buildDepositReversedEvent({ depositId, amount: 50500, reference: investment.internalRef });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const res = await raiseRefund(await createAdminWith(["finance_admin"]), overpaymentRefundBody(investment.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("taken this investment's deposit back");
  });

  it("a deposit reversed between raising and approving makes the approval stale — nothing is sent", async () => {
    const { investment, depositId } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    await postSignedWebhook(app, buildDepositReversedEvent({ depositId, amount: 50500, reference: investment.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect((await approveRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId)).status).toBe(409);
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });
});

describe("what an admin sees on the investment", () => {
  it("the detail shows the excess as held, then in progress, then refunded — with the investment itself unchanged", async () => {
    const { investment } = await createActivatedOverpaidInvestment({ excess: 500 });
    const maker = await createAdminWith(["finance_admin"]);
    const detail = async () => (await request(app).get(`/admin/investments/${investment.id}`).set(maker.headers)).body.investment;

    let d = await detail();
    expect(d.overpayment).toEqual({ excess: "500.00", state: "held", refund: null });
    expect(d.refund).toBeNull(); // the whole-payment refund slot is a different thing
    const { status, principal, amountReceived } = d;

    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    d = await detail();
    expect(d.overpayment).toEqual({ excess: "500.00", state: "refund_in_progress", refund: { id: raised.body.refund.id, status: "pending_approval", sourceType: "overpayment" } });
    expect(d.refund).toBeNull();

    await approveRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId);
    expect((await detail()).overpayment.state).toBe("refund_in_progress");

    await sendApprovedRefunds();
    d = await detail();
    expect(d.overpayment).toEqual({ excess: "500.00", state: "refunded", refund: { id: raised.body.refund.id, status: "sent", sourceType: "overpayment" } });

    const transfer = fakeAirwallex.transfers[0];
    await postSignedWebhook(app, buildTransferEvent("payout.transfer.paid", { transferId: transfer.id, requestId: transfer.requestId! }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    d = await detail();
    expect(d.overpayment.refund.status).toBe("completed");
    expect(d.overpayment.state).toBe("refunded");
    // The investment reads exactly as before: still active, same principal, same amount received.
    expect({ status: d.status, principal: d.principal, amountReceived: d.amountReceived }).toEqual({ status, principal, amountReceived });
    expect(d.status).toBe("active");
    expect(d.principal).toBe("50000.00");
    expect(d.amountReceived).toBe("50500.00");
  });

  it("an investment that was never overpaid shows no overpayment, and a rejected refund puts it back to held", async () => {
    const exact = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    expect((await request(app).get(`/admin/investments/${exact.investment.id}`).set(maker.headers)).body.investment.overpayment).toBeNull();

    const { investment } = await createActivatedOverpaidInvestment();
    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    await rejectRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId);
    expect((await request(app).get(`/admin/investments/${investment.id}`).set(maker.headers)).body.investment.overpayment.state).toBe("held");
  });

  it("the investment list can be narrowed to overpayments still waiting for a decision", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const waiting = await createActivatedOverpaidInvestment();
    const handled = await createActivatedOverpaidInvestment();
    await createFundedInvestment(); // not overpaid
    await raiseRefund(maker, overpaymentRefundBody(handled.investment.id));

    const list = await request(app).get("/admin/investments?overpaymentToRefund=true").set(maker.headers);
    expect(list.status).toBe(200);
    expect(list.body.investments.map((i: { id: string }) => i.id)).toEqual([waiting.investment.id]);
    expect(list.body.total).toBe(1);
    expect((await request(app).get("/admin/investments?overpaymentToRefund=false").set(maker.headers)).status).toBe(422);
  });

  it("the deposit's reconciliation shows that its excess is being refunded, not the whole deposit", async () => {
    const { investment, reconciliation } = await createActivatedOverpaidInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, overpaymentRefundBody(investment.id));
    const rec = await request(app).get(`/admin/payments/reconciliations/${reconciliation.id}`).set(maker.headers);
    expect(rec.body.reconciliation.refund).toEqual({ id: raised.body.refund.id, status: "pending_approval", sourceType: "overpayment" });
    expect((await request(app).get(`/admin/refunds?sourceType=overpayment`).set(maker.headers)).body.total).toBe(1);
  });
});
