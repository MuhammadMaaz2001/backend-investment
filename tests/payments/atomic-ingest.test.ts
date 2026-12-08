import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import * as ledgerService from "../../src/ledger/service";
import * as notificationService from "../../src/notifications/service";
import { describeFailure } from "../../src/payments/service";
import { findStuckPaymentRecords } from "../../src/payments/stuckRecords";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { expectLedgerConsistent } from "../helpers/ledger";
import { buildBalanceTopUpEvent, buildDepositReversedEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";
import {
  createAdminWith,
  createFundedInvestment,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  createUnmatchedDeposit,
  deliverDeposit,
  investmentRefundBody,
  raiseRefund,
} from "../factories/refunds";

// A delivery's work is ONE transaction (payments/service.ts). For every path that used to span several,
// these tests force a failure AFTER the reconciliation row has been written and prove the whole delivery
// rolled back - no matched reconciliation without its posting, no posting without its reconciliation -
// that the event is recorded as failed, and that a redelivery of the same event id completes it once.

const SECRET = { secret: env.AIRWALLEX_WEBHOOK_SECRET };

/** Makes the ledger refuse one transaction type, once the real code has already written everything
 * that comes before it in the delivery (the reconciliation included). */
function failPosting(type: string) {
  const original = ledgerService.postTransaction;
  return vi.spyOn(ledgerService, "postTransaction").mockImplementation(async (tx, input) => {
    if (input.type === type) throw new Error("injected failure after the reconciliation was written");
    return original(tx, input);
  });
}

async function counts() {
  const [paymentTransactions, reconciliations, ledgerTransactions, notifications, approvals] = await Promise.all([
    prisma.paymentTransaction.count(),
    prisma.reconciliation.count(),
    prisma.ledgerTransaction.count(),
    prisma.notification.count(),
    prisma.approvalRequest.count(),
  ]);
  return { paymentTransactions, reconciliations, ledgerTransactions, notifications, approvals };
}

async function eventRow(eventId: string) {
  return prisma.airwallexWebhookEvent.findUniqueOrThrow({ where: { eventId } });
}

function expectFailedRow(row: { outcome: string; errorClass: string | null; errorMessage: string | null }) {
  expect(row.outcome).toBe("failed");
  expect(row.errorClass).toBe("Error");
  expect(row.errorMessage).toBe("injected failure after the reconciliation was written");
}

async function suspenseBalance() {
  return (await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never)).balance;
}

async function shortfallInvestment(principal = "50000.00", shortBy = 10000) {
  const investor = await createInvestorWithPayoutAccount();
  const investment = await createPendingFundingInvestment(investor.investorProfile.id, principal);
  await deliverDeposit({ amount: Number(principal) - shortBy, reference: investment.internalRef });
  return { investor, investment: await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }) };
}

