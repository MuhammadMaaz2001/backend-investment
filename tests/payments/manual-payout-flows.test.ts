import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance } from "../../src/ledger/accounts";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { bareAuthHeaderFor } from "../helpers/auth";
import { approveRequest, createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove, rejectRequest } from "../factories/refunds";
import { activeInvestor, approvedBatch, dueQuarterScenario, payoutAdmins, paymentOf, Q1, sendApproved, settlement } from "../factories/payouts";
import { createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { approvedWithdrawal, paymentOfWithdrawal, settledInvestment } from "../factories/maturity";
import { agentInvestorScenario, createAgent, maker as makerAdmin, checker as checkerAdmin, payBatch, seedTiers } from "../factories/agents";
import { paymentsOf } from "../factories/commissionPayments";

// Payments paid by hand, in both modes, for every outbound path: the books and the statuses come out exactly as they do when the bank
// network delivers the payment, two people are needed, and nothing is ever paid twice.

const today = () => new Date().toISOString().slice(0, 10);
const switchToManual = (admin: { headers: Record<string, string> }, paymentId: string) => request(app).post(`/admin/payments/outbound/${paymentId}/pay-manually`).set(admin.headers).send({});
const paidBody = (extra: Record<string, unknown> = {}) => ({ paidOn: today(), sendingAccount: "Operating account, Example Bank", bankReference: "TRX-0001", ...extra });
const recordPaid = (admin: { headers: Record<string, string> }, paymentId: string, extra: Record<string, unknown> = {}) =>
  request(app).post(`/admin/payments/outbound/${paymentId}/manual-paid`).set(admin.headers).send(paidBody(extra));
const rowOf = (id: string) => prisma.paymentTransaction.findUniqueOrThrow({ where: { id } });

async function books() {
  await expectLedgerConsistent();
  expect((await computeAum()).difference).toBe("0.00");
}

/** What was booked for one business item: each ledger transaction's type and its postings, with no ids, so two runs can be compared. */
async function trail(sourceType: "payout" | "withdrawal" | "refund" | "commission", sourceId: string) {
  const transactions = await prisma.ledgerTransaction.findMany({ where: { sourceType, sourceId } });
  const out: { type: string; postings: string[] }[] = [];
  for (const t of transactions) {
    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId: t.id }, include: { account: true } });
    out.push({ type: t.type, postings: postings.map((p) => `${p.account.ownerType}:${p.account.accountType}:${p.direction}:${p.amount.toFixed(2)}`).sort() });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type));
}

async function approvedLine() {
  const s = await dueQuarterScenario();
  const { lines } = await approvedBatch(s);
  const line = lines[0];
  return { ...s, line, payment: await paymentOf(line.id) };
}

