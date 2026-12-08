import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { approveRequest, createAdminWith, createFundedInvestment, getRefund, investmentRefundBody, raiseAndApprove } from "../factories/refunds";
import { approvedBatch, dueQuarterScenario, paymentOf, sendApproved } from "../factories/payouts";
import { approvedWithdrawal, paymentOfWithdrawal, settledInvestment, withdrawalApi } from "../factories/maturity";
import { agentInvestorScenario, checker as checkerAdmin, createAgent, maker as makerAdmin, payBatch, seedTiers } from "../factories/agents";
import { paymentAdminApi, paymentsOf } from "../factories/commissionPayments";

// Every admin read of an outbound payment (payout line, refund, withdrawal, commission payment) says whether it can be moved between the bank network
// and the manual rail, by the same rules the switch endpoints enforce (payments/switchRules.ts): a button is offered exactly when the request is allowed.

const connected = env.AIRWALLEX_CONNECTED;
afterEach(() => {
  (env as { AIRWALLEX_CONNECTED: boolean }).AIRWALLEX_CONNECTED = connected;
});

type Admin = Awaited<ReturnType<typeof createAdminWith>>;
const today = () => new Date().toISOString().slice(0, 10);
const toManual = (a: Admin, id: string) => request(app).post(`/admin/payments/outbound/${id}/pay-manually`).set(a.headers).send({});
const toAirwallex = (a: Admin, id: string) => request(app).post(`/admin/payments/outbound/${id}/use-airwallex`).set(a.headers).send({});
const lineView = async (a: Admin, lineId: string) => (await request(app).get(`/admin/payouts/${lineId}`).set(a.headers)).body.payout.payment;

async function payoutLine() {
  const s = await dueQuarterScenario();
  const { lines } = await approvedBatch(s);
  return { ...s, line: lines[0], payment: await paymentOf(lines[0].id) };
}

describe("the switch options on a payout line", () => {
  it("offers 'pay manually' on an unsent payment, and 'back to Airwallex' only once it is manual", async () => {
    const { maker, line, payment } = await payoutLine();
    expect(await lineView(maker, line.id)).toMatchObject({ paymentChannel: "airwallex", canSwitchToManual: true, canSwitchToAirwallex: false, cannotSwitchReason: null, switchNeedsCheck: false });

    expect((await toManual(maker, payment.id)).status).toBe(200);
    expect(await lineView(maker, line.id)).toMatchObject({ paymentChannel: "manual", canSwitchToManual: false, canSwitchToAirwallex: true, cannotSwitchReason: null, switchNeedsCheck: false });
  });

  it("explains why not once Airwallex has it, and what is waiting or recorded", async () => {
    const sent = await payoutLine();
    await sendApproved();
    const view = await lineView(sent.maker, sent.line.id);
    expect(view).toMatchObject({ canSwitchToManual: false, canSwitchToAirwallex: false, switchNeedsCheck: false });
    expect(view.cannotSwitchReason).toMatch(/Airwallex already has this payment/);

    const manual = await payoutLine();
    await toManual(manual.maker, manual.payment.id);
    const raised = await request(app).post(`/admin/payments/outbound/${manual.payment.id}/manual-paid`).set(manual.maker.headers).send({ paidOn: today(), sendingAccount: "Operating account" });
    expect(await lineView(manual.maker, manual.line.id)).toMatchObject({ canSwitchToManual: false, canSwitchToAirwallex: false });
    expect((await lineView(manual.maker, manual.line.id)).cannotSwitchReason).toMatch(/waiting for a decision/);

    expect((await approveRequest(manual.checker, raised.body.approvalRequest.id)).status).toBe(200);
    const done = await lineView(manual.maker, manual.line.id);
    expect(done).toMatchObject({ canSwitchToManual: false, canSwitchToAirwallex: false });
    expect(done.cannotSwitchReason).toMatch(/already been recorded as paid by hand/);
  });

  it("says 'needs a check' when a send was attempted: still offered, and the request can then refuse it", async () => {
    const { maker, line, payment } = await payoutLine();
    fakeAirwallex.failNext("ambiguous_created"); // Airwallex has it; the answer was lost
    expect(await sendOutboundPayment(payment.id)).toBe("retry_later");
    const view = await lineView(maker, line.id);
    expect(view).toMatchObject({ canSwitchToManual: true, switchNeedsCheck: true, cannotSwitchReason: null });
    // The check is what the list cannot make: the request itself is refused.
    expect((await toManual(maker, payment.id)).status).toBe(409);
  });

  it("is a server with no Airwallex: a manual payment cannot go back, and says why", async () => {
    (env as { AIRWALLEX_CONNECTED: boolean }).AIRWALLEX_CONNECTED = false;
    const { maker, line } = await payoutLine();
    const view = await lineView(maker, line.id);
    expect(view).toMatchObject({ paymentChannel: "manual", canSwitchToManual: false, canSwitchToAirwallex: false });
    expect(view.cannotSwitchReason).toMatch(/not connected to Airwallex/);
  });

  it("agrees with the endpoints: every flag that is true is accepted, every false is refused", async () => {
    const states: { name: string; make: () => Promise<{ maker: Admin; line: { id: string }; payment: { id: string } }> }[] = [
      { name: "unsent", make: payoutLine },
      {
        name: "manual",
        make: async () => {
          const s = await payoutLine();
          await toManual(s.maker, s.payment.id);
          return s;
        },
      },
      {
        name: "sent",
        make: async () => {
          const s = await payoutLine();
          await sendApproved();
          return s;
        },
      },
    ];
    for (const state of states) {
      const s = await state.make();
      const view = await lineView(s.maker, s.line.id);
      const manual = await toManual(s.maker, s.payment.id);
      // On the manual rail "pay manually" is an idempotent 200 even though it is not offered; check only where it is offered or refused.
      if (view.paymentChannel === "airwallex") expect(manual.status === 200, `${state.name}: canSwitchToManual`).toBe(view.canSwitchToManual);
      if (view.paymentChannel === "manual" && state.name === "manual") {
        const back = await toAirwallex(s.maker, s.payment.id);
        expect(back.status === 200, `${state.name}: canSwitchToAirwallex`).toBe(view.canSwitchToAirwallex);
      }
    }
  });
});

