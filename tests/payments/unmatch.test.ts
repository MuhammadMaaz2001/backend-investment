import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { expectLedgerConsistent } from "../helpers/ledger";
import { buildDepositReversedEvent, postSignedWebhook } from "../helpers/airwallex";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  deliverDeposit,
  raiseRefund,
  reconciliationRefundBody,
  type TestAdmin,
} from "../factories/refunds";

// "reconciliation:unmatch" — taking a matched deposit back off its investment before activation —
// and the shared detach core (payments/detach.ts) it shares with a bank reversal. See CLAUDE.md's
// unmatch entry.

async function admins() {
  return { finance: await createAdminWith(["finance_admin"]), admin: await createAdminWith(["admin"]), admin2: await createAdminWith(["admin"]) };
}

function propose(maker: TestAdmin, reconciliationId: string, note = "Matched to the wrong investor") {
  return request(app).post(`/admin/payments/reconciliations/${reconciliationId}/unmatch`).set(maker.headers).send({ note });
}

async function unmatch(maker: TestAdmin, checker: TestAdmin, reconciliationId: string) {
  const proposed = await propose(maker, reconciliationId);
  if (proposed.status !== 201) throw new Error(`propose failed: ${proposed.status} ${JSON.stringify(proposed.body)}`);
  const approved = await approveRequest(checker, proposed.body.approvalRequest.id);
  return { proposed, approved };
}

function proposeMatch(maker: TestAdmin, reconciliationId: string, investmentId: string) {
  return request(app).post(`/admin/payments/reconciliations/${reconciliationId}/resolve`).set(maker.headers).send({ investmentId });
}

async function investorBalance(investorId: string, accountType: string): Promise<string> {
  return (await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType } as never)).balance.toFixed(2);
}

async function suspenseBalance(): Promise<string> {
  return (await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never)).balance.toFixed(2);
}

/** What an investment holds, from the deposits actually applied to it. */
async function appliedTotal(investmentId: string): Promise<string> {
  const applied = await prisma.paymentTransaction.findMany({ where: { settlesType: "investment", settlesId: investmentId, status: "completed" } });
  return applied.reduce((sum, p) => sum + Number(p.amount), 0).toFixed(2);
}

