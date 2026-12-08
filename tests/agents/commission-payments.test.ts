import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { getAccountBalance } from "../../src/ledger/accounts";
import { computeAum } from "../../src/dashboard/aum";
import { buildCommissionBatch } from "../../src/commissions/batches";
import { updateCommissionSettings } from "../../src/commissions/settings";
import { setPayoutSending } from "../../src/payouts/settings";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createAdminWith, approveRequest, rejectRequest } from "../factories/refunds";
import { agentInvestorScenario, batchApi, checker, commissionOf, createAgent, createAgentBank, maker, payBatch, seedTiers } from "../factories/agents";
import { commissionSettlement, paymentAdminApi, paymentsOf, sendQueued, transferOf } from "../factories/commissionPayments";

// Commission batches: built (one payment per agent), raised, approved by a second person, sent on the shared outbound path to the agent's validated
// bank details, and settled by the bank's notice - with the ledger written at settlement and every hold that can stop it.

const balance = async (ownerType: "agent" | "platform" | "category", ownerId: string, accountType: "commission_payable" | "bricketx_share" | "category_allocation" | "bricketx_bank_fee_expense") =>
  (await getAccountBalance({ ownerType, ownerId, accountType })).balance.toFixed(2);

beforeEach(async () => {
  await seedTiers();
});

/** An agent with `principals` activated investments for one investor, each accrued. */
async function agentWith(principals: string[], agentOptions: Parameters<typeof createAgent>[0] = {}) {
  const agent = await createAgent(agentOptions);
  const s = await agentInvestorScenario(agent);
  const investments = [];
  for (const p of principals) investments.push(await s.activate(p));
  return { agent, s, investments };
}

describe("building the draft", () => {
  it("makes ONE payment per agent from every commission past its payable date, and building again changes nothing", async () => {
    const { agent, investments } = await agentWith(["250000.00", "250000.00"]);
    const other = await agentWith(["250000.00"]);
    const m = await maker();

    const built = await batchApi.build(m);
    expect(built.status).toBe(200);
    expect(built.body).toMatchObject({ paymentsCreated: 2, newlyHeld: 0 });

    const mine = await paymentsOf(agent.agent.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ status: "scheduled" });
    expect(mine[0].commissionAmount.toFixed(2)).toBe("13750.00"); // 6,250 + 7,500
    expect(mine[0].netAmount.toFixed(2)).toBe("13750.00");
    expect(mine[0].taxWithheld.toFixed(2)).toBe("0.00");
    expect((await paymentsOf(other.agent.agent.id))[0].commissionAmount.toFixed(2)).toBe("6250.00");
    expect(await prisma.commission.count({ where: { paymentId: mine[0].id } })).toBe(2);
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");

    const again = await batchApi.build(m);
    expect(again.body.paymentsCreated).toBe(0);
    expect(await prisma.commissionPayment.count()).toBe(2);
    expect(await prisma.commissionBatch.count({ where: { status: "draft" } })).toBe(1);
  });

  it("a commission is not paid before its payable date (a setting), and waits in the meantime", async () => {
    const admin = await createAdminWith(["admin"]);
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { payableAfterDays: 30 });
    const { agent } = await agentWith(["250000.00"]);
    const built = await batchApi.build(await maker());
    expect(built.body.paymentsCreated).toBe(0);
    expect(await paymentsOf(agent.agent.id)).toHaveLength(0);
    // Thirty-one days on, it is due.
    const later = await buildCommissionBatch({ source: "manual", today: new Date(Date.now() + 31 * 86_400_000) });
    expect(later.paymentsCreated).toBe(1);
  });

  it("the minimum payment (a setting) leaves a smaller amount to roll over", async () => {
    const admin = await createAdminWith(["admin"]);
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { minimumPayment: "10000.00" });
    const { agent } = await agentWith(["250000.00"]); // 6,250
    expect((await batchApi.build(await maker())).body).toMatchObject({ paymentsCreated: 0, belowMinimum: 1 });
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00"); // another investor: 6,250 -> 12,500 due
    expect((await batchApi.build(await maker())).body.paymentsCreated).toBe(1);
    expect((await paymentsOf(agent.agent.id))[0].commissionAmount.toFixed(2)).toBe("12500.00");
  });
});

