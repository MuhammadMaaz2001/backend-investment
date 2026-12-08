import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { buildBalanceTopUpEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";

// The fee Airwallex reports on an incoming deposit is the company's own expense: a `bank_fee`
// transaction sourced to the deposit's reconciliation, never a reduction of the investor's
// principal. See CLAUDE.md's bank-fee entry and payments/service.ts's postDepositFee.

const send = (event: unknown) => postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });

const expense = () =>
  getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" }).then((b) => b.balance.toFixed(2));

async function awaitingFundsInvestment(principal: string) {
  const { investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status: "pending_funding" });
  return { investorProfile, investment };
}

function feeTransactions() {
  return prisma.ledgerTransaction.findMany({ where: { type: "bank_fee" }, include: { postings: { include: { account: true } } } });
}

type FeeTx = Awaited<ReturnType<typeof feeTransactions>>[number];

const legs = (tx: FeeTx) => tx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort();

function expectBalanced(tx: FeeTx) {
  const sum = (direction: "debit" | "credit") => tx.postings.filter((p) => p.direction === direction).reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
  expect(sum("debit").toFixed(2)).toBe(sum("credit").toFixed(2));
}

async function reconciliationFor(depositId: string) {
  const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: depositId }, include: { reconciliation: true } });
  return { pt, reconciliation: pt.reconciliation! };
}

/** Approves the activation request the deposit raised, as a different admin from the system maker. */
async function approveActivation(investmentId: string) {
  const { user: checker } = await createAdmin({ roles: ["admin"] });
  const request_ = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", action: "activate", entityId: investmentId } });
  const res = await request(app).post(`/admin/approvals/${request_.id}/approve`).set(authHeaderFor(checker.id, { roles: ["admin"] })).send({});
  expect(res.status).toBe(200);
}

const investorBalances = async (investorId: string) => {
  const read = async (accountType: "principal" | "pending_deposit" | "locked_principal") =>
    (await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType })).balance.toFixed(2);
  return { principal: await read("principal"), pendingDeposit: await read("pending_deposit"), lockedPrincipal: await read("locked_principal") };
};

