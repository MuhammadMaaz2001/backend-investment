import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { postTransaction } from "../../src/ledger/service";
import { getAccountBalance, getOrCreateAccount, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { LedgerImbalanceError, BadRequestError, ConflictError } from "../../src/errors/AppError";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";

async function counts() {
  const [transactions, postings, accounts] = await Promise.all([
    prisma.ledgerTransaction.count(),
    prisma.ledgerPosting.count(),
    prisma.ledgerAccount.count(),
  ]);
  return { transactions, postings, accounts };
}

describe("postTransaction — core engine", () => {
  it("posts a balanced transaction and it can be read back", async () => {
    const investorId = randomUUID();
    const result = await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey(),
      type: "deposit_received",
      sourceType: "investment",
      sourceId: investorId,
      postings: [
        { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "1000.00" },
        { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "1000.00" },
      ],
    });

    expect(result.idempotent).toBe(false);
    expect(result.postings).toHaveLength(2);

    const storedTransaction = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: result.transaction.id } });
    expect(storedTransaction.type).toBe("deposit_received");
    expect(storedTransaction.sourceType).toBe("investment");
    expect(storedTransaction.sourceId).toBe(investorId);

    const storedPostings = await prisma.ledgerPosting.findMany({ where: { transactionId: result.transaction.id } });
    expect(storedPostings).toHaveLength(2);

    // pending_deposit is asset-class (debit-normal): one debit of 1000 -> balance +1000.
    const pendingDeposit = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "pending_deposit" });
    expect(pendingDeposit.balance.toFixed(2)).toBe("1000.00");

    // principal is liability-class (credit-normal): one credit of 1000 -> balance +1000
    // ("we owe the investor $1000"), not -1000 — see accounts.ts's signedDelta.
    const principal = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(principal.balance.toFixed(2)).toBe("1000.00");
  });

  it("an unbalanced transaction throws LedgerImbalanceError and the database is left completely untouched", async () => {
    const investorId = randomUUID();
    const before = await counts();

    await expect(
      postLedgerTransaction({
        idempotencyKey: uniqueIdempotencyKey(),
        type: "deposit_received",
        sourceType: "investment",
        sourceId: investorId,
        postings: [
          { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "1000.00" },
          { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "999.99" },
        ],
      }),
    ).rejects.toThrow(LedgerImbalanceError);

    const after = await counts();
    expect(after).toEqual(before);
  });

  it("a transaction with only debits (or only credits) is rejected as malformed, not silently balanced at zero", async () => {
    const investorId = randomUUID();
    const before = await counts();

    await expect(
      postLedgerTransaction({
        idempotencyKey: uniqueIdempotencyKey(),
        type: "deposit_received",
        sourceType: "investment",
        sourceId: investorId,
        postings: [{ ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "100.00" }],
      }),
    ).rejects.toThrow(BadRequestError);

    expect(await counts()).toEqual(before);
  });

  it("rejects a posting amount with more than 2 decimal places before writing anything", async () => {
    const investorId = randomUUID();
    const before = await counts();

    await expect(
      postLedgerTransaction({
        idempotencyKey: uniqueIdempotencyKey(),
        type: "deposit_received",
        sourceType: "investment",
        sourceId: investorId,
        postings: [
          { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "100.005" },
          { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "100.005" },
        ],
      }),
    ).rejects.toThrow(BadRequestError);

    expect(await counts()).toEqual(before);
  });

  it("a transaction that fails partway (the caller's own code throws after posting) leaves nothing behind", async () => {
    const investorId = randomUUID();
    const before = await counts();
    const idempotencyKey = uniqueIdempotencyKey();

    await expect(
      prisma.$transaction(async (tx) => {
        await postTransaction(tx, {
          idempotencyKey,
          type: "deposit_received",
          sourceType: "investment",
          sourceId: investorId,
          postings: [
            { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "500.00" },
            { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "500.00" },
          ],
        });
        // Simulates a business-row write failing right after the ledger posting succeeded
        // (e.g. an investments.update() constraint violation) — the whole outer transaction
        // must roll back, including the ledger write that already "succeeded" inside it.
        throw new Error("simulated failure in the caller's own code, after postTransaction");
      }),
    ).rejects.toThrow("simulated failure");

    expect(await counts()).toEqual(before);
    const found = await prisma.ledgerTransaction.findUnique({ where: { idempotencyKey } });
    expect(found).toBeNull();
  });

  it("a retried request with the same idempotency key posts once", async () => {
    const investorId = randomUUID();
    const idempotencyKey = uniqueIdempotencyKey();
    const input = {
      idempotencyKey,
      type: "deposit_received",
      sourceType: "investment" as const,
      sourceId: investorId,
      postings: [
        { ownerType: "investor" as const, ownerId: investorId, accountType: "pending_deposit" as const, direction: "debit" as const, amount: "250.00" },
        { ownerType: "investor" as const, ownerId: investorId, accountType: "principal" as const, direction: "credit" as const, amount: "250.00" },
      ],
    };

    const first = await postLedgerTransaction(input);
    const second = await postLedgerTransaction(input);

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.transaction.id).toBe(first.transaction.id);

    const transactionCount = await prisma.ledgerTransaction.count({ where: { idempotencyKey } });
    expect(transactionCount).toBe(1);
    const postingCount = await prisma.ledgerPosting.count({ where: { transactionId: first.transaction.id } });
    expect(postingCount).toBe(2);

    // The balance reflects ONE posting, not two — proves the retry truly didn't post again.
    const balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("250.00");
  });

  it("reusing an idempotency key for a genuinely different transaction is rejected, not silently accepted", async () => {
    const investorId = randomUUID();
    const idempotencyKey = uniqueIdempotencyKey();

    await postLedgerTransaction({
      idempotencyKey,
      type: "deposit_received",
      sourceType: "investment",
      sourceId: investorId,
      postings: [
        { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "100.00" },
        { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "100.00" },
      ],
    });

    await expect(
      postLedgerTransaction({
        idempotencyKey, // same key, different amount
        type: "deposit_received",
        sourceType: "investment",
        sourceId: investorId,
        postings: [
          { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "999.00" },
          { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "999.00" },
        ],
      }),
    ).rejects.toThrow(ConflictError);

    // The original posting is untouched — still exactly 100.00, not overwritten or duplicated.
    const balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("100.00");
  });

  it("concurrent requests needing the same NEW account create exactly one account", async () => {
    const investorId = randomUUID();

    const attempts = Array.from({ length: 10 }, () =>
      prisma.$transaction((tx) => getOrCreateAccount(tx, { ownerType: "investor", ownerId: investorId, accountType: "principal" })),
    );
    const results = await Promise.all(attempts);

    const distinctIds = new Set(results.map((r) => r.id));
    expect(distinctIds.size).toBe(1);

    const rowCount = await prisma.ledgerAccount.count({
      where: { ownerType: "investor", ownerId: investorId, accountType: "principal", currency: "USD" },
    });
    expect(rowCount).toBe(1);
  });

  it("concurrent retries with the same idempotency key post exactly once", async () => {
    const investorId = randomUUID();
    const idempotencyKey = uniqueIdempotencyKey();
    const input = {
      idempotencyKey,
      type: "deposit_received",
      sourceType: "investment" as const,
      sourceId: investorId,
      postings: [
        { ownerType: "investor" as const, ownerId: investorId, accountType: "pending_deposit" as const, direction: "debit" as const, amount: "77.00" },
        { ownerType: "investor" as const, ownerId: investorId, accountType: "principal" as const, direction: "credit" as const, amount: "77.00" },
      ],
    };

    const results = await Promise.all(Array.from({ length: 8 }, () => postLedgerTransaction(input)));

    const distinctTransactionIds = new Set(results.map((r) => r.transaction.id));
    expect(distinctTransactionIds.size).toBe(1);
    // Exactly one of the 8 concurrent callers should be the one that actually wrote it.
    expect(results.filter((r) => !r.idempotent)).toHaveLength(1);

    expect(await prisma.ledgerTransaction.count({ where: { idempotencyKey } })).toBe(1);
    const balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("77.00");
  });

  it("Decimal precision holds at large and tiny amounts, with no drift across a long series of postings", async () => {
    const investorId = randomUUID();

    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey(),
      type: "deposit_received",
      sourceType: "investment",
      sourceId: investorId,
      postings: [
        { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: "1000000.01" },
        { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "1000000.01" },
      ],
    });

    let balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("1000000.01");

    // 500 postings of one cent each — if any float-style rounding crept in anywhere, this would
    // drift; with Decimal it must land exactly on 1000005.01 (the original 1000000.01 + 500
    // cents = +5.00).
    for (let i = 0; i < 500; i++) {
      await postLedgerTransaction({
        idempotencyKey: uniqueIdempotencyKey(`drift-${i}`),
        type: "manual_adjustment",
        sourceType: "manual",
        sourceId: investorId,
        postings: [
          { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "credit", amount: "0.01" },
          { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "debit", amount: "0.01" },
        ],
      });
    }

    balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("999995.01");

    const account = await prisma.ledgerAccount.findFirstOrThrow({
      where: { ownerType: "investor", ownerId: investorId, accountType: "principal" },
    });
    const recomputed = await recomputeAccountBalanceFromPostings(account.id);
    expect(recomputed.toFixed(2)).toBe(balance.balance.toFixed(2));
  }, 30_000);

  it("never coerces an amount through JS number — a value unsafe as a float still posts exactly", async () => {
    const investorId = randomUUID();
    // 0.1 + 0.2 famously != 0.3 in IEEE-754 float arithmetic; if any code path in the posting
    // pipeline routed through Number(), this kind of value is where it would show up.
    const result = await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey(),
      type: "deposit_received",
      sourceType: "investment",
      sourceId: investorId,
      postings: [
        { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", amount: new Prisma.Decimal("0.1").plus("0.2") },
        { ownerType: "investor", ownerId: investorId, accountType: "principal", direction: "credit", amount: "0.3" },
      ],
    });
    expect(result.idempotent).toBe(false);
    const balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "principal" });
    expect(balance.balance.toFixed(2)).toBe("0.30");
  });

  it("balances match the sum of postings, verified against the stored value independently", async () => {
    const investorId = randomUUID();
    const category1 = randomUUID();
    const category2 = randomUUID();

    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey(),
      type: "investment_activation",
      sourceType: "investment",
      sourceId: investorId,
      postings: [
        { ownerType: "category", ownerId: category1, accountType: "category_allocation", direction: "debit", amount: "600.00" },
        { ownerType: "category", ownerId: category2, accountType: "category_allocation", direction: "debit", amount: "400.00" },
        { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "credit", amount: "1000.00" },
      ],
    });

    const category1Account = await prisma.ledgerAccount.findFirstOrThrow({
      where: { ownerType: "category", ownerId: category1, accountType: "category_allocation" },
    });
    const stored = await getAccountBalance({ ownerType: "category", ownerId: category1, accountType: "category_allocation" });
    const recomputed = await recomputeAccountBalanceFromPostings(category1Account.id);

    expect(stored.balance.toFixed(2)).toBe("600.00");
    expect(recomputed.toFixed(2)).toBe(stored.balance.toFixed(2));
  });

  it("posts against the agent and platform owner types, using the reserved platform sentinel id", async () => {
    // Shaped like MoneyFlow §7a's future commission_accrual: debit platform bricketx_share,
    // credit agent commission_payable — exercises the two owner types (and the platform
    // sentinel constant) nothing else in this file's tests touch.
    const agentId = randomUUID();
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey(),
      type: "commission_accrual",
      sourceType: "commission",
      sourceId: agentId,
      postings: [
        { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", direction: "debit", amount: "30.00" },
        { ownerType: "agent", ownerId: agentId, accountType: "commission_payable", direction: "credit", amount: "30.00" },
      ],
    });

    const agentBalance = await getAccountBalance({ ownerType: "agent", ownerId: agentId, accountType: "commission_payable" });
    expect(agentBalance.balance.toFixed(2)).toBe("30.00");

    const platformBalance = await getAccountBalance({
      ownerType: "platform",
      ownerId: PLATFORM_LEDGER_OWNER_ID,
      accountType: "bricketx_share",
    });
    // bricketx_share is credit-normal; this posting was a DEBIT against it, so its natural
    // balance moves NEGATIVE (-30.00) — correctly signaling "platform income reduced by 30",
    // the mirror image of the agent now being owed that 30.
    expect(platformBalance.balance.toFixed(2)).toBe("-30.00");
  });

  it("reading the balance of an account nothing has ever posted to returns 0, not an error", async () => {
    const investorId = randomUUID();
    const balance = await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "profit_payable" });
    expect(balance.accountId).toBeNull();
    expect(balance.balance.toFixed(2)).toBe("0.00");
  });
});
