import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { compareWithAirwallex, evaluateDeposit, evaluateTransfer, runReverseReconciliation } from "../../src/payments/reverseReconciliation";
import {
  REVERSE_RECONCILIATION_SCHEDULER_ID,
  closePaymentChecksQueue,
  createPaymentChecksWorker,
  getPaymentChecksQueue,
  schedulePaymentChecks,
} from "../../src/jobs/paymentChecks";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createFundedInvestment, deliverDeposit, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";

// The daily comparison with Airwallex: its deposits for the last three whole UTC days against our own,
// and our outbound transfers against its transfer records. Findings are stored once per record, closed
// when the disagreement ends, and emailed to payments admins once.

afterAll(async () => {
  await closePaymentChecksQueue();
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** A fixed "now" a little after midnight UTC, so "yesterday" is one whole day inside the window. */
const NOW = new Date(Date.UTC(2026, 9, 6, 2, 30));
const YESTERDAY_NOON = new Date(startOfUtcDay(NOW).getTime() - 12 * HOUR);

const alerts = (type: string) => prisma.notification.count({ where: { type: type as never, channel: "email" } });
const openFindings = () => prisma.reverseReconciliationFinding.findMany({ where: { resolvedAt: null }, orderBy: { kind: "asc" } });

async function admins() {
  await createAdminWith(["finance_admin"]);
  await createAdminWith(["admin"]);
}

/** Records a real deposit through the webhook, and returns what Airwallex would list for it. */
async function recordedDeposit(depositId: string, amount: number, reference: string | null = null) {
  const { reconciliation } = await deliverDeposit({ depositId, amount, reference });
  // Our row was written "now"; it was created at the bank yesterday.
  await prisma.paymentTransaction.update({ where: { id: reconciliation.paymentTransactionId }, data: { createdAt: YESTERDAY_NOON } });
  fakeAirwallex.addDeposit({ id: depositId, amount: amount.toFixed(2), createdAt: YESTERDAY_NOON });
  return reconciliation.paymentTransactionId;
}

describe("inbound: Airwallex's deposits against ours", () => {
  it("a deposit we both have, with the same amount, is not a finding", async () => {
    await admins();
    await recordedDeposit("dep_match_1", 25000);
    await recordedDeposit("dep_match_2", 1234.56);
    const result = await compareWithAirwallex(NOW);
    expect(result.inbound.airwallexDeposits).toBe(2);
    expect(result.candidates).toEqual([]);
    expect(fakeAirwallex.depositListCalls).toHaveLength(1);
    // Three whole UTC days ending with the start of today.
    expect(fakeAirwallex.depositListCalls[0].to.toISOString()).toBe("2026-10-06T00:00:00.000Z");
    expect(fakeAirwallex.depositListCalls[0].from.toISOString()).toBe("2026-10-03T00:00:00.000Z");
  });

  it("flags a settled deposit Airwallex has that we do not, and only that one; the finding is stored once and emailed once", async () => {
    await admins();
    await recordedDeposit("dep_ours", 25000);
    fakeAirwallex.addDeposit({ id: "dep_only_at_airwallex", amount: "9000.00", createdAt: YESTERDAY_NOON });
    fakeAirwallex.addDeposit({ id: "dep_pending_there", amount: "100.00", status: "PENDING", createdAt: YESTERDAY_NOON });
    fakeAirwallex.addDeposit({ id: "dep_rejected_there", amount: "100.00", status: "REJECTED", createdAt: YESTERDAY_NOON });

    const first = await runReverseReconciliation(NOW);
    expect(first.newlyFound).toBe(1);
    expect(first.newlyAlerted).toBe(1);
    const found = await openFindings();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "deposit_missing_here", airwallexId: "dep_only_at_airwallex", airwallexStatus: "SETTLED", ourStatus: null });
    expect(found[0].ourAmount).toBeNull();
    expect(found[0].airwallexAmount?.toFixed(2)).toBe("9000.00");
    expect((found[0].detail as { summary: string }).summary).toContain("not in our records");
    expect(await alerts("payments.reverse_deposit_missing_here")).toBe(2); // one email to each of the two admins

    // Idempotent: running it again changes nothing - one row, the same id, no second email.
    const second = await runReverseReconciliation(new Date(NOW.getTime() + HOUR));
    expect(second).toMatchObject({ newlyFound: 0, newlyAlerted: 0, open: 1 });
    const again = await openFindings();
    expect(again).toHaveLength(1);
    expect(again[0].id).toBe(found[0].id);
    expect(again[0].firstFoundAt.toISOString()).toBe(found[0].firstFoundAt.toISOString());
    expect(again[0].lastSeenAt.getTime()).toBe(NOW.getTime() + HOUR);
    expect(await alerts("payments.reverse_deposit_missing_here")).toBe(2);
    expect(await prisma.stuckRecordAlert.count()).toBe(1);
  });

  it("does not judge a deposit still inside the grace period: its webhook may be on its way", async () => {
    const nearMidnight = new Date(startOfUtcDay(NOW).getTime() - 10 * 60 * 1000);
    fakeAirwallex.addDeposit({ id: "dep_fresh", amount: "500.00", createdAt: nearMidnight });
    const result = await compareWithAirwallex(new Date(startOfUtcDay(NOW).getTime() + 30 * 60 * 1000));
    expect(result.candidates).toEqual([]);
    // An hour later it is no longer new.
    const later = await compareWithAirwallex(new Date(startOfUtcDay(NOW).getTime() + 2 * HOUR));
    expect(later.candidates.map((c) => c.kind)).toEqual(["deposit_missing_here"]);
  });

  it("flags a deposit both have when the amount or the state differs", async () => {
    const ourId = await recordedDeposit("dep_amount", 1000);
    await recordedDeposit("dep_reversed", 2000);
    await recordedDeposit("dep_fine", 3000);
    await prisma.paymentTransaction.update({ where: { id: ourId }, data: { amount: "999.00" } });
    fakeAirwallex.setDepositStatus("dep_reversed", "REVERSED"); // taken back at the bank; we still show it received

    const { candidates } = await compareWithAirwallex(NOW);
    const byId = new Map(candidates.map((c) => [c.airwallexId, c]));
    expect([...byId.keys()].sort()).toEqual(["dep_amount", "dep_reversed"]);
    expect(byId.get("dep_amount")).toMatchObject({ kind: "deposit_differs", airwallexStatus: "SETTLED" });
    expect(byId.get("dep_amount")!.summary).toContain("999.00");
    expect(byId.get("dep_reversed")).toMatchObject({ kind: "deposit_differs", airwallexStatus: "REVERSED" });
    expect(byId.get("dep_reversed")!.summary).toContain("took back");
  });

  it("flags our row recorded in the window that Airwallex has no record of, but not one that merely sits outside its list", async () => {
    await admins();
    await recordedDeposit("dep_lost", 7000);
    await recordedDeposit("dep_edge", 3000);
    fakeAirwallex.removeDeposit("dep_lost"); // Airwallex has no record of it at all
    fakeAirwallex.moveDeposit("dep_edge", new Date(YESTERDAY_NOON.getTime() - 4 * DAY)); // exists, but was created before the list's window

    const { candidates } = await compareWithAirwallex(NOW);
    expect(candidates.map((c) => [c.kind, c.airwallexId])).toEqual([["deposit_missing_there", "dep_lost"]]);
    expect(candidates[0].summary).toContain("the bank has no record of it");

    await runReverseReconciliation(NOW);
    expect(await alerts("payments.reverse_deposit_missing_there")).toBe(2);
  });

  it("evaluates each side on its own: missing there, missing here, and agreement", () => {
    const row = { id: "p1", airwallexRef: "d1", amount: new Prisma.Decimal("10.00"), currency: "USD", status: "completed" as const, createdAt: YESTERDAY_NOON };
    expect(evaluateDeposit("d1", null, row, NOW)?.kind).toBe("deposit_missing_there");
    expect(evaluateDeposit("d1", null, null, NOW)).toBeNull();
    expect(evaluateDeposit("d1", { id: "d1", status: "SETTLED", amount: row.amount, currency: "USD", createdAt: YESTERDAY_NOON }, row, NOW)).toBeNull();
    expect(evaluateDeposit("d1", { id: "d1", status: "SETTLED", amount: row.amount, currency: "USD", createdAt: YESTERDAY_NOON }, null, NOW)?.kind).toBe("deposit_missing_here");
  });

  it("a finding closes on its own once the records agree, is not emailed again if it returns, and a listing failure changes nothing", async () => {
    await admins();
    fakeAirwallex.addDeposit({ id: "dep_late_webhook", amount: "4000.00", createdAt: YESTERDAY_NOON });
    await runReverseReconciliation(NOW);
    expect(await openFindings()).toHaveLength(1);
    expect(await alerts("payments.reverse_deposit_missing_here")).toBe(2);

    // Airwallex cannot be reached: nothing is closed, nothing is flagged.
    fakeAirwallex.failNextDepositList();
    const failed = await runReverseReconciliation(new Date(NOW.getTime() + HOUR));
    expect(failed.inbound.skipped).toContain("could not be asked");
    expect(await openFindings()).toHaveLength(1);

    // The webhook finally arrives: we record the deposit, and the next run closes the finding.
    await deliverDeposit({ depositId: "dep_late_webhook", amount: 4000, reference: null });
    const closed = await runReverseReconciliation(new Date(NOW.getTime() + 2 * HOUR));
    expect(closed.resolved).toBe(1);
    expect(await openFindings()).toHaveLength(0);
    expect(await prisma.reverseReconciliationFinding.count()).toBe(1);

    // It comes back (our amount changes): the same finding row reopens, with no second email.
    await prisma.paymentTransaction.updateMany({ where: { airwallexRef: "dep_late_webhook" }, data: { amount: "3999.00" } });
    const back = await runReverseReconciliation(new Date(NOW.getTime() + 3 * HOUR));
    expect(back.newlyFound).toBe(1); // a different kind: deposit_differs
    expect(await alerts("payments.reverse_deposit_differs")).toBe(2);
    await runReverseReconciliation(new Date(NOW.getTime() + 4 * HOUR));
    expect(await alerts("payments.reverse_deposit_differs")).toBe(2);
  });
});