describe("an incoming deposit's reported fee is posted as a company bank fee", () => {
  it("posts one balanced bank_fee, sourced to the deposit's reconciliation", async () => {
    const { investment } = await awaitingFundsInvestment("50000.00");
    expect((await send(buildDepositSettledEvent({ depositId: "dep_fee_basic", amount: 50000, fee: 12.5, reference: investment.internalRef }))).status).toBe(200);

    const fees = await feeTransactions();
    expect(fees).toHaveLength(1);
    const { pt, reconciliation } = await reconciliationFor("dep_fee_basic");
    expect(fees[0].sourceType).toBe("reconciliation");
    expect(fees[0].sourceId).toBe(reconciliation.id);
    expect(fees[0].reference).toBe(investment.internalRef);
    expect(legs(fees[0])).toEqual(["credit platform.manual_adjustment 12.50", "debit platform.bricketx_bank_fee_expense 12.50"]);
    expectBalanced(fees[0]);
    expect(pt.fees!.toFixed(2)).toBe("12.50");
    expect(await expense()).toBe("12.50");
    await expectLedgerConsistent();
  });

  it("both events for the deposit post it once, in either order", async () => {
    for (const order of ["settled-first", "top-up-first"] as const) {
      const { investment } = await awaitingFundsInvestment("500.00");
      const depositId = `dep_fee_${order}`;
      const settled = buildDepositSettledEvent({ depositId, amount: 500, fee: 7.25, reference: investment.internalRef });
      const topUp = buildBalanceTopUpEvent({ depositId, amount: 500, reference: investment.internalRef });

      for (const event of order === "settled-first" ? [settled, topUp] : [topUp, settled]) {
        expect((await send(event)).status).toBe(200);
      }

      const { pt, reconciliation } = await reconciliationFor(depositId);
      // The fee is recorded even when the event without it created the row.
      expect(pt.fees!.toFixed(2)).toBe("7.25");
      const fees = (await feeTransactions()).filter((t) => t.sourceId === reconciliation.id);
      expect(fees).toHaveLength(1);
      expect(legs(fees[0])).toEqual(["credit platform.manual_adjustment 7.25", "debit platform.bricketx_bank_fee_expense 7.25"]);
    }
    expect(await prisma.ledgerTransaction.count({ where: { type: "bank_fee" } })).toBe(2);
    await expectLedgerConsistent();
  });

  it("both events arriving at the same moment post it once", async () => {
    const { investment } = await awaitingFundsInvestment("500.00");
    const settled = buildDepositSettledEvent({ depositId: "dep_fee_concurrent", amount: 500, fee: 3.1, reference: investment.internalRef });
    const topUp = buildBalanceTopUpEvent({ depositId: "dep_fee_concurrent", amount: 500, reference: investment.internalRef });

    const [a, b] = await Promise.all([send(settled), send(topUp)]);
    expect([a.status, b.status]).toEqual([200, 200]);

    expect(await feeTransactions()).toHaveLength(1);
    expect(await expense()).toBe("3.10");
  });

  it("a redelivery, or a later event with a different fee, posts nothing further and never fails", async () => {
    const { investment } = await awaitingFundsInvestment("500.00");
    const settled = buildDepositSettledEvent({ depositId: "dep_fee_repeat", amount: 500, fee: 4, reference: investment.internalRef });
    expect((await send(settled)).status).toBe(200);
    expect((await send(settled)).status).toBe(200);
    const restated = { ...settled, id: "another_event_id", data: { ...settled.data, fee: { amount: 9, currency: "USD" } } };
    expect((await send(restated)).status).toBe(200);

    const fees = await feeTransactions();
    expect(fees).toHaveLength(1);
    expect(legs(fees[0])).toEqual(["credit platform.manual_adjustment 4.00", "debit platform.bricketx_bank_fee_expense 4.00"]);
  });

  it("a deposit with no fee, or a zero fee, posts nothing", async () => {
    const { investment } = await awaitingFundsInvestment("500.00");
    expect((await send(buildDepositSettledEvent({ depositId: "dep_no_fee", amount: 500, reference: investment.internalRef }))).status).toBe(200);
    expect((await send(buildDepositSettledEvent({ depositId: "dep_zero_fee", amount: 500, fee: 0, reference: "BX-9999999" }))).status).toBe(200);
    // Only the event without a fee field at all ever arrives for this one.
    expect((await send(buildBalanceTopUpEvent({ depositId: "dep_top_up_only", amount: 500, reference: "BX-9999998" }))).status).toBe(200);

    expect(await feeTransactions()).toHaveLength(0);
    expect(await expense()).toBe("0.00");
    await expectLedgerConsistent();
  });

  it("a deposit nobody has claimed still books its fee, beside the suspense hold that is unchanged", async () => {
    expect((await send(buildDepositSettledEvent({ depositId: "dep_fee_unmatched", amount: 1000, fee: 15, reference: "BX-9999997" }))).status).toBe(200);

    const { reconciliation } = await reconciliationFor("dep_fee_unmatched");
    expect(reconciliation.status).toBe("exception");
    const fees = await feeTransactions();
    expect(fees).toHaveLength(1);
    expect(fees[0].sourceId).toBe(reconciliation.id);

    const hold = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "deposit_held_in_suspense", sourceId: reconciliation.id }, include: { postings: true } });
    expect(hold.postings.map((p) => p.amount.toFixed(2))).toEqual(["1000.00", "1000.00"]);
    await expectLedgerConsistent();
  });

  it("a fee in another currency is not booked as dollars", async () => {
    expect((await send(buildDepositSettledEvent({ depositId: "dep_fee_eur", amount: 1000, currency: "EUR", fee: 15, reference: "BX-9999996" }))).status).toBe(200);
    expect(await feeTransactions()).toHaveLength(0);
  });
});

