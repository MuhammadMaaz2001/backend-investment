import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID, SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { buildDepositSettledEvent, buildDepositReversedEvent, postSignedWebhook } from "../helpers/airwallex";

// deposit.reversed — see CLAUDE.md's deposit-reversal entry for the full design writeup.
// Two of the three stages are actually unwound (before funding; after funding, before
// activation); the third (after activation) is deliberately flagged-only, no ledger unwind.

let worker: Worker;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

async function setupInvestment(status: "pending_funding" | "draft" = "pending_funding", principal = "50000.00") {
  const { investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  return createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status });
}

async function sendSettled(depositId: string, amount: number, reference: string | null) {
  const event = buildDepositSettledEvent({ depositId, amount, reference });
  const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  expect(res.status).toBe(200);
  return prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
}

async function sendReversed(depositId: string, amount: number, reference: string | null, eventIdSuffix = "") {
  const event = buildDepositReversedEvent({ depositId, amount, reference });
  if (eventIdSuffix) event.id = `${event.id}${eventIdSuffix}`;
  const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  expect(res.status).toBe(200);
  return res;
}

async function assertBalanceMatchesPostings(key: { ownerType: "investor" | "platform"; ownerId: string; accountType: string }) {
  const { accountId, balance } = await getAccountBalance(key as never);
  if (!accountId) return;
  const recomputed = await recomputeAccountBalanceFromPostings(accountId);
  expect(balance.equals(recomputed)).toBe(true);
}

async function propose(reconciliationId: string, investmentId: string, makerId: string, makerRoles: string[]) {
  return request(app)
    .post(`/admin/payments/reconciliations/${reconciliationId}/resolve`)
    .set(headersFor(makerId, makerRoles))
    .send({ investmentId });
}

async function confirmApproval(requestId: string, checkerId: string, checkerRoles: string[]) {
  return request(app)
    .post(`/admin/approvals/${requestId}/approve`)
    .set(headersFor(checkerId, checkerRoles))
    .send({});
}

async function webhookOutcomeFor(eventId: string): Promise<string> {
  const row = await prisma.airwallexWebhookEvent.findUniqueOrThrow({ where: { eventId } });
  return row.outcome;
}

