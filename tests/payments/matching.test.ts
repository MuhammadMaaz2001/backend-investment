import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";

async function setupInvestment(status: "pending_funding" | "docs_signed" | "draft" | "active" | "funding_received", principal = "50000.00") {
  const { investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  return createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status });
}

async function assertBalanceMatchesPostings(key: { ownerType: "platform"; ownerId: string; accountType: string }) {
  const { accountId, balance } = await getAccountBalance(key as never);
  if (!accountId) return;
  const recomputed = await recomputeAccountBalanceFromPostings(accountId);
  expect(balance.equals(recomputed)).toBe(true);
}

async function send(depositId: string, amount: number, reference: string | null, currency = "USD") {
  const event = buildDepositSettledEvent({ depositId, amount, currency, reference });
  const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  expect(res.status).toBe(200);
  return prisma.paymentTransaction.findFirstOrThrow({
    where: { airwallexRef: depositId },
    include: { reconciliation: true },
  });
}

describe("Airwallex webhook — matching an exact deposit", () => {
  it("an exact match activates the path through to pending_approval", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_exact", 50000, investment.internalRef);

    expect(pt.reconciliation!.status).toBe("matched");
    expect(pt.internalRef).toBe(investment.internalRef);
    expect(pt.settlesType).toBe("investment");
    expect(pt.settlesId).toBe(investment.id);

    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("pending_approval");
    expect(updated.amountReceived?.toFixed(2)).toBe("50000.00");

    await assertBalanceMatchesPostings({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
  });
});

describe("Airwallex webhook — short deposits and overpayments (existing rules reused, not duplicated)", () => {
  it("a short deposit within the absorb limit still reaches pending_approval", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_short_absorbed", 49950, investment.internalRef); // $50 short, within $100 limit

    expect(pt.reconciliation!.status).toBe("matched");
    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("pending_approval");
    expect(updated.principal.toFixed(2)).toBe("50000.00"); // signed figure never touched
    expect(updated.amountReceived?.toFixed(2)).toBe("49950.00");
  });

  it("a short deposit beyond the absorb limit is still MATCHED (a real investment was correctly identified), but blocks activation at the investment level", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_short_blocked", 40000, investment.internalRef); // $10,000 short

    // Reconciliation-level matching only judges "is this plausibly the right investment" — a
    // $40,000 deposit against a $50,000 principal easily clears the 50% plausibility floor, so
    // this is NOT an "amount_far_off" reconciliation exception. The shortfall being too large
    // to auto-activate is handled downstream, exactly as it already was for the dev entry
    // point — reused, not duplicated (see investments/activation.ts).
    expect(pt.reconciliation!.status).toBe("matched");
    expect(pt.reconciliation!.unmatchedReason).toBeNull();

    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("funding_shortfall");
    expect(updated.amountReceived?.toFixed(2)).toBe("40000.00");
  });

  it("an overpayment still reaches pending_approval (capped/routed-to-suspense happens at activation, unchanged)", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_overpaid", 60000, investment.internalRef);

    expect(pt.reconciliation!.status).toBe("matched");
    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updated.status).toBe("pending_approval");
    expect(updated.amountReceived?.toFixed(2)).toBe("60000.00");
    expect(updated.principal.toFixed(2)).toBe("50000.00");
  });
});

describe("Airwallex webhook — every unmatched case lands with no deposit posting, money held in suspense", () => {
  async function assertUnmatched(pt: Awaited<ReturnType<typeof send>>, reason: string, expectInvestment: boolean) {
    expect(pt.reconciliation).not.toBeNull();
    expect(["mismatched", "exception"]).toContain(pt.reconciliation!.status);
    expect(pt.reconciliation!.unmatchedReason).toBe(reason);
    expect(pt.reconciliation!.status).toBe(expectInvestment ? "mismatched" : "exception");
    expect(pt.internalRef).toBeNull(); // applyMatch (and its settlesType/settlesId write) never ran
    expect(pt.settlesType).toBeNull();

    // Money genuinely arrived — it must be reflected in the ledger, held in suspense.
    const suspenseTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "deposit_held_in_suspense", sourceType: "reconciliation", sourceId: pt.reconciliation!.id },
      include: { postings: true },
    });
    expect(suspenseTx).not.toBeNull();
    expect(suspenseTx!.postings).toHaveLength(2);
    const totalDebits = suspenseTx!.postings
      .filter((p) => p.direction === "debit")
      .reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    const totalCredits = suspenseTx!.postings
      .filter((p) => p.direction === "credit")
      .reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    expect(totalDebits.equals(totalCredits)).toBe(true);
    expect(totalDebits.equals(pt.amount)).toBe(true);

    await assertBalanceMatchesPostings({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
  }

  it("no reference at all -> exception, held in suspense", async () => {
    const pt = await send("dep_no_ref", 1000, null);
    await assertUnmatched(pt, "no_reference", false);
  });

  it('the literal "test" reference (Airwallex sandbox\'s own default for a deposit with no reference typed) -> reference_not_ours, not treated as a real match attempt', async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_literal_test", amount: 1000 }); // reference omitted -> defaults to "test", exactly like the real sandbox
    const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);
    const pt = await prisma.paymentTransaction.findFirstOrThrow({ where: { airwallexRef: "dep_literal_test" }, include: { reconciliation: true } });
    await assertUnmatched(pt, "reference_not_ours", false);
  });

  it("a reference that isn't ours (garbage, not just presence) -> reference_not_ours", async () => {
    const pt = await send("dep_garbage_ref", 1000, "SOMETHING-NOT-OURS-123");
    await assertUnmatched(pt, "reference_not_ours", false);
  });

  it("a reference in our own format but for no real investment -> unknown_reference", async () => {
    const pt = await send("dep_unknown_ref", 1000, "BX-999999999");
    await assertUnmatched(pt, "unknown_reference", false);
  });

  it("a currency that doesn't match the investment -> currency_mismatch", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_currency_mismatch", 50000, investment.internalRef, "EUR");
    await assertUnmatched(pt, "currency_mismatch", true);
  });

  it("an amount far below the committed principal -> amount_far_off (a plausible reference collision/typo, not a genuine short payment)", async () => {
    const investment = await setupInvestment("pending_funding", "50000.00");
    const pt = await send("dep_far_off", 100, investment.internalRef); // $100 against $50,000 — well under the 50% floor
    await assertUnmatched(pt, "amount_far_off", true);

    const unchanged = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(unchanged.status).toBe("pending_funding"); // never touched
    expect(unchanged.amountReceived).toBeNull();
  });

  it("an investment still in draft -> investment_wrong_status", async () => {
    const investment = await setupInvestment("draft", "50000.00");
    const pt = await send("dep_wrong_status", 50000, investment.internalRef);
    await assertUnmatched(pt, "investment_wrong_status", true);
  });

  it("an investment that already has funds recorded -> investment_already_funded", async () => {
    const investment = await setupInvestment("active", "50000.00");
    const pt = await send("dep_already_funded", 50000, investment.internalRef);
    await assertUnmatched(pt, "investment_already_funded", true);
  });
});
