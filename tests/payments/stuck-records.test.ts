import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { buildDepositReversedEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";
import { prisma } from "../../src/lib/prisma";
import { findStuckPaymentRecords, runStuckRecordCheck } from "../../src/payments/stuckRecords";
import {
  STUCK_RECORDS_SCHEDULER_ID,
  closePaymentChecksQueue,
  createPaymentChecksWorker,
  getPaymentChecksQueue,
  schedulePaymentChecks,
} from "../../src/jobs/paymentChecks";
import {
  createAdminWith,
  createFundedInvestment,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  createUnmatchedDeposit,
  deliverDeposit,
} from "../factories/refunds";
import { getOpenApiDocument } from "../helpers/openapi";

// The backstop for payment records that did not finish: the detection function, the admin endpoint, the
// 15-minute job that emails payments admins once per newly found record, and its schedule.

afterAll(async () => {
  await closePaymentChecksQueue();
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function createPaymentRow(ref: string, createdAt = minutesAgo(60)) {
  return prisma.paymentTransaction.create({
    data: { direction: "inbound", method: "wire_swift", airwallexRef: ref, amount: "1000.00", currency: "USD", status: "completed", createdAt },
  });
}

/** Builds each of the four stuck states directly, as a row left by code that predates the single
 * transaction would have been. */
async function createEveryStuckState() {
  const investor = await createInvestorWithPayoutAccount();
  const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");

  const received = await prisma.airwallexWebhookEvent.create({
    data: { eventId: "evt_stuck_received", eventName: "deposit.settled", signatureValid: true, payload: {}, outcome: "received", receivedAt: minutesAgo(20) },
  });
  const failed = await prisma.airwallexWebhookEvent.create({
    data: {
      eventId: "evt_stuck_failed",
      eventName: "balance.ga.top_up",
      signatureValid: true,
      payload: {},
      outcome: "failed",
      errorClass: "ConflictError",
      errorMessage: "something went wrong",
      receivedAt: minutesAgo(45),
    },
  });
  const noReconciliation = await createPaymentRow("dep_stuck_no_reconciliation");

  const appliedPt = await createPaymentRow("dep_stuck_applied");
  const applied = await prisma.reconciliation.create({
    data: { paymentTransactionId: appliedPt.id, status: "matched", investmentId: investment.id, reconciledAt: new Date() },
  });
  const heldPt = await createPaymentRow("dep_stuck_unheld");
  const unheld = await prisma.reconciliation.create({ data: { paymentTransactionId: heldPt.id, status: "exception", unmatchedReason: "no_reference" } });
  return { received, failed, noReconciliation, applied, unheld, investment };
}

describe("findStuckPaymentRecords", () => {
  it("finds each stuck state, and only those", async () => {
    const stuck = await createEveryStuckState();

    const found = await findStuckPaymentRecords();

    expect(found.counts).toEqual({ webhookEvents: 2, paymentsWithoutReconciliation: 1, appliedWithoutPosting: 1, unmatchedWithoutHold: 1, reversalsBeforeDeposit: 0, total: 5 });
    expect(found.webhookEvents.map((e) => e.id)).toEqual([stuck.failed.id, stuck.received.id]); // oldest first
    expect(found.webhookEvents.find((e) => e.id === stuck.failed.id)).toMatchObject({
      outcome: "failed",
      errorClass: "ConflictError",
      errorMessage: "something went wrong",
    });
    expect(found.paymentsWithoutReconciliation.map((p) => p.paymentTransactionId)).toEqual([stuck.noReconciliation.id]);
    expect(found.appliedWithoutPosting.map((r) => r.reconciliationId)).toEqual([stuck.applied.id]);
    expect(found.appliedWithoutPosting[0]).toMatchObject({ investmentId: stuck.investment.id, status: "matched", amount: "1000.00", currency: "USD" });
    expect(found.unmatchedWithoutHold.map((r) => r.reconciliationId)).toEqual([stuck.unheld.id]);
  });

  it("a webhook event is stuck only after 15 minutes, and only while unfinished", async () => {
    const base = { eventName: "deposit.settled", signatureValid: true, payload: {} };
    await prisma.airwallexWebhookEvent.create({ data: { ...base, eventId: "evt_recent", outcome: "received", receivedAt: minutesAgo(5) } });
    await prisma.airwallexWebhookEvent.create({ data: { ...base, eventId: "evt_recent_failed", outcome: "failed", receivedAt: minutesAgo(14) } });
    await prisma.airwallexWebhookEvent.create({ data: { ...base, eventId: "evt_done", outcome: "processed", receivedAt: minutesAgo(120) } });
    await prisma.airwallexWebhookEvent.create({ data: { ...base, eventId: "evt_dup", outcome: "duplicate_ignored", receivedAt: minutesAgo(120) } });
    const old = await prisma.airwallexWebhookEvent.create({ data: { ...base, eventId: "evt_old", outcome: "received", receivedAt: minutesAgo(16) } });

    const found = await findStuckPaymentRecords();

    expect(found.webhookEvents.map((e) => e.id)).toEqual([old.id]);
  });

  it("finds nothing among healthy records: processed, top-up, held, and a manual match", async () => {
    // A short first deposit (posted under the investment-only key) and its top-up (its own key).
    const investor = await createInvestorWithPayoutAccount();
    const shortInvestment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    await deliverDeposit({ amount: 40000, reference: shortInvestment.internalRef });
    await deliverDeposit({ amount: 9950, reference: shortInvestment.internalRef });
    // A deposit applied normally, one held in suspense, a refund-in-progress style hold.
    await createFundedInvestment();
    await createUnmatchedDeposit();

    const found = await findStuckPaymentRecords();

    expect(found.counts.total).toBe(0);
  });

  it("a second matched reconciliation that has only the first deposit's entry to point at is flagged", async () => {
    const funded = await createFundedInvestment(); // first deposit: matched, with its entry
    const extraPt = await createPaymentRow("dep_second_without_posting", new Date(Date.now() + 60_000));
    const extra = await prisma.reconciliation.create({
      data: { paymentTransactionId: extraPt.id, status: "matched", investmentId: funded.investment.id, reconciledAt: new Date() },
    });

    const found = await findStuckPaymentRecords();

    expect(found.appliedWithoutPosting.map((r) => r.reconciliationId)).toEqual([extra.id]);
  });
});

describe("a reversal that arrived before its deposit", () => {
  const SECRET = { secret: env.AIRWALLEX_WEBHOOK_SECRET };

  it("is not flagged while its deposit is unknown, and is flagged once the deposit commits", async () => {
    const depositId = "dep_reversed_first";
    const reversal = buildDepositReversedEvent({ depositId, amount: 2500, reference: null });
    expect((await postSignedWebhook(app, reversal, SECRET)).status).toBe(200);
    const row = await prisma.airwallexWebhookEvent.findUniqueOrThrow({ where: { eventId: reversal.id } });
    expect(row.outcome).toBe("unknown_deposit"); // final: a redelivery will not run it again

    // A genuine unknown reversal - no deposit with that id - is not stuck.
    expect((await findStuckPaymentRecords()).reversalsBeforeDeposit).toEqual([]);

    // Then the deposit itself arrives and commits.
    expect((await postSignedWebhook(app, buildDepositSettledEvent({ depositId, amount: 2500, reference: null }), SECRET)).status).toBe(200);
    const payment = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId } });
    const reconciliation = await prisma.reconciliation.findUniqueOrThrow({ where: { paymentTransactionId: payment.id } });

    const found = await findStuckPaymentRecords();
    expect(found.reversalsBeforeDeposit).toEqual([
      {
        id: row.id,
        eventId: reversal.id,
        depositId,
        receivedAt: row.receivedAt.toISOString(),
        paymentTransactionId: payment.id,
        amount: "2500.00",
        currency: "USD",
        // An unidentified deposit: it links to its reconciliation, and to no investment or refund.
        links: {
          paymentTransactionId: payment.id,
          reconciliationId: reconciliation.id,
          refundId: null,
          investmentId: null,
          investmentRef: null,
          settlesType: null,
          settlesId: null,
        },
      },
    ]);
    expect(found.counts).toMatchObject({ reversalsBeforeDeposit: 1, total: 1 });

    // Alerted once, never again.
    const admin = await createAdminWith(["finance_admin"]);
    expect(await runStuckRecordCheck()).toEqual({ found: 1, newlyAlerted: 1 });
    expect(await runStuckRecordCheck()).toEqual({ found: 1, newlyAlerted: 0 });
    const alerts = await prisma.notification.findMany({ where: { channel: "email", type: "payments.stuck_reversal_before_deposit" } });
    expect(alerts.map((n) => n.userId)).toEqual([admin.user.id]);
  });

  it("stops being flagged once the deposit has been reversed some other way", async () => {
    const depositId = "dep_reversed_twice";
    await postSignedWebhook(app, buildDepositReversedEvent({ depositId, amount: 900, reference: null }), SECRET);
    await postSignedWebhook(app, buildDepositSettledEvent({ depositId, amount: 900, reference: null }), SECRET);
    expect((await findStuckPaymentRecords()).counts.reversalsBeforeDeposit).toBe(1);

    const second = buildDepositReversedEvent({ depositId, amount: 900, reference: null });
    second.id = `${second.id}-again`;
    expect((await postSignedWebhook(app, second, SECRET)).status).toBe(200);

    expect((await findStuckPaymentRecords()).counts.reversalsBeforeDeposit).toBe(0);
  });
});

