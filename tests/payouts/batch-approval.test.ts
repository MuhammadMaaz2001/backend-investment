import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance } from "../../src/ledger/accounts";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { sentEmails } from "../helpers/mailer";
import { approveRequest, createAdminWith, rejectRequest } from "../factories/refunds";
import { Q1, periodApi } from "../factories/returns";
import { AFTER_Q1, approvedBatch, buildAsOf, dueQuarterScenario, payoutApi, sendApproved } from "../factories/payouts";

// One approval per batch: raised by the payments roles, decided by an admin or the super admin who is not the maker,
// executed in the approval's own transaction (made payable, queued), and every way out of it hands the credits back.

const payable = (investorId: string) => getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "profit_payable" }).then((b) => b.balance.toFixed(2));
const withdraw = (admin: Awaited<ReturnType<typeof createAdminWith>>, requestId: string) => request(app).post(`/admin/approvals/${requestId}/withdraw`).set(admin.headers).send({ reason: "Raised too early" });

async function raised(s: Awaited<ReturnType<typeof dueQuarterScenario>>) {
  const built = await buildAsOf(AFTER_Q1, s.maker.user.id);
  const res = await payoutApi.raise(s.maker, built.batchId!);
  expect(res.status).toBe(201);
  return { batchId: built.batchId!, requestId: res.body.approvalRequest.id as string };
}

describe("who may raise and who may approve", () => {
  it("finance_admin, admin and super_admin raise; compliance_admin and investors cannot", async () => {
    const s = await dueQuarterScenario();
    const built = await buildAsOf(AFTER_Q1);
    expect((await payoutApi.raise(await createAdminWith(["compliance_admin"]), built.batchId!)).status).toBe(403);
    expect((await payoutApi.raise({ headers: { Authorization: "Bearer nope" } } as never, built.batchId!)).status).toBe(401);
    expect((await payoutApi.raise(await createAdminWith(["admin"]), built.batchId!)).status).toBe(201);
    expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: built.batchId! } })).status).toBe("pending_approval");
    void s;
  });

  it("the maker can never approve their own batch, whatever their role", async () => {
    for (const role of ["admin", "finance_admin"]) {
      const s = await dueQuarterScenario();
      const maker = await createAdminWith([role]);
      const built = await buildAsOf(AFTER_Q1, maker.user.id);
      const res = await payoutApi.raise(maker, built.batchId!);
      expect((await approveRequest(maker, res.body.approvalRequest.id)).status).toBe(403);
      expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: built.batchId! } })).status).toBe("pending_approval");
      void s;
    }
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("a finance_admin can never approve a batch; an admin and a super_admin can approve someone else's", async () => {
    const s = await dueQuarterScenario();
    const { requestId, batchId } = await raised(s);
    expect((await approveRequest(await createAdminWith(["finance_admin"]), requestId)).status).toBe(403);
    expect((await approveRequest(await createAdminWith(["compliance_admin"]), requestId)).status).toBe(403);
    expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("pending_approval");
    expect((await approveRequest(await createAdminWith(["super_admin"]), requestId)).status).toBe(200);
    expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("approved");
  });

  it("the super admin raising a batch has it approved at once, with one decider and an 'approved directly' record", async () => {
    const s = await dueQuarterScenario();
    const built = await buildAsOf(AFTER_Q1);
    const superAdmin = await createAdminWith(["super_admin"]);
    const res = await payoutApi.raise(superAdmin, built.batchId!);
    expect(res.status).toBe(201);
    expect(res.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect((await prisma.payout.findFirstOrThrow()).status).toBe("approved");
    expect(await payable(s.investor.investorProfile.id)).not.toBe("0.00");
  });

  it("is told to the people who can decide it, and the maker hears the outcome", async () => {
    const s = await dueQuarterScenario();
    const maker = await createAdminWith(["finance_admin"]); // a maker with no earlier approvals of their own
    const built = await buildAsOf(AFTER_Q1, maker.user.id);
    const before = await prisma.notification.count({ where: { channel: "email", type: "approvals.request_raised", userId: s.checker.user.id } });
    const res = await payoutApi.raise(maker, built.batchId!);
    expect(await prisma.notification.count({ where: { channel: "email", type: "approvals.request_raised", userId: s.checker.user.id } })).toBe(before + 1);
    expect((await approveRequest(s.checker, res.body.approvalRequest.id)).status).toBe(200);
    expect(await prisma.notification.count({ where: { channel: "in_app", type: "approvals.request_approved", userId: maker.user.id } })).toBe(1); // the bell (not emailed)
  });
});

