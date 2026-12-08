import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { expectLedgerConsistent } from "../helpers/ledger";
import {
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  deliverDeposit,
  createAdminWith,
  raiseRefund,
  investmentRefundBody,
  approveRequest,
} from "../factories/refunds";

// Slice 3/4 gap-closing work — a second deposit arriving on a `funding_shortfall` investment is a
// top-up, not an orphaned "investment_already_funded" suspense hold. See CLAUDE.md's
// shortfall-top-up entry and payments/service.ts's classifyAndMatch.

async function setupShortfallInvestment(principal: string, shortBy: number) {
  const investor = await createInvestorWithPayoutAccount();
  const investment = await createPendingFundingInvestment(investor.investorProfile.id, principal);
  await deliverDeposit({ amount: Number(principal) - shortBy, reference: investment.internalRef });
  const fresh = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
  expect(fresh.status).toBe("funding_shortfall");
  return { investor, investment: fresh };
}

describe("shortfall top-up — classifyAndMatch's funding_shortfall branch", () => {
  it("a top-up that brings the gap within the absorb limit proceeds exactly as an in-tolerance deposit", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short, blocked

    const { depositId } = await deliverDeposit({ amount: 9950, reference: investment.internalRef }); // leaves a $50 gap

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.status).toBe("pending_approval");
    expect(after.amountReceived?.toFixed(2)).toBe("49950.00");
    expect(after.principal.toFixed(2)).toBe("50000.00"); // signed figure untouched

    const approval = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    expect(approval.requestedAmount?.toFixed(2)).toBe("50000.00");

    // Both the original deposit and the top-up posted their own deposit_received, each with its
    // own reconciliation, both linked to the same investment.
    const reconciliations = await prisma.reconciliation.findMany({ where: { investmentId: investment.id } });
    expect(reconciliations).toHaveLength(2);
    expect(reconciliations.every((r) => r.status === "matched")).toBe(true);

    const deposits = await prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: investment.id, type: "deposit_received" } });
    expect(deposits).toHaveLength(2);

    const topUp = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId } });
    expect(topUp.settlesId).toBe(investment.id);

    await expectLedgerConsistent();
  });

  it("a top-up still short beyond the limit stays funding_shortfall, with the new remaining gap, and notifies admins only (not the investor again)", async () => {
    await createAdminWith(["finance_admin"]); // a PAYMENTS_ADMIN_ROLES holder to receive payments.funding_shortfall
    const { investment, investor } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short

    await deliverDeposit({ amount: 5000, reference: investment.internalRef }); // still $5,000 short — well beyond the limit

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.status).toBe("funding_shortfall");
    expect(after.amountReceived?.toFixed(2)).toBe("45000.00"); // 50000 - 10000 + 5000

    // No second activation approval is raised while still short.
    const approvals = await prisma.approvalRequest.findMany({ where: { entityType: "investment", entityId: investment.id } });
    expect(approvals).toHaveLength(0);

    // Admins told again (the new remaining gap); the investor is not re-notified a second time
    // for the same top-up (they already know they're short).
    const adminNotices = await prisma.notification.findMany({ where: { channel: "in_app", type: "payments.funding_shortfall" } }); // the bell (not emailed)
    expect(adminNotices.length).toBeGreaterThan(0);
    const investorNotices = await prisma.notification.findMany({ where: { type: "investment.funding_shortfall", userId: investor.user.id, channel: "in_app" } });
    expect(investorNotices).toHaveLength(1); // only from the FIRST (blocking) deposit, not the top-up

    await expectLedgerConsistent();
  });

  it("a top-up that pushes the total above principal follows the existing overpayment rule", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short

    await deliverDeposit({ amount: 10500, reference: investment.internalRef }); // $500 over principal

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.status).toBe("pending_approval"); // proceeds — overpayment is resolved at activation, not here
    expect(after.amountReceived?.toFixed(2)).toBe("50500.00");
    expect(after.principal.toFixed(2)).toBe("50000.00");

    await expectLedgerConsistent();
  });

  it("a top-up is refused while a whole-payment refund is already in progress — held in suspense instead, with a new unmatched reason", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short

    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201); // funding_shortfall is a valid refund source

    const suspenseBefore = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);

    const { depositId } = await deliverDeposit({ amount: 9950, reference: investment.internalRef });

    // Not applied: the investment's amountReceived/status are exactly as they were.
    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.status).toBe("funding_shortfall");
    expect(after.amountReceived?.toFixed(2)).toBe("40000.00");

    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
    expect(pt.reconciliation!.status).toBe("mismatched");
    expect(pt.reconciliation!.unmatchedReason).toBe("refund_in_progress");
    expect(pt.settlesId).toBeNull();

    const suspenseAfter = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseAfter.balance.minus(suspenseBefore.balance).toFixed(2)).toBe("9950.00");

    await expectLedgerConsistent();
  });

  it("a duplicated top-up webhook delivery posts once (idempotent on the Airwallex reference)", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short

    // Same deposit id delivered twice (a genuine webhook retry) — not two different deposits.
    const depositId = "dep_duplicate_topup";
    await deliverDeposit({ depositId, amount: 5000, reference: investment.internalRef }); // still short
    await deliverDeposit({ depositId, amount: 5000, reference: investment.internalRef }); // the "retry"

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.amountReceived?.toFixed(2)).toBe("45000.00"); // 50000 - 10000 + 5000, NOT +10000

    const deposits = await prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: investment.id, type: "deposit_received" } });
    expect(deposits).toHaveLength(2); // the original blocked deposit + exactly one top-up posting

    const reconciliations = await prisma.reconciliation.findMany({ where: { investmentId: investment.id } });
    expect(reconciliations).toHaveLength(2); // one payment_transaction per deposit id — the retry reused the same row

    await expectLedgerConsistent();
  });

  it("a deposit on a pending_approval investment is unchanged: unmatched as investment_already_funded", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    await deliverDeposit({ amount: 50000, reference: investment.internalRef });
    const funded = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(funded.status).toBe("pending_approval");

    const { depositId } = await deliverDeposit({ amount: 1000, reference: investment.internalRef });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
    expect(pt.reconciliation!.status).toBe("mismatched");
    expect(pt.reconciliation!.unmatchedReason).toBe("investment_already_funded");

    const unchanged = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchanged.status).toBe("pending_approval");
    expect(unchanged.amountReceived?.toFixed(2)).toBe("50000.00");
  });

  it("a deposit on an active investment is unchanged: unmatched as investment_already_funded", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    await deliverDeposit({ amount: 50000, reference: investment.internalRef });
    const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
    const activator = await createAdminWith(["admin"]);
    const approveRes = await approveRequest(activator, activation.id);
    expect(approveRes.status).toBe(200);
    const active = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(active.status).toBe("active");

    const { depositId } = await deliverDeposit({ amount: 1000, reference: investment.internalRef });
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
    expect(pt.reconciliation!.status).toBe("mismatched");
    expect(pt.reconciliation!.unmatchedReason).toBe("investment_already_funded");

    const unchanged = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchanged.status).toBe("active");
  });
});