describe("deposit.reversed — stage 1: before funding is applied", () => {
  it("a deposit reversed while still an unmatched exception releases its suspense hold and is marked reversed", async () => {
    const depositId = "dep_rev_before_funding_exception";
    const pt = await sendSettled(depositId, 5000, null); // no reference at all -> exception, held in suspense
    expect(pt.reconciliation!.status).toBe("exception");

    const suspenseBefore = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseBefore.balance.toFixed(2)).toBe("5000.00");

    const reversedEvent = buildDepositReversedEvent({ depositId, amount: 5000, reference: null });
    const res = await postSignedWebhook(app, reversedEvent, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);
    expect(await webhookOutcomeFor(reversedEvent.id)).toBe("reversed_before_funding");

    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: pt.reconciliation!.id } });
    expect(reconciliationAfter.status).toBe("reversed");
    expect(reconciliationAfter.reversedAt).not.toBeNull();

    const ptAfter = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: pt.id } });
    expect(ptAfter.status).toBe("reversed");

    // Ledger balances afterwards: suspense drained back to exactly zero, everything reconciles.
    const suspenseAfter = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseAfter.balance.toFixed(2)).toBe("0.00");
    await assertBalanceMatchesPostings({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
    await assertBalanceMatchesPostings({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" });

    const reversalTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "deposit_reversed_from_suspense", sourceType: "reconciliation", sourceId: pt.reconciliation!.id },
      include: { postings: true },
    });
    expect(reversalTx).not.toBeNull();
    expect(reversalTx!.postings).toHaveLength(2);
    const totalDebits = reversalTx!.postings.filter((p) => p.direction === "debit").reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    const totalCredits = reversalTx!.postings.filter((p) => p.direction === "credit").reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    expect(totalDebits.equals(totalCredits)).toBe(true);
    expect(totalDebits.toFixed(2)).toBe("5000.00");
  });

  it("a duplicate reversal delivery for the same deposit (a different event id) is a no-op the second time", async () => {
    const depositId = "dep_rev_duplicate";
    await sendSettled(depositId, 3000, null);

    await sendReversed(depositId, 3000, null, "-first");
    expect(await webhookOutcomeFor(`${depositId}_deposit.reversed-first`)).toBe("reversed_before_funding");

    // A second, genuinely different event id for the SAME deposit — the generic eventId dedup
    // fast-path (airwallex_webhook_events.event_id unique) doesn't catch this; handleDepositReversedInTx's
    // own idempotency (a reconciliation already at "reversed" is a no-op) is what does.
    await sendReversed(depositId, 3000, null, "-second");
    expect(await webhookOutcomeFor(`${depositId}_deposit.reversed-second`)).toBe("duplicate_ignored");

    // Only ONE deposit_reversed_from_suspense transaction exists — the second delivery posted nothing.
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
    const reversalTxs = await prisma.ledgerTransaction.findMany({
      where: { type: "deposit_reversed_from_suspense", sourceType: "reconciliation", sourceId: pt.reconciliation!.id },
    });
    expect(reversalTxs).toHaveLength(1);
  });

  it("a reversal for a deposit id this app has never otherwise seen is logged as unknown_deposit and does nothing", async () => {
    const event = buildDepositReversedEvent({ depositId: "dep_never_seen_before", amount: 1000, reference: null });
    const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);
    expect(await webhookOutcomeFor(event.id)).toBe("unknown_deposit");
    const pt = await prisma.paymentTransaction.findFirst({ where: { airwallexRef: "dep_never_seen_before" } });
    expect(pt).toBeNull();
  });

  it("a pending manual-match proposal reversed before confirmation can no longer be confirmed, and the reconciliation stays marked reversed", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const depositId = "dep_rev_pending_proposal";
    const pt = await sendSettled(depositId, 50000, null); // exception — no reference
    expect(pt.reconciliation!.status).toBe("exception");

    const proposeRes = await propose(pt.reconciliation!.id, investment.id, maker.id, ["finance_admin"]);
    expect(proposeRes.status).toBe(201);
    const requestId = proposeRes.body.approvalRequest.id;

    // Surfaced on the reconciliation response BEFORE the reversal — item 3's own fix.
    const detailBefore = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(detailBefore.body.reconciliation.pendingApprovalRequestId).toBe(requestId);

    await sendReversed(depositId, 50000, null);

    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: pt.reconciliation!.id } });
    expect(reconciliationAfter.status).toBe("reversed");

    // The pending proposal can no longer be confirmed — both the fingerprint staleness check AND
    // confirmManualMatch's own fresh precondition check independently refuse it.
    const confirmRes = await confirmApproval(requestId, checker.id, ["admin"]);
    expect(confirmRes.status).toBe(409);

    const requestAfter = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(requestAfter.status).toBe("pending"); // never actually decided
    expect(investment.status).toBe("pending_funding"); // wholly untouched throughout

    const investmentAfter = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(investmentAfter.status).toBe("pending_funding");

    // No longer surfaced as pending, once reversed — the proposal is stuck, unconfirmable, but
    // this reconciliation is no longer in a state a second admin would even try to act on.
    const detailAfter = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(detailAfter.body.reconciliation.status).toBe("reversed");
  });
});