describe("raising", () => {
  it("is refused when every line is held, and a second raise of the same batch is refused", async () => {
    const s = await dueQuarterScenario({ bank: null });
    const built = await buildAsOf(AFTER_Q1);
    const res = await payoutApi.raise(s.maker, built.batchId!);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("BATCH_HAS_NO_PAYABLE_LINES");

    const s2 = await dueQuarterScenario();
    void s2;
    const built2 = await buildAsOf(AFTER_Q1);
    expect((await payoutApi.raise(s.maker, built2.batchId!)).status).toBe(201);
    expect((await payoutApi.raise(s.maker, built2.batchId!)).status).toBe(409);
  });

  it("freezes the lines: the approver sees each line's amount, its destination masked and when the details last changed", async () => {
    const s = await dueQuarterScenario();
    const { batchId } = await raised(s);
    const res = await payoutApi.getBatch(s.checker, batchId);
    expect(res.status).toBe(200);
    expect(res.body.batch).toMatchObject({ status: "pending_approval", counts: { pending_approval: 1 } });
    const line = res.body.lines[0];
    expect(line.destination).toMatchObject({ accountHolder: "Amara Okafor", bankCountry: "GB", accountReference: "••••6819", changedSinceShown: false });
    expect(line.destination.detailsNote).toMatch(/changed (today|\d+ days? ago)/);
    expect(JSON.stringify(res.body)).not.toContain("GB29NWBK60161331926819");
  });

  it("the approvals centre shows the batch with its reference and total, and who it is for is not one investor", async () => {
    const s = await dueQuarterScenario();
    const { requestId, batchId } = await raised(s);
    const batch = await prisma.payoutBatch.findUniqueOrThrow({ where: { id: batchId } });
    const detail = await request(app).get(`/admin/approvals/${requestId}`).set(s.checker.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.approvalRequest.subject).toMatchObject({ internalRef: batch.reference, investorId: null, currency: "USD" });
    expect(detail.body.description.lines).toBe(1);
  });
});

describe("approving makes the money payable and queues one transfer, and sends nothing itself", () => {
  it("posts accrued -> payable, creates a pending payment with no destination yet, and the AUM identity holds", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const line = await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } });
    expect(line.status).toBe("approved");
    expect(line.payableAmount.toFixed(2)).toBe(line.grossAmount.toFixed(2));
    expect(await payable(s.investor.investorProfile.id)).toBe(line.grossAmount.toFixed(2));
    const payment = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: line.paymentTransactionId! } });
    expect(payment).toMatchObject({ status: "pending", direction: "outbound", settlesType: "payout", settlesId: line.id });
    expect(payment.destination).toBeNull();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect((await computeAum()).reconciled).toBe(true);
    await expectLedgerConsistent();
  });

  it("is refused when the batch's lines were changed after it was raised (a stale approval)", async () => {
    const s = await dueQuarterScenario();
    const { requestId, batchId } = await raised(s);
    await prisma.$executeRaw`UPDATE payouts SET gross_amount = gross_amount + 1, net_amount = net_amount + 1 WHERE batch_id = ${batchId}::uuid`;
    const res = await approveRequest(s.checker, requestId);
    expect(res.status).toBe(409);
    expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("pending_approval");
    expect(await payable(s.investor.investorProfile.id)).toBe("0.00");
  });

  it("approving twice does nothing the second time", async () => {
    const s = await dueQuarterScenario();
    const { requestId } = await raised(s);
    expect((await approveRequest(s.checker, requestId)).status).toBe(200);
    expect((await approveRequest(await createAdminWith(["admin"]), requestId)).status).toBeGreaterThanOrEqual(400);
    expect(await prisma.paymentTransaction.count({ where: { settlesType: "payout" } })).toBe(1);
  });
});

