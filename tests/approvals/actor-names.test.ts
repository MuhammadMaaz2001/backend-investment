import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { createAdmin, createUser } from "../factories/users";
import { createKycReview, createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createPendingFundingInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseRefund,
} from "../factories/refunds";

// Every admin-facing field that names an admin returns { id, name, email } — never a bare id — and
// the system actor is named "System". Investor-facing responses never carry an admin's identity.

function actorOf(admin: { user: { id: string; email: string } }) {
  return { id: admin.user.id, name: null, email: admin.user.email };
}

describe("approvals: maker, checker, decider", () => {
  it("name the admins, and the system actor is 'System'", async () => {
    const checker = await createAdminWith(["admin"]);
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: funded.investment.id } });

    const pending = await request(app).get(`/admin/approvals/${activation.id}`).set(checker.headers);
    expect(pending.body.approvalRequest.maker).toEqual({ id: SYSTEM_ACTOR_ID, name: "System", email: null });
    expect(pending.body.approvalRequest.checker).toBeNull();

    const approved = await approveRequest(checker, activation.id);
    expect(approved.body.approvalRequest.checker).toEqual(actorOf(checker));

    const detail = await request(app).get(`/admin/approvals/${activation.id}`).set(checker.headers);
    expect(detail.body.decisions[0].decidedBy).toEqual(actorOf(checker));

    const history = await request(app).get("/admin/approvals/history").set(checker.headers);
    const row = history.body.approvalRequests.find((r: { id: string }) => r.id === activation.id);
    expect(row.checker).toEqual(actorOf(checker));
    expect(row.decisions[0].decidedBy).toEqual(actorOf(checker));
  });
});

describe("refunds: requester and approver", () => {
  it("name the admins", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const raised = await raiseRefund(maker, investmentRefundBody(funded.investment.id));
    expect(raised.body.refund.requestedBy).toEqual(actorOf(maker));
    expect(raised.body.refund.approval.decidedBy).toBeNull();
    await approveRequest(checker, raised.body.approvalRequestId);
    const shown = await request(app).get(`/admin/refunds/${raised.body.refund.id}`).set(maker.headers);
    expect(shown.body.refund.requestedBy).toEqual(actorOf(maker));
    expect(shown.body.refund.approval.decidedBy).toEqual(actorOf(checker));
  });
});

describe("reconciliation: who resolved it, and the payer's own reference", () => {
  it("resolvedBy is named; payerReference is what the payer typed, separate from the Airwallex id", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const deposit = await createUnmatchedDeposit({ amount: 50000, reference: "NOPE-REF-123" });
    const funded = await createFundedInvestment({ principal: "50000.00" });

    const shown = await request(app).get(`/admin/payments/reconciliations/${deposit.reconciliation.id}`).set(maker.headers);
    expect(shown.body.reconciliation.paymentTransaction.payerReference).toBe("NOPE-REF-123");
    expect(shown.body.reconciliation.paymentTransaction.airwallexRef).toBe(deposit.depositId);
    expect(shown.body.reconciliation.paymentTransaction.internalRef).toBeNull();
    expect(shown.body.reconciliation.resolvedBy).toBeNull();

    // The list carries it too.
    const list = await request(app).get("/admin/payments/reconciliations?status=exception").set(maker.headers);
    expect(list.body.reconciliations[0].paymentTransaction.payerReference).toBe("NOPE-REF-123");

    // A deposit with no reference at all has none to show.
    const none = await createUnmatchedDeposit({ amount: 10, reference: null });
    const noneShown = await request(app).get(`/admin/payments/reconciliations/${none.reconciliation.id}`).set(maker.headers);
    expect(noneShown.body.reconciliation.paymentTransaction.payerReference).toBeNull();

    // After a manual match the resolver is named.
    const target = await createPendingFundingInvestment(funded.investorProfile.id, "50000.00");
    const proposed = await request(app).post(`/admin/payments/reconciliations/${deposit.reconciliation.id}/resolve`).set(maker.headers).send({ investmentId: target.id });
    expect(proposed.status).toBe(201);
    expect((await approveRequest(checker, proposed.body.approvalRequest.id)).status).toBe(200);
    const after = await request(app).get(`/admin/payments/reconciliations/${deposit.reconciliation.id}`).set(maker.headers);
    expect(after.body.reconciliation.resolvedBy).toEqual(actorOf(checker));
  });

  it("the payer's reference is kept when the deposit arrives matched, too", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const admin = await createAdminWith(["finance_admin"]);
    const shown = await request(app).get(`/admin/payments/reconciliations/${funded.reconciliation.id}`).set(admin.headers);
    expect(shown.body.reconciliation.paymentTransaction.payerReference).toBe(funded.investment.internalRef);
    expect(shown.body.reconciliation.paymentTransaction.internalRef).toBe(funded.investment.internalRef);
  });
});

describe("ledger: maker and checker", () => {
  it("name the admins", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const sourceId = randomUUID();
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("actor-names"),
      type: "manual_adjustment",
      sourceType: "reconciliation",
      sourceId,
      maker: maker.user.id,
      checker: checker.user.id,
      postings: [
        { ownerType: "platform", ownerId: SYSTEM_ACTOR_ID, accountType: "suspense", direction: "debit", amount: "10.00" },
        { ownerType: "platform", ownerId: SYSTEM_ACTOR_ID, accountType: "manual_adjustment", direction: "credit", amount: "10.00" },
      ],
    });
    const res = await request(app).get(`/admin/ledger/transactions?sourceType=reconciliation&sourceId=${sourceId}`).set(maker.headers);
    expect(res.status).toBe(200);
    expect(res.body.transactions[0].maker).toEqual(actorOf(maker));
    expect(res.body.transactions[0].checker).toEqual(actorOf(checker));
  });
});

describe("KYC: reviewers on the admin case view, never on an investor's", () => {
  it("names every reviewer for the admin and carries none for the investor", async () => {
    const reviewer = await createAdmin({ roles: ["compliance_admin"] });
    const headers = authHeaderFor(reviewer.user.id, { roles: ["compliance_admin"] });
    const { user, investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review", reviewedBy: reviewer.user.id });
    await createKycReview(profile.id, { reviewer: reviewer.user.id, decision: "reject", notes: "Blurry" });
    await createScreeningResult(profile.id, { reviewedBy: reviewer.user.id });

    const admin = await request(app).get(`/admin/compliance/${profile.id}`).set(headers);
    expect(admin.status).toBe(200);
    const expected = { id: reviewer.user.id, name: null, email: reviewer.user.email };
    expect(admin.body.kycProfile.reviewedBy).toEqual(expected);
    expect(admin.body.reviews[0].reviewer).toEqual(expected);
    expect(admin.body.screeningResults[0].reviewedBy).toEqual(expected);

    const investorView = await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(investorView.status).toBe(200);
    const text = JSON.stringify(investorView.body);
    expect(text).not.toContain(reviewer.user.id);
    expect(text).not.toContain(reviewer.user.email);
    expect(investorView.body.kycProfile).not.toHaveProperty("reviewedBy");
  });
});
