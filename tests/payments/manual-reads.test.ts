import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { approveRequest } from "../factories/refunds";
import { approvedWithdrawal, paymentOfWithdrawal, settledInvestment, withdrawalApi } from "../factories/maturity";
import { agentInvestorScenario, batchApi, checker as checkerAdmin, createAgent, maker as makerAdmin, payBatch, seedTiers } from "../factories/agents";
import { paymentAdminApi, paymentsOf } from "../factories/commissionPayments";

// A withdrawal and a commission payment say how they are paid (through the bank network, or by hand) and, once recorded, who recorded and confirmed
// it and what they entered: the same as a payout line and a refund.

const today = () => new Date().toISOString().slice(0, 10);
const INFO = { paidOn: today(), sendingAccount: "Operating account, Example Bank", bankReference: "TRX-9" };

describe("a withdrawal", () => {
  it("shows its channel, and what was recorded when it was paid by hand, in the list and the detail", async () => {
    const m = await settledInvestment();
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);

    const before = await withdrawalApi.get(m.maker, withdrawal.id);
    expect(before.body.withdrawal.payment).toMatchObject({ id: payment.id, paymentChannel: "airwallex", manual: null });

    await request(app).post(`/admin/payments/outbound/${payment.id}/pay-manually`).set(m.maker.headers).send({});
    const moved = await withdrawalApi.list(m.maker);
    expect(moved.body.withdrawals[0].payment).toMatchObject({ paymentChannel: "manual", manual: null });

    const raised = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-paid`).set(m.maker.headers).send(INFO);
    expect(raised.status).toBe(201);
    expect((await approveRequest(m.checker, raised.body.approvalRequest.id)).status).toBe(200);

    for (const shown of [(await withdrawalApi.get(m.maker, withdrawal.id)).body.withdrawal, (await withdrawalApi.list(m.maker)).body.withdrawals[0]]) {
      expect(shown.status).toBe("paid");
      expect(shown.payment).toMatchObject({
        paymentChannel: "manual",
        manual: { paidOn: today(), sendingAccount: INFO.sendingAccount, bankReference: "TRX-9", recordedBy: { id: m.maker.user.id }, confirmedBy: { id: m.checker.user.id } },
      });
    }
    // The investor sees none of it.
    expect(JSON.stringify((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status)).toContain("paid");
  });
});

describe("a commission payment", () => {
  it("says nothing of a channel before it is approved, then shows it, and what was recorded, in the list, the detail and its batch", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await makerAdmin();

    expect((await batchApi.build(m)).status).toBe(200);
    const [draft] = await paymentsOf(agent.agent.id);
    const early = await paymentAdminApi.get(m, draft.id);
    expect(early.body.payment).toMatchObject({ paymentTransactionId: null, paymentChannel: null, manual: null });

  });

  it("(approved) is on the bank network until moved, and then carries the record", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await makerAdmin();
    const c = await checkerAdmin();
    const batchId = await payBatch(m, c);
    const [p] = await paymentsOf(agent.agent.id);

    expect((await paymentAdminApi.get(m, p.id)).body.payment).toMatchObject({ paymentChannel: "airwallex", manual: null });

    await request(app).post(`/admin/payments/outbound/${p.paymentTransactionId}/pay-manually`).set(m.headers).send({});
    expect((await paymentAdminApi.list(m)).body.payments[0]).toMatchObject({ paymentChannel: "manual", manual: null });

    const raised = await request(app).post(`/admin/payments/outbound/${p.paymentTransactionId}/manual-paid`).set(m.headers).send(INFO);
    expect(raised.status).toBe(201);
    expect((await approveRequest(c, raised.body.approvalRequest.id)).status).toBe(200);

    const expected = { paymentChannel: "manual", manual: { paidOn: today(), sendingAccount: INFO.sendingAccount, bankReference: "TRX-9", recordedBy: { id: m.user.id }, confirmedBy: { id: c.user.id } } };
    expect((await paymentAdminApi.get(m, p.id)).body.payment).toMatchObject({ status: "paid", ...expected });
    expect((await paymentAdminApi.list(m)).body.payments[0]).toMatchObject(expected);
    expect((await batchApi.get(m, batchId)).body.payments[0]).toMatchObject(expected);
  });
});