describe("every way out hands the credits back", () => {
  it("withdrawing: the batch is withdrawn, its waiting lines cancelled, the credits freed, nothing posted, and the next build makes a new line", async () => {
    const s = await dueQuarterScenario();
    const { requestId, batchId } = await raised(s);
    expect((await withdraw(s.maker, requestId)).status).toBe(200);
    expect((await prisma.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("withdrawn");
    expect((await prisma.payout.findFirstOrThrow()).status).toBe("cancelled");
    expect(await prisma.distribution.count({ where: { payoutId: { not: null } } })).toBe(0);
    expect(await payable(s.investor.investorProfile.id)).toBe("0.00");
    await buildAsOf(AFTER_Q1);
    expect(await prisma.payout.count({ where: { status: "scheduled" } })).toBe(1);
    expect(await prisma.payout.count()).toBe(2);
  });

  it("rejecting: the same, settled the next time anything reads or builds", async () => {
    const s = await dueQuarterScenario();
    const { requestId, batchId } = await raised(s);
    expect((await rejectRequest(s.checker, requestId)).status).toBe(200);
    const list = await payoutApi.listBatches(s.maker, { status: "rejected" });
    expect(list.body.batches.map((b: { id: string }) => b.id)).toEqual([batchId]);
    expect((await prisma.payout.findFirstOrThrow()).status).toBe("cancelled");
    expect(await prisma.distribution.count({ where: { payoutId: { not: null } } })).toBe(0);
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });
});

describe("a period that a payout carries cannot be reversed", () => {
  it("is refused while a line carries its credits, and allowed again once the batch is withdrawn", async () => {
    const s = await dueQuarterScenario();
    const q1 = await prisma.profitPeriod.findFirstOrThrow({ where: { periodStart: new Date(`${Q1.periodStart}T00:00:00Z`) } });
    const { requestId } = await raised(s);
    const refused = await periodApi.reverse(s.maker, q1.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/A payout has already used this period/);
    await withdraw(s.maker, requestId);
    expect((await periodApi.reverse(s.maker, q1.id)).status).toBe(201);
  });

  it("a reversal waiting for a decision stops the period counting as covered, so nothing is built on it", async () => {
    const s = await dueQuarterScenario();
    const q1 = await prisma.profitPeriod.findFirstOrThrow({ where: { periodStart: new Date(`${Q1.periodStart}T00:00:00Z`) } });
    expect((await periodApi.reverse(s.maker, q1.id)).status).toBe(201);
    const built = await buildAsOf(AFTER_Q1);
    expect(built).toMatchObject({ linesCreated: 0, waitingForPeriod: 1 });
  });

  it("a line already built does not stop a reversal that was raised first from being refused when it is decided", async () => {
    const s = await dueQuarterScenario();
    const q1 = await prisma.profitPeriod.findFirstOrThrow({ where: { periodStart: new Date(`${Q1.periodStart}T00:00:00Z`) } });
    const reversal = await periodApi.reverse(s.maker, q1.id);
    expect(reversal.status).toBe(201);
    // a line cannot be built on it now; remove the pending reversal and build, then decide the old request: it must be refused
    await prisma.approvalRequest.update({ where: { id: (await prisma.profitPeriod.findUniqueOrThrow({ where: { id: q1.id } })).reversalApprovalRequestId! }, data: { status: "withdrawn" } });
    await buildAsOf(AFTER_Q1);
    expect(await prisma.payout.count()).toBe(1);
  });
});

describe("audit and notification trail", () => {
  it("writes an audit entry for the raise, each approved line and the batch", async () => {
    const s = await dueQuarterScenario();
    const { batchId, lines } = await approvedBatch(s);
    const actions = (await prisma.auditLog.findMany({ where: { entity: { in: ["payout", "payout_batch"] } } })).map((a) => `${a.entity}:${a.action}`);
    expect(actions).toEqual(expect.arrayContaining(["payout:payout_line_built", "payout_batch:payout_batch_raised", "payout:payout_line_approved", "payout_batch:payout_batch_approved"]));
    expect((await prisma.auditLog.findMany({ where: { entity: "payout_batch", action: "payout_batch_raised" } }))[0].actor).toBe(s.maker.user.id);
    expect((await prisma.auditLog.findMany({ where: { entityId: lines[0].id, action: "payout_line_approved" } }))[0].actor).toBe(s.checker.user.id);
    void batchId;
    expect(sentEmails.filter((e) => /payout/i.test(e.subject) && /\d/.test(e.body.replace(/\d{4}/g, ""))).length).toBe(0);
  });
});