describe("one transaction per delivery - nothing partial after a failure, a redelivery completes it once", () => {
  it("first deposit", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const event = buildDepositSettledEvent({ depositId: "dep_atomic_first", amount: 50000, reference: investment.internalRef });
    const before = await counts();

    const spy = failPosting("deposit_received");
    const failed = await postSignedWebhook(app, event, SECRET);
    expect(failed.status).toBe(500);

    expect(await counts()).toEqual(before);
    const untouched = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(untouched.status).toBe("pending_funding");
    expect(untouched.amountReceived).toBeNull();
    expectFailedRow(await eventRow(event.id));
    spy.mockRestore();

    const retried = await postSignedWebhook(app, event, SECRET);
    expect(retried.status).toBe(200);

    const after = await counts();
    expect(after.paymentTransactions).toBe(before.paymentTransactions + 1);
    expect(after.reconciliations).toBe(before.reconciliations + 1);
    expect(after.approvals).toBe(before.approvals + 1);
    const postings = await prisma.ledgerTransaction.findMany({ where: { type: "deposit_received", sourceId: investment.id } });
    expect(postings).toHaveLength(1);
    const reconciliation = await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransaction: { airwallexRef: "dep_atomic_first" } } });
    expect(reconciliation.status).toBe("matched");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
    const row = await eventRow(event.id);
    expect(row.outcome).toBe("processed");
    expect(row.errorClass).toBeNull();
    expect(row.errorMessage).toBeNull();

    // A third delivery finds the finished event and does nothing.
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);
    expect(await counts()).toEqual(after);
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });

  it("top-up", async () => {
    const { investment } = await shortfallInvestment();
    const event = buildDepositSettledEvent({ depositId: "dep_atomic_topup", amount: 9950, reference: investment.internalRef });
    const before = await counts();

    const spy = failPosting("deposit_received");
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);

    expect(await counts()).toEqual(before);
    const untouched = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(untouched.status).toBe("funding_shortfall");
    expect(untouched.amountReceived?.toFixed(2)).toBe("40000.00");
    expect(await prisma.paymentTransaction.findFirst({ where: { airwallexRef: "dep_atomic_topup" } })).toBeNull();
    expectFailedRow(await eventRow(event.id));
    spy.mockRestore();

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);

    const done = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(done.amountReceived?.toFixed(2)).toBe("49950.00"); // counted once
    expect(done.status).toBe("pending_approval");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(2);
    expect((await eventRow(event.id)).outcome).toBe("processed");
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });

  it("deposit refused because a whole-payment refund is in progress (held in suspense)", async () => {
    const { investment } = await shortfallInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    expect((await raiseRefund(maker, investmentRefundBody(investment.id))).status).toBe(201);
    const event = buildDepositSettledEvent({ depositId: "dep_atomic_refund_hold", amount: 9950, reference: investment.internalRef });
    const before = await counts();
    const suspenseBefore = await suspenseBalance();

    const spy = failPosting("deposit_held_in_suspense");
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);

    expect(await counts()).toEqual(before);
    expect((await suspenseBalance()).equals(suspenseBefore)).toBe(true);
    expectFailedRow(await eventRow(event.id));
    spy.mockRestore();

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);

    const reconciliation = await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransaction: { airwallexRef: "dep_atomic_refund_hold" } } });
    expect(reconciliation.status).toBe("mismatched");
    expect(reconciliation.unmatchedReason).toBe("refund_in_progress");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense", sourceId: reconciliation.id } })).toBe(1);
    expect((await suspenseBalance()).minus(suspenseBefore).toFixed(2)).toBe("9950.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).amountReceived?.toFixed(2)).toBe("40000.00");
    expect((await eventRow(event.id)).outcome).toBe("unmatched");
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });

  it("unmatched deposit (suspense hold)", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_atomic_unmatched", amount: 12345.67, reference: null });
    const before = await counts();

    const spy = failPosting("deposit_held_in_suspense");
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);

    expect(await counts()).toEqual(before);
    expectFailedRow(await eventRow(event.id));
    spy.mockRestore();

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);

    const reconciliation = await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransaction: { airwallexRef: "dep_atomic_unmatched" } } });
    expect(reconciliation.status).toBe("exception");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense", sourceId: reconciliation.id } })).toBe(1);
    expect((await suspenseBalance()).toFixed(2)).toBe("12345.67");
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });

  it("deposit fee posts in the same transaction - a failure leaves no deposit and no fee", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const event = buildDepositSettledEvent({ depositId: "dep_atomic_fee", amount: 50000, reference: investment.internalRef, fee: 15 });
    const before = await counts();

    const spy = failPosting("bank_fee");
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);
    expect(await counts()).toEqual(before);
    spy.mockRestore();

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);
    expect(await prisma.ledgerTransaction.count({ where: { type: "bank_fee" } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    await expectLedgerConsistent();
  });

  it("manual match (the approval's decision, release of the hold and the posting commit together)", async () => {
    const { reconciliation } = await createUnmatchedDeposit({ amount: 50000 });
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    const proposed = await request(app)
      .post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`)
      .set(maker.headers)
      .send({ investmentId: investment.id });
    expect(proposed.status).toBe(201);
    const requestId = proposed.body.approvalRequest.id as string;
    const before = await counts();
    const suspenseBefore = await suspenseBalance();

    const spy = failPosting("deposit_received");
    const failed = await request(app).post(`/admin/approvals/${requestId}/approve`).set(checker.headers).send({});
    expect(failed.status).toBe(500);

    // The request is exactly as it was: still pending, no decision recorded, the reconciliation
    // unresolved, the hold still in place and not released.
    expect(await counts()).toEqual(before);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("pending");
    expect(await prisma.approvalDecision.count({ where: { approvalRequestId: requestId } })).toBe(0);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("exception");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_suspense_released" } })).toBe(0);
    expect((await suspenseBalance()).equals(suspenseBefore)).toBe(true);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_funding");
    spy.mockRestore();

    const retried = await request(app).post(`/admin/approvals/${requestId}/approve`).set(checker.headers).send({});
    expect(retried.status).toBe(200);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: reconciliation.id } })).status).toBe("resolved");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_suspense_released" } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect((await suspenseBalance()).toFixed(2)).toBe("0.00");
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });

  it("reversal before activation", async () => {
    const funded = await createFundedInvestment();
    const event = buildDepositReversedEvent({ depositId: funded.depositId, amount: 50000, reference: funded.investment.internalRef });

    // Fails after the posting, the investment's status, the payment row and the reconciliation have
    // all been written, at the notification step.
    const original = notificationService.notifyMany;
    const spy = vi.spyOn(notificationService, "notifyMany").mockImplementation(async (tx, input) => {
      if (input.type === "payments.deposit_reversed_before_activation") throw new Error("injected failure after the reconciliation was written");
      return original(tx, input);
    });
    const before = await counts();
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);

    expect(await counts()).toEqual(before);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id } })).status).toBe("matched");
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: funded.reconciliation.paymentTransactionId } })).status).toBe("completed");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed" } })).toBe(0);
    expectFailedRow(await eventRow(event.id));
    spy.mockRestore();

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("funding_reversed");
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: funded.reconciliation.id } })).status).toBe("reversed");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed" } })).toBe(1);
    expect((await eventRow(event.id)).outcome).toBe("reversed_after_funding");
    await expectLedgerConsistent();
  });
});

describe("redelivery rule", () => {
  it("an event left unfinished (logged, never completed) is run by its next delivery", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const event = buildDepositSettledEvent({ depositId: "dep_left_received", amount: 50000, reference: investment.internalRef });
    await prisma.airwallexWebhookEvent.create({
      data: { eventId: event.id, eventName: event.name, signatureValid: true, payload: event as never, outcome: "received", receivedAt: new Date() },
    });

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);

    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect(await prisma.airwallexWebhookEvent.count({ where: { eventId: event.id } })).toBe(1);
    expect((await eventRow(event.id)).outcome).toBe("processed");
  });

  it("an event that failed on every delivery stays on record with its error, and the next delivery still runs", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_always_failing", amount: 777, reference: null });
    const spy = failPosting("deposit_held_in_suspense");
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);
    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(500);
    spy.mockRestore();

    expect(await prisma.airwallexWebhookEvent.count({ where: { eventId: event.id } })).toBe(1);
    expectFailedRow(await eventRow(event.id));
    expect(await prisma.paymentTransaction.count()).toBe(0);

    expect((await postSignedWebhook(app, event, SECRET)).status).toBe(200);
    expect((await eventRow(event.id)).outcome).toBe("unmatched");
  });

  it("the recorded failure carries no database values: a database error is reduced to its code", () => {
    const err = new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`email`) with value "jane@example.com"', {
      code: "P2002",
      clientVersion: "test",
    });
    expect(describeFailure(err)).toEqual({ errorClass: "PrismaClientKnownRequestError", errorMessage: "Database error P2002" });
    expect(describeFailure("boom")).toEqual({ errorClass: "UnknownError", errorMessage: "Unknown error" });
    expect(describeFailure(new RangeError("first line\nsecond line")).errorMessage).toBe("first line");
  });

  it("the same event delivered twice at once is applied once, and both answer 200", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const event = buildDepositSettledEvent({ depositId: "dep_same_event_twice", amount: 50000, reference: investment.internalRef });

    const [a, b] = await Promise.all([postSignedWebhook(app, event, SECRET), postSignedWebhook(app, event, SECRET)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    expect(await prisma.paymentTransaction.count({ where: { airwallexRef: "dep_same_event_twice" } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect(await prisma.airwallexWebhookEvent.count({ where: { eventId: event.id } })).toBe(1);
    expect((await eventRow(event.id)).outcome).toBe("processed");
    await expectLedgerConsistent();
  });

  it("two different deposits for one investment at once: one applies, the other is held in suspense - none is matched without its posting", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const first = buildDepositSettledEvent({ depositId: "dep_race_one", amount: 50000, reference: investment.internalRef });
    const second = buildDepositSettledEvent({ depositId: "dep_race_two", amount: 50000, reference: investment.internalRef });

    const [a, b] = await Promise.all([postSignedWebhook(app, first, SECRET), postSignedWebhook(app, second, SECRET)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const reconciliations = await prisma.reconciliation.findMany({ orderBy: { status: "asc" } });
    expect(reconciliations.map((r) => r.status).sort()).toEqual(["matched", "mismatched"]);
    expect(reconciliations.find((r) => r.status === "mismatched")?.unmatchedReason).toBe("investment_already_funded");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense" } })).toBe(1);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).amountReceived?.toFixed(2)).toBe("50000.00");
    expect(await findStuckPaymentRecords()).toMatchObject({ counts: { total: 0 } });
    await expectLedgerConsistent();
  });
});

describe("a deposit that is already applied is never applied again by its sibling event", () => {
  it("a short FIRST deposit's second event does not count the money twice", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const settled = buildDepositSettledEvent({ depositId: "dep_short_sibling", amount: 40000, reference: investment.internalRef });
    const topUpEvent = buildBalanceTopUpEvent({ depositId: "dep_short_sibling", amount: 40000, reference: investment.internalRef });

    expect((await postSignedWebhook(app, settled, SECRET)).status).toBe(200);
    expect((await postSignedWebhook(app, topUpEvent, SECRET)).status).toBe(200);

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.amountReceived?.toFixed(2)).toBe("40000.00");
    expect(after.status).toBe("funding_shortfall");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect(await prisma.approvalRequest.count()).toBe(0);
    await expectLedgerConsistent();
  });

  it("a top-up's second event does not count it twice either", async () => {
    const { investment } = await shortfallInvestment();
    const settled = buildDepositSettledEvent({ depositId: "dep_topup_sibling", amount: 5000, reference: investment.internalRef });
    const sibling = buildBalanceTopUpEvent({ depositId: "dep_topup_sibling", amount: 5000, reference: investment.internalRef });

    expect((await postSignedWebhook(app, settled, SECRET)).status).toBe(200);
    expect((await postSignedWebhook(app, sibling, SECRET)).status).toBe(200);

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.amountReceived?.toFixed(2)).toBe("45000.00");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(2);
    await expectLedgerConsistent();
  });
});

describe("manual match when the investment is no longer awaiting funds", () => {
  async function proposeMatch() {
    const { reconciliation } = await createUnmatchedDeposit({ amount: 50000 });
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const proposed = await request(app)
      .post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`)
      .set(maker.headers)
      .send({ investmentId: investment.id });
    expect(proposed.status).toBe(201);
    return { reconciliation, investment, checker, requestId: proposed.body.approvalRequest.id as string };
  }

  async function expectNothingChanged(args: { requestId: string; reconciliationId: string; suspenseBefore: Prisma.Decimal }) {
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: args.requestId } })).status).toBe("pending");
    expect(await prisma.approvalDecision.count({ where: { approvalRequestId: args.requestId } })).toBe(0);
    expect((await prisma.reconciliation.findUniqueOrThrow({ where: { id: args.reconciliationId } })).status).toBe("exception");
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_suspense_released" } })).toBe(0);
    expect((await suspenseBalance()).equals(args.suspenseBefore)).toBe(true);
  }

  it("throws a plain conflict, rolls the whole decision back, and leaves the request pending and the hold in place", async () => {
    const { reconciliation, investment, checker, requestId } = await proposeMatch();
    const suspenseBefore = await suspenseBalance();
    await prisma.investment.update({ where: { id: investment.id }, data: { status: "cancelled" } });

    const res = await request(app).post(`/admin/approvals/${requestId}/approve`).set(checker.headers).send({});

    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(`Investment ${investment.internalRef} isn't currently awaiting funds, so it can't be matched to this deposit`);
    await expectNothingChanged({ requestId, reconciliationId: reconciliation.id, suspenseBefore });
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(0);
  });

  it("waits for a deposit being applied to the investment, then sees its result and refuses", async () => {
    const { reconciliation, investment, checker, requestId } = await proposeMatch();
    const suspenseBefore = await suspenseBalance();

    // Another transaction holds the investment's row lock - as a deposit being applied to it does -
    // and changes its status before letting go.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investment.id}::uuid FOR UPDATE`;
      locked();
      await gate;
      await tx.investment.update({ where: { id: investment.id }, data: { status: "funding_received" } });
    });
    await lockTaken;

    let finished = false;
    const approving = request(app)
      .post(`/admin/approvals/${requestId}/approve`)
      .set(checker.headers)
      .send({})
      .then((res) => {
        finished = true;
        return res;
      });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(finished).toBe(false); // blocked on the lock, not racing past it

    release();
    await holder;
    const res = await approving;

    expect(res.status).toBe(409);
    await expectNothingChanged({ requestId, reconciliationId: reconciliation.id, suspenseBefore });
  });
});
