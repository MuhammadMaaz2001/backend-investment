import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { SYSTEM_EVENT_ACTOR, transitionInvestment } from "../../src/investments/events";
import { buildDepositReversedEvent, postSignedWebhook } from "../helpers/airwallex";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseAndApprove,
  sendApprovedRefunds,
  type TestAdmin,
} from "../factories/refunds";

// Every change of an investment's status leaves an investment_events row, written in the same
// transaction (src/investments/events.ts), attributed to whoever really caused it.

async function eventsOf(investmentId: string) {
  return prisma.investmentEvent.findMany({ where: { investmentId }, orderBy: { createdAt: "asc" } });
}

const summary = (events: Awaited<ReturnType<typeof eventsOf>>) => events.map((e) => `${e.type}:${e.fromStatus ?? "-"}>${e.toStatus}`);

async function activationRequestOf(investmentId: string) {
  return prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investmentId, action: "activate" }, orderBy: { createdAt: "desc" } });
}

function proposeUnmatch(maker: TestAdmin, reconciliationId: string) {
  return request(app).post(`/admin/payments/reconciliations/${reconciliationId}/unmatch`).set(maker.headers).send({ note: "Matched to the wrong investor" });
}

describe("transitionInvestment — the one writer", () => {
  it("moves the status and records the event together, reading the from-status itself", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "docs_signed" });

    const result = await prisma.$transaction((tx) =>
      transitionInvestment(tx, { investmentId: investment.id, to: "pending_funding", type: "funding_instructions_shown", actor: SYSTEM_EVENT_ACTOR, metadata: { note: "x" } }),
    );
    expect(result.changed).toBe(true);
    const [event] = await eventsOf(investment.id);
    expect(event).toMatchObject({ type: "funding_instructions_shown", fromStatus: "docs_signed", toStatus: "pending_funding", actorKind: "system", actorId: SYSTEM_ACTOR_ID, backfilled: false });
    expect(event.metadata).toEqual({ note: "x" });
  });

  it("does nothing when the investment is not in one of the allowed from-statuses, and records nothing for a same-status write", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "pending_funding" });

    const refused = await prisma.$transaction((tx) => transitionInvestment(tx, { investmentId: investment.id, from: ["docs_signed"], to: "pending_funding", type: "funding_instructions_shown", actor: SYSTEM_EVENT_ACTOR }));
    expect(refused.changed).toBe(false);
    const same = await prisma.$transaction((tx) => transitionInvestment(tx, { investmentId: investment.id, to: "pending_funding", type: "funding_instructions_shown", actor: SYSTEM_EVENT_ACTOR, data: { amountReceived: "1.00" } }));
    expect(same.changed).toBe(false);
    expect(same.investment.amountReceived?.toFixed(2)).toBe("1.00"); // other columns are still applied
    expect(await eventsOf(investment.id)).toHaveLength(0);
  });

  it("leaves no event behind when the transaction rolls back, and no status change either", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "docs_signed" });

    await expect(
      prisma.$transaction(async (tx) => {
        await transitionInvestment(tx, { investmentId: investment.id, to: "pending_funding", type: "funding_instructions_shown", actor: SYSTEM_EVENT_ACTOR });
        throw new Error("something later in the same transaction failed");
      }),
    ).rejects.toThrow();
    expect(await eventsOf(investment.id)).toHaveLength(0);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("docs_signed");
  });

  it("an investment's real events roll back with a refused action: a refund approval that fails leaves the investment and its events as they were", async () => {
    const funded = await createFundedInvestment();
    const before = summary(await eventsOf(funded.investment.id));
    const finance = await createAdminWith(["finance_admin"]);
    const second = await createAdminWith(["admin"]);
    // Whole-payment refund approved against a state that changed underneath: the decision must roll back entirely.
    const raised = await request(app).post("/admin/refunds").set(finance.headers).send(investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);
    await prisma.investment.update({ where: { id: funded.investment.id }, data: { amountReceived: "123.00" } });
    const approved = await approveRequest(second, raised.body.approvalRequestId);
    expect(approved.status).toBe(409);
    expect(summary(await eventsOf(funded.investment.id))).toEqual(before);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");
  });
});