// ---------- outbound ----------

async function sentRefundRow() {
  const { investment } = await createFundedInvestment({ principal: "50000.00" });
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
  await sendApprovedRefunds();
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
  const payment = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: refund.paymentTransactionId! } });
  return { refundId, payment, transfer: fakeAirwallex.transfers[0] };
}

const afterSubmit = (payment: { submittedAt: Date | null }, ms: number) => new Date(payment.submittedAt!.getTime() + ms);

describe("outbound: our transfers against Airwallex's", () => {
  it("a transfer both sides agree on is not a finding, and one younger than six hours is not even looked at", async () => {
    const { payment } = await sentRefundRow();
    expect((await compareWithAirwallex(afterSubmit(payment, 7 * HOUR))).candidates).toEqual([]);
    const early = await compareWithAirwallex(afterSubmit(payment, 2 * HOUR));
    expect(early.outbound.checked).toBe(0);
    expect(early.candidates).toEqual([]);
  });

  it("Airwallex says delivered while we say submitted: flagged (a webhook was missed), emailed once", async () => {
    const { payment, transfer } = await sentRefundRow();
    fakeAirwallex.setStatus(transfer.id, "PAID");
    const now = afterSubmit(payment, 7 * HOUR);

    const run = await runReverseReconciliation(now);
    expect(run.newlyFound).toBe(1);
    const [finding] = await openFindings();
    expect(finding).toMatchObject({ kind: "transfer_differs", airwallexId: transfer.id, paymentTransactionId: payment.id, ourStatus: "submitted", airwallexStatus: "PAID" });
    expect((finding.detail as { summary: string }).summary).toContain("delivered but we still show it as waiting");
    expect(await alerts("payments.reverse_transfer_differs")).toBe(2);

    await runReverseReconciliation(new Date(now.getTime() + HOUR));
    expect(await alerts("payments.reverse_transfer_differs")).toBe(2);
    expect(await prisma.reverseReconciliationFinding.count()).toBe(1);

    // Once we agree (the webhook is replayed), the finding closes.
    await prisma.paymentTransaction.update({ where: { id: payment.id }, data: { status: "completed", completedAt: now } });
    const closed = await runReverseReconciliation(new Date(now.getTime() + 2 * HOUR));
    expect(closed.resolved).toBe(1);
    expect(await openFindings()).toHaveLength(0);
  });

  it("a transfer we show as completed that Airwallex says failed is flagged for 30 days, and not after", async () => {
    const { payment, transfer } = await sentRefundRow();
    await prisma.paymentTransaction.update({ where: { id: payment.id }, data: { status: "completed", completedAt: payment.submittedAt } });
    fakeAirwallex.setStatus(transfer.id, "FAILED");

    const within = await compareWithAirwallex(afterSubmit(payment, 29 * DAY));
    expect(within.candidates.map((c) => c.kind)).toEqual(["transfer_differs"]);
    expect(within.candidates[0].summary).toContain("returned");
    const beyond = await compareWithAirwallex(afterSubmit(payment, 31 * DAY));
    expect(beyond.outbound.checked).toBe(0);
    expect(beyond.candidates).toEqual([]);
  });

  it("a transfer Airwallex has no record of is flagged as missing, whether we say submitted or completed", async () => {
    const { payment, transfer } = await sentRefundRow();
    fakeAirwallex.forgetTransfer(transfer.id);
    const now = afterSubmit(payment, 7 * HOUR);
    const { candidates } = await compareWithAirwallex(now);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ kind: "transfer_missing_there", ourStatus: "submitted", airwallexStatus: null });
    expect(candidates[0].summary).toContain("no record");

    await runReverseReconciliation(now);
    expect(await alerts("payments.reverse_transfer_missing_there")).toBe(2);
    await runReverseReconciliation(new Date(now.getTime() + HOUR));
    expect(await alerts("payments.reverse_transfer_missing_there")).toBe(2);
  });

  it("an amount that differs at Airwallex is flagged", async () => {
    const { payment, transfer } = await sentRefundRow();
    fakeAirwallex.setTransferAmount(transfer.id, "49999.00");
    const { candidates } = await compareWithAirwallex(afterSubmit(payment, 7 * HOUR));
    expect(candidates[0].kind).toBe("transfer_differs");
    expect(candidates[0].summary).toContain("49999.00");
  });

  it("an approved payment still unsent after an hour is missing at Airwallex; before that it is left alone", async () => {
    const { investment } = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(investment.id)); // approved, never swept
    const payment = await prisma.paymentTransaction.findFirstOrThrow({ where: { direction: "outbound" } });
    expect(payment.status).toBe("pending");

    expect((await compareWithAirwallex(new Date(payment.createdAt.getTime() + 30 * 60 * 1000))).outbound.checked).toBe(0);
    const { candidates } = await compareWithAirwallex(new Date(payment.createdAt.getTime() + 2 * HOUR));
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ kind: "transfer_missing_there", ourStatus: "pending" });
    expect(candidates[0].summary).toContain("not been sent");
  });

  it("a transfer still in flight a week after we sent it is slow; at six days it is not", async () => {
    const { payment, transfer } = await sentRefundRow();
    fakeAirwallex.setStatus(transfer.id, "PROCESSING");
    expect((await compareWithAirwallex(afterSubmit(payment, 6 * DAY))).candidates).toEqual([]);
    const slow = await compareWithAirwallex(afterSubmit(payment, 8 * DAY));
    expect(slow.candidates.map((c) => c.kind)).toEqual(["transfer_slow"]);
  });

  it("a payment we show as failed that Airwallex has live is flagged (the money may have left); one it never had is not", async () => {
    const { payment, transfer } = await sentRefundRow();
    await prisma.paymentTransaction.update({ where: { id: payment.id }, data: { status: "failed", failedAt: payment.submittedAt } });
    fakeAirwallex.setStatus(transfer.id, "PAID");
    const live = await compareWithAirwallex(afterSubmit(payment, 8 * HOUR));
    expect(live.candidates.map((c) => c.kind)).toEqual(["transfer_differs"]);
    expect(live.candidates[0].summary).toContain("money may have left");

    fakeAirwallex.forgetTransfer(transfer.id);
    expect((await compareWithAirwallex(afterSubmit(payment, 8 * HOUR))).candidates).toEqual([]);
  });

  it("an Airwallex outage for one transfer is skipped, never flagged, and never closes a finding", async () => {
    const { payment, transfer } = await sentRefundRow();
    fakeAirwallex.setStatus(transfer.id, "PAID");
    const now = afterSubmit(payment, 7 * HOUR);
    await runReverseReconciliation(now);
    expect(await openFindings()).toHaveLength(1);

    fakeAirwallex.failNextTransferLookup();
    const outage = await runReverseReconciliation(new Date(now.getTime() + HOUR));
    expect(outage.outbound).toMatchObject({ checked: 0, couldNotCheck: 1 });
    expect(outage.resolved).toBe(0);
    expect(await openFindings()).toHaveLength(1);
  });

  it("evaluates a transfer on its own: delivered and completed agree", async () => {
    const { payment, transfer } = await sentRefundRow();
    const completed = { ...payment, status: "completed" as const };
    expect(evaluateTransfer(completed, { ...transfer, status: "PAID" }, NOW)).toBeNull();
    expect(evaluateTransfer(completed, { ...transfer, status: "COMPLETED" }, NOW)).toBeNull();
    expect(evaluateTransfer(completed, { ...transfer, status: "PROCESSING" }, NOW)?.kind).toBe("transfer_differs");
  });
});