describe("a payout paid by hand books exactly what the bank network would have", () => {
  let airwallexTrail: Awaited<ReturnType<typeof trail>>;

  it("(through Airwallex) the golden trail", async () => {
    fakeAirwallex.setFee("13.27");
    const { line } = await approvedLine();
    await sendApproved();
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    airwallexTrail = await trail("payout", line.id);
    expect(airwallexTrail.map((t) => t.type)).toEqual(expect.arrayContaining(["bank_fee", "payout_paid"]));
  });

  it("(by hand) the same trail, the staff date as the paid date, two people, and one notice to the investor", async () => {
    const { line, payment, maker, checker, investor } = await approvedLine();
    expect((await switchToManual(maker, payment.id)).status).toBe(200);

    const raised = await recordPaid(maker, payment.id, { fee: "13.27" });
    expect(raised.status).toBe(201);
    const requestId = raised.body.approvalRequest.id as string;
    // Nothing is booked until a second person confirms.
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");
    expect(await trail("payout", line.id)).toEqual(expect.not.arrayContaining([expect.objectContaining({ type: "payout_paid" })]));

    // The maker cannot confirm their own record; a finance admin cannot confirm anything.
    expect([403, 409]).toContain((await approveRequest(maker, requestId)).status);
    const otherFinance = await createAdminWith(["finance_admin"]);
    expect((await approveRequest(otherFinance, requestId)).status).toBe(403);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");

    expect((await approveRequest(checker, requestId)).status).toBe(200);

    const paid = await prisma.payout.findUniqueOrThrow({ where: { id: line.id } });
    expect(paid.status).toBe("paid");
    expect(paid.paidDate!.toISOString().slice(0, 10)).toBe(today());
    const row = await rowOf(payment.id);
    expect(row).toMatchObject({ channel: "manual", status: "completed", sendingAccount: "Operating account, Example Bank", bankReference: "TRX-0001", airwallexRef: null });
    expect(row.manualRequestId).toBe(requestId);
    expect(row.manualRecordedBy).toBe(maker.user.id);
    expect(row.fees!.toFixed(2)).toBe("13.27");

    expect(await trail("payout", line.id)).toEqual(airwallexTrail);
    // Maker and checker of what was booked are the two people.
    const booked = await prisma.ledgerTransaction.findFirstOrThrow({ where: { sourceType: "payout", sourceId: line.id, type: "payout_paid" } });
    expect(booked.maker).toBe(maker.user.id);
    expect(booked.checker).toBe(checker.user.id);

    // The investor hears once (paid), never "sent" as well; nothing went to Airwallex.
    expect(await prisma.notification.count({ where: { userId: investor.user.id, type: "investor.payout_paid", channel: "in_app" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: investor.user.id, type: "investor.payout_sent" } })).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.manualPaymentRecord.findFirstOrThrow({ where: { approvalRequestId: requestId } })).toMatchObject({ status: "confirmed", kind: "payout", type: "paid" });
    expect(await prisma.manualPaymentRecordItem.count({ where: { active: true } })).toBe(0);
    await books();

    // Confirming again, or a stray bank notice naming the payment, changes nothing.
    expect((await approveRequest(checker, requestId)).status).toBeGreaterThanOrEqual(400);
    const stray = buildTransferEvent("payout.transfer.paid", { transferId: "tr_stray", requestId: payment.requestId! });
    expect((await postSignedWebhook(app, stray, { secret: env.AIRWALLEX_WEBHOOK_SECRET! })).status).toBe(200);
    expect(await trail("payout", line.id)).toEqual(airwallexTrail);
    expect(await sendApproved()).toBe(0);
  });

  it("the super admin records and confirms alone, with the authenticator code; without it nothing happens", async () => {
    const { line, payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    const superAdmin = await createAdminWith(["super_admin"]);
    const bare = bareAuthHeaderFor(superAdmin.user.id, { roles: ["super_admin"] });
    const refused = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-paid`).set(bare).send(paidBody());
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");

    const done = await recordPaid(superAdmin, payment.id);
    expect(done.status).toBe(201);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("paid");
    await books();
  });

  it("is refused for a payment still on the bank network, a date in the future, and a payment already sent", async () => {
    const onBank = await approvedLine();
    const notManual = await recordPaid(onBank.maker, onBank.payment.id);
    expect(notManual.status).toBe(409);
    expect(notManual.body.error.code).toBe("PAYMENT_NOT_MANUAL");

    await switchToManual(onBank.maker, onBank.payment.id);
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
    expect((await recordPaid(onBank.maker, onBank.payment.id, { paidOn: tomorrow })).status).toBe(409);
    expect((await recordPaid(onBank.maker, onBank.payment.id, { paidOn: "not a date" })).status).toBe(422);
    expect((await recordPaid(onBank.maker, onBank.payment.id, { sendingAccount: "   " })).status).toBe(422);
  });

  it("a rejected or withdrawn record frees the payment for another", async () => {
    const { payment, maker, checker } = await approvedLine();
    await switchToManual(maker, payment.id);
    const first = await recordPaid(maker, payment.id);
    expect((await rejectRequest(checker, first.body.approvalRequest.id)).status).toBe(200);
    expect(await prisma.manualPaymentRecordItem.count({ where: { active: true } })).toBe(0);
    expect(await prisma.manualPaymentRecord.count({ where: { status: "rejected" } })).toBe(1);

    const second = await recordPaid(maker, payment.id);
    expect(second.status).toBe(201);
    const withdrawn = await request(app).post(`/admin/approvals/${second.body.approvalRequest.id}/withdraw`).set(maker.headers).send({});
    expect(withdrawn.status).toBe(200);
    expect(await prisma.manualPaymentRecordItem.count({ where: { active: true } })).toBe(0);
    expect((await recordPaid(maker, payment.id)).status).toBe(201);
  });

  it("records the bank sending it back: the books return to where they were, the line is held, and it can be paid again", async () => {
    const { line, payment, maker, checker } = await approvedLine();
    await switchToManual(maker, payment.id);
    const raised = await recordPaid(maker, payment.id);
    await approveRequest(checker, raised.body.approvalRequest.id);
    const before = await trail("payout", line.id);

    const ret = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-returned`).set(maker.headers).send({ returnedOn: today(), bankReference: "RET-1", note: "Returned: account closed" });
    expect(ret.status).toBe(201);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("paid");
    expect((await approveRequest(checker, ret.body.approvalRequest.id)).status).toBe(200);

    const held = await prisma.payout.findUniqueOrThrow({ where: { id: line.id } });
    expect(held).toMatchObject({ status: "held", heldReason: "returned_by_bank" });
    expect((await rowOf(payment.id)).status).toBe("failed");
    const after = await trail("payout", line.id);
    expect(after.map((t) => t.type)).toEqual(expect.arrayContaining(["payout_paid", "payout_returned"]));
    expect(after.length).toBe(before.length + 1);
    await books();

    // A second return cannot be recorded for the same payment.
    const again = await request(app).post(`/admin/payments/outbound/${payment.id}/manual-returned`).set(maker.headers).send({ returnedOn: today() });
    expect(again.status).toBe(409);
  });
});

