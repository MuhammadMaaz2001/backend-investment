import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { expect } from "vitest";
import { recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { postTransaction, PostTransactionInput, PostTransactionResult } from "../../src/ledger/service";

/**
 * Thin convenience wrapper for tests: postTransaction() itself always takes a caller-provided
 * `Prisma.TransactionClient` (see its own doc comment — that's what lets a future business
 * module share one atomic transaction across the ledger write and its own row writes). Most
 * tests here don't have a business row of their own to bundle in, so this opens the
 * `prisma.$transaction(...)` for them, the same way a real caller eventually will.
 */
export function postLedgerTransaction(input: PostTransactionInput): Promise<PostTransactionResult> {
  return prisma.$transaction((tx) => postTransaction(tx, input));
}

export function uniqueIdempotencyKey(prefix = "test"): string {
  return `${prefix}:${randomUUID()}`;
}

/**
 * The ledger's invariants, checked over EVERYTHING in the test database: every posting summed
 * (debits equal credits, overall and per transaction) and every account's stored balance equal to
 * what its postings say. The DB's deferred trigger already refuses an unbalanced commit; this is
 * the independent cross-check tests run at each step of a money flow.
 */
export async function expectLedgerConsistent(): Promise<void> {
  const totals = await prisma.ledgerPosting.groupBy({ by: ["direction"], _sum: { amount: true } });
  const debits = totals.find((t) => t.direction === "debit")?._sum.amount ?? new Prisma.Decimal(0);
  const credits = totals.find((t) => t.direction === "credit")?._sum.amount ?? new Prisma.Decimal(0);
  expect(debits.toFixed(2)).toBe(credits.toFixed(2));

  const perTransaction = await prisma.$queryRaw<{ transaction_id: string; net: Prisma.Decimal }[]>`
    SELECT transaction_id, SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) AS net
    FROM ledger_postings GROUP BY transaction_id HAVING SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) <> 0
  `;
  expect(perTransaction).toHaveLength(0);

  const accounts = await prisma.ledgerAccount.findMany();
  for (const account of accounts) {
    const recomputed = await recomputeAccountBalanceFromPostings(account.id);
    expect(recomputed.toFixed(2)).toBe(account.balance.toFixed(2));
  }
}
