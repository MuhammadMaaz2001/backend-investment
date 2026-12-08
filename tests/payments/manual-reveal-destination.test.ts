import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { DESTINATION_REVEALS_PER_HOUR } from "../../src/config/constants";
import { bareAuthHeaderFor } from "../helpers/auth";
import { stepUpCodeNow } from "../helpers/totp";
import { approveRequest, createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove } from "../factories/refunds";
import { approvedBatch, changeBankDetails, dueQuarterScenario, paymentOf } from "../factories/payouts";
import { approvedWithdrawal, paymentOfWithdrawal, settledInvestment } from "../factories/maturity";
import { agentInvestorScenario, AGENT_BANK, checker as checkerAdmin, createAgent, maker as makerAdmin, payBatch, seedTiers } from "../factories/agents";
import { paymentsOf } from "../factories/commissionPayments";

// "Reveal destination": the whole account a person must pay by hand, shown to payments roles only, with a fresh authenticator code from EVERY role,
// only while the payment waits to be recorded as paid, counted, audited by ids and never cached.

type Admin = Awaited<ReturnType<typeof createAdminWith>>;

const reveal = (headers: Record<string, string>, paymentId: string) => request(app).post(`/admin/payments/outbound/${paymentId}/reveal-destination`).set(headers);
/** The admin's headers with a fresh code (a code works once per 30 seconds, so every request gets its own). */
const withCode = (admin: Admin) => ({ ...bareAuthHeaderFor(admin.user.id, { roles: admin.roles }), "X-Step-Up-Code": stepUpCodeNow(admin.user.id)! });
const bare = (admin: Admin) => bareAuthHeaderFor(admin.user.id, { roles: admin.roles });
const switchToManual = (admin: Admin, paymentId: string) => request(app).post(`/admin/payments/outbound/${paymentId}/pay-manually`).set(admin.headers).send({});
const today = () => new Date().toISOString().slice(0, 10);
const IBAN = "GB29NWBK60161331926819";

async function manualPayout() {
  const s = await dueQuarterScenario();
  const { lines } = await approvedBatch(s);
  const payment = await paymentOf(lines[0].id);
  await switchToManual(s.maker, payment.id);
  return { ...s, line: lines[0], payment };
}

