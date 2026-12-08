import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance } from "../../src/ledger/accounts";
import { expectLedgerConsistent } from "../helpers/ledger";
import { bareAuthHeaderFor } from "../helpers/auth";
import { findStuckPaymentRecords } from "../../src/payments/stuckRecords";
import { approveRequest, createAdminWith, createFundedInvestment, createInvestorWithPayoutAccount, createPendingFundingInvestment, createUnmatchedDeposit, deliverDeposit } from "../factories/refunds";
import { createTestInvestment } from "../factories/investments";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";

// A payment that reached the company outside the bank network, recorded by one administrator and confirmed by another: booked like a deposit that
// arrived through the bank network, with the same shortfall and overpayment rules, and never counted twice.

const today = () => new Date().toISOString().slice(0, 10);
const body = (extra: Record<string, unknown> = {}) => ({ amount: "50000.00", receivedOn: today(), receivingAccount: "Collections account, Example Bank", bankReference: "INW-77", note: "Seen on the 17th", ...extra });
const record = (admin: { headers: Record<string, string> }, investmentId: string, extra: Record<string, unknown> = {}) => request(app).post(`/admin/investments/${investmentId}/manual-payment`).set(admin.headers).send(body(extra));
const options = (admin: { headers: Record<string, string> }, investmentId: string, amount?: string) => request(app).get(`/admin/investments/${investmentId}/manual-payment/options`).query(amount ? { amount } : {}).set(admin.headers);
const reload = (id: string) => prisma.investment.findUniqueOrThrow({ where: { id } });

async function books() {
  await expectLedgerConsistent();
  expect((await computeAum()).difference).toBe("0.00");
}

async function trailOf(investmentId: string) {
  const transactions = await prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: investmentId, type: "deposit_received" } });
  const out: string[][] = [];
  for (const t of transactions) {
    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId: t.id }, include: { account: true } });
    out.push(postings.map((p) => `${p.account.ownerType}:${p.account.accountType}:${p.direction}:${p.amount.toFixed(2)}`).sort());
  }
  return out;
}

async function setup(status: "pending_funding" | "docs_signed" = "pending_funding", principal = "50000.00") {
  const investor = await createInvestorWithPayoutAccount();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.package.id, principal, status });
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  return { investor, investment, maker, checker };
}

