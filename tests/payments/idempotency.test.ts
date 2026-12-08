import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { buildBalanceTopUpEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";

// Slice 3, 6.7 "Airwallex inbound" — the core safety property: "the same deposit must be
// processed exactly once, however many events or retries arrive" (the task's own wording).
// Confirmed live against the real sandbox that TWO different event names (deposit.settled,
// balance.ga.top_up) share one deposit id — these tests prove the idempotency guarantee holds
// at the DEPOSIT level, not just at the literal-event-redelivery level.

async function setupAwaitingFundsInvestment(principal = "50000.00") {
  const { user, investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({
    investorId: investorProfile.id,
    packageId: pkg.package.id,
    principal,
    status: "pending_funding",
  });
  return { user, investorProfile, investment };
}

describe("Airwallex webhook — idempotency", () => {
  it("both events for one deposit result in exactly one deposit_received posting", async () => {
    const { investment } = await setupAwaitingFundsInvestment("500.00");
    const depositId = "dep_two_events_one_deposit";

    const settled = buildDepositSettledEvent({ depositId, amount: 500, reference: investment.internalRef });
    const topUp = buildBalanceTopUpEvent({ depositId, amount: 500, reference: investment.internalRef });

    const res1 = await postSignedWebhook(app, settled, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res1.status).toBe(200);
    const res2 = await postSignedWebhook(app, topUp, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res2.status).toBe(200);

    const paymentTransactions = await prisma.paymentTransaction.findMany({ where: { airwallexRef: depositId } });
    expect(paymentTransactions).toHaveLength(1);

    const depositTx = await prisma.ledgerTransaction.findMany({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    expect(depositTx).toHaveLength(1);

    const reconciliations = await prisma.reconciliation.findMany({ where: { paymentTransactionId: paymentTransactions[0].id } });
    expect(reconciliations).toHaveLength(1);
    expect(reconciliations[0].status).toBe("matched");

    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("pending_approval");

    const events = await prisma.airwallexWebhookEvent.findMany({ where: { depositId }, orderBy: { receivedAt: "asc" } });
    expect(events).toHaveLength(2);
    expect(events[0].outcome).toBe("processed");
    expect(events[1].outcome).toBe("duplicate_ignored");
  });

  // The redelivery rule (payments/service.ts's processWebhookEvent): an event row holding a FINISHED
  // outcome is never run again; one still "received" or "failed" is (atomic-ingest.test.ts).
  it("a redelivered event (identical event id) that already finished posts nothing further, and keeps its outcome", async () => {
    const { investment } = await setupAwaitingFundsInvestment("500.00");
    const depositId = "dep_redelivered";
    const settled = buildDepositSettledEvent({ depositId, amount: 500, reference: investment.internalRef });

    const first = await postSignedWebhook(app, settled, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(first.status).toBe(200);
    const redelivery = await postSignedWebhook(app, settled, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(redelivery.status).toBe(200);

    const events = await prisma.airwallexWebhookEvent.findMany({ where: { eventId: settled.id } });
    expect(events).toHaveLength(1); // the redelivery never even created a second log row
    expect(events[0].outcome).toBe("processed"); // and left the finished outcome alone

    const paymentTransactions = await prisma.paymentTransaction.findMany({ where: { airwallexRef: depositId } });
    expect(paymentTransactions).toHaveLength(1);

    const depositTx = await prisma.ledgerTransaction.findMany({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    expect(depositTx).toHaveLength(1);
  });

  it("concurrent delivery of both events for the same deposit processes exactly once", async () => {
    const { investment } = await setupAwaitingFundsInvestment("750.00");
    const depositId = "dep_concurrent";
    const settled = buildDepositSettledEvent({ depositId, amount: 750, reference: investment.internalRef });
    const topUp = buildBalanceTopUpEvent({ depositId, amount: 750, reference: investment.internalRef });

    const [res1, res2] = await Promise.all([
      postSignedWebhook(app, settled, { secret: env.AIRWALLEX_WEBHOOK_SECRET }),
      postSignedWebhook(app, topUp, { secret: env.AIRWALLEX_WEBHOOK_SECRET }),
    ]);

    // Both deliveries succeed on their first attempt (applyMatch's ConflictError-swallow under
    // a genuine race — see payments/service.ts) — neither should need a retry to reach 200.
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const paymentTransactions = await prisma.paymentTransaction.findMany({ where: { airwallexRef: depositId } });
    expect(paymentTransactions).toHaveLength(1);

    const depositTx = await prisma.ledgerTransaction.findMany({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    expect(depositTx).toHaveLength(1);
    expect(depositTx[0].postings).toBeUndefined(); // sanity: findMany without include has no postings key

    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId: depositTx[0].id } });
    expect(postings).toHaveLength(2);

    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("pending_approval");
  });
});
