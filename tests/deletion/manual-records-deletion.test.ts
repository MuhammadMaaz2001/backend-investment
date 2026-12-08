import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { manualRecordsFor, manualRecordsRefusal } from "../../scripts/lib/cleanupManualRecords";
import { approveRequest, createAdminWith } from "../factories/refunds";
import { approvedBatch, dueQuarterScenario, paymentOf } from "../factories/payouts";

// Money recorded by hand is money history. The permanent delete and the dev cleanup script never remove it: an administrator who recorded any is
// refused, and so is an investor it was recorded for (who is refused by the ledger already, which is why a manual record can never reach a
// deletable account).

const today = () => new Date().toISOString().slice(0, 10);

async function payoutPaidByHand() {
  const s = await dueQuarterScenario();
  const { lines } = await approvedBatch(s);
  const payment = await paymentOf(lines[0].id);
  await request(app).post(`/admin/payments/outbound/${payment.id}/pay-manually`).set(s.maker.headers).send({});
  const raised = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-paid`).set(s.maker.headers).send({ paidOn: today(), sendingAccount: "Operating account" });
  expect(raised.status).toBe(201);
  expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
  return { ...s, payment };
}

describe("the dev cleanup script's refusal", () => {
  it("names what it found for an administrator who recorded a payment and for an investor one was recorded for, and nothing for anyone else", async () => {
    const s = await payoutPaidByHand();

    const maker = await prisma.$transaction((tx) => manualRecordsFor(tx, { userId: s.maker.user.id, investorId: null }));
    expect(maker).toMatchObject({ manualRecordsRaised: 1, manualPaymentsRecorded: 1 });
    expect(manualRecordsRefusal("maker@test", maker)).toMatch(/money recorded by hand .*manualRecordsRaised: 1.*never deleted/);

    const investor = await prisma.$transaction((tx) => manualRecordsFor(tx, { userId: s.investor.user.id, investorId: s.investor.investorProfile.id }));
    expect(investor.manualPaymentsForInvestor).toBe(1);
    expect(manualRecordsRefusal("investor@test", investor)).toMatch(/manualPaymentsForInvestor: 1/);

    const bystander = await createAdminWith(["admin"]);
    const none = await prisma.$transaction((tx) => manualRecordsFor(tx, { userId: bystander.user.id, investorId: null }));
    expect(none).toEqual({ manualRecordsRaised: 0, manualPaymentsRecorded: 0, manualPaymentsForInvestor: 0 });
    expect(manualRecordsRefusal("admin@test", none)).toBeNull();
  });

  it("also counts a deposit recorded by hand against the investor's investment", async () => {
    const s = await dueQuarterScenario();
    await prisma.paymentTransaction.create({
      data: {
        id: randomUUID(), direction: "inbound", method: "wire_swift", channel: "manual", amount: 10, currency: "USD", status: "completed",
        settlesType: "investment", settlesId: s.investor.investment.id, receivedOn: new Date(), receivingAccount: "Collections", manualRequestId: (await prisma.approvalRequest.create({ data: { entityType: "investment", entityId: s.investor.investment.id, action: "record_manual_payment", maker: s.maker.user.id, createdAt: new Date() } })).id, manualRecordedBy: s.maker.user.id, createdAt: new Date(),
      },
    });
    const found = await prisma.$transaction((tx) => manualRecordsFor(tx, { userId: s.investor.user.id, investorId: s.investor.investorProfile.id }));
    expect(found.manualPaymentsForInvestor).toBe(1);
  });
});

describe("permanent delete", () => {
  it("refuses an administrator who is named only as having recorded a payment by hand", async () => {
    const sa = await createAdminWith(["super_admin"]);
    const target = await createAdminWith(["finance_admin"]);
    const other = await createAdminWith(["admin"]);
    // No approval request, ledger or sign-in names the target: only the manual record does.
    const approval = await prisma.approvalRequest.create({ data: { entityType: "payout", entityId: randomUUID(), action: "record_manual_paid", maker: other.user.id, createdAt: new Date() } });
    await prisma.manualPaymentRecord.create({ data: { id: randomUUID(), kind: "payout", type: "paid", status: "pending", approvalRequestId: approval.id, createdBy: target.user.id, createdAt: new Date() } });

    const res = await request(app).delete(`/admin/admins/${target.user.id}`).set(sa.headers);
    expect(res.status).toBe(409);
    expect(res.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain("ACCOUNT_HAS_ACTIVITY");
    expect(await prisma.user.count({ where: { id: target.user.id } })).toBe(1);
  });

  it("refuses an investor whose payout was paid by hand", async () => {
    const s = await payoutPaidByHand();
    const sa = await createAdminWith(["super_admin"]);
    const res = await request(app).delete(`/admin/investors/${s.investor.investorProfile.id}`).set(sa.headers);
    expect(res.status).toBe(409);
    expect(res.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain("INVESTOR_HAS_MONEY_HISTORY");
    expect(await prisma.manualPaymentRecordItem.count()).toBe(1);
  });
});
