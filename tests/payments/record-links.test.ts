import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { findStuckPaymentRecords } from "../../src/payments/stuckRecords";
import { runReverseReconciliation } from "../../src/payments/reverseReconciliation";
import { resolvePaymentLinks } from "../../src/payments/links";
import { closePaymentChecksQueue } from "../../src/jobs/paymentChecks";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createFundedInvestment, createUnmatchedDeposit, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";

// Every stuck record and every finding says what it concerns on our side - the payment, the
// reconciliation, the refund and the investment (id and reference) - so admin-web can link straight to it.
// A link that does not exist is null.

afterAll(async () => {
  await closePaymentChecksQueue();
});

const HOUR = 60 * 60 * 1000;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const NONE = { paymentTransactionId: null, reconciliationId: null, refundId: null, investmentId: null, investmentRef: null, settlesType: null, settlesId: null };

async function insertRefund(reconciliationId: string, status: "queued" | "returned" = "queued") {
  const admin = await createAdminWith(["finance_admin"]);
  return prisma.refund.create({
    data: {
      source: "reconciliation",
      status,
      reconciliationId,
      amount: "1000.00",
      currency: "USD",
      reason: "test refund",
      destination: {},
      requestedBy: admin.user.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}

describe("stuck records carry what they link to", () => {
  it("a matched deposit with no posting links to its reconciliation, investment and reference; an unmatched one to its refund", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const appliedPt = await prisma.paymentTransaction.create({
      data: { direction: "inbound", method: "wire_swift", airwallexRef: "dep_links_applied", amount: "1000.00", currency: "USD", status: "completed", createdAt: minutesAgo(60) },
    });
    const applied = await prisma.reconciliation.create({ data: { paymentTransactionId: appliedPt.id, status: "matched", investmentId: funded.investment.id, reconciledAt: new Date() } });

    const heldPt = await prisma.paymentTransaction.create({
      data: { direction: "inbound", method: "wire_swift", airwallexRef: "dep_links_unheld", amount: "2000.00", currency: "USD", status: "completed", createdAt: minutesAgo(50) },
    });
    const unheld = await prisma.reconciliation.create({ data: { paymentTransactionId: heldPt.id, status: "exception", unmatchedReason: "no_reference" } });
    const refund = await insertRefund(unheld.id);

    const found = await findStuckPaymentRecords();

    expect(found.appliedWithoutPosting).toHaveLength(1);
    expect(found.appliedWithoutPosting[0].links).toEqual({
      ...NONE,
      paymentTransactionId: appliedPt.id,
      reconciliationId: applied.id,
      investmentId: funded.investment.id,
      investmentRef: funded.investment.internalRef,
    });
    // The legacy fields are still there beside the links.
    expect(found.appliedWithoutPosting[0]).toMatchObject({ reconciliationId: applied.id, investmentId: funded.investment.id });

    expect(found.unmatchedWithoutHold).toHaveLength(1);
    expect(found.unmatchedWithoutHold[0].links).toEqual({ ...NONE, paymentTransactionId: heldPt.id, reconciliationId: unheld.id, refundId: refund.id });
  });

  it("a payment with no reconciliation links to itself and nothing else", async () => {
    const pt = await prisma.paymentTransaction.create({
      data: { direction: "inbound", method: "wire_swift", airwallexRef: "dep_links_orphan", amount: "1000.00", currency: "USD", status: "completed", createdAt: minutesAgo(60) },
    });
    const found = await findStuckPaymentRecords();
    expect(found.paymentsWithoutReconciliation).toHaveLength(1);
    expect(found.paymentsWithoutReconciliation[0].links).toEqual({ ...NONE, paymentTransactionId: pt.id });
  });

  it("an unfinished notification links through its deposit id; a transfer notification through the transfer's id to the refund it settles", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const depositRow = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: funded.depositId } });
    const depositEvent = await prisma.airwallexWebhookEvent.create({
      data: { eventId: "evt_links_deposit", eventName: "deposit.settled", depositId: funded.depositId, signatureValid: true, payload: {}, outcome: "failed", errorClass: "ConflictError", errorMessage: "x", receivedAt: minutesAgo(40) },
    });

    // A refund of the investment, sent: its outbound payment has an Airwallex transfer id.
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const other = await createFundedInvestment({ principal: "30000.00" });
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(other.investment.id));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    const transferEvent = await prisma.airwallexWebhookEvent.create({
      data: {
        eventId: "evt_links_transfer",
        eventName: "payout.transfer.paid",
        signatureValid: true,
        payload: { id: "evt_links_transfer", name: "payout.transfer.paid", data: { id: transfer.id, request_id: transfer.requestId } },
        outcome: "received",
        receivedAt: minutesAgo(30),
      },
    });
    const strangerEvent = await prisma.airwallexWebhookEvent.create({
      data: { eventId: "evt_links_stranger", eventName: "payout.transfer.paid", signatureValid: true, payload: { data: { id: "tfr_nobody_knows", request_id: "nope" } }, outcome: "received", receivedAt: minutesAgo(20) },
    });

    const found = await findStuckPaymentRecords();
    const byId = new Map(found.webhookEvents.map((e) => [e.id, e]));

    expect(byId.get(depositEvent.id)!.links).toEqual({
      ...NONE,
      settlesType: "investment",
      settlesId: funded.investment.id,
      paymentTransactionId: depositRow.id,
      reconciliationId: funded.reconciliation.id,
      investmentId: funded.investment.id,
      investmentRef: funded.investment.internalRef,
    });

    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    const payment = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: refund.paymentTransactionId! } });
    expect(byId.get(transferEvent.id)!.links).toEqual({
      paymentTransactionId: payment.id,
      reconciliationId: other.reconciliation.id,
      refundId,
      investmentId: other.investment.id,
      investmentRef: other.investment.internalRef,
      settlesType: "refund",
      settlesId: refundId,
    });

    // An event about nothing we know of links to nothing.
    expect(byId.get(strangerEvent.id)!.links).toEqual(NONE);
  });

  it("a reversal that beat its deposit links to the deposit that now exists", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    await prisma.airwallexWebhookEvent.create({
      data: { eventId: "evt_links_reversal", eventName: "deposit.reversed", depositId: funded.depositId, signatureValid: true, payload: {}, outcome: "unknown_deposit", receivedAt: minutesAgo(60) },
    });
    const found = await findStuckPaymentRecords();
    expect(found.reversalsBeforeDeposit).toHaveLength(1);
    expect(found.reversalsBeforeDeposit[0].links).toMatchObject({
      reconciliationId: funded.reconciliation.id,
      investmentId: funded.investment.id,
      investmentRef: funded.investment.internalRef,
      refundId: null,
    });
  });

  it("the endpoint returns the links too, to a payments admin and to no one else", async () => {
    await prisma.paymentTransaction.create({
      data: { direction: "inbound", method: "wire_swift", airwallexRef: "dep_links_endpoint", amount: "1000.00", currency: "USD", status: "completed", createdAt: minutesAgo(60) },
    });
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const res = await request(app).get("/admin/payments/stuck-records").set(finance.headers);
    expect(res.status).toBe(200);
    expect(res.body.paymentsWithoutReconciliation[0].links).toMatchObject({ reconciliationId: null, refundId: null });
    expect((await request(app).get("/admin/payments/stuck-records").set(compliance.headers)).status).toBe(403);
  });
});