describe("the same fields on the other reads", () => {
  it("a refund", async () => {
    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    const refund = await (await import("../../src/lib/prisma")).prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    expect((await getRefund(maker, refundId)).body.refund.payment).toMatchObject({ canSwitchToManual: true, canSwitchToAirwallex: false, cannotSwitchReason: null, switchNeedsCheck: false });
    await toManual(maker, refund.paymentTransactionId!);
    expect((await getRefund(maker, refundId)).body.refund.payment).toMatchObject({ paymentChannel: "manual", canSwitchToManual: false, canSwitchToAirwallex: true });
  });

  it("a withdrawal, in the list and the detail", async () => {
    const m = await settledInvestment();
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);
    for (const shown of [(await withdrawalApi.get(m.maker, withdrawal.id)).body.withdrawal.payment, (await withdrawalApi.list(m.maker)).body.withdrawals[0].payment]) {
      expect(shown).toMatchObject({ canSwitchToManual: true, canSwitchToAirwallex: false, cannotSwitchReason: null });
    }
    await toManual(m.maker, payment.id);
    expect((await withdrawalApi.get(m.maker, withdrawal.id)).body.withdrawal.payment).toMatchObject({ paymentChannel: "manual", canSwitchToManual: false, canSwitchToAirwallex: true });
  });

  it("a commission payment: nothing to switch before it is approved, then the options, in the list, detail and batch", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await makerAdmin();
    const c = await checkerAdmin();
    const batchId = await payBatch(m, c);
    const [p] = await paymentsOf(agent.agent.id);

    const airwallexRow = { paymentChannel: "airwallex", canSwitchToManual: true, canSwitchToAirwallex: false, cannotSwitchReason: null, switchNeedsCheck: false };
    expect((await paymentAdminApi.get(m, p.id)).body.payment).toMatchObject(airwallexRow);
    expect((await paymentAdminApi.list(m)).body.payments[0]).toMatchObject(airwallexRow);

    await toManual(m, p.paymentTransactionId!);
    const manualRow = { paymentChannel: "manual", canSwitchToManual: false, canSwitchToAirwallex: true, cannotSwitchReason: null };
    expect((await paymentAdminApi.get(m, p.id)).body.payment).toMatchObject(manualRow);
    expect((await (await import("../factories/agents")).batchApi.get(m, batchId)).body.payments[0]).toMatchObject(manualRow);
  });

  it("a commission payment not yet approved has no payment, so no options", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await makerAdmin();
    const { batchApi } = await import("../factories/agents");
    expect((await batchApi.build(m)).status).toBe(200);
    const [draft] = await paymentsOf(agent.agent.id);
    expect((await paymentAdminApi.get(m, draft.id)).body.payment).toMatchObject({ paymentChannel: null, canSwitchToManual: false, canSwitchToAirwallex: false, cannotSwitchReason: null, switchNeedsCheck: false });
  });
});
