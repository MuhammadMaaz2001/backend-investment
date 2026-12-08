import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { AFTER_Q1, approvedBatch, buildAsOf, dueQuarterScenario, payoutApi, paymentOf, sendApproved, settlement } from "../factories/payouts";
import { distributionsOf } from "../factories/returns";

// The whole life of one payout, with the books checked after every step: built, raised, approved (made payable),
// sent (the fee), settled (paid), and the AUM identity true throughout.

const inv = (investorId: string, accountType: Parameters<typeof getAccountBalance>[0]["accountType"]) =>
  getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType }).then((b) => b.balance.toFixed(2));

async function expectBooksBalance() {
  await expectLedgerConsistent();
  const aum = await computeAum();
  expect(aum.difference, JSON.stringify(aum.identity)).toBe("0.00");
  expect(aum.reconciled).toBe(true);
}

describe("one payout, from the build to the bank", () => {
  it("is built, approved, sent and paid, and the ledger and the AUM identity hold at every step", async () => {
    const s = await dueQuarterScenario({ weights: ["0.6000", "0.4000"] });
    const investorId = s.investor.investorProfile.id;
    const credited = (await distributionsOf(s.investor.investment.id)).reduce((t, d) => t + Number(d.creditedAmount), 0).toFixed(2);
    await expectBooksBalance();
    expect(await inv(investorId, "profit_accrued")).toBe(credited);

    // 1. built: one line, nothing posted yet
    const built = await buildAsOf(AFTER_Q1, s.maker.user.id);
    expect(built).toMatchObject({ linesCreated: 1, newlyHeld: 0, belowMinimum: 0, waitingForPeriod: 0 });
    const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
    expect(line).toMatchObject({ status: "scheduled", isFinal: false });
    expect(line.grossAmount.toFixed(2)).toBe(credited);
    expect(line.netAmount.toFixed(2)).toBe(credited);
    expect(line.coveredFrom.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(line.coveredThrough.toISOString().slice(0, 10)).toBe("2026-03-31");
    expect(await prisma.distribution.count({ where: { payoutId: line.id } })).toBe(1);
    expect(await inv(investorId, "profit_payable")).toBe("0.00");

    // 2. raised, then approved by someone else: made payable, a transfer queued, nothing sent
    const raised = await payoutApi.raise(s.maker, built.batchId!);
    expect(raised.status).toBe(201);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("pending_approval");
    const approvedRes = await (await import("../factories/refunds")).approveRequest(s.checker, raised.body.approvalRequest.id);
    expect(approvedRes.status).toBe(200);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");
    expect(await inv(investorId, "profit_accrued")).toBe("0.00");
    expect(await inv(investorId, "profit_payable")).toBe(credited);
    // Making the profit payable is the batch approval's booking: it names who raised the batch and who approved it.
    const payable = await prisma.ledgerTransaction.findFirstOrThrow({ where: { sourceType: "payout", sourceId: line.id, type: "profit_payable" } });
    expect([payable.maker, payable.checker]).toEqual([s.maker.user.id, s.checker.user.id]);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    await expectBooksBalance();

    // 3. sent: the line is sent and only the bank fee is posted
    fakeAirwallex.setFee("12.50");
    expect(await sendApproved()).toBe(1);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("sent");
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.transfers[0].amount.toFixed(2)).toBe(credited);
    expect(await inv(investorId, "profit_payable")).toBe(credited); // not cleared until the bank settles
    const fee = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" });
    expect(fee.balance.toFixed(2)).toBe("12.50");
    await expectBooksBalance();

    // 4. settled: paid, the payable cleared and the pool reduced by exactly the payout, split by the snapshot weights
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    const paid = await prisma.payout.findUniqueOrThrow({ where: { id: line.id } });
    expect(paid.status).toBe("paid");
    expect(paid.paidDate).not.toBeNull();
    expect(await inv(investorId, "profit_payable")).toBe("0.00");
    const poolCredits = await prisma.ledgerPosting.findMany({ where: { transactionId: paid.ledgerTransactionId! }, include: { account: true } });
    const fromPool = poolCredits.filter((p) => p.account.accountType === "category_allocation" && p.direction === "credit").reduce((t, p) => t + Number(p.amount), 0);
    expect(fromPool.toFixed(2)).toBe(credited);
    expect(poolCredits.filter((p) => p.account.accountType === "category_allocation")).toHaveLength(2);
    // The bank's fee and its delivery are the system's: no maker, no checker.
    for (const t of await prisma.ledgerTransaction.findMany({ where: { sourceType: "payout", sourceId: line.id, type: { in: ["bank_fee", "payout_paid"] } } })) {
      expect([t.maker, t.checker]).toEqual([null, null]);
    }
    await expectBooksBalance();
    expect((await paymentOf(line.id)).status).toBe("completed");
  });
});