describe("deposit.reversed — stage 2: after funding, before activation", () => {
  it("mirrors deposit_received exactly, moves the investment to funding_reversed, and blocks the pending activation approval", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const depositId = "dep_rev_after_funding";

    const pt = await sendSettled(depositId, 50000, investment.internalRef); // exact match -> pending_approval
    expect(pt.reconciliation!.status).toBe("matched");

    const fundedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(fundedInvestment.status).toBe("pending_approval");
    expect(fundedInvestment.amountReceived?.toFixed(2)).toBe("50000.00");

    const activationRequest = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id } });
    expect(activationRequest.status).toBe("pending");

    const principalBefore = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "principal" } as never);
    expect(principalBefore.balance.toFixed(2)).toBe("50000.00");
    const pendingDepositBefore = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "pending_deposit" } as never);
    expect(pendingDepositBefore.balance.toFixed(2)).toBe("50000.00");

    await sendReversed(depositId, 50000, investment.internalRef);

    // Ledger balances afterwards: the mirror-reversal drains both accounts back to exactly zero.
    const principalAfter = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "principal" } as never);
    expect(principalAfter.balance.toFixed(2)).toBe("0.00");
    const pendingDepositAfter = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "pending_deposit" } as never);
    expect(pendingDepositAfter.balance.toFixed(2)).toBe("0.00");
    await assertBalanceMatchesPostings({ ownerType: "investor", ownerId: investment.investorId, accountType: "principal" });
    await assertBalanceMatchesPostings({ ownerType: "investor", ownerId: investment.investorId, accountType: "pending_deposit" });

    const reversalTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "deposit_reversed", sourceType: "investment", sourceId: investment.id },
      include: { postings: true },
    });
    expect(reversalTx).not.toBeNull();
    expect(reversalTx!.postings).toHaveLength(2);
    expect(reversalTx!.postings.every((p) => p.amount.toFixed(2) === "50000.00")).toBe(true);

    // The investment lands in a sensible state.
    const investmentAfter = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(investmentAfter.status).toBe("funding_reversed");

    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: pt.reconciliation!.id } });
    expect(reconciliationAfter.status).toBe("reversed");
    expect(reconciliationAfter.reversedAt).not.toBeNull();

    const ptAfter = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: pt.id } });
    expect(ptAfter.status).toBe("reversed");

    // The pending activation approval was cancelled by the reversal (the shared detach core), so it can
    // no longer be confirmed.
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const confirmRes = await confirmApproval(activationRequest.id, checker.id, ["admin"]);
    expect(confirmRes.status).toBe(409);

    const requestAfter = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: activationRequest.id } });
    expect(requestAfter.status).toBe("withdrawn");
    const investmentStillReversed = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(investmentStillReversed.status).toBe("funding_reversed"); // the failed confirm attempt changed nothing
  });

  it("a short-deposit-blocked investment (funding_shortfall, no approval raised) can also be reversed", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const depositId = "dep_rev_shortfall";
    await sendSettled(depositId, 40000, investment.internalRef); // $10,000 short — blocks activation

    const shortfallInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(shortfallInvestment.status).toBe("funding_shortfall");
    expect(shortfallInvestment.amountReceived?.toFixed(2)).toBe("40000.00");

    await sendReversed(depositId, 40000, investment.internalRef);

    const investmentAfter = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(investmentAfter.status).toBe("funding_reversed");

    const reversalTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "deposit_reversed", sourceType: "investment", sourceId: investment.id },
      include: { postings: true },
    });
    expect(reversalTx!.postings.every((p) => p.amount.toFixed(2) === "40000.00")).toBe(true);

    const principalAfter = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "principal" } as never);
    expect(principalAfter.balance.toFixed(2)).toBe("0.00");
  });
});

describe("deposit.reversed — stage 3: after activation, flagged only, no ledger unwind", () => {
  async function activateInvestmentViaWebhookAndApproval(principal: string, depositId: string) {
    const investment = await setupInvestment("pending_funding", principal);
    const pt = await sendSettled(depositId, Number(principal), investment.internalRef);
    const activationRequest = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id } });

    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const approveRes = await confirmApproval(activationRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const activeInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(activeInvestment.status).toBe("active");
    return { investment: activeInvestment, reconciliationId: pt.reconciliation!.id, paymentTransactionId: pt.id };
  }

  it("is flagged (status + audit log + notified to every payments admin) and the ledger/investment are left completely untouched", async () => {
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: complianceAdmin } = await createAdmin({ roles: ["compliance_admin"] }); // must NOT be notified

    const depositId = "dep_rev_after_activation";
    const { investment, reconciliationId, paymentTransactionId } = await activateInvestmentViaWebhookAndApproval("50000.00", depositId);

    const lockedPrincipalBefore = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "locked_principal" } as never);
    const ledgerTxCountBefore = await prisma.ledgerTransaction.count({ where: { sourceType: "investment", sourceId: investment.id } });

    const res = await sendReversed(depositId, 50000, investment.internalRef);
    expect(res.status).toBe(200);
    expect(await webhookOutcomeFor(buildDepositReversedEvent({ depositId, amount: 50000, reference: investment.internalRef }).id)).toBe("reversed_after_activation");

    // Flagged, not unwound: the reconciliation gets the distinct high-stakes status; the
    // payment transaction is marked reversed; but NOTHING about the ledger or the investment
    // itself changes.
    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId } });
    expect(reconciliationAfter.status).toBe("reversed_after_activation");
    expect(reconciliationAfter.reversedAt).not.toBeNull();
    expect(reconciliationAfter.notes).toContain("needs manual review");

    const ptAfter = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransactionId } });
    expect(ptAfter.status).toBe("reversed");

    const investmentAfter = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(investmentAfter.status).toBe("active"); // untouched

    const lockedPrincipalAfter = await getAccountBalance({ ownerType: "investor", ownerId: investment.investorId, accountType: "locked_principal" } as never);
    expect(lockedPrincipalAfter.balance.equals(lockedPrincipalBefore.balance)).toBe(true); // no ledger change

    const ledgerTxCountAfter = await prisma.ledgerTransaction.count({ where: { sourceType: "investment", sourceId: investment.id } });
    expect(ledgerTxCountAfter).toBe(ledgerTxCountBefore); // no new investment-sourced posting at all

    // Audited.
    const audit = await prisma.auditLog.findFirst({ where: { action: "deposit_reversed_after_activation", entityId: reconciliationId } });
    expect(audit).not.toBeNull();
    expect(audit!.actor).toBe(SYSTEM_ACTOR_ID);
    expect(JSON.parse(audit!.details!)).toMatchObject({ investmentId: investment.id, paymentTransactionId, investmentStatusAtReversal: "active" });

    // Impossible to miss: every finance_admin/admin/super_admin was notified — not compliance_admin.
    const notified = await prisma.notification.findMany({ where: { channel: "email", type: "payments.deposit_reversed_after_activation" } });
    const notifiedUserIds = notified.map((n) => n.userId);
    expect(notifiedUserIds).toContain(financeAdmin.id);
    expect(notifiedUserIds).toContain(admin.id);
    expect(notifiedUserIds).toContain(superAdmin.id);
    expect(notifiedUserIds).not.toContain(complianceAdmin.id);

    // Real dispatch — the email actually sends, and (per this project's standing email-safety
    // rule) never leaks case-specific data. Filtered to this notification's own subject line —
    // the same three admins also received an unrelated "awaiting activation" approval email
    // earlier in this test (activateInvestmentViaWebhookAndApproval's own setup), which now
    // deliberately DOES carry the investment's reference/amount (the approvals framework's own
    // narrow, admin-to-admin exception — see CLAUDE.md's approvals entry) and must not be
    // mistaken for a leak from this, unrelated, template.
    await new Promise((r) => setTimeout(r, 300));
    const sent = sentEmails.filter(
      (e) => [financeAdmin, admin, superAdmin].some((u) => u.email === e.to) && e.subject === "A deposit was reversed after its investment was activated",
    );
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (const email of sent) {
      expect(email.body).not.toContain(investment.internalRef!);
      expect(email.body).not.toContain(investment.id);
      expect(email.body).not.toContain("50000");
      expect(email.html).not.toContain(investment.internalRef!);
      expect(email.html).not.toContain(investment.id);
    }
  });

  it("surfaces via the reconciliation admin screen too — status=reversed_after_activation is filterable", async () => {
    const depositId = "dep_rev_after_activation_filter";
    const { reconciliationId } = await activateInvestmentViaWebhookAndApproval("50000.00", depositId);
    await sendReversed(depositId, 50000, null);

    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const listRes = await request(app)
      .get("/admin/payments/reconciliations?status=reversed_after_activation")
      .set(headersFor(admin.id, ["admin"]));
    expect(listRes.status).toBe(200);
    expect(listRes.body.reconciliations.some((r: { id: string }) => r.id === reconciliationId)).toBe(true);
  });
});