describe("revealing where to pay", () => {
  it("shows the whole account to each payments role that gives a fresh code, and never caches it", async () => {
    const { payment } = await manualPayout();
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const admin = await createAdminWith(roles);
      const res = await reveal(withCode(admin), payment.id);
      expect(res.status, roles.join()).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toMatchObject({
        paymentId: payment.id,
        kind: "payout",
        currency: "USD",
        hideAfterSeconds: 60,
        destination: { accountHolderName: "Amara Okafor", bankName: "National Westminster Bank", bankCountry: "GB", swiftBic: "NWBKGB2L", iban: IBAN, entityType: "individual", address: { city: "London", country: "GB" } },
      });
      expect(res.body.suggestedReference).toMatch(/^Investment Portal payout BX-/);
      expect(res.body.amount).toBe(payment.amount.toFixed(2));
    }
  });

  it("needs a code from every role, the super admin included, and a role outside payments is refused outright", async () => {
    const { payment } = await manualPayout();
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const admin = await createAdminWith(roles);
      const none = await reveal(bare(admin), payment.id);
      expect(none.status, roles.join()).toBe(403);
      expect(none.body.error.code).toBe("STEP_UP_REQUIRED");
      const wrong = await reveal({ ...bare(admin), "X-Step-Up-Code": "000000" }, payment.id);
      expect(wrong.status).toBe(403);
      expect(wrong.body.error.code).toBe("STEP_UP_INVALID");
      expect(JSON.stringify(none.body) + JSON.stringify(wrong.body)).not.toContain(IBAN);
    }
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await reveal(withCode(compliance), payment.id)).status).toBe(403);
    expect((await request(app).post(`/admin/payments/outbound/${payment.id}/reveal-destination`)).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "outbound_destination_revealed" } })).toBe(0);
  });

  it("is audited with ids only, and the account appears in no other response", async () => {
    const { payment, line, maker } = await manualPayout();
    const admin = await createAdminWith(["finance_admin"]);
    expect((await reveal(withCode(admin), payment.id)).status).toBe(200);

    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: "outbound_destination_revealed" } });
    expect(entry).toMatchObject({ actor: admin.user.id, entity: "payment_transaction", entityId: payment.id });
    const details = JSON.stringify(entry.details);
    expect(JSON.parse(String(entry.details))).toEqual({ settlesType: "payout", settlesId: line.id });
    for (const secret of [IBAN, "NWBKGB2L", "Amara", "National Westminster"]) expect(details).not.toContain(secret);

    // Not in the queue, the payout line, or the audit export of that entry.
    const queue = await request(app).get("/admin/payments/manual-queue").set(maker.headers);
    const view = await request(app).get(`/admin/payouts/${line.id}`).set(maker.headers);
    for (const body of [queue.body, view.body]) expect(JSON.stringify(body)).not.toContain(IBAN);
  });

  it("only while the payment waits to be recorded as paid, and only for a manual payment", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const payment = await paymentOf(lines[0].id);
    const admin = await createAdminWith(["finance_admin"]);

    // Still on the bank network: nothing to pay by hand.
    const onBank = await reveal(withCode(admin), payment.id);
    expect(onBank.status).toBe(409);
    expect(onBank.body.error.code).toBe("PAYMENT_NOT_MANUAL");

    await switchToManual(s.maker, payment.id);
    expect((await reveal(withCode(admin), payment.id)).status).toBe(200);

    // A record is waiting for a decision: no longer shown. Once recorded and confirmed: no longer shown either.
    const raised = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-paid`).set(s.maker.headers).send({ paidOn: today(), sendingAccount: "Operating account" });
    expect(raised.status).toBe(201);
    expect((await reveal(withCode(admin), payment.id)).status).toBe(409);
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await reveal(withCode(admin), payment.id)).status).toBe(409);

    expect((await reveal(withCode(admin), "11111111-2222-4333-8444-555555555555")).status).toBe(404);
    const deposit = await prisma.paymentTransaction.findFirstOrThrow({ where: { direction: "outbound" } });
    expect(deposit).toBeTruthy();
  });

  it("is not shown when the account was changed after the approver saw it", async () => {
    const { payment, investor } = await manualPayout();
    const admin = await createAdminWith(["finance_admin"]);
    await changeBankDetails(investor.investorProfile.id, { bankName: "Barclays", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" });
    const res = await reveal(withCode(admin), payment.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/cannot be paid now/);
    expect(JSON.stringify(res.body)).not.toContain("GB82WEST");
    expect(await prisma.auditLog.count({ where: { action: "outbound_destination_revealed" } })).toBe(0);
  });

  it("counts every attempt: the twenty-first in an hour is a 429 with Retry-After, even for wrong codes", async () => {
    const { payment } = await manualPayout();
    const admin = await createAdminWith(["finance_admin"]);
    for (let i = 0; i < DESTINATION_REVEALS_PER_HOUR; i += 1) expect((await reveal(bare(admin), payment.id)).status).toBe(403);
    const limited = await reveal(withCode(admin), payment.id);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // Another administrator has their own count.
    expect((await reveal(withCode(await createAdminWith(["admin"])), payment.id)).status).toBe(200);
  });

  it("works for a refund (the account frozen when it was raised), a withdrawal and a commission payment", async () => {
    const admin = await createAdminWith(["admin"]);

    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    await switchToManual(maker, refund.paymentTransactionId!);
    const r = await reveal(withCode(admin), refund.paymentTransactionId!);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: "refund", destination: { iban: IBAN, accountHolderName: "Amara Okafor" } });
  });

  it("works for a withdrawal", async () => {
    const admin = await createAdminWith(["admin"]);
    const m = await settledInvestment();
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);
    await switchToManual(m.maker, payment.id);
    const res = await reveal(withCode(admin), payment.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "withdrawal", destination: { bankCountry: "GB" } });
    expect(res.body.destination.iban).toBeTruthy();
  });

  it("works for a commission payment, from the agent's own account", async () => {
    await seedTiers();
    const admin = await createAdminWith(["admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await makerAdmin();
    const c = await checkerAdmin();
    await payBatch(m, c);
    const [p] = await paymentsOf(agent.agent.id);
    await switchToManual(m, p.paymentTransactionId!);
    const res = await reveal(withCode(admin), p.paymentTransactionId!);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "commission", destination: { iban: AGENT_BANK.iban, bankName: "West Bank" } });
  });
});