// Code review before commit: applyShortfallTopUpInTx's amountReceived update was a classic
// read-compute-write lost update under real concurrency (the status-only WHERE guard never
// caught two top-ups reading the same stale amountReceived). Fixed with a `SELECT ... FOR UPDATE`
// row lock taken before anything else is read; refunds/service.ts's raiseRefund takes the same
// lock for a source investment/overpayment refund, so the two always serialize. These tests
// exercise genuine concurrency (Promise.all of real, separate transactions), not sequential calls.
describe("shortfall top-up — concurrency (the investment row lock)", () => {
  it("two top-ups applied concurrently both land: amountReceived is the sum of every deposit, matching the ledger", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 20000); // $20,000 short

    // Two further deposits, delivered as genuinely parallel webhook requests. Individually, each
    // still leaves the investment short (within or beyond tolerance doesn't matter here — only
    // that amountReceived ends up correct either way).
    const [a, b] = await Promise.all([
      deliverDeposit({ depositId: "dep_concurrent_a", amount: 7000, reference: investment.internalRef }),
      deliverDeposit({ depositId: "dep_concurrent_b", amount: 6000, reference: investment.internalRef }),
    ]);
    expect(a.depositId).toBe("dep_concurrent_a");
    expect(b.depositId).toBe("dep_concurrent_b");

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    // 50000 - 20000 (original shortfall) + 7000 + 6000 — the lost-update bug would show only one
    // of the two top-ups reflected here (45000.00), never both.
    expect(after.amountReceived?.toFixed(2)).toBe("43000.00");

    const deposits = await prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: investment.id, type: "deposit_received" } });
    expect(deposits).toHaveLength(3); // original + both top-ups, each its own posting
    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId: { in: deposits.map((d) => d.id) }, direction: "debit" } });
    const totalPosted = postings.reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    expect(totalPosted.toFixed(2)).toBe(after.amountReceived!.toFixed(2));

    const reconciliations = await prisma.reconciliation.findMany({ where: { investmentId: investment.id } });
    expect(reconciliations).toHaveLength(3);
    expect(reconciliations.every((r) => r.status === "matched")).toBe(true);

    await expectLedgerConsistent();
  });

  it("a refund raise and a top-up racing on one investment never both succeed", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short
    const maker = await createAdminWith(["finance_admin"]);

    const [refundRes, depositResult] = await Promise.all([
      raiseRefund(maker, investmentRefundBody(investment.id)),
      deliverDeposit({ depositId: "dep_vs_refund", amount: 9950, reference: investment.internalRef }), // would leave a $50 gap — within tolerance
    ]);

    const refundRaised = refundRes.status === 201;
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_vs_refund" }, include: { reconciliation: true } });
    const topUpApplied = pt.reconciliation!.status === "matched";

    // Never both: a refund in progress and a top-up having been applied on top of the same money
    // would mean the ledger and the refund disagree about how much the investor is still owed.
    expect(refundRaised && topUpApplied).toBe(false);

    if (refundRaised) {
      expect(refundRes.status).toBe(201);
      // The deposit lost the race: both take the investment's row lock, so the refund committed
      // first and classifyAndMatch saw it - the deposit is held in suspense, never silently applied.
      expect(pt.reconciliation!.status).toBe("mismatched");
      expect(pt.reconciliation!.unmatchedReason).toBe("refund_in_progress");
      const unchanged = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
      expect(unchanged.amountReceived?.toFixed(2)).toBe("40000.00"); // unchanged by the deposit
    } else {
      // The top-up won: it applied, and the refund raise was refused rather than silently
      // succeeding against a now-stale amount.
      expect(refundRes.status).toBe(409);
      expect(topUpApplied).toBe(true);
      const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
      expect(after.amountReceived?.toFixed(2)).toBe("49950.00");
      expect(await prisma.refund.count({ where: { investmentId: investment.id } })).toBe(0);
    }

    await expectLedgerConsistent();
  });

  it("a retried webhook delivery after a top-up was refused (refund in progress) posts nothing new", async () => {
    const { investment } = await setupShortfallInvestment("50000.00", 10000); // $10,000 short
    const maker = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201); // refund now in progress — no race needed for this test

    const depositId = "dep_refused_then_retried";
    await deliverDeposit({ depositId, amount: 9950, reference: investment.internalRef });

    const firstPt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
    expect(firstPt.reconciliation!.status).toBe("mismatched");
    expect(firstPt.reconciliation!.unmatchedReason).toBe("refund_in_progress");

    const suspenseBefore = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    const suspenseTxCountBefore = await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense", sourceType: "reconciliation", sourceId: firstPt.reconciliation!.id } });

    // The exact same deposit, delivered again — a genuine Airwallex retry, not a new deposit.
    await deliverDeposit({ depositId, amount: 9950, reference: investment.internalRef });

    const afterRetry = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: firstPt.id }, include: { reconciliation: true } });
    expect(afterRetry.reconciliation!.status).toBe("mismatched");
    expect(afterRetry.reconciliation!.unmatchedReason).toBe("refund_in_progress");

    const suspenseAfter = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" } as never);
    expect(suspenseAfter.balance.toFixed(2)).toBe(suspenseBefore.balance.toFixed(2)); // not double-held

    const suspenseTxCountAfter = await prisma.ledgerTransaction.count({ where: { type: "deposit_held_in_suspense", sourceType: "reconciliation", sourceId: firstPt.reconciliation!.id } });
    expect(suspenseTxCountAfter).toBe(suspenseTxCountBefore); // no second posting

    const unchanged = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchanged.amountReceived?.toFixed(2)).toBe("40000.00");

    await expectLedgerConsistent();
  });
});