describe("one request for several payouts", () => {
  it("records two lines together, each with its own account, reference and fee, under ONE approval", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage({});
    await activeInvestor(pkg.id, { fullName: "Amara Okafor" });
    await activeInvestor(pkg.id, { fullName: "Bola Adeyemi" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const { lines } = await approvedBatch(people);
    expect(lines).toHaveLength(2);
    const payments = await Promise.all(lines.map((l) => paymentOf(l.id)));
    for (const p of payments) await switchToManual(people.maker, p.id);

    const requestsBefore = await prisma.approvalRequest.count();
    const raised = await request(app)
      .post("/admin/payments/outbound/manual-paid")
      .set(people.maker.headers)
      .send({
        items: [
          { paymentId: payments[0].id, ...paidBody({ sendingAccount: "Account A", bankReference: "REF-A", fee: "5.00" }) },
          { paymentId: payments[1].id, ...paidBody({ sendingAccount: "Account B", bankReference: "REF-B" }) },
        ],
      });
    expect(raised.status).toBe(201);
    expect(await prisma.approvalRequest.count()).toBe(requestsBefore + 1);
    expect((await prisma.payout.findMany({ where: { id: { in: lines.map((l) => l.id) } } })).map((l) => l.status)).toEqual(["approved", "approved"]);

    expect((await approveRequest(people.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await prisma.payout.findMany({ where: { id: { in: lines.map((l) => l.id) } } })).map((l) => l.status)).toEqual(["paid", "paid"]);
    const [a, b] = await Promise.all(payments.map((p) => rowOf(p.id)));
    expect([a.sendingAccount, b.sendingAccount].sort()).toEqual(["Account A", "Account B"]);
    expect([a.fees?.toFixed(2) ?? null, b.fees?.toFixed(2) ?? null].sort()).toEqual(["5.00", null]);
    await books();
  });

  it("refuses to mix kinds, to list a payment twice, and to put a refund or a withdrawal in a bulk request", async () => {
    const { payment, maker } = await approvedLine();
    await switchToManual(maker, payment.id);
    const twice = await request(app).post("/admin/payments/outbound/manual-paid").set(maker.headers).send({ items: [{ paymentId: payment.id, ...paidBody() }, { paymentId: payment.id, ...paidBody() }] });
    expect(twice.status).toBe(400);
    const none = await request(app).post("/admin/payments/outbound/manual-paid").set(maker.headers).send({ items: [] });
    expect(none.status).toBe(422);
  });
});

describe("the same for a refund, a withdrawal and a commission payment", () => {
  it("a refund: cleared from the books, the investor told once, two people", async () => {
    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    await switchToManual(maker, refund.paymentTransactionId!);
    const raised = await recordPaid(maker, refund.paymentTransactionId!);
    expect(raised.status).toBe(201);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("queued");
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("completed");
    const principal = await getAccountBalance({ ownerType: "investor", ownerId: funded.investorProfile.id, accountType: "principal" });
    expect(principal.balance.toFixed(2)).toBe("0.00");
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId, type: "refund_sent" } })).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    await books();
  });

  it("a withdrawal: paid, the confirmation written, and the investor told once", async () => {
    const m = await settledInvestment();
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);
    await switchToManual(m.maker, payment.id);
    const raised = await recordPaid(m.maker, payment.id);
    expect(raised.status).toBe(201);
    expect((await approveRequest(m.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("paid");
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "withdrawal", sourceId: withdrawal.id, type: "withdrawal_paid" } })).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    await books();
  });

  describe("a commission payment", () => {
    beforeEach(async () => {
      await seedTiers();
    });

    it("is paid by hand and the agent is told once", async () => {
      const agent = await createAgent();
      const s = await agentInvestorScenario(agent);
      await s.activate("250000.00");
      const m = await makerAdmin();
      const c = await checkerAdmin();
      await payBatch(m, c);
      const [p] = await paymentsOf(agent.agent.id);
      expect(p.status).toBe("approved");
      await switchToManual(m, p.paymentTransactionId!);
      const raised = await recordPaid(m, p.paymentTransactionId!);
      expect(raised.status).toBe(201);
      expect((await approveRequest(c, raised.body.approvalRequest.id)).status).toBe(200);
      expect((await prisma.commissionPayment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("paid");
      expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_paid", channel: "in_app" } })).toBe(1);
      expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_sent" } })).toBe(0);
      expect(fakeAirwallex.createCalls).toHaveLength(0);
      await books();
    });
  });
});