async function sendReversal(depositId: string, amount: number, reference: string) {
  const res = await postSignedWebhook(app, buildDepositReversedEvent({ depositId, amount, reference }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  expect(res.status).toBe(200);
}

describe("unmatch — each status a matched deposit can be taken back from", () => {
  it("pending_approval: reverses the posting, cancels the activation request, returns to pending_funding and holds the money in suspense", async () => {
    const { finance, admin } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    expect(funded.investment.status).toBe("pending_approval");
    const investorId = funded.investorProfile.id;
    expect(await investorBalance(investorId, "principal")).toBe("50000.00");

    const { proposed, approved } = await unmatch(finance, admin, funded.reconciliation.id);
    expect(proposed.body.approvalRequest.status).toBe("pending");
    expect(approved.status).toBe(200);

    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } });
    expect(investment.status).toBe("pending_funding");
    expect(investment.amountReceived).toBeNull();

    // The activation request was cancelled, not rejected, and says why.
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id } });
    expect(activation.status).toBe("withdrawn");
    expect(activation.withdrawalReason).toMatch(/taken back off the investment/);

    // The investor's own accounts are back to zero and the money sits unattributed in suspense.
    expect(await investorBalance(investorId, "principal")).toBe("0.00");
    expect(await investorBalance(investorId, "pending_deposit")).toBe("0.00");
    expect(await suspenseBalance()).toBe("50000.00");

    const reconciliation = await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id }, include: { paymentTransaction: true } });
    expect(reconciliation.status).toBe("mismatched");
    expect(reconciliation.unmatchedReason).toBe("unmatched_by_admin");
    expect(reconciliation.investmentId).toBeNull();
    expect(reconciliation.notes).toContain("Matched to the wrong investor");
    expect(reconciliation.paymentTransaction.settlesId).toBeNull();
    expect(reconciliation.paymentTransaction.settlesType).toBeNull();

    expect(await prisma.auditLog.count({ where: { action: "reconciliation_unmatched", entityId: reconciliation.id } })).toBe(1);
    await expectLedgerConsistent();
  });

  it("funding_received (the status between funds arriving and the evaluation settling): taken back the same way", async () => {
    const { finance, admin } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    await prisma.investment.update({ where: { id: funded.investment.id }, data: { status: "funding_received" } });
    await prisma.approvalRequest.updateMany({ where: { entityType: "investment", entityId: funded.investment.id }, data: { status: "rejected" } });

    expect((await unmatch(finance, admin, funded.reconciliation.id)).approved.status).toBe(200);
    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } });
    expect(investment.status).toBe("pending_funding");
    expect(investment.amountReceived).toBeNull();
    expect(await investorBalance(funded.investorProfile.id, "principal")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("funding_shortfall (one deposit): back to pending_funding with nothing received", async () => {
    const { finance, admin } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00", amount: 40000 });
    expect(funded.investment.status).toBe("funding_shortfall");

    const { approved } = await unmatch(finance, admin, funded.reconciliation.id);
    expect(approved.status).toBe(200);

    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } });
    expect(investment.status).toBe("pending_funding");
    expect(investment.amountReceived).toBeNull();
    expect(await suspenseBalance()).toBe("40000.00");
    await expectLedgerConsistent();
  });

  it("with several deposits only the unmatched one comes off, and the status follows what remains", async () => {
    const { finance, admin } = await admins();
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const first = await deliverDeposit({ amount: 40000, reference: investment.internalRef });
    const second = await deliverDeposit({ amount: 9950, reference: investment.internalRef });
    let state = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(state.status).toBe("pending_approval");
    expect(state.amountReceived?.toFixed(2)).toBe("49950.00");

    // Taking the 9,950 back leaves 40,000 — too short to activate — so the investment is a funding
    // shortfall again and its activation request is cancelled.
    expect((await unmatch(finance, admin, second.reconciliation.id)).approved.status).toBe(200);
    state = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(state.status).toBe("funding_shortfall");
    expect(state.amountReceived?.toFixed(2)).toBe("40000.00");
    expect(state.amountReceived?.toFixed(2)).toBe(await appliedTotal(investment.id));
    expect(await investorBalance(investor.investorProfile.id, "principal")).toBe("40000.00");
    expect((await prisma.approvalRequest.findMany({ where: { entityType: "investment", entityId: investment.id, status: "pending" } })).length).toBe(0);

    // The first deposit is untouched, and taking it back too empties the investment.
    const firstRec = await prisma.reconciliation.findUniqueOrThrow({ where: { id: first.reconciliation.id } });
    expect(firstRec.status).toBe("matched");
    expect((await unmatch(finance, admin, first.reconciliation.id)).approved.status).toBe(200);
    state = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(state.status).toBe("pending_funding");
    expect(state.amountReceived).toBeNull();
    expect(await investorBalance(investor.investorProfile.id, "principal")).toBe("0.00");
    expect(await suspenseBalance()).toBe("49950.00");
    await expectLedgerConsistent();
  });

  it("an activated investment is refused with a plain message and nothing changes", async () => {
    const { finance, admin, admin2 } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: funded.investment.id, status: "pending" } });
    expect((await approveRequest(admin2, activation.id)).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("active");

    const res = await propose(finance, funded.reconciliation.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("already active");
    expect(res.body.error.message).not.toMatch(/active_|_status|funding_/);
    expect(await prisma.approvalRequest.count({ where: { entityType: "reconciliation", action: "unmatch" } })).toBe(0);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id } })).status).toBe("matched");
    expect(admin).toBeDefined();
    await expectLedgerConsistent();
  });

  it("the investment activating between the proposal and the confirmation refuses the confirmation, and the whole decision rolls back", async () => {
    const { finance, admin, admin2 } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const proposed = await propose(finance, funded.reconciliation.id);
    expect(proposed.status).toBe(201);
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: funded.investment.id, status: "pending" } });
    expect((await approveRequest(admin2, activation.id)).status).toBe(200);

    const res = await approveRequest(admin, proposed.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: proposed.body.approvalRequest.id } })).status).toBe("pending");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id } })).status).toBe("matched");
    await expectLedgerConsistent();
  });

  it("only a matched deposit can be unmatched, one request can be pending at a time, and a note is required", async () => {
    const { finance } = await admins();
    const unmatched = await deliverDeposit({ amount: 1234, reference: null });
    expect((await propose(finance, unmatched.reconciliation.id)).status).toBe(409);

    const funded = await createFundedInvestment({ principal: "50000.00" });
    expect((await request(app).post(`/admin/payments/reconciliations/${funded.reconciliation.id}/unmatch`).set(finance.headers).send({ note: "" })).status).toBe(422);
    expect((await propose(finance, funded.reconciliation.id)).status).toBe(201);
    expect((await propose(finance, funded.reconciliation.id)).status).toBe(409);

    const detail = await request(app).get(`/admin/payments/reconciliations/${funded.reconciliation.id}`).set(finance.headers);
    expect(detail.body.reconciliation.pendingUnmatchRequestId).not.toBeNull();
  });
});

