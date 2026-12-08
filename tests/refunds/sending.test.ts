import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { OUTBOUND_MAX_SEND_ATTEMPTS } from "../../src/config/constants";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createFundedInvestment, getRefund, investmentRefundBody, raiseAndApprove, raiseRefund, sendApprovedRefunds } from "../factories/refunds";

async function approvedRefund() {
  const funded = await createFundedInvestment();
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
  return { ...funded, maker, checker, refundId, paymentId: refund.paymentTransactionId! };
}

const balance = (investorId: string, accountType: "principal" | "pending_deposit") =>
  getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

const ledgerCount = (refundId: string) => prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId } });

describe("sending a refund never sends twice", () => {
  it("eight sends racing at once create one transfer and post the ledger once", async () => {
    const { paymentId, refundId, investorProfile, maker } = await approvedRefund();
    fakeAirwallex.setLatency(60); // wide enough that the callers genuinely overlap

    const outcomes = await Promise.all(Array.from({ length: 8 }, () => sendOutboundPayment(paymentId)));

    expect(outcomes.filter((o) => o === "submitted")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "not_claimed")).toHaveLength(7);
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(await ledgerCount(refundId)).toBe(2); // refund_sent + bank_fee, once
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("sent");
    await expectLedgerConsistent();
  });

  it("sending again after it went through does nothing", async () => {
    const { paymentId, refundId } = await approvedRefund();
    await sendApprovedRefunds();
    expect(await sendOutboundPayment(paymentId)).toBe("not_claimed");
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(await ledgerCount(refundId)).toBe(2);
  });

  it("when the answer to a send is lost, the retry finds the transfer that was made instead of making another", async () => {
    const { paymentId, refundId, investorProfile } = await approvedRefund();
    fakeAirwallex.failNext("ambiguous_created"); // Airwallex created it; we never heard back

    expect(await sendOutboundPayment(paymentId)).toBe("retry_later");
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(await ledgerCount(refundId)).toBe(0); // not recorded as sent: we do not know it was

    expect(await sendOutboundPayment(paymentId)).toBe("submitted");
    expect(fakeAirwallex.transfers).toHaveLength(1); // still one
    expect(fakeAirwallex.createCalls).toHaveLength(1); // the retry looked it up; it did not create
    expect(await ledgerCount(refundId)).toBe(2);
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("even if the lookup finds nothing, Airwallex refuses the repeated request id and the existing transfer is adopted", async () => {
    const { paymentId, refundId } = await approvedRefund();
    fakeAirwallex.failNext("ambiguous_created");
    expect(await sendOutboundPayment(paymentId)).toBe("retry_later");

    fakeAirwallex.hideFromLookup(); // the lookup misses it, so the retry does try to create
    expect(await sendOutboundPayment(paymentId)).toBe("submitted");
    expect(fakeAirwallex.createCalls).toHaveLength(2); // the second was refused as a duplicate…
    expect(fakeAirwallex.transfers).toHaveLength(1); // …so still exactly one transfer exists
    expect(await ledgerCount(refundId)).toBe(2);
  });

  it("a send that cannot be confirmed is retried by itself, then handed to a person after the cap", async () => {
    const { paymentId, refundId, maker } = await approvedRefund();
    fakeAirwallex.failNext("ambiguous", OUTBOUND_MAX_SEND_ATTEMPTS);

    for (let i = 1; i < OUTBOUND_MAX_SEND_ATTEMPTS; i += 1) {
      expect(await sendOutboundPayment(paymentId)).toBe("retry_later");
      const refund = (await getRefund(maker, refundId)).body.refund;
      expect(refund.status).toBe("queued");
      expect(refund.failure.reason).toContain("tried again automatically");
    }
    expect(await sendOutboundPayment(paymentId)).toBe("failed");
    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("failed");
    expect(refund.failure.reason).toContain(`${OUTBOUND_MAX_SEND_ATTEMPTS} attempts`);
    expect(refund.actions).toEqual({ canRetry: true, canCancel: true });
    expect(fakeAirwallex.transfers).toHaveLength(0);
    expect(await ledgerCount(refundId)).toBe(0);
  });
});

describe("a failed refund is visible and can be retried", () => {
  it("Airwallex refusing the destination shows as failed with the reason, posts nothing, tells finance, and a retry sends it", async () => {
    const { paymentId, refundId, maker, investorProfile, investment } = await approvedRefund();
    fakeAirwallex.failNext("definitive");

    expect(await sendApprovedRefunds()).toBe(1);

    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("failed");
    expect(refund.statusText).toContain("retry it or cancel it");
    expect(refund.failure.reason).toContain("Missing or invalid: IBAN");
    expect(refund.payment.status).toBe("failed");
    expect(refund.actions.canRetry).toBe(true);
    // Nothing was posted: the money is still on the investor's books, because it is still with us.
    expect(await ledgerCount(refundId)).toBe(0);
    expect(await balance(investorProfile.id, "principal")).toBe("50000.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("cancelled");
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.refund_failed" } })).toBeGreaterThan(0);
    // A refused request is not retried by itself.
    expect(await sendApprovedRefunds()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(1);

    // An admin retries: same approved transfer, same request id, this time it goes.
    const retried = await request(app).post(`/admin/refunds/${refundId}/retry`).set(maker.headers);
    expect(retried.status).toBe(200);
    expect(retried.body.refund.status).toBe("sent");
    expect(retried.body.refund.failure).toBeNull();
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.createCalls[1].requestId).toBe(fakeAirwallex.createCalls[0].requestId);
    expect(await ledgerCount(refundId)).toBe(2);
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");
    await expectLedgerConsistent();

    // Only a failed refund can be retried.
    expect((await request(app).post(`/admin/refunds/${refundId}/retry`).set(maker.headers)).status).toBe(409);
    expect(paymentId).toBeTruthy();
  });

  it("a failed refund can be cancelled: nothing was sent, the payment goes back to how it was, and it can be refunded again", async () => {
    const { refundId, maker, investment, reconciliation } = await approvedRefund();
    fakeAirwallex.failNext("definitive");
    await sendApprovedRefunds();

    const noReason = await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({});
    expect(noReason.status).toBe(422);
    const cancelled = await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({ reason: "The investor's bank details were wrong" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.refund.status).toBe("cancelled");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("matched");
    expect(await ledgerCount(refundId)).toBe(0);

    expect((await raiseRefund(maker, investmentRefundBody(investment.id))).status).toBe(201);
  });

  it("a refund that is queued, sent or completed cannot be cancelled or retried", async () => {
    const { refundId, maker } = await approvedRefund();
    const cancelQueued = await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({ reason: "Changed my mind" });
    expect(cancelQueued.status).toBe(409);
    await sendApprovedRefunds();
    expect((await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({ reason: "Changed my mind" })).status).toBe(409);
    expect((await request(app).post(`/admin/refunds/${refundId}/retry`).set(maker.headers)).status).toBe(409);
  });

  it("a transfer the bank accepted and then failed is put back on the books, shows as failed, and a retry sends a new one", async () => {
    const { refundId, maker, investorProfile, paymentId } = await approvedRefund();
    await sendApprovedRefunds();
    const first = fakeAirwallex.transfers[0];
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");

    const failedEvent = buildTransferEvent("payout.transfer.failed", { transferId: first.id, requestId: first.requestId! });
    expect((await postSignedWebhook(app, failedEvent, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);

    let refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("failed");
    expect(refund.failure.reason).toContain("then failed");
    // The money is back with the company, so it is owed to the investor again…
    expect(await balance(investorProfile.id, "principal")).toBe("50000.00");
    expect(await balance(investorProfile.id, "pending_deposit")).toBe("50000.00");
    // …and the fee the bank had already charged stays booked.
    const fee = await getAccountBalance({ ownerType: "platform", ownerId: "00000000-0000-0000-0000-000000000000", accountType: "bricketx_bank_fee_expense" });
    expect(fee.balance.toFixed(2)).toBe("13.27");
    expect((await prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId }, orderBy: { createdAt: "asc" } })).map((t) => t.type)).toEqual(["refund_sent", "bank_fee", "refund_returned"]);
    await expectLedgerConsistent();

    // Redelivering the failure does nothing more.
    await postSignedWebhook(app, failedEvent, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId } })).toBe(3);

    // Retry: a genuinely new transfer under a new request id (the first is spent).
    const retried = await request(app).post(`/admin/refunds/${refundId}/retry`).set(maker.headers);
    expect(retried.body.refund.status).toBe("sent");
    expect(fakeAirwallex.transfers).toHaveLength(2);
    expect(fakeAirwallex.transfers[1].requestId).not.toBe(first.requestId);
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe("submitted");
    await expectLedgerConsistent();
  });

  it("a settlement event for a transfer we don't know is acknowledged and ignored", async () => {
    const event = buildTransferEvent("payout.transfer.paid", { transferId: "not-ours", requestId: "bx-not-ours-a1" });
    expect((await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status).toBe(200);
    const logged = await prisma.airwallexWebhookEvent.findFirstOrThrow({ where: { eventName: "payout.transfer.paid" } });
    expect(logged.outcome).toBe("unknown_transfer");
  });
});