describe("recording a payment received outside the bank network", () => {
  let webhookTrail: string[][];

  it("(through the bank network) the golden trail of a funded investment", async () => {
    const funded = await createFundedInvestment();
    webhookTrail = await trailOf(funded.investment.id);
    expect(webhookTrail).toHaveLength(1);
  });

  it("is booked exactly like a deposit that arrived through the bank network, only after a second administrator confirms it", async () => {
    const { investment, maker, checker, investor } = await setup();
    const raised = await record(maker, investment.id);
    expect(raised.status).toBe(201);
    expect((await reload(investment.id)).status).toBe("pending_funding");
    expect(await prisma.paymentTransaction.count({ where: { channel: "manual" } })).toBe(0);

    // The maker cannot confirm; a finance admin never can.
    expect([403, 409]).toContain((await approveRequest(maker, raised.body.approvalRequest.id)).status);
    expect((await approveRequest(await createAdminWith(["finance_admin"]), raised.body.approvalRequest.id)).status).toBe(403);

    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    const funded = await reload(investment.id);
    expect(funded.status).toBe("pending_approval");
    expect(funded.amountReceived!.toFixed(2)).toBe("50000.00");
    expect(await trailOf(investment.id)).toEqual(webhookTrail);
    // The records are consistent: nothing is reported as stuck (a deposit with no reconciliation, or applied without its posting).
    const stuck = await findStuckPaymentRecords();
    expect(JSON.stringify(stuck)).not.toContain(investment.id);

    const payment = await prisma.paymentTransaction.findFirstOrThrow({ where: { channel: "manual" } });
    expect(payment).toMatchObject({ direction: "inbound", status: "completed", airwallexRef: null, receivingAccount: "Collections account, Example Bank", bankReference: "INW-77", settlesId: investment.id });
    expect(payment.receivedOn!.toISOString().slice(0, 10)).toBe(today());
    expect(payment.manualRecordedBy).toBe(maker.user.id);
    expect(payment.manualRequestId).toBe(raised.body.approvalRequest.id);
    expect(await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransactionId: payment.id } })).toMatchObject({ status: "resolved", investmentId: investment.id, resolvedBy: checker.user.id });
    const booked = await prisma.ledgerTransaction.findFirstOrThrow({ where: { sourceType: "investment", sourceId: investment.id, type: "deposit_received" } });
    expect(booked.maker).toBe(maker.user.id);
    expect(booked.checker).toBe(checker.user.id);
    // The activation approval was raised, as for any funded investment.
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment", entityId: investment.id, action: "activate", status: "pending" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: investor.user.id, type: "investment.funds_received" } })).toBeGreaterThan(0);
    await books();
  });

  it("also works while the investment has only been signed (docs_signed)", async () => {
    const { investment, maker, checker } = await setup("docs_signed");
    const raised = await record(maker, investment.id);
    expect(raised.status).toBe(201);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await reload(investment.id)).status).toBe("pending_approval");
    await books();
  });

  it("a short payment leaves the investment in funding_shortfall, and a second record tops it up", async () => {
    const { investment, maker, checker } = await setup();
    const first = await record(maker, investment.id, { amount: "40000.00" });
    expect((await approveRequest(checker, first.body.approvalRequest.id)).status).toBe(200);
    expect((await reload(investment.id)).status).toBe("funding_shortfall");

    const top = await record(maker, investment.id, { amount: "10000.00", bankReference: "INW-78" });
    expect(top.status).toBe(201);
    expect((await approveRequest(checker, top.body.approvalRequest.id)).status).toBe(200);
    const done = await reload(investment.id);
    expect(done.status).toBe("pending_approval");
    expect(done.amountReceived!.toFixed(2)).toBe("50000.00");
    expect(await prisma.paymentTransaction.count({ where: { channel: "manual", direction: "inbound" } })).toBe(2);
    await books();
  });

  it("an overpayment is booked in full and the excess is routed at activation, as for a bank-network deposit", async () => {
    const { investment, maker, checker } = await setup();
    const raised = await record(maker, investment.id, { amount: "50500.00" });
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    const funded = await reload(investment.id);
    expect(funded.status).toBe("pending_approval");
    expect(funded.amountReceived!.toFixed(2)).toBe("50500.00");
    expect(funded.principal.toFixed(2)).toBe("50000.00");
    await books();
  });

  it("the super admin records and confirms alone with the authenticator code, and not without it", async () => {
    const { investment } = await setup();
    const superAdmin = await createAdminWith(["super_admin"]);
    const refused = await request(app).post(`/admin/investments/${investment.id}/manual-payment`).set(bareAuthHeaderFor(superAdmin.user.id, { roles: ["super_admin"] })).send(body());
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await reload(investment.id)).status).toBe("pending_funding");

    expect((await record(superAdmin, investment.id)).status).toBe(201);
    expect((await reload(investment.id)).status).toBe("pending_approval");
    await books();
  });
});