describe("a deposit that carries a fee and also arrives short", () => {
  // Principal 50,000. Intermediaries upstream took 25, so 49,975 arrived (Airwallex never sees
  // that). Airwallex then charged its own 12.50 on top. Two different costs, each recorded once.
  async function fundAndActivate(depositId: string, fee: number | undefined) {
    const { investorProfile, investment } = await awaitingFundsInvestment("50000.00");
    expect((await send(buildDepositSettledEvent({ depositId, amount: 49975, fee, reference: investment.internalRef }))).status).toBe(200);
    expect((await send(buildBalanceTopUpEvent({ depositId, amount: 49975, reference: investment.internalRef }))).status).toBe(200);
    await approveActivation(investment.id);
    return { investorProfile, investment };
  }

  it("records the two costs once each and nothing twice", async () => {
    const { investment, investorProfile } = await fundAndActivate("dep_fee_and_short", 12.5);
    const { reconciliation } = await reconciliationFor("dep_fee_and_short");

    const fees = await feeTransactions();
    expect(fees).toHaveLength(2);
    fees.forEach(expectBalanced);

    // Airwallex's own charge, sourced to the deposit.
    const reported = fees.find((t) => t.sourceType === "reconciliation")!;
    expect(reported.sourceId).toBe(reconciliation.id);
    expect(legs(reported)).toEqual(["credit platform.manual_adjustment 12.50", "debit platform.bricketx_bank_fee_expense 12.50"]);

    // The upstream deduction, sourced to the investment: exactly the 25.00 gap, not 37.50.
    const absorbed = fees.find((t) => t.sourceType === "investment")!;
    expect(absorbed.sourceId).toBe(investment.id);
    expect(legs(absorbed)).toEqual(["credit platform.manual_adjustment 25.00", "debit platform.bricketx_bank_fee_expense 25.00"]);

    const topUp = await prisma.ledgerTransaction.findMany({ where: { type: "shortfall_absorbed", sourceId: investment.id }, include: { postings: { include: { account: true } } } });
    expect(topUp).toHaveLength(1);
    expect(legs(topUp[0] as FeeTx)).toEqual(["credit investor.principal 25.00", "debit investor.pending_deposit 25.00"]);

    // Total cost to the company is the sum of the two; the investor is deployed the full 50,000.
    expect(await expense()).toBe("37.50");
    expect(await investorBalances(investorProfile.id)).toEqual({ principal: "0.00", pendingDeposit: "0.00", lockedPrincipal: "50000.00" });
    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.amountReceived!.toFixed(2)).toBe("49975.00");
    expect(updated.principal.toFixed(2)).toBe("50000.00");
    await expectLedgerConsistent();
  });

  it("leaves the investor's recorded principal exactly as it would be with no fee", async () => {
    const withFee = await fundAndActivate("dep_short_with_fee", 12.5);
    const withoutFee = await fundAndActivate("dep_short_no_fee", undefined);

    expect(await investorBalances(withFee.investorProfile.id)).toEqual(await investorBalances(withoutFee.investorProfile.id));

    const a = await prisma.investment.findUniqueOrThrow({ where: { id: withFee.investment.id } });
    const b = await prisma.investment.findUniqueOrThrow({ where: { id: withoutFee.investment.id } });
    expect([a.status, a.amountReceived!.toFixed(2), a.principal.toFixed(2)]).toEqual([b.status, b.amountReceived!.toFixed(2), b.principal.toFixed(2)]);

    // Every ledger transaction the investor's own accounts saw is the same set, amounts included.
    const investorTx = async (investorId: string) => {
      const postings = await prisma.ledgerPosting.findMany({ where: { account: { ownerType: "investor", ownerId: investorId } }, include: { account: true, transaction: true } });
      return postings.map((p) => `${p.transaction.type} ${p.direction} ${p.account.accountType} ${p.amount.toFixed(2)}`).sort();
    };
    expect(await investorTx(withFee.investorProfile.id)).toEqual(await investorTx(withoutFee.investorProfile.id));

    expect(await expense()).toBe("62.50"); // 25 + 12.50 for one, 25 for the other
    await expectLedgerConsistent();
  });
});