describe("the bank fee is the company's cost", () => {
  it("a different fee is read from Airwallex's answer, posted to the company's expense, and never deducted from the refund", async () => {
    fakeAirwallex.setFee("27.50");
    const { refundId, investorProfile, maker } = await approvedRefund();
    await sendApprovedRefunds();

    expect(fakeAirwallex.createCalls[0].amount.toFixed(2)).toBe("50000.00");
    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.amount).toBe("50000.00");
    expect(refund.payment.bankFee).toBe("27.50");
    const fee = await getAccountBalance({ ownerType: "platform", ownerId: "00000000-0000-0000-0000-000000000000", accountType: "bricketx_bank_fee_expense" });
    expect(fee.balance.toFixed(2)).toBe("27.50");
    // The investor's side cleared by exactly the amount sent — not amount minus fee.
    expect(await balance(investorProfile.id, "principal")).toBe("0.00");
    expect(await balance(investorProfile.id, "pending_deposit")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("a fee of nothing posts no fee entry", async () => {
    fakeAirwallex.setFee("0");
    const { refundId } = await approvedRefund();
    await sendApprovedRefunds();
    expect((await prisma.ledgerTransaction.findMany({ where: { sourceType: "refund", sourceId: refundId } })).map((t) => t.type)).toEqual(["refund_sent"]);
  });
});
