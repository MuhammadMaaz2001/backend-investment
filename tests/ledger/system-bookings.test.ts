import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";
import { createFundedInvestment, createUnmatchedDeposit } from "../factories/refunds";

// Who a booking is recorded against (ledger_transactions.maker / .checker): the people behind an approval, never anyone for what a webhook or a
// job books by itself. The approval modules assert their own bookings next to their other ledger checks; this is the other half.

// What the bank's webhooks and the background jobs book. None of it is anyone's decision, so none of it names a maker or a checker.
const SYSTEM_TYPES = ["deposit_received", "deposit_held_in_suspense", "bank_fee", "payout_paid"];

describe("bookings made by webhooks and jobs", () => {
  it("name no maker and no checker, while the approval bookings beside them do", async () => {
    // A deposit that arrived by webhook and matched an investment, one that could not be matched and sits in suspense.
    await createFundedInvestment({ principal: "50000.00" });
    await createUnmatchedDeposit({ amount: 4321.0 });
    // The profit accrual job (it carries its period's approval, checked below), the batch approval, the bank accepting the transfer (the fee) and delivering it.
    const scenario = await dueQuarterScenario({ principal: "100000.00" });
    const batch = await approvedBatch(scenario);
    await sendApproved();
    await settlement(batch.lines[0].id, "payout.transfer.paid");

    const all = await prisma.ledgerTransaction.findMany();
    for (const type of SYSTEM_TYPES) {
      const rows = all.filter((t) => t.type === type);
      expect(rows.length, `a ${type} booking should exist for this test to mean anything`).toBeGreaterThan(0);
      for (const row of rows) expect([row.maker, row.checker], type).toEqual([null, null]);
    }

    // The accrual is the job's posting, but it carries the people who approved the period it belongs to.
    const accruals = all.filter((t) => t.type === "profit_accrual");
    expect(accruals.length).toBeGreaterThan(0);
    for (const row of accruals) expect([row.maker, row.checker]).toEqual([scenario.maker.user.id, scenario.checker.user.id]);

    // The approval in the same run did name its people, so the null above is the booking's doing and not a column that is never written.
    const approved = all.filter((t) => t.type === "profit_payable");
    expect(approved.length).toBeGreaterThan(0);
    for (const row of approved) expect([row.maker, row.checker]).toEqual([scenario.maker.user.id, scenario.checker.user.id]);
  });
});