describe("Reconciliation response — pendingApprovalRequestId (item 3)", () => {
  it("is null with no proposal, set while one is pending, and null again once confirmed", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const depositId = "dep_pending_flag_lifecycle";
    const pt = await sendSettled(depositId, 50000, null);

    const before = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(before.body.reconciliation.pendingApprovalRequestId).toBeNull();

    const proposeRes = await propose(pt.reconciliation!.id, investment.id, maker.id, ["finance_admin"]);
    const requestId = proposeRes.body.approvalRequest.id;

    const duringList = await request(app)
      .get(`/admin/payments/reconciliations?status=exception`)
      .set(headersFor(checker.id, ["admin"]));
    const item = duringList.body.reconciliations.find((r: { id: string }) => r.id === pt.reconciliation!.id);
    expect(item.pendingApprovalRequestId).toBe(requestId);

    const during = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(during.body.reconciliation.pendingApprovalRequestId).toBe(requestId);

    await confirmApproval(requestId, checker.id, ["admin"]);

    const after = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(after.body.reconciliation.pendingApprovalRequestId).toBeNull(); // confirmed — no longer pending
    expect(after.body.reconciliation.status).toBe("resolved");
  });

  it("clears once a proposal is rejected, leaving the reconciliation free to be proposed again", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const depositId = "dep_pending_flag_rejected";
    const pt = await sendSettled(depositId, 50000, null);
    const proposeRes = await propose(pt.reconciliation!.id, investment.id, maker.id, ["finance_admin"]);
    const requestId = proposeRes.body.approvalRequest.id;

    await request(app)
      .post(`/admin/approvals/${requestId}/reject`)
      .set(headersFor(checker.id, ["admin"]))
      .send({ remarks: "Wrong investment" });

    const after = await request(app)
      .get(`/admin/payments/reconciliations/${pt.reconciliation!.id}`)
      .set(headersFor(checker.id, ["admin"]));
    expect(after.body.reconciliation.pendingApprovalRequestId).toBeNull();
    expect(after.body.reconciliation.status).toBe("exception"); // still actionable
  });
});