// ---------- the endpoint and the schedule ----------

describe("what admins read and when it runs", () => {
  it("lists open findings (never calling Airwallex), refuses roles that cannot read payments, and filters by status", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    fakeAirwallex.addDeposit({ id: "dep_listed", amount: "55.00", createdAt: YESTERDAY_NOON });
    await runReverseReconciliation(NOW);
    const calls = fakeAirwallex.depositListCalls.length;

    const res = await request(app).get("/admin/payments/reverse-reconciliation").set(finance.headers);
    expect(res.status).toBe(200);
    expect(res.body.openCount).toBe(1);
    expect(res.body.findings).toHaveLength(1);
    expect(res.body.findings[0]).toMatchObject({ kind: "deposit_missing_here", status: "open", airwallexId: "dep_listed", airwallexAmount: "55.00", ourAmount: null, resolvedAt: null });
    expect(res.body.findings[0].summary).toContain("not in our records");
    expect(fakeAirwallex.depositListCalls.length).toBe(calls);

    expect((await request(app).get("/admin/payments/reverse-reconciliation?status=resolved").set(finance.headers)).body.findings).toEqual([]);
    expect((await request(app).get("/admin/payments/reverse-reconciliation").set(compliance.headers)).status).toBe(403);
    expect((await request(app).get("/admin/payments/reverse-reconciliation")).status).toBe(401);
    expect((await request(app).get("/admin/payments/reverse-reconciliation?status=bogus").set(finance.headers)).status).toBe(422);
  });

  it("is scheduled once a day at 02:30 UTC, however many times the server starts, and its worker runs it", async () => {
    await schedulePaymentChecks();
    await schedulePaymentChecks();
    const schedulers = await getPaymentChecksQueue().getJobSchedulers();
    const mine = schedulers.filter((s) => s.key === REVERSE_RECONCILIATION_SCHEDULER_ID);
    expect(mine).toHaveLength(1);
    expect(mine[0].pattern).toBe("30 2 * * *");
    expect(mine[0].tz).toBe("UTC");

    await createAdminWith(["finance_admin"]);
    fakeAirwallex.addDeposit({ id: "dep_job", amount: "10.00", createdAt: new Date(startOfUtcDay(new Date()).getTime() - 12 * HOUR) });
    const worker = createPaymentChecksWorker();
    try {
      await getPaymentChecksQueue().add("reverse-reconciliation", {});
      await vi.waitFor(async () => expect(await prisma.reverseReconciliationFinding.count()).toBe(1), { timeout: 10_000, interval: 200 });
    } finally {
      await worker.close();
    }
  });
});
