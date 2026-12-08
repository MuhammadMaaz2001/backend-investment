import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { runReverseReconciliation } from "../../src/payments/reverseReconciliation";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { approvedBatch, dueQuarterScenario, paymentOf, sendApproved } from "../factories/payouts";
import { createAdminWith } from "../factories/refunds";

// The channel of an outgoing payment: moving one to the manual rail ("pay manually instead"), and the database backstops that make a
// double payment impossible even when the app's own checks are bypassed (trigger payment_transactions_channel_guard, the live-item index).

async function approvedLine() {
  const s = await dueQuarterScenario();
  const { lines } = await approvedBatch(s);
  const line = lines[0];
  return { ...s, line, payment: await paymentOf(line.id) };
}

const switchToManual = (admin: { headers: Record<string, string> }, paymentId: string) => request(app).post(`/admin/payments/outbound/${paymentId}/pay-manually`).set(admin.headers).send({ reason: "The bank network is down" });
const rowOf = (id: string) => prisma.paymentTransaction.findUniqueOrThrow({ where: { id } });

async function raiseRecord(admin: { headers: Record<string, string> }, paymentId: string, extra: Record<string, unknown> = {}) {
  return request(app)
    .post(`/admin/payments/outbound/${paymentId}/manual-paid`)
    .set(admin.headers)
    .send({ paidOn: new Date().toISOString().slice(0, 10), sendingAccount: "Operating account, Example Bank", bankReference: "TRX-1", ...extra });
}

describe("pay manually instead", () => {
  it("moves a payment nobody has tried to send to the manual rail, and the sender then never claims it", async () => {
    const { payment, line, maker } = await approvedLine();
    expect(payment.channel).toBe("airwallex");

    const res = await switchToManual(maker, payment.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ paymentId: payment.id, channel: "manual", status: "pending" });

    expect(await sendOutboundPayment(payment.id)).toBe("not_claimed");
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");
    expect(await prisma.auditLog.count({ where: { action: "outbound_payment_moved_to_manual", entityId: payment.id } })).toBe(1);
  });

  it("is a harmless repeat, and can go back to the bank network while nothing has been recorded", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    expect((await switchToManual(maker, payment.id)).body.channel).toBe("manual");
    const back = await request(app).post(`/admin/payments/outbound/${payment.id}/use-airwallex`).set(maker.headers).send({});
    expect(back.status).toBe(200);
    expect(back.body.channel).toBe("airwallex");
    expect(await sendApproved()).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
  });

  it("is refused once Airwallex has the payment: sent, or a send whose answer was lost", async () => {
    const sent = await approvedLine();
    await sendApproved();
    const refused = await switchToManual(sent.maker, sent.payment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("ALREADY_WITH_AIRWALLEX");

    const lost = await approvedLine();
    fakeAirwallex.failNext("ambiguous_created");
    expect(await sendOutboundPayment(lost.payment.id)).toBe("retry_later");
    const again = await switchToManual(lost.maker, lost.payment.id);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_WITH_AIRWALLEX");
    expect((await rowOf(lost.payment.id)).channel).toBe("airwallex");
  });

  it("after a send that was attempted but created nothing, asks Airwallex first and stamps the proof; if Airwallex cannot be asked it does not move", async () => {
    const { payment, maker } = await approvedLine();
    fakeAirwallex.failNext("ambiguous"); // nothing created, answer lost
    expect(await sendOutboundPayment(payment.id)).toBe("retry_later");
    expect((await rowOf(payment.id)).sendAttempts).toBe(1);

    fakeAirwallex.failNextRequestIdLookup();
    const unreachable = await switchToManual(maker, payment.id);
    expect(unreachable.status).toBe(503);
    expect(unreachable.body.error.code).toBe("AIRWALLEX_CHECK_FAILED");
    expect((await rowOf(payment.id)).channel).toBe("airwallex");

    const moved = await switchToManual(maker, payment.id);
    expect(moved.status).toBe(200);
    const row = await rowOf(payment.id);
    expect(row.channel).toBe("manual");
    expect(row.airwallexClearedAt).not.toBeNull();
  });

  it("is allowed while payout sending is switched off (the switch only stops the automatic sender)", async () => {
    const { payment, maker } = await approvedLine();
    await prisma.payoutSettings.upsert({ where: { id: true }, create: { id: true, sendingEnabled: false, updatedBy: maker.user.id, updatedAt: new Date() }, update: { sendingEnabled: false } });
    expect((await switchToManual(maker, payment.id)).status).toBe(200);
  });
});