describe("findings carry what they link to", () => {
  it("a transfer finding links to its refund, the deposit and the investment; a deposit finding to its reconciliation and investment; a deposit we have no record of to nothing", async () => {
    const now = new Date(Date.now() + 7 * HOUR);
    const yesterdayNoon = new Date(startOfUtcDay(now).getTime() - 12 * HOUR);

    // Outbound: a refund sent, then the bank says it was delivered while we still wait.
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const refunded = await createFundedInvestment({ principal: "30000.00" });
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(refunded.investment.id));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    fakeAirwallex.setStatus(transfer.id, "PAID");

    // Inbound: a funded investment's deposit that the bank lists with a different amount.
    const funded = await createFundedInvestment({ principal: "50000.00" });
    await prisma.paymentTransaction.updateMany({ where: { airwallexRef: funded.depositId }, data: { createdAt: yesterdayNoon } });
    fakeAirwallex.addDeposit({ id: funded.depositId, amount: "49000.00", createdAt: yesterdayNoon });

    // Inbound: a deposit at the bank we never recorded.
    fakeAirwallex.addDeposit({ id: "dep_links_unknown", amount: "777.00", createdAt: yesterdayNoon });

    const result = await runReverseReconciliation(now);
    expect(result.open).toBe(3);

    const admin = await createAdminWith(["finance_admin"]);
    const res = await request(app).get("/admin/payments/reverse-reconciliation").set(admin.headers);
    expect(res.status).toBe(200);
    type Finding = { kind: string; airwallexId: string; links: Record<string, unknown> };
    const byKind = new Map((res.body.findings as Finding[]).map((f) => [f.kind, f]));

    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    expect(byKind.get("transfer_differs")!.links).toEqual({
      paymentTransactionId: refund.paymentTransactionId,
      reconciliationId: refunded.reconciliation.id,
      refundId,
      investmentId: refunded.investment.id,
      investmentRef: refunded.investment.internalRef,
      settlesType: "refund",
      settlesId: refundId,
    });

    const depositRow = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: funded.depositId } });
    expect(byKind.get("deposit_differs")!.links).toEqual({
      ...NONE,
      settlesType: "investment",
      settlesId: funded.investment.id,
      paymentTransactionId: depositRow.id,
      reconciliationId: funded.reconciliation.id,
      investmentId: funded.investment.id,
      investmentRef: funded.investment.internalRef,
    });

    expect(byKind.get("deposit_missing_here")!.links).toEqual(NONE);
  });

  it("a refunded deposit's finding names the refund that was raised against it", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    const depositRow = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: funded.depositId } });

    const links = (await resolvePaymentLinks([depositRow.id])).get(depositRow.id)!;
    expect(links).toMatchObject({ reconciliationId: funded.reconciliation.id, refundId, investmentId: funded.investment.id, investmentRef: funded.investment.internalRef });
  });

  it("a payment that does not exist has no links, and a deposit with a returned refund and a newer one in force names the one in force", async () => {
    expect((await resolvePaymentLinks(["00000000-0000-4000-8000-000000000000"])).size).toBe(0);

    const { reconciliation } = await createUnmatchedDeposit({ amount: 5000 });
    const returned = await insertRefund(reconciliation.id, "returned");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const inForce = await insertRefund(reconciliation.id, "queued");
    const links = (await resolvePaymentLinks([reconciliation.paymentTransactionId])).get(reconciliation.paymentTransactionId)!;
    expect(links.refundId).toBe(inForce.id);
    expect(links.refundId).not.toBe(returned.id);
  });
});