describe("unmatch — the deposit can be used again", () => {
  it("a re-match after an unmatch posts and is not skipped by the ledger's idempotency", async () => {
    const { finance, admin, admin2 } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const investorId = funded.investorProfile.id;
    await unmatch(finance, admin, funded.reconciliation.id);
    expect(await investorBalance(investorId, "principal")).toBe("0.00");

    // Matched back to the same investment by hand.
    const proposed = await proposeMatch(finance, funded.reconciliation.id, funded.investment.id);
    expect(proposed.status).toBe(201);
    expect((await approveRequest(admin2, proposed.body.approvalRequest.id)).status).toBe(200);

    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } });
    expect(investment.status).toBe("pending_approval");
    expect(investment.amountReceived?.toFixed(2)).toBe("50000.00");
    expect(await investorBalance(investorId, "principal")).toBe("50000.00");
    expect(await investorBalance(investorId, "pending_deposit")).toBe("50000.00");
    expect(await suspenseBalance()).toBe("0.00");

    // Two funds-received entries, two reversals' worth of history, every key distinct.
    const received = await prisma.ledgerTransaction.findMany({ where: { type: "deposit_received", sourceId: investment.id } });
    expect(received).toHaveLength(2);
    expect(new Set(received.map((r) => r.idempotencyKey)).size).toBe(2);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed", sourceId: investment.id } })).toBe(1);
    // Matched automatically, so its only hold is the unmatch's; the manual match released it.
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense", sourceId: funded.reconciliation.id } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_suspense_released", sourceId: funded.reconciliation.id } })).toBe(1);

    // A fresh activation request exists for the amount that stands now.
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment", entityId: investment.id, status: "pending" } })).toBe(1);

    // The ledger names the people behind each decision: the webhook's own deposit has no one, the unmatch is finance's request approved by
    // the first admin, and the manual match is finance's request approved by the second.
    const receivedInOrder = [...received].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect([receivedInOrder[0].maker, receivedInOrder[0].checker]).toEqual([null, null]);
    expect([receivedInOrder[1].maker, receivedInOrder[1].checker]).toEqual([finance.user.id, admin2.user.id]);
    const reversal = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_reversed", sourceId: investment.id } });
    const hold = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_held_in_suspense", sourceId: funded.reconciliation.id } });
    for (const booked of [reversal, hold]) expect([booked.maker, booked.checker]).toEqual([finance.user.id, admin.user.id]);
    const released = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_suspense_released", sourceId: funded.reconciliation.id } });
    expect([released.maker, released.checker]).toEqual([finance.user.id, admin2.user.id]);

    // ...and it can be taken back a second time too.
    expect((await unmatch(finance, admin, funded.reconciliation.id)).approved.status).toBe(200);
    expect(await investorBalance(investorId, "principal")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("the deposit can be matched to a different investment", async () => {
    const { finance, admin, admin2 } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const other = await createInvestorWithPayoutAccount({ fullName: "Other Investor" });
    const otherInvestment = await createPendingFundingInvestment(other.investorProfile.id, "50000.00");

    await unmatch(finance, admin, funded.reconciliation.id);
    const proposed = await proposeMatch(finance, funded.reconciliation.id, otherInvestment.id);
    expect((await approveRequest(admin2, proposed.body.approvalRequest.id)).status).toBe(200);

    expect((await prisma.investment.findUniqueOrThrow({ where: { id: otherInvestment.id } })).status).toBe("pending_approval");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_funding");
    expect(await investorBalance(other.investorProfile.id, "principal")).toBe("50000.00");
    expect(await investorBalance(funded.investorProfile.id, "principal")).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("a refund after an unmatch is allowed — to the sender, since no investor is attached any more", async () => {
    const { finance, admin, admin2 } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00", payerName: "Amara Okafor" });
    await unmatch(finance, admin, funded.reconciliation.id);

    const body = reconciliationRefundBody(funded.reconciliation.id, {
      bankAccount: { entityType: "individual", firstName: "Amara", lastName: "Okafor", bankName: "National Westminster Bank", bankCountry: "GB", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" },
    });
    const raised = await raiseRefund(finance, body);
    expect(raised.status).toBe(201);
    expect((await approveRequest(admin2, raised.body.approvalRequestId)).status).toBe(200);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id } })).status).toBe("refunded");
  });

  it("a deposit held in suspense twice is still one held deposit (net-state), so a refund preview is not blocked", async () => {
    const { finance, admin } = await admins();
    const funded = await createFundedInvestment({ principal: "50000.00" });
    await unmatch(finance, admin, funded.reconciliation.id);
    const preview = await request(app)
      .get(`/admin/refunds/preview?sourceType=reconciliation&sourceId=${funded.reconciliation.id}`)
      .set(finance.headers);
    expect(preview.status).toBe(200);
    expect(preview.body.canRaise).toBe(true);
  });
});