describe("investment events — each transition in the journey", () => {
  it("commit records 'created' against the investor", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
    expect(res.status).toBe(201);
    const events = await eventsOf(res.body.investment.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "created", fromStatus: null, toStatus: "draft", actorKind: "investor", actorId: user.id });
    expect(investorProfile.id).toBeTruthy();
  });

  it("the investor opening funding instructions records 'funding_instructions_shown' against them", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "docs_signed" });
    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const events = await eventsOf(investment.id);
    expect(summary(events)).toEqual(["funding_instructions_shown:docs_signed>pending_funding"]);
    expect(events[0]).toMatchObject({ actorKind: "investor", actorId: user.id });
  });

  it("a deposit arriving through the webhook records funds received then awaiting approval, as the system", async () => {
    const funded = await createFundedInvestment();
    const events = await eventsOf(funded.investment.id);
    expect(summary(events)).toEqual(["funds_received:pending_funding>funding_received", "awaiting_approval:funding_received>pending_approval"]);
    expect(events.every((e) => e.actorKind === "system" && e.actorId === SYSTEM_ACTOR_ID)).toBe(true);
    expect(events[0].metadata).toMatchObject({ amountReceived: "50000.00" });
  });

  it("a short deposit records 'funding_shortfall'", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00", amount: 40000 });
    expect(summary(await eventsOf(funded.investment.id))).toEqual(["funding_shortfall:pending_funding>funding_shortfall"]);
  });

  it("activation records 'activated' against the admin who approved it, and assigns the investor's RFID in the same step", async () => {
    const funded = await createFundedInvestment();
    const approver = await createAdminWith(["admin"]);
    const request1 = await activationRequestOf(funded.investment.id);
    expect((await approveRequest(approver, request1.id)).status).toBe(200);

    const events = await eventsOf(funded.investment.id);
    const activated = events.at(-1)!;
    expect(activated).toMatchObject({ type: "activated", fromStatus: "pending_approval", toStatus: "active", actorKind: "admin", actorId: approver.user.id });
    const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { id: funded.investorProfile.id } });
    expect(investor.investorRfid).toMatch(/^BX-RFID-\d{6}$/);
    expect(activated.metadata).toMatchObject({ investorRfidAssigned: investor.investorRfid });
  });

  it("the super admin's direct approval of an activation is recorded against the super admin", async () => {
    const funded = await createFundedInvestment();
    const superAdmin = await createAdminWith(["super_admin"]);
    const pending = await activationRequestOf(funded.investment.id);
    expect((await approveRequest(superAdmin, pending.id)).status).toBe(200);
    const activated = (await eventsOf(funded.investment.id)).at(-1)!;
    expect(activated).toMatchObject({ type: "activated", actorKind: "admin", actorId: superAdmin.user.id });
  });

  it("a manual match is recorded against the admin who confirmed it, never the system", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "pending_funding" });
    const { reconciliation } = await createUnmatchedDeposit({ amount: 50000 });

    const proposed = await request(app).post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`).set(finance.headers).send({ investmentId: investment.id });
    expect(proposed.status).toBe(201);
    expect((await approveRequest(checker, proposed.body.approvalRequest.id)).status).toBe(200);

    const events = await eventsOf(investment.id);
    expect(summary(events)).toEqual(["funds_received:pending_funding>funding_received", "awaiting_approval:funding_received>pending_approval"]);
    expect(events.every((e) => e.actorKind === "admin" && e.actorId === checker.user.id)).toBe(true);
  });

  it("an unmatch records 'deposit_taken_back' and withdraws the activation request as the admin who decided it", async () => {
    const funded = await createFundedInvestment();
    const finance = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const proposed = await proposeUnmatch(finance, funded.reconciliation.id);
    expect(proposed.status).toBe(201);
    expect((await approveRequest(checker, proposed.body.approvalRequest.id)).status).toBe(200);

    const taken = (await eventsOf(funded.investment.id)).at(-1)!;
    expect(taken).toMatchObject({ type: "deposit_taken_back", fromStatus: "pending_approval", toStatus: "pending_funding", actorKind: "admin", actorId: checker.user.id });

    const withdrawn = await activationRequestOf(funded.investment.id);
    expect(withdrawn.status).toBe("withdrawn");
    expect(withdrawn.withdrawnBy).toBe(checker.user.id);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "approval_withdrawn", entityId: funded.investment.id } });
    expect(audit.actor).toBe(checker.user.id);
  });

  it("a direct unmatch by the super admin names the super admin, not the system", async () => {
    const funded = await createFundedInvestment();
    const superAdmin = await createAdminWith(["super_admin"]);
    const res = await proposeUnmatch(superAdmin, funded.reconciliation.id);
    expect(res.status).toBe(201);

    const taken = (await eventsOf(funded.investment.id)).at(-1)!;
    expect(taken).toMatchObject({ type: "deposit_taken_back", actorKind: "admin", actorId: superAdmin.user.id });
    expect((await activationRequestOf(funded.investment.id)).withdrawnBy).toBe(superAdmin.user.id);
  });

  it("a bank reversal stays the system's: 'deposit_reversed', and the activation request is withdrawn by the system", async () => {
    const funded = await createFundedInvestment();
    const res = await postSignedWebhook(app, buildDepositReversedEvent({ depositId: funded.depositId, amount: 50000, reference: funded.investment.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);

    const reversed = (await eventsOf(funded.investment.id)).at(-1)!;
    expect(reversed).toMatchObject({ type: "deposit_reversed", fromStatus: "pending_approval", toStatus: "funding_reversed", actorKind: "system", actorId: SYSTEM_ACTOR_ID });
    expect((await activationRequestOf(funded.investment.id)).withdrawnBy).toBe(SYSTEM_ACTOR_ID);
  });

  it("an approved whole-payment refund records 'cancelled_by_refund' against its approver, and cancelling a failed one records 'refund_cancelled'", async () => {
    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));

    let events = await eventsOf(funded.investment.id);
    expect(events.at(-1)).toMatchObject({ type: "cancelled_by_refund", fromStatus: "pending_approval", toStatus: "cancelled", actorKind: "admin", actorId: checker.user.id });

    fakeAirwallex.failNext("definitive");
    await sendApprovedRefunds();
    const cancelled = await request(app).post(`/admin/refunds/${refundId}/cancel`).set(maker.headers).send({ reason: "The investor's bank details were wrong" });
    expect(cancelled.status).toBe(200);
    events = await eventsOf(funded.investment.id);
    expect(events.at(-1)).toMatchObject({ type: "refund_cancelled", fromStatus: "cancelled", toStatus: "pending_approval", actorKind: "admin", actorId: maker.user.id });
  });
});