describe("GET /admin/payments/stuck-records", () => {
  it("returns the stuck records to every payments admin role", async () => {
    await createEveryStuckState();
    for (const role of ["finance_admin", "admin", "super_admin"]) {
      const admin = await createAdminWith([role]);
      const res = await request(app).get("/admin/payments/stuck-records").set(admin.headers);
      expect(res.status).toBe(200);
      expect(res.body.counts.total).toBe(5);
      expect(res.body.webhookEventMinimumAgeMinutes).toBe(15);
      expect(res.body.webhookEvents).toHaveLength(2);
      expect(res.body.appliedWithoutPosting[0].reconciliationId).toBeTypeOf("string");
    }
  });

  it("refuses other roles and unauthenticated callers", async () => {
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await request(app).get("/admin/payments/stuck-records").set(compliance.headers)).status).toBe(403);
    expect((await request(app).get("/admin/payments/stuck-records")).status).toBe(401);
  });

  it("is part of the published API description", async () => {
    const res = await getOpenApiDocument();
    expect(res.status).toBe(200);
    expect(res.body.paths["/admin/payments/stuck-records"].get).toBeDefined();
  });
});

describe("runStuckRecordCheck - one alert per record, ever", () => {
  it("emails every payments admin once per newly found kind, and never again for the same record", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    await createAdminWith(["compliance_admin"]); // not a payments admin
    await createEveryStuckState();

    const first = await runStuckRecordCheck();
    expect(first).toEqual({ found: 5, newlyAlerted: 5 });

    const types = [
      "payments.stuck_webhook_event",
      "payments.stuck_payment_without_reconciliation",
      "payments.stuck_applied_without_posting",
      "payments.stuck_unmatched_without_hold",
    ];
    const sent = await prisma.notification.findMany({ where: { type: { in: types }, channel: "email" } });
    expect(sent).toHaveLength(types.length * 2); // four kinds, two payments admins
    expect(new Set(sent.map((n) => n.userId))).toEqual(new Set([finance.user.id, admin.user.id]));
    expect(await prisma.stuckRecordAlert.count()).toBe(5);

    // The same records are found again on every later run and produce nothing further.
    const second = await runStuckRecordCheck();
    expect(second).toEqual({ found: 5, newlyAlerted: 0 });
    expect(await prisma.notification.count({ where: { type: { in: types }, channel: "email" } })).toBe(types.length * 2);

    // A record that turns up later is alerted on its own, and only its kind is emailed.
    await prisma.airwallexWebhookEvent.create({
      data: { eventId: "evt_stuck_later", eventName: "deposit.settled", signatureValid: true, payload: {}, outcome: "failed", receivedAt: minutesAgo(30) },
    });
    const third = await runStuckRecordCheck();
    expect(third).toEqual({ found: 6, newlyAlerted: 1 });
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.stuck_webhook_event" } })).toBe(4);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.stuck_unmatched_without_hold" } })).toBe(2);
  });

  it("two runs at once alert each record once", async () => {
    await createAdminWith(["finance_admin"]);
    await createEveryStuckState();

    await Promise.all([runStuckRecordCheck(), runStuckRecordCheck()]);

    expect(await prisma.stuckRecordAlert.count()).toBe(5);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.stuck_webhook_event" } })).toBe(1);
  });

  it("does nothing, and writes nothing, when nothing is stuck", async () => {
    await createAdminWith(["finance_admin"]);
    expect(await runStuckRecordCheck()).toEqual({ found: 0, newlyAlerted: 0 });
    expect(await prisma.stuckRecordAlert.count()).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
  });

  it("a failure while writing the notifications leaves no alert recorded, so the next run still tells them", async () => {
    await createAdminWith(["finance_admin"]);
    await createEveryStuckState();
    const spy = vi.spyOn(await import("../../src/notifications/service"), "notifyMany").mockRejectedValueOnce(new Error("injected"));

    await expect(runStuckRecordCheck()).rejects.toThrow("injected");
    expect(await prisma.stuckRecordAlert.count()).toBe(0);
    spy.mockRestore();

    expect((await runStuckRecordCheck()).newlyAlerted).toBe(5);
  });
});

describe("the 15-minute schedule", () => {
  it("registers one repeating job, however many times it is started", async () => {
    await schedulePaymentChecks();
    await schedulePaymentChecks();

    const schedulers = await getPaymentChecksQueue().getJobSchedulers();
    expect(schedulers.filter((s) => s.key === STUCK_RECORDS_SCHEDULER_ID)).toHaveLength(1);
    expect(schedulers.find((s) => s.key === STUCK_RECORDS_SCHEDULER_ID)!.every).toBe(15 * 60 * 1000);
  });

  it("its worker runs the check", async () => {
    await createAdminWith(["finance_admin"]);
    await createEveryStuckState();
    const worker = createPaymentChecksWorker();
    try {
      await getPaymentChecksQueue().add("stuck-records", {});
      await vi.waitFor(async () => expect(await prisma.stuckRecordAlert.count()).toBe(5), { timeout: 10_000, interval: 200 });
    } finally {
      await worker.close();
    }
  });
});
