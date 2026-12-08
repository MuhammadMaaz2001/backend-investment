import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";
import { authHeaderFor } from "../helpers/auth";
import { expectLedgerConsistent, postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";

// A fee the company bears is its own ledger transaction (type "bank_fee"), never embedded in the
// transaction it relates to — see CLAUDE.md's bank-fee entry and src/ledger/bankFee.ts.

const expense = () =>
  getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" }).then((b) => b.balance.toFixed(2));

type Tx = Awaited<ReturnType<typeof loadTransactions>>[number];

function loadTransactions(sourceType: "investment" | "refund", sourceId: string) {
  return prisma.ledgerTransaction.findMany({
    where: { sourceType, sourceId },
    include: { postings: { include: { account: true } } },
    orderBy: { createdAt: "asc" },
  });
}

const legs = (tx: Tx) => tx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort();

function expectBalanced(tx: Tx) {
  const sum = (direction: "debit" | "credit") => tx.postings.filter((p) => p.direction === direction).reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
  expect(sum("debit").toFixed(2)).toBe(sum("credit").toFixed(2));
}

/** Net effect (debit positive) per "owner.account" across a set of transactions. */
function netByAccount(txs: Tx[]) {
  const net = new Map<string, number>();
  for (const tx of txs) {
    for (const p of tx.postings) {
      const key = `${p.account.ownerType}.${p.account.accountType}`;
      net.set(key, Math.round(((net.get(key) ?? 0) + (p.direction === "debit" ? 1 : -1) * Number(p.amount.toFixed(2))) * 100) / 100);
    }
  }
  return Object.fromEntries([...net.entries()].sort());
}

async function absorbShortfall(principal: string, received: string) {
  const { investorProfile } = await createApprovedInvestor();
  const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
  const { user: checker } = await createAdmin({ roles: ["admin"] });
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status: "pending_funding" });

  const funds = await request(app)
    .post(`/investments/${investment.id}/dev/funds-received`)
    .set(authHeaderFor(financeAdmin.id, { roles: ["finance_admin"] }))
    .send({ amountReceived: received });
  expect(funds.status).toBe(200);
  const approved = await request(app)
    .post(`/admin/approvals/${funds.body.approvalRequest.id}/approve`)
    .set(authHeaderFor(checker.id, { roles: ["admin"] }))
    .send({});
  expect(approved.status).toBe(200);
  return { investment, investorProfile };
}

describe("bank fees are their own ledger transaction", () => {
  it("an absorbed shortfall is two transactions — the top-up and the fee — each balanced, the fee traceable to its investment", async () => {
    const { investment, investorProfile } = await absorbShortfall("50000.00", "49975.00");

    const txs = await loadTransactions("investment", investment.id);
    const topUp = txs.filter((t) => t.type === "shortfall_absorbed");
    const fees = txs.filter((t) => t.type === "bank_fee");
    expect(topUp).toHaveLength(1);
    expect(fees).toHaveLength(1);

    // The top-up is only the investor's own two accounts; the fee is only the expense pair.
    expect(legs(topUp[0])).toEqual(["credit investor.principal 25.00", "debit investor.pending_deposit 25.00"]);
    expect(legs(fees[0])).toEqual(["credit platform.manual_adjustment 25.00", "debit platform.bricketx_bank_fee_expense 25.00"]);
    expectBalanced(topUp[0]);
    expectBalanced(fees[0]);

    // "Which investment was this fee for" is answerable from the row itself.
    expect(fees[0].sourceType).toBe("investment");
    expect(fees[0].sourceId).toBe(investment.id);
    expect(fees[0].reference).toBe(investment.internalRef);

    // The committed principal is deployed untouched by the fee.
    const locked = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(locked.balance.toFixed(2)).toBe("50000.00");

    // Same money as the old single four-leg transaction: every account nets exactly as it did.
    expect(netByAccount([...topUp, ...fees])).toEqual({
      "investor.pending_deposit": 25,
      "investor.principal": -25,
      "platform.bricketx_bank_fee_expense": 25,
      "platform.manual_adjustment": -25,
    });
    expect(await expense()).toBe("25.00");
    await expectLedgerConsistent();
  });

  it("a refund is its own transaction and a separate fee transaction, each balanced, the fee traceable to its refund", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    await sendApprovedRefunds();

    const txs = await loadTransactions("refund", refundId);
    const refundTx = txs.filter((t) => t.type === "refund_sent");
    const fees = txs.filter((t) => t.type === "bank_fee");
    expect(refundTx).toHaveLength(1);
    expect(fees).toHaveLength(1);

    // The refund is the full amount, with no fee leg inside it.
    expect(legs(refundTx[0])).toEqual(["credit investor.pending_deposit 50000.00", "debit investor.principal 50000.00"]);
    expect(legs(fees[0])).toEqual(["credit platform.manual_adjustment 13.27", "debit platform.bricketx_bank_fee_expense 13.27"]);
    expectBalanced(refundTx[0]);
    expectBalanced(fees[0]);
    expect(fees[0].sourceType).toBe("refund");
    expect(fees[0].sourceId).toBe(refundId);

    expect(await expense()).toBe("13.27");
    await expectLedgerConsistent();
  });

  it("the expense account accumulates both kinds of fee, and the ledger invariant holds throughout", async () => {
    await absorbShortfall("50000.00", "49975.00");
    expect(await expense()).toBe("25.00");
    await expectLedgerConsistent();

    const funded = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    await sendApprovedRefunds();

    expect(await expense()).toBe("38.27"); // 25.00 + 13.27, as it always would have been
    expect(await prisma.ledgerTransaction.count({ where: { type: "bank_fee" } })).toBe(2);
    await expectLedgerConsistent();
  });

  it("fees recorded in the old shape stay as they are and add up with new ones", async () => {
    const investor = await createApprovedInvestor();
    const legacyId = "11111111-1111-4111-8111-111111111111";
    const platform = { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID };

    // The old shape of an absorbed shortfall: the fee riding inside the top-up (four legs).
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("legacy-shortfall"),
      type: "shortfall_absorbed",
      sourceType: "investment",
      sourceId: legacyId,
      postings: [
        { ownerType: "investor", ownerId: investor.investorProfile.id, accountType: "pending_deposit", direction: "debit", amount: "40.00" },
        { ownerType: "investor", ownerId: investor.investorProfile.id, accountType: "principal", direction: "credit", amount: "40.00" },
        { ...platform, accountType: "bricketx_bank_fee_expense", direction: "debit", amount: "40.00" },
        { ...platform, accountType: "manual_adjustment", direction: "credit", amount: "40.00" },
      ],
    });
    // The old name for a refund's fee, already a separate transaction.
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("legacy-refund-fee"),
      type: "refund_bank_fee",
      sourceType: "refund",
      sourceId: legacyId,
      postings: [
        { ...platform, accountType: "bricketx_bank_fee_expense", direction: "debit", amount: "13.27" },
        { ...platform, accountType: "manual_adjustment", direction: "credit", amount: "13.27" },
      ],
    });
    expect(await expense()).toBe("53.27");

    await absorbShortfall("50000.00", "49975.00");
    expect(await expense()).toBe("78.27");
    await expectLedgerConsistent();
  });
});