describe("approval and payment, end to end", () => {
  it("a second person approves; the transfer goes to the agent's account; the bank's notice settles it: ledger, statuses, notices", async () => {
    const { agent, investments, s } = await agentWith(["250000.00"]);
    const m = await maker();
    const c = await checker();
    const batchId = await payBatch(m, c);

    const [payment] = await paymentsOf(agent.agent.id);
    expect(payment.status).toBe("approved");
    expect((await commissionOf(investments[0].id))!.status).toBe("approved");
    const outbound = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.paymentTransactionId! } });
    expect(outbound).toMatchObject({ direction: "outbound", settlesType: "commission", settlesId: payment.id, status: "pending" });
    expect(outbound.amount.toFixed(2)).toBe("6250.00");
    expect(outbound.destination).toBeNull(); // decided at the moment of sending

    expect(await sendQueued()).toBeGreaterThanOrEqual(1);
    const sent = await transferOf(payment.id);
    expect(sent.payment.status).toBe("sent");
    expect(sent.transfer!.input.beneficiary.accountHolderName).toBe("Test Agent");
    expect(sent.transfer!.input.beneficiary.iban).toBe("GB82WEST12345698765432");
    // Accepted: only the company's bank fee is posted.
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("6250.00");
    expect(await balance("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_bank_fee_expense")).toBe("13.27");

    const categoryBefore = await balance("category", s.categories[0].id, "category_allocation");
    expect((await commissionSettlement(payment.id, "payout.transfer.paid")).status).toBe(200);
    const paid = await prisma.commissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(paid.status).toBe("paid");
    expect(paid.ledgerTransactionId).not.toBeNull();
    const done = (await commissionOf(investments[0].id))!;
    expect(done.status).toBe("paid");
    expect(done.paidAt).not.toBeNull();
    // What was owed is cleared and the money has left the pool it was held in.
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("0.00");
    expect(await balance("category", s.categories[0].id, "category_allocation")).toBe((Number(categoryBefore) - 6250).toFixed(2));
    expect(await balance("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_share")).toBe("-6250.00");
    expect((await computeAum()).reconciled).toBe(true);
    await expectLedgerConsistent();

    const events = await prisma.commissionEvent.findMany({ where: { commissionId: done.id }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => e.type)).toEqual(["accrued", "batched", "approved", "paid"]);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_sent" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_paid" } })).toBe(1);
    expect((await prisma.commissionBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("approved");

    // The bank's notice repeated changes nothing.
    expect((await commissionSettlement(payment.id, "payout.transfer.paid")).status).toBe(200);
    expect(await prisma.ledgerTransaction.count({ where: { type: "commission_paid" } })).toBe(1);
  });

  it("the person who raised a batch cannot approve it (maker is not checker), and the super admin may act alone", async () => {
    await agentWith(["250000.00"]);
    const m = await maker();
    const built = await batchApi.build(m);
    const raised = await batchApi.raise(m, built.body.batchId);
    expect(raised.status).toBe(201);
    // A finance admin is not an approver at all.
    expect((await approveRequest(m, raised.body.approvalRequest.id)).status).toBeGreaterThanOrEqual(403);
    const adminMaker = await createAdminWith(["admin"]);
    const second = await batchApi.build(adminMaker); // same draft is already pending: nothing new
    expect(second.status).toBe(200);
  });

  it("the super admin raising a batch executes it directly (with the step-up code)", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const sa = await createAdminWith(["super_admin"]);
    const built = await batchApi.build(sa);
    const raised = await batchApi.raise(sa, built.body.batchId);
    expect(raised.status).toBe(201);
    expect(raised.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("approved");
  });

  it("rejecting the batch frees its commissions to be built again", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    const m = await maker();
    const built = await batchApi.build(m);
    const raised = await batchApi.raise(m, built.body.batchId);
    expect((await commissionOf(investments[0].id))!.status).toBe("pending_approval");
    expect((await rejectRequest(await checker(), raised.body.approvalRequest.id)).status).toBe(200);
    // Settled the next time anything reads or builds batches.
    const again = await batchApi.build(m);
    expect(again.body.paymentsCreated).toBe(1);
    expect((await prisma.commissionBatch.findUniqueOrThrow({ where: { id: built.body.batchId } })).status).toBe("rejected");
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("scheduled");
  });

  it("withdrawing the request frees them too", async () => {
    const { investments } = await agentWith(["250000.00"]);
    const m = await maker();
    const built = await batchApi.build(m);
    const raised = await batchApi.raise(m, built.body.batchId);
    const res = await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(m.headers).send({});
    expect(res.status).toBe(200);
    expect((await prisma.commissionBatch.findUniqueOrThrow({ where: { id: built.body.batchId } })).status).toBe("withdrawn");
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect((await commissionOf(investments[0].id))!.paymentId).toBeNull();
  });
});