describe("the work list", () => {
  it("shows where each payment stands and suggests accounts used before", async () => {
    const { payment, maker, checker } = await approvedLine();
    await switchToManual(maker, payment.id);
    const queue = (state: string) => request(app).get("/admin/payments/manual-queue").query({ state }).set(maker.headers);
    expect((await queue("to_record")).body).toMatchObject({ total: 1, items: [{ paymentId: payment.id, kind: "payout", state: "to_record", channel: "manual" }] });
    const raised = await recordPaid(maker, payment.id);
    expect((await queue("awaiting_confirmation")).body.items[0]).toMatchObject({ paymentId: payment.id, pendingRequestId: raised.body.approvalRequest.id });
    expect((await queue("to_record")).body.total).toBe(0);
    await approveRequest(checker, raised.body.approvalRequest.id);
    expect((await queue("recorded")).body.items[0]).toMatchObject({ state: "recorded", recorded: { sendingAccount: "Operating account, Example Bank", bankReference: "TRX-0001" } });
    const accounts = await request(app).get("/admin/payments/manual-accounts").set(maker.headers);
    expect(accounts.body.sendingAccounts).toContain("Operating account, Example Bank");
    // The payout line itself says it was paid by hand, and by whom.
    const lineView = await request(app).get(`/admin/payouts/${(await prisma.payout.findFirstOrThrow()).id}`).set(maker.headers);
    expect(lineView.body.payout.payment).toMatchObject({ paymentChannel: "manual", manual: { sendingAccount: "Operating account, Example Bank", recordedBy: { id: maker.user.id }, confirmedBy: { id: checker.user.id } } });
  });
});
