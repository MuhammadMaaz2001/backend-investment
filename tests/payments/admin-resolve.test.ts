import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

async function setupInvestment(status: "pending_funding" | "draft" = "pending_funding", principal = "50000.00") {
  const { investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  return createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status });
}

/** Proposes a manual match (the maker's step) — asserts 201 and returns the pending approvalRequest. */
async function propose(reconciliationId: string, investmentId: string, makerId: string, makerRoles: string[]) {
  const res = await request(app)
    .post(`/admin/payments/reconciliations/${reconciliationId}/resolve`)
    .set(headersFor(makerId, makerRoles))
    .send({ investmentId });
  return res;
}

async function confirm(requestId: string, checkerId: string, checkerRoles: string[]) {
  return request(app)
    .post(`/admin/approvals/${requestId}/approve`)
    .set(headersFor(checkerId, checkerRoles))
    .send({});
}

async function reject(requestId: string, checkerId: string, checkerRoles: string[], remarks = "Wrong investment") {
  return request(app)
    .post(`/admin/approvals/${requestId}/reject`)
    .set(headersFor(checkerId, checkerRoles))
    .send({ remarks });
}

describe("Admin — reconciliation list/detail", () => {
  it("lists reconciliations, filterable by status, and reads one in detail", async () => {
    const { user: admin } = await createAdmin({ roles: ["finance_admin"] });
    await setupInvestment(); // no deposit posted for this one

    const event = buildDepositSettledEvent({ depositId: "dep_admin_list", amount: 500, reference: null });
    const webhookRes = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(webhookRes.status).toBe(200);

    const listRes = await request(app)
      .get("/admin/payments/reconciliations?status=exception")
      .set(headersFor(admin.id, ["finance_admin"]));
    expect(listRes.status).toBe(200);
    expect(listRes.body.reconciliations.length).toBeGreaterThanOrEqual(1);
    const item = listRes.body.reconciliations.find((r: { paymentTransaction: { airwallexRef: string } }) => r.paymentTransaction.airwallexRef === "dep_admin_list");
    expect(item).toBeDefined();
    expect(item.status).toBe("exception");
    expect(item.unmatchedReason).toBe("no_reference");

    const detailRes = await request(app)
      .get(`/admin/payments/reconciliations/${item.id}`)
      .set(headersFor(admin.id, ["finance_admin"]));
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.reconciliation.id).toBe(item.id);
  });

  it("filters by investmentId, alone and combined with status, and rejects a malformed id", async () => {
    const { user: admin } = await createAdmin({ roles: ["finance_admin"] });
    const invA = await setupInvestment("pending_funding", "50000.00");
    const invB = await setupInvestment("pending_funding", "60000.00");
    await postSignedWebhook(app, buildDepositSettledEvent({ depositId: "dep_filter_a", amount: 50000, reference: invA.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    await postSignedWebhook(app, buildDepositSettledEvent({ depositId: "dep_filter_b", amount: 60000, reference: invB.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    await postSignedWebhook(app, buildDepositSettledEvent({ depositId: "dep_filter_none", amount: 500, reference: null }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const headers = headersFor(admin.id, ["finance_admin"]);

    const all = await request(app).get("/admin/payments/reconciliations").set(headers);
    expect(all.body.total).toBe(3);

    const onlyA = await request(app).get(`/admin/payments/reconciliations?investmentId=${invA.id}`).set(headers);
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.total).toBe(1);
    expect(onlyA.body.reconciliations[0].paymentTransaction.airwallexRef).toBe("dep_filter_a");

    const wrongStatus = await request(app).get(`/admin/payments/reconciliations?investmentId=${invA.id}&status=exception`).set(headers);
    expect(wrongStatus.body.total).toBe(0);

    const empty = await request(app).get("/admin/payments/reconciliations?investmentId=").set(headers);
    expect(empty.body.total).toBe(3);

    const bad = await request(app).get("/admin/payments/reconciliations?investmentId=nope").set(headers);
    expect(bad.status).toBe(422);
  });

  it("a non-payments-admin role (e.g. compliance_admin) cannot reach the reconciliation screen", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const res = await request(app).get("/admin/payments/reconciliations").set(headersFor(admin.id, ["compliance_admin"]));
    expect(res.status).toBe(403);
  });
});

// Manual matching now routes through the generic maker-checker framework (see CLAUDE.md's
// manual-match entry): the resolve endpoint only PROPOSES a match (201, a pending
// ApprovalRequest) — a DIFFERENT admin must confirm it via the generic
// POST /admin/approvals/:id/approve before the deposit actually posts.
describe("Admin — manual reconciliation matching (maker-checker)", () => {
  it("proposing a match raises a pending approval request and changes nothing else yet", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const event = buildDepositSettledEvent({ depositId: "dep_propose_only", amount: 50000, reference: null });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_propose_only" }, include: { reconciliation: true } });
    const reconciliationId = pt.reconciliation!.id;

    const proposeRes = await propose(reconciliationId, investment.id, maker.id, ["finance_admin"]);
    expect(proposeRes.status).toBe(201);
    expect(proposeRes.body.approvalRequest.status).toBe("pending");
    expect(proposeRes.body.approvalRequest.entityType).toBe("reconciliation");
    expect(proposeRes.body.approvalRequest.action).toBe("manual_match");
    expect(proposeRes.body.approvalRequest.entityId).toBe(reconciliationId);
    expect(proposeRes.body.approvalRequest.maker.id).toBe(maker.id);

    // Nothing has been applied yet — the deposit is still held in suspense, the reconciliation
    // is still exactly as unresolved as before, and no downstream deposit_received exists.
    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId } });
    expect(reconciliationAfter.status).toBe("exception");
    expect(reconciliationAfter.investmentId).toBeNull();
    expect(reconciliationAfter.resolvedBy).toBeNull();

    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspense.balance.toFixed(2)).toBe("50000.00");

    const depositTx = await prisma.ledgerTransaction.findFirst({ where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id } });
    expect(depositTx).toBeNull();

    const unchangedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchangedInvestment.status).toBe("pending_funding");
  });

  it("refuses to propose a second match while one is already pending for the same reconciliation", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");
    const otherInvestment = await setupInvestment("pending_funding", "50000.00");

    const event = buildDepositSettledEvent({ depositId: "dep_double_propose", amount: 50000, reference: null });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_double_propose" }, include: { reconciliation: true } });

    const first = await propose(pt.reconciliation!.id, investment.id, maker.id, ["finance_admin"]);
    expect(first.status).toBe(201);

    const second = await propose(pt.reconciliation!.id, otherInvestment.id, maker.id, ["finance_admin"]);
    expect(second.status).toBe(409);
  });

  it("the maker of a manual-match proposal cannot confirm their own proposal", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const event = buildDepositSettledEvent({ depositId: "dep_maker_self_confirm", amount: 50000, reference: null });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_maker_self_confirm" }, include: { reconciliation: true } });

    const proposeRes = await propose(pt.reconciliation!.id, investment.id, maker.id, ["finance_admin"]);
    expect(proposeRes.status).toBe(201);
    const requestId = proposeRes.body.approvalRequest.id;

    // finance_admin isn't even in the approver role set for this action, so raise the maker to
    // "admin" too — an admin trying to confirm their OWN proposal must still be refused, since
    // maker != checker is an absolute rule enforced regardless of what roles the maker holds.
    const selfConfirmAsAdmin = await confirm(requestId, maker.id, ["finance_admin", "admin"]);
    expect(selfConfirmAsAdmin.status).toBe(403);

    // Still pending, still nothing applied.
    const stillPending = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(stillPending.status).toBe("pending");
    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: pt.reconciliation!.id } });
    expect(reconciliationAfter.status).toBe("exception");
  });

  it("a confirmed match produces the IDENTICAL ledger outcome to an automatic one, and is audited against the confirming admin", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    // Arrives with no reference at all — lands as an exception, held in suspense.
    const event = buildDepositSettledEvent({ depositId: "dep_manual_match", amount: 50000, reference: null });
    const webhookRes = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(webhookRes.status).toBe(200);

    const pt = await prisma.paymentTransaction.findFirstOrThrow({
      where: { airwallexRef: "dep_manual_match" },
      include: { reconciliation: true },
    });
    expect(pt.reconciliation!.status).toBe("exception");
    const reconciliationId = pt.reconciliation!.id;

    // Suspense really holds it before resolution.
    const suspenseBefore = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseBefore.balance.toFixed(2)).toBe("50000.00");

    const proposeRes = await propose(reconciliationId, investment.id, maker.id, ["finance_admin"]);
    expect(proposeRes.status).toBe(201);
    const requestId = proposeRes.body.approvalRequest.id;

    const confirmRes = await confirm(requestId, checker.id, ["admin"]);
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.approvalRequest.status).toBe("approved");
    expect(confirmRes.body.approvalRequest.checker.id).toBe(checker.id);

    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId } });
    expect(reconciliationAfter.status).toBe("resolved");
    expect(reconciliationAfter.investmentId).toBe(investment.id);
    expect(reconciliationAfter.resolvedBy).toBe(checker.id); // the CONFIRMING admin, not the proposer

    // The suspense hold was released — money moved OUT of suspense.
    const suspenseAfter = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseAfter.balance.toFixed(2)).toBe("0.00");

    // Exactly the same downstream effect as an automatic match: deposit_received posted,
    // investment moved to pending_approval, an activation approval request raised with the
    // same "system" maker an automatic match would use.
    const depositTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
      include: { postings: true },
    });
    expect(depositTx).not.toBeNull();
    expect(depositTx!.postings).toHaveLength(2);
    expect(depositTx!.postings.every((p) => p.amount.toFixed(2) === "50000.00")).toBe(true);
    // A manual match is an approval: the deposit's entry and the suspense release both name who proposed it and who confirmed it.
    const releaseTx = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_suspense_released", sourceId: reconciliationId } });
    for (const booked of [depositTx!, releaseTx]) {
      expect(booked.maker).toBe(maker.id);
      expect(booked.checker).toBe(checker.id);
    }

    const updatedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updatedInvestment.status).toBe("pending_approval");
    expect(updatedInvestment.amountReceived?.toFixed(2)).toBe("50000.00");

    const activationRequest = await prisma.approvalRequest.findFirst({ where: { entityType: "investment", entityId: investment.id } });
    expect(activationRequest).not.toBeNull();
    expect(activationRequest!.maker).toBe("00000000-0000-0000-0000-000000000001"); // SYSTEM_ACTOR_ID — same maker as an automatic match

    // Every posting reconciles cleanly.
    const suspenseAccount = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    if (suspenseAccount.accountId) {
      const recomputed = await recomputeAccountBalanceFromPostings(suspenseAccount.accountId);
      expect(suspenseAccount.balance.equals(recomputed)).toBe(true);
    }

    // Audited: who CONFIRMED it, when, what it was matched to — plus the framework's own
    // approval_requested/approval_decision_approved/approval_executed trail for the proposer.
    const audit = await prisma.auditLog.findFirst({ where: { action: "reconciliation_manual_match", entityId: reconciliationId } });
    expect(audit).not.toBeNull();
    expect(audit!.actor).toBe(checker.id);
    expect(JSON.parse(audit!.details!)).toMatchObject({ investmentId: investment.id, paymentTransactionId: pt.id, approvalRequestId: requestId });

    const raisedAudit = await prisma.auditLog.findFirst({ where: { action: "approval_requested", entityId: reconciliationId } });
    expect(raisedAudit?.actor).toBe(maker.id);
  });

  it("a rejected match leaves the deposit in suspense untouched — no ledger posting, reconciliation stays actionable", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const event = buildDepositSettledEvent({ depositId: "dep_manual_match_rejected", amount: 50000, reference: null });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_manual_match_rejected" }, include: { reconciliation: true } });
    const reconciliationId = pt.reconciliation!.id;

    const suspenseBefore = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseBefore.balance.toFixed(2)).toBe("50000.00");

    const proposeRes = await propose(reconciliationId, investment.id, maker.id, ["finance_admin"]);
    expect(proposeRes.status).toBe(201);
    const requestId = proposeRes.body.approvalRequest.id;

    const rejectRes = await reject(requestId, checker.id, ["admin"], "Wrong investment — reference doesn't match this payer");
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.approvalRequest.status).toBe("rejected");

    // The reconciliation is untouched — still exactly as unresolved/actionable as before.
    const reconciliationAfter = await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId } });
    expect(reconciliationAfter.status).toBe("exception");
    expect(reconciliationAfter.investmentId).toBeNull();
    expect(reconciliationAfter.resolvedBy).toBeNull();

    // Suspense still holds the full deposit — nothing released, nothing posted.
    const suspenseAfter = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseAfter.balance.toFixed(2)).toBe("50000.00");

    const depositTx = await prisma.ledgerTransaction.findFirst({ where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id } });
    expect(depositTx).toBeNull();
    const suspenseReleaseTx = await prisma.ledgerTransaction.findFirst({ where: { type: "deposit_suspense_released", sourceId: reconciliationId } });
    expect(suspenseReleaseTx).toBeNull();

    const unchangedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchangedInvestment.status).toBe("pending_funding");
    expect(unchangedInvestment.amountReceived).toBeNull();

    // Free to propose again — a rejection leaves nothing pending to block a fresh proposal.
    const secondPropose = await propose(reconciliationId, investment.id, maker.id, ["finance_admin"]);
    expect(secondPropose.status).toBe(201);
  });

  it("cannot propose a match against an already-matched/resolved reconciliation, or against an investment not awaiting funds", async () => {
    const { user: maker } = await createAdmin({ roles: ["finance_admin"] });
    const investment = await setupInvestment("pending_funding", "50000.00");

    const event = buildDepositSettledEvent({ depositId: "dep_already_matched", amount: 50000, reference: investment.internalRef });
    await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_already_matched" }, include: { reconciliation: true } });
    expect(pt.reconciliation!.status).toBe("matched");

    const otherInvestment = await setupInvestment("draft", "50000.00");
    const alreadyMatchedRes = await propose(pt.reconciliation!.id, otherInvestment.id, maker.id, ["finance_admin"]);
    expect(alreadyMatchedRes.status).toBe(409);

    // A genuine exception, but the chosen target investment is a draft (not awaiting funds).
    const exceptionEvent = buildDepositSettledEvent({ depositId: "dep_wrong_target", amount: 5000, reference: null });
    await postSignedWebhook(app, exceptionEvent, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    const exceptionPt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_wrong_target" }, include: { reconciliation: true } });

    const wrongTargetRes = await propose(exceptionPt.reconciliation!.id, otherInvestment.id, maker.id, ["finance_admin"]); // otherInvestment is "draft"
    expect(wrongTargetRes.status).toBe(400);
  });
});