describe("unmatch and a bank reversal share one detach core", () => {
  it("produce the same ledger result for the same deposit", async () => {
    const { finance, admin } = await admins();
    const a = await createFundedInvestment({ principal: "50000.00" });
    const b = await createFundedInvestment({ principal: "50000.00" });

    await unmatch(finance, admin, a.reconciliation.id);
    await sendReversal(b.depositId, 50000, b.investment.internalRef);

    async function reversalOf(investmentId: string) {
      const tx = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_reversed", sourceType: "investment", sourceId: investmentId }, include: { postings: { include: { account: true } } } });
      return tx.postings.map((p) => `${p.account.accountType}:${p.direction}:${p.amount.toFixed(2)}`).sort();
    }
    expect(await reversalOf(a.investment.id)).toEqual(await reversalOf(b.investment.id));
    expect(await reversalOf(a.investment.id)).toEqual(["pending_deposit:credit:50000.00", "principal:debit:50000.00"]);

    for (const f of [a, b]) {
      expect(await investorBalance(f.investorProfile.id, "principal")).toBe("0.00");
      expect(await investorBalance(f.investorProfile.id, "pending_deposit")).toBe("0.00");
      const inv = await prisma.investment.findUniqueOrThrow({ where: { id: f.investment.id } });
      expect(inv.amountReceived).toBeNull();
      const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: f.investment.id } });
      expect(activation.status).toBe("withdrawn");
    }
    // They differ only in what becomes of the deposit and the investment's resting status.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } })).status).toBe("pending_funding");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: b.investment.id } })).status).toBe("funding_reversed");
    await expectLedgerConsistent();
  });

  it("a bank reversal of one of two deposits reverses only that one, with its own key, and recomputes the status", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const first = await deliverDeposit({ amount: 40000, reference: investment.internalRef });
    const second = await deliverDeposit({ amount: 5000, reference: investment.internalRef });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).amountReceived?.toFixed(2)).toBe("45000.00");

    await sendReversal(second.depositId, 5000, investment.internalRef);

    const reversals = await prisma.ledgerTransaction.findMany({ where: { type: "deposit_reversed", sourceId: investment.id }, include: { postings: true } });
    expect(reversals).toHaveLength(1);
    expect(reversals[0].postings.every((p) => p.amount.toFixed(2) === "5000.00")).toBe(true);
    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.status).toBe("funding_shortfall");
    expect(after.amountReceived?.toFixed(2)).toBe("40000.00");
    expect(await investorBalance(investor.investorProfile.id, "principal")).toBe("40000.00");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: second.reconciliation.id } })).status).toBe("reversed");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: first.reconciliation.id } })).status).toBe("matched");

    // Reversing the other one too finishes the job.
    await sendReversal(first.depositId, 40000, investment.internalRef);
    const final = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(final.status).toBe("funding_reversed");
    expect(final.amountReceived).toBeNull();
    expect(await investorBalance(investor.investorProfile.id, "principal")).toBe("0.00");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed", sourceId: investment.id } })).toBe(2);
    await expectLedgerConsistent();
  });
});

describe("unmatch — concurrency and the super admin", () => {
  it("an unmatch and a top-up for the same investment serialise: every record agrees afterwards", async () => {
    const { finance, admin } = await admins();
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const first = await deliverDeposit({ amount: 40000, reference: investment.internalRef });
    const proposed = await propose(finance, first.reconciliation.id);
    expect(proposed.status).toBe(201);

    const [approved, topUp] = await Promise.allSettled([
      approveRequest(admin, proposed.body.approvalRequest.id),
      deliverDeposit({ amount: 10000, reference: investment.internalRef }),
    ]);
    expect(approved.status).toBe("fulfilled");
    expect(topUp.status).toBe("fulfilled");
    if (approved.status === "fulfilled") expect([200, 409]).toContain(approved.value.status);

    const state = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    const applied = await appliedTotal(investment.id);
    expect(state.amountReceived === null ? "0.00" : state.amountReceived.toFixed(2)).toBe(applied);
    expect(await investorBalance(investor.investorProfile.id, "principal")).toBe(applied);
    await expectLedgerConsistent();
  });

  it("the super admin's unmatch executes at once, recorded as direct", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const superAdmin = await createAdminWith(["super_admin"]);
    const res = await propose(superAdmin, funded.reconciliation.id);
    expect(res.status).toBe(201);
    expect(res.body.approvalRequest.status).toBe("approved");
    expect(res.body.approvalRequest.directBySuperAdmin).toBe(true);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_funding");
    await expectLedgerConsistent();
  });
});