describe("never counted twice with the bank network", () => {
  it("is refused while a deposit that arrived through the bank network is waiting to be matched to the investment", async () => {
    const { investment, maker } = await setup();
    // A deposit naming the investment but far too small to match on its own: held aside, tied to the investment.
    const { reconciliation } = await deliverDeposit({ amount: 100, reference: investment.internalRef });
    expect(reconciliation.status).toBe("mismatched");

    const opts = await options(maker, investment.id);
    expect(opts.body.canRaise).toBe(false);
    expect(opts.body.blockers.map((b: { code: string }) => b.code)).toContain("OPEN_AIRWALLEX_RECONCILIATION");
    const refused = await record(maker, investment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("OPEN_AIRWALLEX_RECONCILIATION");
    expect(await prisma.approvalRequest.count({ where: { action: "record_manual_payment" } })).toBe(0);
  });

  it("is refused again when it is confirmed, if such a deposit arrived in between", async () => {
    const { investment, maker, checker } = await setup();
    const raised = await record(maker, investment.id);
    expect(raised.status).toBe(201);
    await deliverDeposit({ amount: 100, reference: investment.internalRef });
    const confirmed = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(confirmed.status).toBe(409);
    expect(await prisma.paymentTransaction.count({ where: { channel: "manual" } })).toBe(0);
    expect((await reload(investment.id)).status).toBe("pending_funding");
  });

  it("only warns about an unmatched deposit of the same amount, and still lets it be recorded", async () => {
    const { investment, maker } = await setup();
    await createUnmatchedDeposit({ amount: 50000 });
    const opts = await options(maker, investment.id, "50000.00");
    expect(opts.body.canRaise).toBe(true);
    expect(opts.body.warnings.map((w: { code: string }) => w.code)).toEqual(["AIRWALLEX_DEPOSIT_SAME_AMOUNT"]);
    expect((await options(maker, investment.id, "123.45")).body.warnings).toEqual([]);

    const raised = await record(maker, investment.id);
    expect(raised.status).toBe(201);
    expect(raised.body.warnings.map((w: { code: string }) => w.code)).toEqual(["AIRWALLEX_DEPOSIT_SAME_AMOUNT"]);
  });

  it("a deposit that arrives through the bank network after the investment was funded by hand is held aside, not counted", async () => {
    const { investment, maker, checker } = await setup();
    const raised = await record(maker, investment.id);
    await approveRequest(checker, raised.body.approvalRequest.id);
    const { reconciliation } = await deliverDeposit({ amount: 50000, reference: investment.internalRef });
    expect(reconciliation).toMatchObject({ status: "mismatched", unmatchedReason: "investment_already_funded" });
    expect((await reload(investment.id)).amountReceived!.toFixed(2)).toBe("50000.00");
    expect(await trailOf(investment.id)).toHaveLength(1);
    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: "00000000-0000-0000-0000-000000000000", accountType: "suspense" });
    expect(suspense.balance.toFixed(2)).toBe("50000.00");
    await books();
  });

  it("is refused for an investment that is not waiting for a payment, and while another record is waiting", async () => {
    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const notWaiting = await record(maker, funded.investment.id);
    expect(notWaiting.status).toBe(409);
    expect(notWaiting.body.error.code).toBe("INVESTMENT_NOT_AWAITING_PAYMENT");

    const fresh = await createPendingFundingInvestment((await createInvestorWithPayoutAccount()).investorProfile.id);
    expect((await record(maker, fresh.id)).status).toBe(201);
    const second = await record(maker, fresh.id);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("MANUAL_PAYMENT_PENDING");
  });

  it("refuses a bad amount or date, and a role that may not raise it", async () => {
    const { investment, maker } = await setup();
    expect((await record(maker, investment.id, { amount: "0.00" })).status).toBe(400);
    expect((await record(maker, investment.id, { amount: "12.345" })).status).toBe(422);
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
    expect((await record(maker, investment.id, { receivedOn: tomorrow })).status).toBe(409);
    expect((await record(maker, investment.id, { receivingAccount: "" })).status).toBe(422);
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await record(compliance, investment.id)).status).toBe(403);
  });

  it("lists the receiving accounts to pick from by label only, never a whole number", async () => {
    const { investment, maker } = await setup();
    const opts = await options(maker, investment.id);
    expect(opts.status).toBe(200);
    expect(Array.isArray(opts.body.receivingAccounts)).toBe(true);
    for (const account of opts.body.receivingAccounts) expect(account.label).not.toMatch(/\d{9,}/);
  });
});

describe("the investment read says when a manual payment is waiting", () => {
  const detail = async (admin: { headers: Record<string, string> }, id: string) => (await request(app).get(`/admin/investments/${id}`).set(admin.headers)).body.investment;

  it("shows the request, amount, date and who raised it while it waits, and nothing once it is decided; never the account or the note", async () => {
    const { investment, maker, checker } = await setup();
    expect((await detail(maker, investment.id)).pendingManualPayment).toBeNull();

    const raised = await record(maker, investment.id);
    expect(raised.status).toBe(201);
    const shown = (await detail(checker, investment.id)).pendingManualPayment;
    expect(shown).toEqual({ requestId: raised.body.approvalRequest.id, amount: "50000.00", receivedOn: today(), raisedBy: expect.objectContaining({ id: maker.user.id }) });
    expect(JSON.stringify(shown)).not.toMatch(/Collections account|INW-77|Seen on the 17th/);

    // Offering the action again is refused, as the field says.
    expect((await record(maker, investment.id)).status).toBe(409);

    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect((await detail(checker, investment.id)).pendingManualPayment).toBeNull();
  });

  it("clears when the request is rejected, and a new one can be raised", async () => {
    const { investment, maker, checker } = await setup();
    const raised = await record(maker, investment.id);
    const rejected = await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/reject`).set(checker.headers).send({ remarks: "The amount does not match the bank statement" });
    expect(rejected.status).toBe(200);
    expect((await detail(maker, investment.id)).pendingManualPayment).toBeNull();
    expect((await record(maker, investment.id)).status).toBe(201);
  });
});