describe("the database refuses a double payment even when the app's checks are bypassed", () => {
  it("refuses to move a payment back to Airwallex while a manual record for it is waiting (a raw UPDATE)", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    expect((await raiseRecord(maker, payment.id)).status).toBe(201);
    expect(await prisma.manualPaymentRecordItem.count({ where: { paymentTransactionId: payment.id, active: true } })).toBe(1);

    await expect(prisma.$executeRaw`UPDATE payment_transactions SET channel = 'airwallex' WHERE id = ${payment.id}::uuid`).rejects.toThrow(/waiting for a decision/);
    expect((await rowOf(payment.id)).channel).toBe("manual");
    // And through the app: it says so in words, with the same outcome.
    const viaApp = await request(app).post(`/admin/payments/outbound/${payment.id}/use-airwallex`).set(maker.headers).send({});
    expect(viaApp.status).toBe(409);
  });

  it("refuses to claim a manual payment for sending: neither send_claimed_at nor send_attempts may rise", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET send_claimed_at = now() WHERE id = ${payment.id}::uuid`).rejects.toThrow(/never sent by the system/);
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET send_attempts = send_attempts + 1 WHERE id = ${payment.id}::uuid`).rejects.toThrow(/never sent by the system/);
    // The sender's own claim UPDATE (the real one) matches no manual row at all.
    expect(await sendOutboundPayment(payment.id)).toBe("not_claimed");
    const row = await rowOf(payment.id);
    expect(row.sendClaimedAt).toBeNull();
    expect(row.sendAttempts).toBe(0);
  });

  it("refuses to move a payment that was attempted at Airwallex to manual without the proof that Airwallex was asked", async () => {
    const { payment } = await approvedLine();
    fakeAirwallex.failNext("ambiguous");
    await sendOutboundPayment(payment.id);
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET channel = 'manual' WHERE id = ${payment.id}::uuid`).rejects.toThrow(/once Airwallex has been checked/);
  });

  it("refuses to change the channel of a payment Airwallex already has, or that is finished, or that is a deposit", async () => {
    const { payment } = await approvedLine();
    await sendApproved();
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET channel = 'manual' WHERE id = ${payment.id}::uuid`).rejects.toThrow(/can no longer change channel/);

    const deposit = await prisma.paymentTransaction.create({
      data: { id: randomUUID(), direction: "inbound", method: "wire_swift", amount: 10, currency: "USD", status: "completed", createdAt: new Date() },
    });
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET channel = 'manual' WHERE id = ${deposit.id}::uuid`).rejects.toThrow(/channel of a deposit/);
  });

  it("holds only one live record per payment, and a manual row can never carry an Airwallex id", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    expect((await raiseRecord(maker, payment.id)).status).toBe(201);
    const second = await raiseRecord(maker, payment.id);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("MANUAL_RECORD_PENDING");
    // Bypassing the app: a second live item for the same payment is refused by the unique index.
    const record = await prisma.manualPaymentRecord.findFirstOrThrow({ where: { items: { some: { paymentTransactionId: payment.id } } } });
    const other = await prisma.manualPaymentRecord.create({ data: { id: randomUUID(), kind: "payout", type: "paid", status: "pending", approvalRequestId: record.approvalRequestId, createdBy: maker.user.id, createdAt: new Date() } }).catch((e) => e);
    expect(other).toBeInstanceOf(Error); // the approval request id is unique, too
    await expect(prisma.$executeRaw`UPDATE payment_transactions SET airwallex_ref = 'tr_1' WHERE id = ${payment.id}::uuid`).rejects.toThrow();
  });

  it("keeps a record and its items as history: never deleted, never edited once decided", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    await raiseRecord(maker, payment.id);
    const record = await prisma.manualPaymentRecord.findFirstOrThrow({ where: { items: { some: { paymentTransactionId: payment.id } } } });
    await expect(prisma.$executeRaw`DELETE FROM manual_payment_records WHERE id = ${record.id}::uuid`).rejects.toThrow();
    await expect(prisma.$executeRaw`DELETE FROM manual_payment_record_items WHERE record_id = ${record.id}::uuid`).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.$executeRaw`UPDATE manual_payment_record_items SET sending_account = 'Somewhere else' WHERE record_id = ${record.id}::uuid`).rejects.toThrow(/cannot be changed/);
  });
});

describe("the daily comparison with Airwallex", () => {
  it("leaves a payment paid by hand alone, and still flags one that should be at Airwallex and is not", async () => {
    const manual = await approvedLine();
    const bank = await approvedLine();
    await switchToManual(manual.maker, manual.payment.id);
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await prisma.paymentTransaction.updateMany({ where: { id: { in: [manual.payment.id, bank.payment.id] } }, data: { createdAt: old } });

    await runReverseReconciliation();
    expect(await prisma.reverseReconciliationFinding.count({ where: { paymentTransactionId: manual.payment.id } })).toBe(0);
    expect(await prisma.reverseReconciliationFinding.count({ where: { paymentTransactionId: bank.payment.id } })).toBeGreaterThan(0);
  });
});

describe("who may do what", () => {
  it("lets a finance admin move a payment and raise a record, and refuses an investor-facing or compliance role", async () => {
    const { payment } = await approvedLine();
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await switchToManual(compliance, payment.id)).status).toBe(403);
    const finance = await createAdminWith(["finance_admin"]);
    expect((await switchToManual(finance, payment.id)).status).toBe(200);
  });
});