describe("holds", () => {
  it("an agent with no bank account is built HELD (no_bank_account), told in the app, and rejoins once the account is valid", async () => {
    const { agent } = await agentWith(["250000.00"], { bank: false });
    const built = await batchApi.build(await maker());
    expect(built.body.newlyHeld).toBe(1);
    const [p] = await paymentsOf(agent.agent.id);
    expect(p).toMatchObject({ status: "held", heldReason: "no_bank_account" });
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_held" } })).toBe(1);

    await createAgentBank(agent.agent.id);
    await batchApi.build(await maker());
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "scheduled", heldReason: null });
  });

  it("an account the bank network has not accepted holds the payment (bank_details_not_valid)", async () => {
    const { agent } = await agentWith(["250000.00"], { bank: false });
    await createAgentBank(agent.agent.id, "Test Agent", undefined, "refused");
    await batchApi.build(await maker());
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "held", heldReason: "bank_details_not_valid" });
  });

  it("a deactivated agent's commission accrues but its payment is held (agent_not_active); nothing is lost", async () => {
    const { agent, investments } = await agentWith(["250000.00"], { status: "inactive" });
    await batchApi.build(await maker());
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "held", heldReason: "agent_not_active" });
    expect((await commissionOf(investments[0].id))!.amount.toFixed(2)).toBe("6250.00");
    // Not told: they cannot sign in to be told anything.
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_held" } })).toBe(0);
  });

  it("a lapsed agent's earned commission waits (agent_lapsed) and is released by reinstatement; the setting can let it through", async () => {
    const { agent } = await agentWith(["250000.00"]);
    await prisma.agentProfile.update({ where: { id: agent.agent.id }, data: { lapsedAt: new Date(), lapseReason: "admin_set" } });
    await batchApi.build(await maker());
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "held", heldReason: "agent_lapsed" });

    const admin = await createAdminWith(["admin"]);
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { holdPaymentWhileLapsed: false });
    await batchApi.build(await maker());
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("scheduled");
  });

  it("bank details that change after the batch was raised hold the payment at approval (bank_details_changed), and nothing is sent", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    const m = await maker();
    const built = await batchApi.build(m);
    const raised = await batchApi.raise(m, built.body.batchId);
    await prisma.agentBankAccount.update({ where: { agentId: agent.agent.id }, data: { bankDetails: { bankName: "Other Bank", country: "GB", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" }, detailsChangedAt: new Date() } });
    // The approval goes through, but this payment is held (the account is not the one the approver was shown) and nothing is queued to send.
    expect((await approveRequest(await checker(), raised.body.approvalRequest.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "held", heldReason: "bank_details_changed", paymentTransactionId: null });
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect(await prisma.paymentTransaction.count({ where: { settlesType: "commission" } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_held" } })).toBe(1);
  });

  it("the account changing after approval but before sending holds it at send and cancels the transfer (nothing is sent)", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    await payBatch(await maker(), await checker());
    await prisma.agentBankAccount.update({ where: { agentId: agent.agent.id }, data: { bankDetails: { bankName: "Other Bank", country: "GB", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" }, detailsChangedAt: new Date() } });
    await sendQueued();
    const [p] = await paymentsOf(agent.agent.id);
    expect(p).toMatchObject({ status: "held", heldReason: "bank_details_changed" });
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect(await prisma.paymentTransaction.count({ where: { settlesType: "commission", status: "cancelled" } })).toBe(1);
    const { fakeAirwallex } = await import("../helpers/fakeAirwallex");
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("an admin's hold stops a payment, freezes the agent's other building, and release puts it back in the draft", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const m = await maker();
    await batchApi.build(m);
    const [p] = await paymentsOf(agent.agent.id);
    expect((await paymentAdminApi.hold(m, p.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0]).toMatchObject({ status: "held", heldReason: "admin_hold", heldBy: m.user.id });
    // A held payment's agent gets nothing else built while it stays held.
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    await batchApi.build(m);
    expect(await paymentsOf(agent.agent.id)).toHaveLength(1);

    // A compliance admin may not read commission money at all.
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await paymentAdminApi.release(compliance, p.id)).status).toBe(403);
    expect((await paymentAdminApi.release(m, p.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("scheduled");
    expect(await prisma.auditLog.count({ where: { action: "commission_payment_released" } })).toBe(1);
  });

  it("the shared kill switch stops commission transfers being sent", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const sa = await createAdminWith(["super_admin"]);
    await setPayoutSending({ id: sa.user.id, roles: ["super_admin"] }, false, "Checking something first");
    await payBatch(await maker(), await checker());
    await sendQueued();
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("approved");
    await setPayoutSending({ id: sa.user.id, roles: ["super_admin"] }, true, "All clear");
    await sendQueued();
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("sent");
  });
});

describe("a transfer that fails or comes back", () => {
  it("a failed transfer is retried by a person, never automatically; requeue sends it back to the draft", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const m = await maker();
    await payBatch(m, await checker());
    const { fakeAirwallex } = await import("../helpers/fakeAirwallex");
    fakeAirwallex.failNext("definitive");
    await sendQueued();
    const [p] = await paymentsOf(agent.agent.id);
    expect(p.status).toBe("failed");
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("6250.00"); // nothing posted
    expect(await sendQueued()).toBe(0);
    expect((await paymentAdminApi.retry(m, p.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("sent");
  });

  it("requeue gives up on the failed transfer: the payment waits in the draft for a new approval", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    const m = await maker();
    await payBatch(m, await checker());
    const { fakeAirwallex } = await import("../helpers/fakeAirwallex");
    fakeAirwallex.failNext("definitive");
    await sendQueued();
    const [p] = await paymentsOf(agent.agent.id);
    expect((await paymentAdminApi.requeue(m, p.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("scheduled");
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
  });

  it("a payment the bank sends back after reporting it delivered is held (returned_by_bank), its cash mirrored, its commissions unpaid, and it needs a person and a fresh check to go out again", async () => {
    const { agent, investments, s } = await agentWith(["250000.00"]);
    const m = await maker();
    await payBatch(m, await checker());
    await sendQueued();
    const [p] = await paymentsOf(agent.agent.id);
    await commissionSettlement(p.id, "payout.transfer.paid");
    const poolAfterPaid = await balance("category", s.categories[0].id, "category_allocation");
    expect((await commissionSettlement(p.id, "payout.transfer.failed", "returned by the receiving bank")).status).toBe(200);

    const held = (await paymentsOf(agent.agent.id))[0];
    expect(held).toMatchObject({ status: "held", heldReason: "returned_by_bank" });
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("6250.00");
    expect(await balance("category", s.categories[0].id, "category_allocation")).toBe((Number(poolAfterPaid) + 6250).toFixed(2));
    expect((await computeAum()).reconciled).toBe(true);
    await expectLedgerConsistent();
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_returned" } })).toBe(1);

    // Another admin cannot build around it; a release needs the bank network to accept the details again.
    const { fakeAirwallex } = await import("../helpers/fakeAirwallex");
    fakeAirwallex.failNextValidate("unreachable");
    expect((await paymentAdminApi.release(m, held.id)).status).toBe(503);
    expect((await paymentAdminApi.release(m, held.id)).status).toBe(200);
    expect((await paymentsOf(agent.agent.id))[0].status).toBe("scheduled");
  });
});

describe("clawback and what an agent owes back", () => {
  it("an early exit inside the period reverses a commission that has not been paid: DR commission_payable / CR bricketx_share, clawed back with its reason", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    const { earlyExit } = await import("../factories/agents");
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("6250.00");
    await earlyExit(investments[0].id);
    const c = (await commissionOf(investments[0].id))!;
    expect(c.status).toBe("clawed_back");
    expect(c.clawbackReason).toMatch(/ended early/);
    expect(c.clawbackLedgerTransactionId).not.toBeNull();
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("0.00");
    expect(await balance("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_share")).toBe("0.00");
    expect(await prisma.commissionDebt.count()).toBe(0);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.commission_clawed_back" } })).toBe(1);
    await expectLedgerConsistent();
    expect((await computeAum()).reconciled).toBe(true);
    // Doing it again changes nothing.
    await earlyExit(investments[0].id);
    expect(await prisma.ledgerTransaction.count({ where: { type: "commission_clawback" } })).toBe(1);
  });

  it("an early exit AFTER the period leaves the commission alone", async () => {
    const { investments } = await agentWith(["250000.00"]);
    const { earlyExit } = await import("../factories/agents");
    const c = (await commissionOf(investments[0].id))!;
    await earlyExit(investments[0].id, new Date(c.clawbackUntil.getTime() + 86_400_000));
    expect((await commissionOf(investments[0].id))!.status).toBe("accrued");
    expect(await prisma.ledgerTransaction.count({ where: { type: "commission_clawback" } })).toBe(0);
  });

  it("a commission still in a draft payment is taken out of it, and the payment shrinks (or goes if it was the only one)", async () => {
    const { agent, investments } = await agentWith(["250000.00", "250000.00"]);
    const { earlyExit } = await import("../factories/agents");
    await batchApi.build(await maker());
    await earlyExit(investments[1].id);
    const [p] = await paymentsOf(agent.agent.id);
    expect(p.commissionAmount.toFixed(2)).toBe("6250.00");
    expect(p.netAmount.toFixed(2)).toBe("6250.00");
    await earlyExit(investments[0].id);
    expect(await paymentsOf(agent.agent.id)).toHaveLength(0);
  });

  it("one already PAID becomes a debt of the full amount, taken off the agent's next payment; the withheld part is restored to the company's share", async () => {
    const { agent, investments, s } = await agentWith(["250000.00"]);
    const m = await maker();
    const c = await checker();
    await payBatch(m, c);
    await sendQueued();
    const [first] = await paymentsOf(agent.agent.id);
    await commissionSettlement(first.id, "payout.transfer.paid");

    const { earlyExit } = await import("../factories/agents");
    await earlyExit(investments[0].id);
    const clawed = (await commissionOf(investments[0].id))!;
    expect(clawed.status).toBe("clawed_back");
    expect(clawed.paidAt).toBeNull();
    const debt = await prisma.commissionDebt.findUniqueOrThrow({ where: { commissionId: clawed.id } });
    expect(debt).toMatchObject({ status: "open", agentId: agent.agent.id });
    expect(debt.amount.toFixed(2)).toBe("6250.00");
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.debt_opened" } })).toBe(1);
    // No ledger entry for the debt: nothing was paid back yet.
    expect(await prisma.ledgerTransaction.count({ where: { type: "commission_clawback" } })).toBe(0);

    // A new commission of 7,500 (second investment, total 500k less the clawed-back first = 250k under the rule: 6,250).
    const next = await s.activate("250000.00");
    const nextCommission = (await commissionOf(next.id))!;
    expect(nextCommission.amount.toFixed(2)).toBe("6250.00");
    await payBatch(m, c);
    const payments = await paymentsOf(agent.agent.id);
    const second = payments[payments.length - 1];
    expect(second.commissionAmount.toFixed(2)).toBe("6250.00");
    expect(second.offsetAmount.toFixed(2)).toBe("6250.00");
    expect(second.netAmount.toFixed(2)).toBe("0.00");
    // All of it was taken off what the agent owed: nothing to send, settled at approval.
    expect(second.status).toBe("settled_by_offset");
    expect((await commissionOf(next.id))!.status).toBe("paid");
    // Booked at the batch's approval, so it names who raised the batch and who approved it; the first payment, delivered by the bank, names no one.
    const offsetEntry = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "commission_paid", sourceId: second.id } });
    expect([offsetEntry.maker, offsetEntry.checker]).toEqual([m.user.id, c.user.id]);
    const deliveredEntry = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "commission_paid", sourceId: first.id } });
    expect([deliveredEntry.maker, deliveredEntry.checker]).toEqual([null, null]);
    const settled = await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } });
    expect(settled).toMatchObject({ status: "recovered" });
    expect(settled.recoveredAmount.toFixed(2)).toBe("6250.00");
    expect(await prisma.commissionDebtOffset.count({ where: { debtId: debt.id, paymentId: second.id } })).toBe(1);
    // The share is whole again: -6,250 (first) - 6,250 (second accrual) + 6,250 (recovered).
    expect(await balance("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_share")).toBe("-6250.00");
    expect(await balance("agent", agent.agent.id, "commission_payable")).toBe("0.00");
    expect((await computeAum()).reconciled).toBe(true);
    await expectLedgerConsistent();
  });

  it("a partial offset: what cannot be taken off stays owed, and only the super admin can write it off, with a reason", async () => {
    const { agent, investments, s } = await agentWith(["250000.00"]);
    const m = await maker();
    const c = await checker();
    await payBatch(m, c);
    await sendQueued();
    const [first] = await paymentsOf(agent.agent.id);
    await commissionSettlement(first.id, "payout.transfer.paid");
    const { earlyExit } = await import("../factories/agents");
    await earlyExit(investments[0].id);
    const debt = await prisma.commissionDebt.findFirstOrThrow({ where: { agentId: agent.agent.id } });

    // A smaller commission than the debt: 3,000 is due against 6,250 owed. (Built directly: a 250,000 investment pays 6,250.)
    const small = await s.activate("250000.00");
    await prisma.$executeRaw`ALTER TABLE commissions DISABLE TRIGGER commissions_frozen_trg`;
    await prisma.$executeRaw`UPDATE commissions SET amount = 3000.00 WHERE investment_id = ${small.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE commissions ENABLE TRIGGER commissions_frozen_trg`;

    await payBatch(m, c);
    const payments = await paymentsOf(agent.agent.id);
    const second = payments[payments.length - 1];
    expect(second.offsetAmount.toFixed(2)).toBe("3000.00");
    expect(second.status).toBe("settled_by_offset");
    const partial = await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } });
    expect(partial).toMatchObject({ status: "open" });
    expect(partial.recoveredAmount.toFixed(2)).toBe("3000.00");

    const admin = await createAdminWith(["admin"]);
    const financeAdmin = await createAdminWith(["finance_admin"]);
    expect((await paymentAdminApi.writeOff(admin, debt.id)).status).toBe(403);
    expect((await paymentAdminApi.writeOff(financeAdmin, debt.id)).status).toBe(403);
    const sa = await createAdminWith(["super_admin"]);
    const res = await request(app).post(`/admin/commissions/debts/${debt.id}/write-off`).set(sa.headers).send({ reason: "x" });
    expect(res.status).toBe(422); // a reason is required, in words
    expect((await paymentAdminApi.writeOff(sa, debt.id)).status).toBe(200);
    const written = await prisma.commissionDebt.findUniqueOrThrow({ where: { id: debt.id } });
    expect(written).toMatchObject({ status: "written_off", writtenOffBy: sa.user.id });
    expect(await prisma.auditLog.count({ where: { action: "commission_debt_written_off", entityId: debt.id } })).toBe(1);
    expect((await paymentAdminApi.writeOff(sa, debt.id)).status).toBe(409);
  });

  it("a commission whose payment is on its way when the investment exits is dealt with when that transfer settles: it becomes a debt", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    await payBatch(await maker(), await checker());
    await sendQueued(); // the transfer has been accepted: in flight
    const { earlyExit } = await import("../factories/agents");
    await earlyExit(investments[0].id);
    expect((await commissionOf(investments[0].id))!.status).toBe("approved"); // untouched while it is in flight
    expect(await prisma.commissionDebt.count()).toBe(0);
    const [p] = await paymentsOf(agent.agent.id);
    await commissionSettlement(p.id, "payout.transfer.paid");
    expect((await commissionOf(investments[0].id))!.status).toBe("clawed_back");
    expect(await prisma.commissionDebt.count({ where: { agentId: agent.agent.id } })).toBe(1);
  });

  it("or, if that transfer fails and the payment is sent back, the commission is unpaid again and is reversed", async () => {
    const { agent, investments } = await agentWith(["250000.00"]);
    const m = await maker();
    await payBatch(m, await checker());
    await sendQueued();
    const { earlyExit } = await import("../factories/agents");
    await earlyExit(investments[0].id);
    const [p] = await paymentsOf(agent.agent.id);
    await commissionSettlement(p.id, "payout.transfer.failed", "refused");
    expect((await paymentAdminApi.requeue(m, p.id)).status).toBe(200);
    const { sweepClawbacks } = await import("../../src/commissions/clawback");
    await sweepClawbacks();
    expect((await commissionOf(investments[0].id))!.status).toBe("clawed_back");
    expect(await prisma.commissionDebt.count()).toBe(0);
    expect(await prisma.ledgerTransaction.count({ where: { type: "commission_clawback" } })).toBe(1);
  });
});
